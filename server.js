const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const PORT = Number(process.env.PORT || 10000);
const cache = new Map();
const TTL = 60_000;
let dashboardData = null;
let dashboardAt = 0;
let dashboardRefreshing = false;
let dashboardWaiters = [];
let latestAiAnalysis = {status:'pending',headline:'AI analizi arka planda hazırlanıyor',text:'Piyasa verileri yüklenirken AI analizi ayrı olarak hazırlanıyor.'};
function refreshDashboard() {
  if (dashboardRefreshing) return;
  dashboardRefreshing = true;
  allData().then(data => {
    dashboardData = {...data, aiAnalysis: latestAiAnalysis.status==='pending' ? data.aiAnalysis : latestAiAnalysis};
    dashboardAt = Date.now();
    cache.set('dashboard',{value:dashboardData,at:dashboardAt});
    for (const resolve of dashboardWaiters.splice(0)) resolve(dashboardData);
  }).catch(err => {
    console.error('[dashboard] refresh failed:',String(err&&err.message||err).slice(0,180));
    for (const resolve of dashboardWaiters.splice(0)) resolve(dashboardData);
  }).finally(() => { dashboardRefreshing = false; });
}

async function fetchText(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'Mozilla/5.0 FinanceRadarAI/1.0', 'Accept': 'application/json,text/xml,text/csv,*/*' } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.text();
}
async function fetchJson(url) { return JSON.parse(await fetchText(url)); }
async function fetchJsonPost(url, body, headers={}, timeoutMs=45000) {
  const r=await fetch(url,{method:'POST',signal:AbortSignal.timeout(timeoutMs),headers:{'Content-Type':'application/json','User-Agent':'FinanceRadarAI/1.0',...headers},body:JSON.stringify(body)});
  const data=await r.json().catch(()=>({}));
  if(!r.ok) throw new Error('HTTP '+r.status+': '+(data.error&&data.error.message?String(data.error.message).slice(0,160):'AI sağlayıcı hatası'));
  if(data.error) throw new Error('OpenRouter: '+String(data.error.message||'sağlayıcı yanıt hatası').slice(0,160));
  if(data.choices&&data.choices[0]&&data.choices[0].error) throw new Error('Model: '+String(data.choices[0].error.message||'yanıt üretilemedi').slice(0,160));
  return data;
}
async function cached(key, fn, ttl=TTL) {
  const old=cache.get(key); if(old && Date.now()-old.at<ttl) return old.value;
  const value=await fn(); cache.set(key,{value,at:Date.now()}); return value;
}
async function yahoo(symbol) {
  return cached('y:'+symbol, async()=>{
    const url='https://query1.finance.yahoo.com/v8/finance/chart/'+encodeURIComponent(symbol)+'?range=5d&interval=1d';
    const j=await fetchJson(url), r=j.chart && j.chart.result && j.chart.result[0];
    if(!r) throw new Error('Yahoo veri yok');
    const q=r.indicators.quote[0], closes=(q.close||[]).filter(x=>Number.isFinite(x));
    const price=Number(r.meta.regularMarketPrice ?? closes.at(-1));
    if(!Number.isFinite(price)) throw new Error('Fiyat yok');
    const prev=Number.isFinite(closes.at(-2))?Number(closes.at(-2)):Number(r.meta.previousClose);
    return {price, change:Number.isFinite(prev)&&prev!==0?(price-prev)/prev*100:null, currency:r.meta.currency||'', time:r.meta.regularMarketTime?new Date(r.meta.regularMarketTime*1000).toISOString():null, source:'Yahoo Finance · gecikmeli/sağlayıcı koşullarına bağlı'};
  }, 60_000);
}
async function safeYahoo(symbol) { try { return {ok:true,...await yahoo(symbol)}; } catch(e) { return {ok:false,error:'Kaynak şu an yanıt vermedi'}; } }

async function yahooStock(symbol) {
  return cached('stock:'+symbol,async()=>{
    const url='https://query1.finance.yahoo.com/v8/finance/chart/'+encodeURIComponent(symbol)+'?range=3mo&interval=1d';
    const j=await fetchJson(url),r=j.chart&&j.chart.result&&j.chart.result[0];
    if(!r) throw new Error('Hisse verisi yok');
    const q=r.indicators.quote[0], closes=q.close||[], highs=q.high||[], lows=q.low||[], volumes=q.volume||[];
    const rows=closes.map((c,i)=>({c,h:highs[i],l:lows[i],v:volumes[i]})).filter(x=>Number.isFinite(x.c)&&Number.isFinite(x.h)&&Number.isFinite(x.l));
    if(rows.length<22) throw new Error('Teknik analiz için yetersiz geçmiş');
    const cs=rows.map(x=>x.c),last=cs.at(-1),prev=cs.at(-2),sma=n=>cs.slice(-n).reduce((a,b)=>a+b,0)/n;
    const diffs=cs.slice(1).map((v,i)=>v-cs[i]),tail=diffs.slice(-14),gain=tail.reduce((a,v)=>a+Math.max(v,0),0)/14,loss=tail.reduce((a,v)=>a+Math.max(-v,0),0)/14;
    const rsi=loss===0?100:100-100/(1+gain/loss);
    const trs=rows.slice(-14).map((x,i)=>Math.max(x.h-x.l,Math.abs(x.h-rows.slice(-15)[i].c),Math.abs(x.l-rows.slice(-15)[i].c)));
    const atr=trs.reduce((a,b)=>a+b,0)/trs.length,vs=rows.slice(-21,-1).map(x=>x.v).filter(Number.isFinite),vol=rows.at(-1).v,volAvg=vs.reduce((a,b)=>a+b,0)/Math.max(1,vs.length);
    return {symbol,price:last,change1d:prev?(last/prev-1)*100:null,change5d:cs.length>5?(last/cs.at(-6)-1)*100:null,source:'Yahoo Finance · günlük OHLCV',rsi14:Number(rsi.toFixed(1)),sma20:Number(sma(20).toFixed(4)),sma50:cs.length>=50?Number(sma(50).toFixed(4)):null,atr14:Number(atr.toFixed(4)),volumeRatio:volAvg?Number((vol/volAvg).toFixed(2)):null,high20:Number(Math.max(...rows.slice(-20).map(x=>x.h)).toFixed(4)),low20:Number(Math.min(...rows.slice(-20).map(x=>x.l)).toFixed(4)),currency:r.meta.currency||'TRY',time:r.meta.regularMarketTime?new Date(r.meta.regularMarketTime*1000).toISOString():null};
  },300000);
}
async function safeYahooStock(symbol) {try{return {ok:true,...await yahooStock(symbol)};}catch(e){return {ok:false,symbol,error:'Hisse verisi şu an alınamadı'};}}

function decode(s='') { return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,'$1').replace(/&nbsp;/gi,' ').replace(/&apos;/gi,"'").replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&#x([0-9a-f]+);/gi,(_,h)=>String.fromCodePoint(parseInt(h,16))).replace(/&#(\d+);/g,(_,n)=>String.fromCodePoint(+n)).replace(/<[^>]+>/g,' ').replace(/\s+/g,' ').trim(); }
async function rss(url, source) {
  const xml=await fetchText(url);
  const items=[...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)].slice(0,8).map(m=>{
    const b=m[1], field=n=>{const x=b.match(new RegExp('<'+n+'[^>]*>([\\s\\S]*?)<\\/'+n+'>','i'));return x?decode(x[1]):'';};
    const link=field('link') || ((b.match(/<link[^>]*href=["']([^"']+)/i)||[])[1]||'');
    return {title:field('title'),summary:field('description'),link,published:field('pubDate'),source};
  }).filter(x=>x.title&&x.link);
  return items;
}

function looksTurkishText(value) {
  const s=String(value||'');
  return /[çğıöşüİ]/i.test(s) || /\\b(ve|için|ile|göre|artış|düşüş|faiz|enflasyon|piyasa|ekonomi|şirket|banka|türkiye|merkez bankası|hisse|yatırım)\\b/i.test(s);
}
async function translateNewsText(value) {
  const original=String(value||'').trim();
  if(!original) return {text:'',status:'empty'};
  if(looksTurkishText(original)) return {text:original,status:'original-turkish'};
  const key='news-tr:'+original;
  try {
    const translated=await cached(key,async()=>{
      const url='https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=tr&dt=t&q='+encodeURIComponent(original.slice(0,1200));
      const result=await fetchJson(url);
      const chunks=Array.isArray(result)&&Array.isArray(result[0])?result[0]:[];
      const text=chunks.map(x=>Array.isArray(x)?String(x[0]||''):'').join('').trim();
      if(text&&text.toLowerCase()!==original.toLowerCase()) return text;
      throw new Error('Çeviri değişiklik üretmedi');
    },86400000);
    return {text:translated,status:'translated'};
  } catch(e) {
    try {
      const memory=await fetchJson('https://api.mymemory.translated.net/get?q='+encodeURIComponent(original.slice(0,450))+'&langpair=en|tr');
      const text=decode(memory&&memory.responseData&&memory.responseData.translatedText||'');
      if(memory&&memory.responseStatus===200&&text&&text.toLowerCase()!==original.toLowerCase()&&!/MYMEMORY WARNING|PLEASE SELECT|QUERY LENGTH LIMIT/i.test(text)) return {text,status:'translated'};
    } catch(_) {}
  }
  return {text:original,status:'original'};
}
async function translateNewsItem(item) {
  const [title,summary]=await Promise.all([translateNewsText(item.title),translateNewsText(item.summary||'')]);
  const statuses=[title.status,summary.status].filter(x=>x!=='empty');
  const status=statuses.every(x=>x==='translated')?'translated':statuses.every(x=>x==='original-turkish')?'original-turkish':statuses.some(x=>x==='translated'||x==='original-turkish')?'partial':'original';
  return {...item,translatedTitle:title.text,translatedSummary:summary.text,translationStatus:status,translationError:status==='original'?'Çeviri şu an alınamadı':''};
}

async function frankfurter(base, quote) {
  return cached('fx:'+base+':'+quote, async()=>{
    const j=await fetchJson('https://api.frankfurter.dev/v1/latest?base='+encodeURIComponent(base)+'&symbols='+encodeURIComponent(quote));
    const price=Number(j.rates && j.rates[quote]);
    if(!Number.isFinite(price)) throw new Error('Kur bulunamadı');
    return {price,change:null,currency:quote,time:j.date+'T00:00:00Z',source:'Frankfurter · günlük referans kur'};
  },300000);
}
async function safeFx(base, quote) {try{return {ok:true,...await frankfurter(base,quote)};}catch(e){return {ok:false,error:'Kur kaynağı yanıt vermedi'};}}
async function biquoteFx(symbol) {
  return cached('biquote:tick:'+symbol,async()=>{
    const j=await fetchJson('https://biquote.io/api/'+encodeURIComponent(symbol));
    const price=Number(j.mid);
    const time=j.timestamp||j.lastQuoteAt||null;
    if(!Number.isFinite(price)||!time) throw new Error('Canlı kur verisi eksik');
    return {price,change:Number.isFinite(Number(j.dayDiffPercent))?Number(j.dayDiffPercent):null,currency:'TRY',time,source:'biquote / ScoreCM · '+symbol,bid:Number(j.bid)||null,ask:Number(j.ask)||null,marketState:j.marketState||'unknown',stale:!!j.stale,quoteAgeSeconds:Number.isFinite(Number(j.quoteAgeSeconds))?Number(j.quoteAgeSeconds):null};
  },15000);
}
async function bestFx(base,quote,symbol) {
  try{return {ok:true,...await biquoteFx(symbol)};}
  catch(e){try{return {ok:true,...await frankfurter(base,quote),source:'Frankfurter · günlük referans kur (canlı kaynak yok)'};}catch(_){return {ok:false,error:'Kur kaynağı yanıt vermedi'};}}
}
async function fred(id) {
  const csv=await fetchText('https://fred.stlouisfed.org/graph/fredgraph.csv?id='+encodeURIComponent(id)+'&cosd=2023-01-01');
  const rows=csv.trim().split(/\r?\n/).slice(1).map(x=>x.split(',')).filter(x=>x[1]&&x[1]!=='.'&&Number.isFinite(Number(x[1]))).sort((a,b)=>a[0].localeCompare(b[0]));
  if(!rows.length) throw new Error('FRED seri yok');
  const [date,raw]=rows[rows.length-1], value=Number(raw);
  if(id==='CPIAUCSL') {
    const priorYear=String(Number(date.slice(0,4))-1);
    const prior=rows.find(x=>x[0].slice(0,7)===priorYear+date.slice(4,7));
    if(!prior||!Number(prior[1])) throw new Error('FRED TÜFE yıllık karşılaştırma gözlemi bulunamadı');
    return {value:(value/Number(prior[1])-1)*100,date,frequency:'monthly',source:'FRED / U.S. BLS · ABD TÜFE yıllık değişim'};
  }
  if(id==='PAYEMS') {
    const previous=Number(rows.at(-2)?.[1]);
    if(!Number.isFinite(previous)) throw new Error('FRED istihdam karşılaştırma verisi yok');
    return {value:value-previous,date,frequency:'monthly',source:'FRED / BLS · ABD tarım dışı istihdam aylık değişim (bin kişi)'};
  }
  const frequency=id==='A191RL1Q225SBEA'?'quarterly':(['DGS10','T10Y2Y'].includes(id)?'daily':id==='ICSA'?'weekly':'monthly');
  if(id==='A191RL1Q225SBEA') return {value,date,frequency,source:'FRED / BEA · ABD reel GSYH çeyreklik büyüme, yıllıklandırılmış'};
  return {value,date,frequency,source:'FRED · ABD resmî ekonomik veri serisi'};
}
async function safeFred(id) { try{return {ok:true,...await cached('fred:'+id,()=>fred(id),3600000),retrievedAt:new Date().toISOString()};}catch(e){console.warn('[macro] FRED '+id+' failed:',String(e&&e.message||e).slice(0,140));return {ok:false,error:'FRED serisi alınamadı: '+id};} }
async function mapLimit(items, limit, fn) {
  const out=new Array(items.length); let next=0;
  await Promise.all(Array.from({length:Math.min(limit,items.length)},async()=>{while(true){const i=next++;if(i>=items.length)break;out[i]=await fn(items[i],i);}}));
  return out;
}
function buildMarketAssessment(market,macro) {
  const items=[];
  const add=(label,key)=>{const x=market[key];if(x&&x.ok&&Number.isFinite(x.change))items.push({label,change:x.change});};
  add('BIST 100','bist100');add('S&P 500','sp500');add('Nasdaq','nasdaq');add('Dow Jones','dow');add('DAX','dax');add('Nikkei 225','nikkei');add('Ons altın','gold');add('Gümüş','silver');add('Bakır','copper');add('Brent petrol','brent');add('WTI petrol','wti');add('Bitcoin','btc');
  if(!items.length)return {status:'insufficient',headline:'Yeterli piyasa verisi yok',details:['Değerlendirme için günlük değişim bilgisi bulunan en az bir piyasa göstergesi gerekli.'],method:'Şeffaf yön genişliği kuralları; üretken yapay zekâ değildir.'};
  const positive=items.filter(x=>x.change>0.10), negative=items.filter(x=>x.change< -0.10), neutral=items.length-positive.length-negative.length;
  const best=[...items].sort((a,b)=>b.change-a.change)[0],worst=[...items].sort((a,b)=>a.change-b.change)[0];
  const tone=positive.length>=Math.ceil(items.length*0.6)?'pozitif ağırlıklı':negative.length>=Math.ceil(items.length*0.6)?'negatif ağırlıklı':'karma / yön birliği zayıf';
  const details=[`Günlük yön: ${positive.length} gösterge yükselişte, ${negative.length} düşüşte, ${neutral} yatay (toplam ${items.length}).`,`En güçlü günlük değişim: ${best.label} (${best.change>=0?'+':''}${best.change.toFixed(2)}%).`,`En zayıf günlük değişim: ${worst.label} (${worst.change>=0?'+':''}${worst.change.toFixed(2)}%).`];
  const vix=market.vix;if(vix&&vix.ok)details.push(`VIX oynaklık endeksi: ${vix.price.toFixed(2)}; günlük değişim ${vix.change===null?'yok':(vix.change>=0?'+':'')+vix.change.toFixed(2)+'%'}.`);
  if(macro.fedFunds&&macro.fedFunds.ok)details.push(`ABD efektif federal fonlama faizi: %${macro.fedFunds.value} (${macro.fedFunds.date}).`);
  if(macro.usClaims&&macro.usClaims.ok)details.push(`ABD ilk işsizlik maaşı başvuruları: ${macro.usClaims.value.toFixed(0)} bin (${macro.usClaims.date}).`);
  if(macro.usCurve&&macro.usCurve.ok)details.push(`ABD 10 yıl-2 yıl tahvil farkı: %${macro.usCurve.value.toFixed(2)} (${macro.usCurve.date}).`);
  return {status:'ok',headline:`Gösterge dağılımı: ${tone}`,details,method:'Çoklu piyasa yönü ve makro göstergelerle oluşturulmuş kural tabanlı özet; üretken AI değildir ve yatırım tavsiyesi değildir.'};
}
async function ecbSeries(flow, key, label) {
  return cached('ecb:'+flow+':'+key, async()=>{
    const url='https://data-api.ecb.europa.eu/service/data/'+flow+'/'+key+'?format=csvdata&detail=dataonly&lastNObservations=1';
    const csv=await fetchText(url);
    const lines=csv.trim().split(/\r?\n/);
    if(lines.length<2) throw new Error('ECB serisi boş');
    const headers=lines[0].split(',');
    const row=lines[lines.length-1].split(',');
    const dateIndex=headers.indexOf('TIME_PERIOD'), valueIndex=headers.indexOf('OBS_VALUE');
    const date=row[dateIndex], value=Number(row[valueIndex]);
    if(!date || !Number.isFinite(value)) throw new Error('ECB verisi okunamadı');
    return {value,date,frequency:/^\d{4}-\d{2}-\d{2}$/.test(date)?'daily':'monthly',source:'ECB Data Portal · '+label,retrievedAt:new Date().toISOString()};
  },3600000);
}
async function safeEcb(flow,key,label){try{return {ok:true,...await ecbSeries(flow,key,label)};}catch(e){return {ok:false,error:'ECB veri kaynağına ulaşılamadı'};}}
async function evdsSeries(code, formula=0) {
  if(!process.env.EVDS_API_KEY) return {ok:false,error:'TCMB EVDS API anahtarı gerekli'};
  return cached('evds:'+code+':'+formula,async()=>{
    const now=new Date(), pad=n=>String(n).padStart(2,'0');
    const end=pad(now.getDate())+'-'+pad(now.getMonth()+1)+'-'+now.getFullYear();
    const url='https://evds3.tcmb.gov.tr/igmevdsms-dis/series='+code+'&startDate=01-01-2025&endDate='+end+'&type=json&formulas='+formula;
    const response=await fetch(url,{signal:AbortSignal.timeout(12000),headers:{'User-Agent':'FinanceRadarAI/1.0','Accept':'application/json','key':process.env.EVDS_API_KEY}});
    if(!response.ok) throw new Error('EVDS HTTP '+response.status);
    const payload=await response.json(), rows=Array.isArray(payload.items)?payload.items:[];
    const field=code.replace(/\./g,'_');
    const row=[...rows].reverse().find(x=>x[field]!==null&&x[field]!==undefined&&String(x[field]).trim()!=='');
    if(!row) throw new Error('EVDS serisi boş');
    const value=Number(String(row[field]).replace(',','.'));
    if(!Number.isFinite(value)) throw new Error('EVDS sayısal değer okunamadı');
    return {ok:true,value,date:row.Tarih||row.TARIH||'',frequency:'monthly',source:'TCMB EVDS · '+code,retrievedAt:new Date().toISOString()};
  },3600000);
}
async function safeEvds(code,formula=0){try{return await evdsSeries(code,formula);}catch(e){return {ok:false,error:'EVDS verisi alınamadı; API anahtarı veya seri erişimini kontrol edin'};}}
async function worldBankLatest(indicator,label) {
  return cached('wb:'+indicator,async()=>{
    const data=await fetchJson('https://api.worldbank.org/v2/country/TUR/indicator/'+encodeURIComponent(indicator)+'?format=json&per_page=20');
    if(!Array.isArray(data)||!Array.isArray(data[1])) throw new Error('World Bank response unavailable');
    const row=data[1].find(x=>x&&x.value!==null&&Number.isFinite(Number(x.value)));
    if(!row) throw new Error('World Bank series empty');
    return {ok:true,value:Number(row.value),date:String(row.date),frequency:'annual',source:'World Bank · Türkiye · '+label+' (YILLIK TARİHSEL SERİ; güncel aylık/çeyreklik veri değildir)',retrievedAt:new Date().toISOString()};
  },86400000);
}
async function safeWorldBank(indicator,label) {
  try{return await worldBankLatest(indicator,label);}
  catch(e){return {ok:false,error:'Türkiye '+label+' verisi alınamadı'};}
}
async function safeTurkeyCpi() {
  const evds=await safeEvds('TP.TUKFIY2025.GENEL',3);
  if(evds.ok) return evds;
  try {
    return await cached('tcmb:cpi-page',async()=>{
      const url='https://www.tcmb.gov.tr/wps/wcm/connect/TR/TCMB%2BTR%20/Main%2BMenu/Istatistikler/Enflasyon%2BVerileri/Tuketici%2BFiyatlari';
      const html=await fetchText(url);
      const start=html.indexOf('Fiyat Endeksi (Tüketici Fiyatları)');
      if(start<0) throw new Error('TCMB TÜFE tablosu bulunamadı');
      const tableMatch=html.slice(start).match(/<table\b[\s\S]*?<\/table>/i);
      if(!tableMatch) throw new Error('TCMB TÜFE tablosu okunamadı');
      const rows=[...tableMatch[0].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)];
      for(const row of rows.reverse()) {
        const cells=[...row[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(x=>decode(x[1]));
        if(cells.length<2 || !/^\d{2}-\d{4}$/.test(cells[0])) continue;
        const value=Number(cells[1].replace(',','.'));
        if(!Number.isFinite(value)) continue;
        const [month,year]=cells[0].split('-');
        return {ok:true,value,date:year+'-'+month,frequency:'monthly',source:'TCMB · TÜFE yıllık değişim (resmî tablo)',retrievedAt:new Date().toISOString()};
      }
      throw new Error('TCMB TÜFE tablosunda geçerli gözlem yok');
    },3600000);
  } catch(e) {
    return await safeWorldBank('FP.CPI.TOTL.ZG','TÜFE yıllık enflasyonu');
  }
}
function buildQuantFallback(market,reason='AI sağlayıcısı şu an yanıt vermiyor') {
  const make=(rows,side)=>{
    const scored=(rows||[]).filter(x=>x&&x.ok!==false&&Number.isFinite(x.price)&&Number.isFinite(x.sma20)&&Number.isFinite(x.rsi14)&&Number.isFinite(x.change5d)).map(x=>{
      const bullish=[x.price>x.sma20,x.sma50!==null&&x.sma50!==undefined&&x.price>x.sma50,x.rsi14>=52&&x.rsi14<=68,x.change5d>0,x.volumeRatio>=1].filter(Boolean).length;
      const bearish=[x.price<x.sma20,x.sma50!==null&&x.sma50!==undefined&&x.price<x.sma50,x.rsi14<45,x.change5d<0,x.volumeRatio>=1].filter(Boolean).length;
      return {...x,score:side==='buy'?bullish:bearish};
    }).filter(x=>x.score>=3).sort((a,b)=>b.score-a.score).slice(0,4);
    return scored;
  };
  const format=(rows,side)=>rows.length?rows.map(x=>{
    const symbol=String(x.symbol||'').replace('.IS','');
    const action=side==='buy'?(x.score>=4?'GÜÇLÜ İZLEME ADAYI':'İZLE'):'RİSK / ZAYIFLIK';
    const range=Number.isFinite(x.atr14)?'ATR '+Number(x.atr14).toFixed(2):'ATR yok';
    return '- '+(x.name||symbol)+' ('+symbol+') · '+action+' · Son fiyat '+Number(x.price).toFixed(2)+' · Günlük '+(x.change1d>=0?'+':'')+Number(x.change1d||0).toFixed(2)+'% · RSI '+Number(x.rsi14).toFixed(1)+' · 5 günlük '+(x.change5d>=0?'+':'')+Number(x.change5d).toFixed(2)+'% · '+range;
  }).join('\n'):'- Şu an eşik üstünde yeterli teknik sinyal bulunamadı.';
  const sections=[];
  for(const [label,rows] of [['BIST',market.bistStocks],['ABD',market.usStocks]]) {
    sections.push(label+' · OLUMLU TEKNİK GÖRÜNÜM\n'+format(make(rows,'buy'),'buy'));
    sections.push(label+' · ZAYIF TEKNİK GÖRÜNÜM\n'+format(make(rows,'sell'),'sell'));
  }
  return {status:'fallback',headline:'Otomatik hisse taraması · üretken AI bağlantısı beklemede',text:sections.join('\n\n')+'\n\nNot: Bu bölüm tüm alınabilen hisselerde SMA20/50, RSI, 5 günlük momentum ve hacim koşullarını tarayan kural tabanlı yedektir; üretken AI yorumu değildir. '+reason,source:'Finance Radar · yerel teknik tarama',updatedAt:new Date().toISOString()};
}
function rankStocksForAi(rows,limit=20) {
  const usable=(rows||[]).filter(x=>x&&x.ok!==false&&Number.isFinite(x.price)&&Number.isFinite(x.sma20)&&Number.isFinite(x.rsi14));
  const score=x=>(x.price>x.sma20?2:0)+(x.sma50!==null&&x.sma50!==undefined&&x.price>x.sma50?2:0)+(x.rsi14>=50&&x.rsi14<=68?1:0)+(x.change5d>0?1:0)+(x.volumeRatio>=1?1:0);
  const strong=[...usable].sort((a,b)=>score(b)-score(a)||(b.change5d||0)-(a.change5d||0)).slice(0,Math.ceil(limit*0.65));
  const weak=[...usable].sort((a,b)=>score(a)-score(b)||(a.change5d||0)-(b.change5d||0)).slice(0,Math.floor(limit*0.35));
  const seen=new Set();return [...strong,...weak].filter(x=>{if(seen.has(x.symbol))return false;seen.add(x.symbol);return true;}).slice(0,limit);
}

function ageHours(value) {
  const t=Date.parse(value||'');
  return Number.isFinite(t)?(Date.now()-t)/3600000:Infinity;
}
function freshness(record,maxHours) {
  const age=ageHours(record&&record.time);
  return {fresh:age>=-1&&age<=maxHours,ageHours:Number.isFinite(age)?Math.max(0,Math.round(age)):null,time:record&&record.time||null,source:record&&record.source||'Kaynak belirtilmemiş'};
}
function buildDataQuality(market,macro) {
  const checks=[];
  const add=(label,record,maxHours)=>{if(record&&record.ok&&Number.isFinite(record.price)){const f=freshness(record,maxHours);checks.push({label,...f});}};
  for(const [key,label] of [['bist100','BIST 100'],['sp500','S&P 500'],['nasdaq','Nasdaq'],['vix','VIX'],['gold','COMEX ons altın vadeli'],['silver','Gümüş'],['brent','Brent'],['btc','Bitcoin'],['dxy','DXY']]) add(label,market[key],key==='btc'?36:120);
  add('USD/TRY',market.usdtry,120); add('EUR/TRY',market.eurtry,120);
  const stocks=[...(market.bistStocks||[]),...(market.usStocks||[])];
  const stockTimes=stocks.filter(x=>x&&x.ok).map(x=>({label:x.name||x.symbol,...freshness(x,120)}));
  const stale=[...checks.filter(x=>!x.fresh),...stockTimes.filter(x=>!x.fresh)];
  const macroChecks=[];
  for(const [key,label,maxHours] of [['treasury10y','ABD 10 yıllık faiz',240],['fedFunds','Fed politika faizi',1440],['cpi','ABD TÜFE',1440],['usClaims','ABD işsizlik başvuruları',480],['usGdp','ABD GSYH',12000],['turkeyGdp','Türkiye GSYH',24000],['turkeyUnemployment','Türkiye işsizlik',24000],['turkeyCurrentAccount','Türkiye cari denge',24000]]) {
    const x=macro[key]; if(x&&x.ok&&x.date) {
      const date=/^\d{4}-\d{2}$/.test(x.date)?x.date+'-15':/^\d{4}$/.test(x.date)?x.date+'-07-01':x.date;
      const age=ageHours(date+'T12:00:00Z');
      macroChecks.push({label,date:x.date,source:x.source,ageDays:Number.isFinite(age)?Math.max(0,Math.round(age/24)):null,fresh:age>=-24&&age<=maxHours});
    }
  }
  const staleMacro=macroChecks.filter(x=>!x.fresh);
  return {checkedAt:new Date().toISOString(),market:checks,stockCoverage:{available:stocks.filter(x=>x&&x.ok).length,total:stocks.length},staleCount:stale.length,staleLabels:stale.slice(0,12).map(x=>x.label),macro:macroChecks,staleMacro:staleMacro.map(x=>x.label)};
}
function matchRecommendationData(rec,market) {
  const text=String(rec.asset||'').toUpperCase().replace(/\s+/g,'');
  const stocks=[...(market.bistStocks||[]),...(market.usStocks||[])];
  const stock=stocks.find(x=>text.includes(String(x.symbol||'').toUpperCase())||text.includes(String(x.symbol||'').replace('.IS','').toUpperCase()));
  if(stock) return {record:stock,label:stock.name||stock.symbol,maxHours:120};
  const assets=market.assetSignals||[];
  const asset=assets.find(x=>text.includes(String(x.symbol||'').toUpperCase())||text.includes(String(x.key||'').toUpperCase())||text.includes(String(x.name||'').toUpperCase().replace(/\s+/g,'')));
  if(asset) return {record:asset,label:asset.name,maxHours:asset.category==='Kripto'?36:120};
  if(/USD\/TRY|DOLAR|USDTRY/.test(text)) return {record:market.usdtry,label:'USD/TRY',maxHours:120};
  if(/EUR\/TRY|EURO.*TRY|EURTRY/.test(text)) return {record:market.eurtry,label:'EUR/TRY',maxHours:120};
  if(/BIST.?100|XU100/.test(text)) return {record:market.bist100,label:'BIST 100',maxHours:120};
  if(/NASDAQ/.test(text)) return {record:market.nasdaq,label:'Nasdaq',maxHours:120};
  if(/S&P|SP500/.test(text)) return {record:market.sp500,label:'S&P 500',maxHours:120};
  if(/VIX/.test(text)) return {record:market.vix,label:'VIX',maxHours:120};
  return null;
}
function guardRecommendations(recommendations,market) {
  return (recommendations||[]).map(rec=>{
    const match=matchRecommendationData(rec,market);
    if(!match||!match.record||match.record.ok===false) return {...rec,action:'BEKLE',entry:'belirlenemiyor',target:'belirlenemiyor',stop:'belirlenemiyor',reason:String(rec.reason||'')+' Veri kaynağı eşleştirilemedi; işlem önerisi güvenlik nedeniyle BEKLE konumuna alındı.'};
    const state=freshness(match.record,match.maxHours);
    if(!state.fresh) return {...rec,action:'BEKLE',entry:'belirlenemiyor',target:'belirlenemiyor',stop:'belirlenemiyor',reason:String(rec.reason||'')+' '+match.label+' verisi güncel değil veya zaman damgası yok; yeni veri gelene kadar işlem yok.'};
    return rec;
  });
}

async function getAiAnalysis(market,macro,news,ruleBased) {
  if(!process.env.GEMINI_API_KEY&&!process.env.OPENROUTER_API_KEY) return buildQuantFallback(market,'Gemini veya OpenRouter API anahtarı tanımlı değil.');
  const dataQuality=buildDataQuality(market,macro);
  const compactMarket=Object.fromEntries(Object.entries(market).filter(([k])=>!['bistStocks','usStocks','assetSignals','stocks','bistMovers','usMovers'].includes(k)).map(([k,v])=>[k,v&&v.ok?{price:v.price,change:v.change,currency:v.currency,time:v.time,source:v.source}:null]));
  const compactMacro=Object.fromEntries(Object.entries(macro).map(([k,v])=>[k,v&&v.ok?{value:v.value,date:v.date,source:v.source}:null]));
  const headlines=(news||[]).slice(0,3).map((n,index)=>({index,title:String(n.translatedTitle||n.title||'').slice(0,180),summary:String(n.translatedSummary||n.summary||'').slice(0,220),source:n.source,published:n.published}));
  const rank=(rows,limit=20)=>{
    const usable=(rows||[]).filter(x=>x&&x.ok!==false&&Number.isFinite(x.price)&&Number.isFinite(x.sma20)&&Number.isFinite(x.rsi14));
    const score=x=>(x.price>x.sma20?2:0)+(x.sma50!==null&&x.sma50!==undefined&&x.price>x.sma50?2:0)+(x.rsi14>=50&&x.rsi14<=68?1:0)+(x.change5d>0?1:0)+(x.volumeRatio>=1?1:0);
    const strong=[...usable].sort((a,b)=>score(b)-score(a)||(b.change5d||0)-(a.change5d||0)).slice(0,Math.ceil(limit*.65));
    const weak=[...usable].sort((a,b)=>score(a)-score(b)||(a.change5d||0)-(b.change5d||0)).slice(0,Math.floor(limit*.35));
    const seen=new Set();return [...strong,...weak].filter(x=>{if(seen.has(x.symbol))return false;seen.add(x.symbol);return true;}).slice(0,limit);
  };
  const bistStocks=rank(market.bistStocks,4),usStocks=rank(market.usStocks,4);
  const assetSignals=(market.assetSignals||[]).filter(x=>x&&x.ok!==false&&Number.isFinite(x.price)).slice(0,8).map(x=>({name:x.name,category:x.category,symbol:x.symbol,price:x.price,currency:x.currency,time:x.time,source:x.source,change1d:x.change1d,change5d:x.change5d,rsi14:x.rsi14,sma20:x.sma20,sma50:x.sma50,atr14:x.atr14,high20:x.high20,low20:x.low20,volumeRatio:x.volumeRatio}));
  const systemPrompt='Sen Finance Radar AI için çalışan kıdemli, çok varlıklı piyasa araştırma analistisin. Kullanıcıya genel piyasa özeti değil, açık ve gerekçeli işlem kararı üret. BIST, ABD hisseleri, döviz, altın/gümüş, petrol ve kriptoyu ayrı varlık sınıfları olarak değerlendir. SADECE verilen verileri kullan; eksik veriyi, güncelliği veya kaynağı belirsiz seviyeyi uydurma. Her fiyat ve göstergenin time/date ve source alanını kontrol et; eski veya zaman damgası olmayan veriyi güncelmiş gibi anlatma. Tarihi farklı kaynakları aynı günün verisiymiş gibi birleştirme. Veride olmayan VIX, DXY, tahvil faizi, fiyat veya yüzdeyi asla üretme. Güncellik kontrolü belirsizse işlem kararı BEKLE olsun. Veri zamanı eskiyse bunu açıkça söyle. Her varlık için eylem seçenekleri: AL, KADEMELİ AL, SAT, BEKLE, UZAK DUR. SAT mevcut uzun pozisyonu azalt/çık anlamındadır; açığa satış veya kaldıraç önerme. Dövizde AL/SAT hangi para biriminin alınıp satıldığını açık yaz (ör. USD/TRY AL = TL karşılığında USD almak). Altında ons altın ile yaklaşık gram altın TL verisini birbirinden ayır; yerel makas/prim dahil değilse belirt. Her piyasayı ayrı değerlendir. Teknikte fiyatın SMA20/SMA50 konumu, RSI14, 5g momentum, ATR14, 20g tepe/dip ve hacim teyidini kullan. Makroda enflasyon, faiz, istihdam, büyüme ve tahvil eğrisini; haberlerde yalnızca verilen başlık/özetleri dikkate al. Bir günlük hareketi tek başına AL/SAT nedeni yapma. Çok yükselmiş varlığı kovalamayı önerme; düşmüş varlığı otomatik ucuz sayma. Açıkça karar ver: koşullar yeterliyse AL veya KADEMELİ AL de; değilse BEKLE/UZAK DUR de. Her öneride 1-4 hafta veya 1-3 ay vade, güven düzeyi (0-100), giriş bölgesi, hedef bölgesi, zarar-kes/geçersizlik seviyesi ve ana gerekçe ver. Bu seviyeler veriden hesaplanamıyorsa “belirlenemiyor” yaz, rakam uydurma. En fazla 8 öneri üret; BIST/ABD/döviz-altın-emtiayı dengeli kapsa. Önce en güçlü fırsatları, sonra SAT/UZAK DUR kararlarını sırala. Kişinin portföyünü ve risk profilini bilmediğini unutma; kesin kazanç vaadi verme. Yalnızca geçerli JSON döndür: {"analysis":"Türkçe, net piyasa görünümü ve bugün ne yapılmalı özeti","recommendations":[{"asset":"varlık adı/kodu","category":"BIST|ABD|Döviz|Altın|Emtia|Kripto","action":"AL|KADEMELİ AL|SAT|BEKLE|UZAK DUR","horizon":"1-4 hafta veya 1-3 ay","confidence":0,"entry":"giriş bölgesi veya belirlenemiyor","target":"hedef veya belirlenemiyor","stop":"zarar-kes/geçersizlik veya belirlenemiyor","reason":"veriye dayalı kısa gerekçe","risk":"ana risk"}],"portfolio_note":"portföy bilinmediği için pozisyon büyüklüğü konusunda kısa uyarı"}.';
  const compactMovers=m=>({coverage:m&&m.coverage,total:m&&m.total,gainers:(m&&m.gainers||[]).slice(0,5).map(x=>({symbol:x.symbol,name:x.name,price:x.price,change1d:x.change1d})),losers:(m&&m.losers||[]).slice(0,5).map(x=>({symbol:x.symbol,name:x.name,price:x.price,change1d:x.change1d}))});
  const userPayload={asOf:new Date().toISOString(),dataQuality,market:compactMarket,macro:compactMacro,assetSignals,bistStocks,usStocks,bistMovers:compactMovers(market.bistMovers),usMovers:compactMovers(market.usMovers),headlines,ruleBasedSummary:{headline:ruleBased&&ruleBased.headline,details:(ruleBased&&ruleBased.details||[]).slice(0,3)}};
  try {
    const result=await cached('ai:multi-asset-decision-analysis',async()=>{
      let content='',usedModel='',usedSource='',lastError='AI sağlayıcısı içerik döndürmedi';
      if(process.env.GEMINI_API_KEY){
        try{
          const startedAt=Date.now();
          const requestBody={
            systemInstruction:{parts:[{text:systemPrompt}]},
            contents:[{role:'user',parts:[{text:JSON.stringify(userPayload)}]}],
            generationConfig:{maxOutputTokens:3200,thinkingConfig:{thinkingLevel:'LOW'}}
          };
          const payloadBytes=Buffer.byteLength(JSON.stringify(requestBody));
          console.log('[ai] Gemini request started: '+payloadBytes+' bytes');
          const response=await fetchJsonPost('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent',requestBody,{'x-goog-api-key':process.env.GEMINI_API_KEY},60000);
          const candidate=response.candidates&&response.candidates[0];
          if(candidate&&candidate.finishReason&&candidate.finishReason!=='STOP') throw new Error('Gemini yanıtı tamamlanmadı: '+candidate.finishReason);
          content=(candidate&&candidate.content&&candidate.content.parts||[]).map(x=>x.text||'').join('').trim();
          console.log('[ai] Gemini response received in '+(Date.now()-startedAt)+'ms; finishReason='+(candidate&&candidate.finishReason||'unknown'));
          if(content){usedModel='gemini-3.8-flash';usedSource='Google Gemini API · ücretsiz katman';}
          else lastError='Gemini boş yanıt döndürdü';
        }catch(err){lastError='Gemini: '+String(err&&err.message||err).slice(0,150);console.warn('[ai] Gemini request failed:',String(err&&err.message||err).slice(0,220));}
      }
      if(!content&&process.env.OPENROUTER_API_KEY){
        const models=['openrouter/free','nvidia/nemotron-3-ultra-550b-a55b:free','baidu/ernie-5.5-flash-preview:free'];
        for(const model of models){
          try{
            const response=await fetchJsonPost('https://openrouter.ai/api/v1/chat/completions',{
              model,temperature:0.15,max_tokens:6000,provider:{sort:'throughput',allow_fallbacks:true},
              messages:[{role:'system',content:systemPrompt},{role:'user',content:JSON.stringify(userPayload)}]
            },{'Authorization':'Bearer '+process.env.OPENROUTER_API_KEY,'HTTP-Referer':'https://finance-radar-ai.onrender.com','X-Title':'Finance Radar AI'});
            const raw=response&&response.choices&&response.choices[0]&&response.choices[0].message&&response.choices[0].message.content;
            content=(Array.isArray(raw)?raw.map(x=>x&&x.text||'').join(''):raw||'').trim();
            if(content){usedModel=response.model||model;usedSource='OpenRouter · ücretsiz model rotası';break;}
            lastError='OpenRouter boş yanıt ('+model+')';
          }catch(err){lastError='OpenRouter: '+String(err&&err.message||err).slice(0,150);}
        }
      }
      if(!content)throw new Error(lastError);
      let parsed;
      try{parsed=JSON.parse(content);}
      catch(e){const raw=String(content),first=raw.indexOf('{'),last=raw.lastIndexOf('}');if(first>=0&&last>first)parsed=JSON.parse(raw.slice(first,last+1));else throw new Error('AI yanıtı JSON biçiminde değil');}
      if(!parsed.analysis)throw new Error('AI yanıtında analiz alanı boş');
      return {analysis:String(parsed.analysis),recommendations:guardRecommendations(Array.isArray(parsed.recommendations)?parsed.recommendations.slice(0,8):[],market),portfolioNote:String(parsed.portfolio_note||''),model:usedModel,source:usedSource};
    },900000);
    const recommendationText=(result.recommendations||[]).map((r,i)=>[
      (i+1)+'. '+String(r.action||'BEKLE').toUpperCase()+' · '+String(r.asset||'Varlık belirtilmedi')+' ('+String(r.category||'Piyasa')+')',
      'Vade: '+String(r.horizon||'Belirtilmedi')+' · Güven: '+(Number.isFinite(Number(r.confidence))?Math.max(0,Math.min(100,Number(r.confidence)))+'/100':'Belirtilmedi'),
      'Giriş: '+String(r.entry||'Belirlenemiyor')+' · Hedef: '+String(r.target||'Belirlenemiyor')+' · Zarar-kes/geçersizlik: '+String(r.stop||'Belirlenemiyor'),
      'Gerekçe: '+String(r.reason||'Belirtilmedi')+' · Risk: '+String(r.risk||'Belirtilmedi')
    ].join('\n')).join('\n\n');
    const qualityLine='VERİ KALİTESİ\nKontrol zamanı: '+dataQuality.checkedAt+' · Güncellik kontrolü yapılan piyasa göstergesi: '+dataQuality.market.length+' · Hisse verisi: '+dataQuality.stockCoverage.available+'/'+dataQuality.stockCoverage.total+' · Eski/zaman damgası eksik piyasa verisi: '+dataQuality.staleCount+(dataQuality.staleLabels.length?' ('+dataQuality.staleLabels.join(', ')+')':'')+'. Makro serilerde eski gözlem: '+dataQuality.staleMacro.length+(dataQuality.staleMacro.length?' ('+dataQuality.staleMacro.join(', ')+')':'')+'.';
    const text=[result.analysis,recommendationText?'İŞLEM KARARLARI\n'+recommendationText:'',result.portfolioNote?'PORTFÖY NOTU\n'+result.portfolioNote:'',qualityLine].filter(Boolean).join('\n\n');
    return {status:'ok',headline:'Üretken AI · çoklu varlık al/sat değerlendirmesi',text,source:result.source,model:result.model,updatedAt:new Date().toISOString()};
  }catch(e){
    console.warn('[ai] multi-asset analysis failed:',e&&e.message?String(e.message).slice(0,180):'unknown');
    return buildQuantFallback(market,'Üretken AI şu an yanıt veremedi: '+(e&&e.message?String(e.message).slice(0,140):'AI isteği başarısız'));
  }
}

let dailyAiRunDate = '';
let dailyAiRunning = false;
function istanbulDateParts(date=new Date()) {
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Istanbul',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(date);
  return Object.fromEntries(parts.map(p=>[p.type,p.value]));
}
async function maybeRunDailyAi(market,macro,news,analysis) {
  const now=istanbulDateParts();
  const today=now.year+'-'+now.month+'-'+now.day;
  if(Number(now.hour)<12 || dailyAiRunDate===today || dailyAiRunning) return;
  dailyAiRunDate=today;
  dailyAiRunning=true;
  latestAiAnalysis={status:'pending',headline:'Günün AI analizi hazırlanıyor',text:'AI değerlendirmesi Türkiye saatiyle 12.00 sonrasında günde bir kez hazırlanır.'};
  if(dashboardData){dashboardData={...dashboardData,aiAnalysis:latestAiAnalysis};cache.set('dashboard',{value:dashboardData,at:dashboardAt});}
  console.log('[ai] daily analysis started for '+today+' (Europe/Istanbul)');
  try {
    const ai=await getAiAnalysis(market,macro,news,analysis);
    latestAiAnalysis={...ai,analysisDate:today,scheduledTime:'12:00 Europe/Istanbul'};
    if(dashboardData){dashboardData={...dashboardData,aiAnalysis:latestAiAnalysis};cache.set('dashboard',{value:dashboardData,at:dashboardAt});}
    console.log('[ai] daily analysis finished for '+today+'; status='+(ai.status||'unknown'));
  } catch(err) {
    latestAiAnalysis=buildQuantFallback(market,'Günlük AI denemesi başarısız: '+String(err&&err.message||err).slice(0,120));
    latestAiAnalysis.analysisDate=today;
    if(dashboardData){dashboardData={...dashboardData,aiAnalysis:latestAiAnalysis};cache.set('dashboard',{value:dashboardData,at:dashboardAt});}
    console.warn('[ai] daily analysis failed for '+today+': '+String(err&&err.message||err).slice(0,160));
  } finally { dailyAiRunning=false; }
}
function scheduleDailyAiCheck() {
  const now=new Date();
  const parts=istanbulDateParts(now);
  const next=new Date(now.getTime());
  const alreadyNoon=Number(parts.hour)>=12;
  const addDays=alreadyNoon?1:0;
  const targetDate=new Date(Date.UTC(Number(parts.year),Number(parts.month)-1,Number(parts.day)+addDays,9,0,0));
  const delay=Math.max(1000,targetDate.getTime()-now.getTime());
  setTimeout(()=>{
    if(dashboardData&&dashboardData.market&&dashboardData.macro) {
      maybeRunDailyAi(dashboardData.market,dashboardData.macro,dashboardData.news||[],dashboardData.analysis||{});
    }
    scheduleDailyAiCheck();
  },Math.min(delay,2147480000)).unref?.();
}

async function allData() {
  const symbols={
    bist100:'XU100.IS', gold:'GC=F', silver:'SI=F', copper:'HG=F', brent:'BZ=F', wti:'CL=F', natgas:'NG=F',
    sp500:'^GSPC', nasdaq:'^IXIC', dow:'^DJI', russell:'^RUT', dax:'^GDAXI', ftse:'^FTSE', nikkei:'^N225', shanghai:'000001.SS',
    vix:'^VIX', eurusd:'EURUSD=X', gbpusd:'GBPUSD=X', usdjpy:'JPY=X', dxy:'DX-Y.NYB', btc:'BTC-USD', eth:'ETH-USD'
  };
  const keys=Object.keys(symbols);
  const bistSymbols=[
    ['AEFES','Anadolu Efes'],['AGHOL','Anadolu Grubu Holding'],['AHGAZ','Ahlatcı Doğalgaz'],['AKBNK','Akbank'],['AKCNS','Akçansa'],['AKFYE','Akfen Yenilenebilir Enerji'],['AKSA','Aksa Akrilik'],['AKSEN','Aksa Enerji'],['ALARK','Alarko Holding'],['ALBRK','Albaraka Türk'],['ALTNY','Altınay Savunma'],['ANHYT','Anadolu Hayat Emeklilik'],['ANSGR','Anadolu Sigorta'],['ARCLK','Arçelik'],['ASELS','Aselsan'],['ASTOR','Astor Enerji'],['AYGAZ','Aygaz'],['BERA','Bera Holding'],['BIMAS','BİM Mağazalar'],['BINHO','1000 Yatırımlar Holding'],['BRSAN','Borusan Boru'],['BRYAT','Borusan Yatırım'],['BTCIM','Batıçim'],['CANTE','Çan2 Termik'],['CCOLA','Coca-Cola İçecek'],['CIMSA','Çimsa'],['CVKMD','CVK Maden'],['CWENE','CW Enerji'],['DOAS','Doğuş Otomotiv'],['DOHOL','Doğan Holding'],['ECILC','Eczacıbaşı İlaç'],['ECZYT','Eczacıbaşı Yatırım'],['EGEEN','Ege Endüstri'],['EGGUB','Ege Gübre'],['EKGYO','Emlak Konut GYO'],['ENERY','Enerya Enerji'],['ENJSA','Enerjisa Enerji'],['ENKAI','Enka İnşaat'],['ENTRA','IC Enterra Yenilenebilir Enerji'],['EREGL','Ereğli Demir Çelik'],['EUREN','Europen Endüstri'],['FENER','Fenerbahçe'],['FROTO','Ford Otosan'],['GARAN','Garanti BBVA'],['GLRMK','Gülermak'],['GLYHO','Global Yatırım Holding'],['GRSEL','Gür-Sel Turizm'],['GUBRF','Gübre Fabrikaları'],['GWIND','Galata Wind'],['HALKB','Halkbank'],['HEKTS','Hektaş'],['ISCTR','İş Bankası C'],['ISDMR','İskenderun Demir Çelik'],['ISMEN','İş Yatırım'],['KARSN','Karsan'],['KATMR','Katmerciler'],['KCAER','Kocaer Çelik'],['KCHOL','Koç Holding'],['KORDS','Kordsa'],['KRDMD','Kardemir D'],['LMKDC','Limak Doğu Anadolu Çimento'],['MAVI','Mavi Giyim'],['MGROS','Migros'],['MPARK','MLP Sağlık'],['OBAMS','Oba Makarnacılık'],['ODAS','Odaş Elektrik'],['OTKAR','Otokar'],['OYAKC','Oyak Çimento'],['PAHOL','Pasifik Holding'],['PETKM','Petkim'],['PGSUS','Pegasus'],['RGYAS','Rönesans Gayrimenkul'],['RYSAS','Reysaş Lojistik'],['SAHOL','Sabancı Holding'],['SASA','Sasa Polyester'],['SISE','Şişecam'],['SNGYO','Sinpaş GYO'],['SOKM','Şok Marketler'],['TABGD','Tab Gıda'],['TAVHL','TAV Havalimanları'],['TCELL','Turkcell'],['TCKRC','Kıraç Galvaniz'],['THYAO','Türk Hava Yolları'],['TKFEN','Tekfen Holding'],['TOASO','Tofaş'],['TRALT','Türk Altın İşletmeleri'],['TRENJ','Tera Yatırım Enerji'],['TRGYO','Torunlar GYO'],['TRMET','Tera Yatırım Menkul Değerler'],['TSKB','TSKB'],['TTKOM','Türk Telekom'],['TTRAK','Türk Traktör'],['TUKAS','Tukaş'],['TUPRS','Tüpraş'],['TURSG','Türkiye Sigorta'],['ULKER','Ülker Bisküvi'],['VAKBN','VakıfBank'],['VESTL','Vestel'],['YKBNK','Yapı Kredi'],['ZOREN','Zorlu Enerji']
  ].map(([symbol,name])=>({symbol:symbol+'.IS',name}));
  const usSymbols=[
    ['AAPL','Apple'],['ABBV','AbbVie'],['ABT','Abbott'],['ACN','Accenture'],['ADBE','Adobe'],['AIG','American International Group'],['AMD','AMD'],['AMGN','Amgen'],['AMT','American Tower'],['AMZN','Amazon'],['AVGO','Broadcom'],['AXP','American Express'],['BA','Boeing'],['BAC','Bank of America'],['BK','BNY Mellon'],['BKNG','Booking Holdings'],['BLK','BlackRock'],['BMY','Bristol Myers Squibb'],['BRK-B','Berkshire Hathaway'],['C','Citigroup'],['CAT','Caterpillar'],['CHTR','Charter Communications'],['CL','Colgate-Palmolive'],['CMCSA','Comcast'],['COF','Capital One'],['COP','ConocoPhillips'],['COST','Costco'],['CRM','Salesforce'],['CSCO','Cisco'],['CVS','CVS Health'],['CVX','Chevron'],['DHR','Danaher'],['DIS','Disney'],['DOW','Dow'],['DUK','Duke Energy'],['EMR','Emerson Electric'],['EXC','Exelon'],['F','Ford'],['FDX','FedEx'],['GD','General Dynamics'],['GE','GE Aerospace'],['GEV','GE Vernova'],['GILD','Gilead Sciences'],['GM','General Motors'],['GOOGL','Alphabet'],['GOOG','Alphabet Class C'],['HONA','Honeywell Aerospace'],['GS','Goldman Sachs'],['HD','Home Depot'],['IBM','IBM'],['INTC','Intel'],['JNJ','Johnson & Johnson'],['JPM','JPMorgan Chase'],['KHC','Kraft Heinz'],['KO','Coca-Cola'],['LIN','Linde'],['LLY','Eli Lilly'],['LMT','Lockheed Martin'],['LOW','Lowe’s'],['MA','Mastercard'],['MCD','McDonald’s'],['MDLZ','Mondelez'],['MDT','Medtronic'],['META','Meta Platforms'],['MMM','3M'],['MO','Altria'],['MRK','Merck'],['MS','Morgan Stanley'],['MSFT','Microsoft'],['NEE','NextEra Energy'],['NFLX','Netflix'],['NKE','Nike'],['NVDA','Nvidia'],['ORCL','Oracle'],['PEP','PepsiCo'],['PFE','Pfizer'],['PG','Procter & Gamble'],['PM','Philip Morris'],['QCOM','Qualcomm'],['RTX','RTX'],['SBUX','Starbucks'],['SCHW','Charles Schwab'],['SO','Southern Company'],['SPG','Simon Property Group'],['T','AT&T'],['TGT','Target'],['TMO','Thermo Fisher'],['TMUS','T-Mobile'],['TSLA','Tesla'],['TXN','Texas Instruments'],['UNH','UnitedHealth'],['UNP','Union Pacific'],['UPS','UPS'],['USB','U.S. Bancorp'],['V','Visa'],['VZ','Verizon'],['WBA','Walgreens'],['WFC','Wells Fargo'],['WMT','Walmart'],['XOM','Exxon Mobil']
  ].map(([symbol,name])=>({symbol,name}));
  const assetDefs=[
    {key:'usdtry',symbol:'USDTRY=X',name:'ABD doları / Türk lirası',category:'Döviz'},
    {key:'eurtry',symbol:'EURTRY=X',name:'Euro / Türk lirası',category:'Döviz'},
    {key:'gold',symbol:'GC=F',name:'COMEX ons altın vadeli',category:'Altın'},
    {key:'silver',symbol:'SI=F',name:'Ons gümüş',category:'Altın'},
    {key:'eurusd',symbol:'EURUSD=X',name:'EUR/USD',category:'Döviz'},
    {key:'dxy',symbol:'DX-Y.NYB',name:'Dolar endeksi (DXY)',category:'Döviz'},
    {key:'brent',symbol:'BZ=F',name:'Brent petrol',category:'Emtia'},
    {key:'btc',symbol:'BTC-USD',name:'Bitcoin',category:'Kripto'}
  ];
  const [vals,bistResults,usResults,assetResults]=await Promise.all([
    mapLimit(keys,12,k=>safeYahoo(symbols[k])),
    mapLimit(bistSymbols,10,async x=>({...await safeYahooStock(x.symbol),name:x.name})),
    mapLimit(usSymbols,10,async x=>({...await safeYahooStock(x.symbol),name:x.name})),
    mapLimit(assetDefs,8,async x=>({...await safeYahooStock(x.symbol),name:x.name,category:x.category,key:x.key}))
  ]);
  const market={}; keys.forEach((k,i)=>market[k]=vals[i]);
  const rankMovers=rows=>rows.filter(x=>x&&x.ok&&Number.isFinite(x.change1d)).sort((a,b)=>b.change1d-a.change1d);
  market.bistStocks=bistResults.filter(x=>x&&x.ok); market.usStocks=usResults.filter(x=>x&&x.ok); market.stocks=market.bistStocks;
  market.bistMovers={gainers:rankMovers(bistResults).slice(0,10),losers:rankMovers(bistResults).slice(-10).reverse(),coverage:market.bistStocks.length,total:bistSymbols.length};
  market.usMovers={gainers:rankMovers(usResults).slice(0,10),losers:rankMovers(usResults).slice(-10).reverse(),coverage:market.usStocks.length,total:usSymbols.length};
  const [fxResults,newsResults,macroResults]=await Promise.all([
    Promise.allSettled([bestFx('USD','TRY','USDTRY'),bestFx('EUR','TRY','EURTRY')]),
    Promise.allSettled([
      cached('rss:bloomberght',()=>rss('https://www.bloomberght.com/rss/tum-haberler.xml','Bloomberg HT · Türkçe'),300000),
      cached('rss:trt-ekonomi',()=>rss('https://www.trthaber.com/ekonomi_articles.rss','TRT Haber Ekonomi · Türkçe'),300000),
      cached('rss:bbc-turkce',()=>rss('https://feeds.bbci.co.uk/turkce/rss.xml','BBC Türkçe'),300000),

    ]),
    Promise.allSettled([
      safeUsCpi(),safeFred('FEDFUNDS'),safeFred('UNRATE'),safeFred('DGS10'),
      safeEcb('FM','D.U2.EUR.4F.KR.DFR.LEV','Euro Bölgesi mevduat faizi'),safeEcb('HICP','M.U2.N.000000.4D0.ANR','Euro Bölgesi yıllık enflasyonu'),
      safeTurkeyCpi(),safeFred('A191RL1Q225SBEA'),safeFred('PAYEMS'),safeFred('ICSA'),safeFred('T10Y2Y'),safeFred('PCEPI'),safeFred('INDPRO'),safeFred('RSAFS'),safeFred('UMCSENT'),
      safeWorldBank('NY.GDP.MKTP.KD.ZG','GSYH büyümesi'),safeWorldBank('SL.UEM.TOTL.ZS','işsizlik oranı'),safeWorldBank('BN.CAB.XOKA.GD.ZS','cari denge / GSYH')
    ])
  ]);
  const usdtry=fxResults[0],eurtry=fxResults[1];
  const rawNews=newsResults.flatMap(r=>r.status==='fulfilled'?r.value:[]).sort((a,b)=>new Date(b.published)-new Date(a.published)).filter((x,i,a)=>a.findIndex(y=>y.link===x.link)===i).slice(0,12);
  const news=rawNews;
  market.usdtry=usdtry.status==='fulfilled'?usdtry.value:{ok:false};
  market.eurtry=eurtry.status==='fulfilled'?eurtry.value:{ok:false};
  market.assetSignals=assetResults.filter(x=>x&&x.ok).map(x=>{
    const live=market[x.key];
    return {...x,price:live&&live.ok?live.price:x.price,change1d:live&&live.ok&&Number.isFinite(live.change)?live.change:x.change1d,currency:live&&live.ok?live.currency:x.currency,time:live&&live.ok?live.time:x.time,source:live&&live.ok?('Anlık fiyat: '+live.source+'; teknik göstergeler: Yahoo Finance OHLCV'):x.source};
  });
  const goldSignal=market.assetSignals.find(x=>x.key==='gold'),fxSignal=market.assetSignals.find(x=>x.key==='usdtry');
  if(goldSignal&&fxSignal&&Number.isFinite(goldSignal.price)&&Number.isFinite(fxSignal.price)){
    market.assetSignals.push({ok:true,key:'gramgold',symbol:'XAU/TRY',name:'Gram altın (yaklaşık TL)',category:'Altın',price:goldSignal.price*fxSignal.price/31.1034768,currency:'TRY',change1d:Number.isFinite(goldSignal.change1d)&&Number.isFinite(fxSignal.change1d)?((1+goldSignal.change1d/100)*(1+fxSignal.change1d/100)-1)*100:null,change5d:Number.isFinite(goldSignal.change5d)&&Number.isFinite(fxSignal.change5d)?((1+goldSignal.change5d/100)*(1+fxSignal.change5d/100)-1)*100:null,rsi14:goldSignal.rsi14,sma20:goldSignal.sma20,sma50:goldSignal.sma50,atr14:goldSignal.atr14,high20:goldSignal.high20,low20:goldSignal.low20,volumeRatio:goldSignal.volumeRatio,source:'Ons altın × USD/TRY / 31,1034768; yerel makas/prim hariç'});
  }
  const mr=macroResults;
  const macro={cpi:mr[0].status==='fulfilled'?mr[0].value:{ok:false},fedFunds:mr[1].status==='fulfilled'?mr[1].value:{ok:false},unemployment:mr[2].status==='fulfilled'?mr[2].value:{ok:false},treasury10y:mr[3].status==='fulfilled'?mr[3].value:{ok:false},euroRate:mr[4].status==='fulfilled'?mr[4].value:{ok:false},euroInflation:mr[5].status==='fulfilled'?mr[5].value:{ok:false},turkeyInflation:mr[6].status==='fulfilled'?mr[6].value:{ok:false},usGdp:mr[7].status==='fulfilled'?mr[7].value:{ok:false},usPayroll:mr[8].status==='fulfilled'?mr[8].value:{ok:false},usClaims:mr[9].status==='fulfilled'?mr[9].value:{ok:false},usCurve:mr[10].status==='fulfilled'?mr[10].value:{ok:false},usPce:mr[11].status==='fulfilled'?mr[11].value:{ok:false},usIndustrialProduction:mr[12].status==='fulfilled'?mr[12].value:{ok:false},usRetailSales:mr[13].status==='fulfilled'?mr[13].value:{ok:false},usSentiment:mr[14].status==='fulfilled'?mr[14].value:{ok:false},turkeyGdp:mr[15].status==='fulfilled'?mr[15].value:{ok:false},turkeyUnemployment:mr[16].status==='fulfilled'?mr[16].value:{ok:false},turkeyCurrentAccount:mr[17].status==='fulfilled'?mr[17].value:{ok:false}};
  const analysis=buildMarketAssessment(market,macro);
  const pendingNews=news.map(n=>({...n,translatedTitle:n.title,translatedSummary:n.summary||'',translationStatus:'pending'}));
  mapLimit(news,3,translateNewsItem).then(async translatedNews=>{
    if(dashboardData){dashboardData={...dashboardData,news:translatedNews};cache.set('dashboard',{value:dashboardData,at:dashboardAt});}
    await maybeRunDailyAi(market,macro,translatedNews,analysis);
  }).catch(err=>console.warn('[news/ai] background task failed:',String(err&&err.message||err).slice(0,140)));
  return {updatedAt:new Date().toISOString(),market,news:pendingNews,macro,analysis,aiAnalysis:latestAiAnalysis,newsStatus:pendingNews.length?'ok':'unavailable'};
}
let calendarCache={at:0,value:null};
async function translateCalendarName(name) {
  const original=String(name||'').trim();
  if(!original) return {translatedName:original,translationStatus:'unavailable'};
  const normalized=original.toLowerCase().replace(/[’']/g,"'").replace(/\\s+/g,' ').trim();
  const known=[
    [/consumer price index|\\bcpi\\b.*(yoy|mom|annual|monthly)|inflation rate/i,'Tüketici Fiyat Endeksi / enflasyon'],
    [/producer price index|\\bppi\\b/i,'Üretici Fiyat Endeksi'],
    [/non.?farm payroll|nonfarm employment/i,'Tarım dışı istihdam'],
    [/unemployment rate/i,'İşsizlik oranı'],
    [/initial jobless claims|jobless claims/i,'İşsizlik maaşı başvuruları'],
    [/federal funds rate|fed interest rate decision|interest rate decision/i,'Fed faiz kararı'],
    [/gross domestic product|\\bgdp\\b/i,'Gayrisafi yurt içi hasıla (GSYH)'],
    [/retail sales/i,'Perakende satışlar'],
    [/industrial production/i,'Sanayi üretimi'],
    [/pce price index|personal consumption expenditures/i,'Kişisel tüketim harcamaları fiyat endeksi (PCE)'],
    [/consumer confidence/i,'Tüketici güveni'],
    [/manufacturing pmi/i,'İmalat sektörü PMI'],
    [/services pmi/i,'Hizmet sektörü PMI'],
    [/purchasing managers.? index|\\bpmi\\b/i,'Satın alma yöneticileri endeksi (PMI)'],
    [/trade balance/i,'Dış ticaret dengesi'],
    [/current account/i,'Cari işlemler dengesi'],
    [/housing starts/i,'Konut başlangıçları'],
    [/building permits/i,'İnşaat izinleri'],
    [/durable goods orders/i,'Dayanıklı mal siparişleri'],
    [/crude oil inventories/i,'Ham petrol stokları'],
    [/central bank.*decision|monetary policy decision/i,'Merkez bankası para politikası kararı']
  ];
  for(const [pattern,label] of known) if(pattern.test(normalized)) {
    const suffix=original.match(/(yoy|mom|qoq|y\/y|m\/m|q\/q|annual|monthly|quarterly)/i);
    return {translatedName:label+(suffix?' · '+suffix[0].toUpperCase():''),translationStatus:'translated'};
  }
  const usable=value=>{
    const candidate=String(value||'').trim();
    if(!candidate || candidate.toLowerCase()===original.toLowerCase()) return '';
    return candidate;
  };
  try {
    const googleUrl='https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=tr&dt=t&q='+encodeURIComponent(original.slice(0,450));
    const result=await fetchJson(googleUrl);
    const chunks=Array.isArray(result)&&Array.isArray(result[0])?result[0]:[];
    const translated=usable(chunks.map(x=>Array.isArray(x)?String(x[0]||''):'').join(''));
    if(translated) return {translatedName:translated,translationStatus:'translated'};
  } catch(e) {}
  try {
    const memoryUrl='https://api.mymemory.translated.net/get?q='+encodeURIComponent(original.slice(0,450))+'&langpair=en|tr';
    const memory=await fetchJson(memoryUrl);
    const translated=usable(memory&&memory.responseStatus===200&&memory.responseData&&memory.responseData.translatedText);
    if(translated && !/MYMEMORY WARNING|PLEASE SELECT|QUERY LENGTH LIMIT/i.test(translated)) {
      return {translatedName:decode(translated),translationStatus:'translated'};
    }
  } catch(e) {}
  return {translatedName:original,translationStatus:'original'};
}
async function getEconomicCalendar() {
  if(calendarCache.value&&Date.now()-calendarCache.at<900000) return calendarCache.value;
  const rows=await fetchJson('https://biquote.io/api/calendar/upcoming?limit=150&countries=TR&importance=medium');
  if(!Array.isArray(rows)) throw new Error('Takvim kaynağı beklenmeyen yanıt verdi');
  const isUsEvent=x=>{
    const text=String([x.name,x.country,x.countryName,x.currency,x.description].filter(Boolean).join(' ')).toLocaleLowerCase('tr-TR');
    const foreignCentralBank=/fed|federal reserve|fomc|powell|abd merkez bank|amerika merkez bank|abd faiz|abd enflasyon|abd istihdam|us federal|united states|\busa\b|\bu\\.s\\.\b/i.test(text);
    const usMacro=/non.?farm|payroll|jobless claims|unemployment claims|ism manufacturing|ism services|us cpi|pce price|treasury yield|beige book|adp employment|jolts|durable goods|retail sales.*us/i.test(text);
    return foreignCentralBank||usMacro||String(x.countryCode||'').toUpperCase()!=='TR';
  };
  const valid=rows.filter(x=>x&&x.name&&x.time&&!isUsEvent(x))
    .sort((a,b)=>new Date(a.time)-new Date(b.time));
  const now=Date.now();
  const officialDates=[
    ['2026-12-10','TCMB Para Politikası Kurulu faiz kararı','high','TCMB'],
    ['2026-12-17','TCMB Para Politikası Kurulu toplantı özeti','medium','TCMB'],
    ['2027-01-21','TCMB Para Politikası Kurulu faiz kararı','high','TCMB'],
    ['2027-01-28','TCMB Para Politikası Kurulu toplantı özeti','medium','TCMB'],
    ['2027-02-11','TCMB Enflasyon Raporu','high','TCMB'],
    ['2027-03-18','TCMB Para Politikası Kurulu faiz kararı','high','TCMB'],
    ['2027-03-25','TCMB Para Politikası Kurulu toplantı özeti','medium','TCMB'],
    ['2027-04-22','TCMB Para Politikası Kurulu faiz kararı','high','TCMB'],
    ['2027-04-29','TCMB Para Politikası Kurulu toplantı özeti','medium','TCMB'],
    ['2027-05-13','TCMB Enflasyon Raporu','high','TCMB'],
    ['2027-05-28','TCMB Finansal İstikrar Raporu','medium','TCMB'],
    ['2027-06-10','TCMB Para Politikası Kurulu faiz kararı','high','TCMB'],
    ['2027-06-17','TCMB Para Politikası Kurulu toplantı özeti','medium','TCMB']
  ].map(([date,name,importance,sourceName])=>({countryCode:'TR',name,time:date+'T11:00:00+03:00',timeMode:'date',importance,sourceName,sourceUrl:'https://www.tcmb.gov.tr/wps/wcm/connect/TR/TCMB+TR/Main+Menu/Duyurular/Takvim'}))
    .filter(x=>new Date(x.time).getTime()>=now);
  const turkeyRaw=[...officialDates,...valid].sort((a,b)=>new Date(a.time)-new Date(b.time));
  const seen=new Set();
  const turkey=turkeyRaw.filter(x=>{
    const key=new Date(x.time).toISOString().slice(0,10)+'|'+String(x.name).toLowerCase();
    if(seen.has(key))return false;seen.add(key);return true;
  }).slice(0,14);
  const usRows=await fetchJson('https://biquote.io/api/calendar/upcoming?limit=100&countries=US&importance=medium');
  const us=Array.isArray(usRows)?usRows.filter(x=>x&&String(x.countryCode).toUpperCase()==='US'&&x.name&&x.time).sort((a,b)=>new Date(a.time)-new Date(b.time)).slice(0,14):[];
  const translateEvents=events=>mapLimit(events,4,async ev=>({...ev,...(ev.sourceName?{translatedName:ev.name,translationStatus:'official-turkish'}:await translateCalendarName(ev.name))}));
  const [turkeyTranslated,translatedUs]=await Promise.all([translateEvents(turkey),translateEvents(us)]);
  const looksTurkish=name=>/[çğıöşüİ]/i.test(String(name||''))||/(faiz|enflasyon|işsizlik|istihdam|tüketici|üretici|sanayi|perakende|büyüme|cari açık|dış ticaret|para politikası|toplantı|kurulu|rezerv|bütçe|güven endeksi)/i.test(String(name||''));
  // Türkiye panelinde İngilizce kalan satırları göstermiyoruz; çeviri başarısızsa satır düşer.
  const translatedTurkey=turkeyTranslated.filter(ev=>ev.sourceName||ev.translationStatus==='translated'||looksTurkish(ev.name));
  const value={updatedAt:new Date().toISOString(),source:'Türkiye: Türkçe doğrulanmış etkinlikler + TCMB resmî takvimi; ABD: biquote US',turkey:translatedTurkey,us:translatedUs};
  calendarCache={at:Date.now(),value};return value;
}
const server=http.createServer(async(req,res)=>{
  const headers={'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Access-Control-Allow-Origin':'*'};
  if(req.url==='/health'){res.writeHead(200,{'Content-Type':'text/plain'});return res.end('ok');}
  if(req.url==='/api/calendar'){
    try{const data=await getEconomicCalendar();res.writeHead(200,headers);return res.end(JSON.stringify(data));}
    catch(e){console.warn('[calendar] fetch failed:',String(e&&e.message||e).slice(0,140));res.writeHead(502,headers);return res.end(JSON.stringify({error:'Ekonomik takvim şu anda alınamıyor'}));}
  }
  if(req.url==='/api/market'||req.url==='/api/dashboard'){
    if(dashboardData){
      res.writeHead(200,headers);res.end(JSON.stringify(dashboardData));
      if(Date.now()-dashboardAt>TTL) refreshDashboard();
      return;
    }
    try{
      const pending=new Promise(resolve=>dashboardWaiters.push(resolve));
      refreshDashboard();
      const data=await Promise.race([pending,new Promise(resolve=>setTimeout(()=>resolve(null),55000))]);
      if(data){res.writeHead(200,headers);return res.end(JSON.stringify(data));}
      res.writeHead(503,headers);return res.end(JSON.stringify({error:'İlk veri hazırlığı sürüyor; kısa süre sonra tekrar deneyin'}));
    }catch(e){res.writeHead(502,headers);return res.end(JSON.stringify({error:'Veri servisi geçici olarak yanıt vermedi'}));}
  }
  const pathname=req.url.split('?')[0], file=pathname==='/'?'index.html':path.basename(pathname);
  const filePath=path.join(__dirname,'public',file);
  fs.readFile(filePath,(err,body)=>{if(err){res.writeHead(404);return res.end('Not found');}res.writeHead(200,{'Content-Type':file.endsWith('.html')?'text/html; charset=utf-8':'application/octet-stream'});res.end(body);});
});
server.listen(PORT,'0.0.0.0',()=>{console.log('Finance Radar listening on '+PORT);scheduleDailyAiCheck();refreshDashboard();});async function safeUsCpi() {
  return cached('macro:us-cpi',async()=>{
    try {
      const year=new Date().getUTCFullYear();
      const data=await fetchJsonPost('https://api.bls.gov/publicAPI/v2/timeseries/data/',{
        seriesid:['CUUR0000SA0'],startyear:String(year-2),endyear:String(year)
      },{},15000);
      if(data.status!=='REQUEST_SUCCEEDED') throw new Error('BLS API: '+String(data.message&&data.message[0]||data.status));
      const rows=data&&data.Results&&data.Results.series&&data.Results.series[0]&&data.Results.series[0].data||[];
      const usable=rows.filter(x=>/^M(0[1-9]|1[0-2])$/.test(String(x.period||''))&&Number.isFinite(Number(x.value)))
        .sort((a,b)=>Number(b.year)-Number(a.year)||Number(String(b.period).slice(1))-Number(String(a.period).slice(1)));
      const latest=usable[0];
      if(!latest) throw new Error('BLS son aylık TÜFE gözlemi bulunamadı');
      const prior=usable.find(x=>String(x.year)===String(Number(latest.year)-1)&&x.period===latest.period);
      if(!prior||!Number(prior.value)) throw new Error('BLS aynı ayın geçen yıl gözlemi bulunamadı; gözlem sayısı '+usable.length);
      return {ok:true,value:(Number(latest.value)/Number(prior.value)-1)*100,date:String(latest.year)+'-'+String(latest.period).slice(1),frequency:'monthly',source:'U.S. Bureau of Labor Statistics · CPI-U, yıllık değişim',retrievedAt:new Date().toISOString()};
    } catch(blsError) {
      console.warn('[macro] BLS CPI failed; trying FRED:',String(blsError&&blsError.message||blsError).slice(0,180));
      try { return {ok:true,...await fred('CPIAUCSL'),retrievedAt:new Date().toISOString()}; }
      catch(fredError) {
        console.warn('[macro] FRED CPI fallback failed:',String(fredError&&fredError.message||fredError).slice(0,160));
        return {ok:false,error:'ABD TÜFE verisi BLS ve FRED kaynaklarından alınamadı'};
      }
    }
  },3600000);
}
async function mapLimit(items, limit, fn) {
  const out=new Array(items.length); let next=0;
  await Promise.all(Array.from({length:Math.min(limit,items.length)},async()=>{while(true){const i=next++;if(i>=items.length)break;out[i]=await fn(items[i],i);}}));
  return out;
}
function buildMarketAssessment(market,macro) {
  const items=[];
  const add=(label,key)=>{const x=market[key];if(x&&x.ok&&Number.isFinite(x.change))items.push({label,change:x.change});};
  add('BIST 100','bist100');add('S&P 500','sp500');add('Nasdaq','nasdaq');add('Dow Jones','dow');add('DAX','dax');add('Nikkei 225','nikkei');add('Ons altın','gold');add('Gümüş','silver');add('Bakır','copper');add('Brent petrol','brent');add('WTI petrol','wti');add('Bitcoin','btc');
  if(!items.length)return {status:'insufficient',headline:'Yeterli piyasa verisi yok',details:['Değerlendirme için günlük değişim bilgisi bulunan en az bir piyasa göstergesi gerekli.'],method:'Şeffaf yön genişliği kuralları; üretken yapay zekâ değildir.'};
  const positive=items.filter(x=>x.change>0.10), negative=items.filter(x=>x.change< -0.10), neutral=items.length-positive.length-negative.length;
  const best=[...items].sort((a,b)=>b.change-a.change)[0],worst=[...items].sort((a,b)=>a.change-b.change)[0];
  const tone=positive.length>=Math.ceil(items.length*0.6)?'pozitif ağırlıklı':negative.length>=Math.ceil(items.length*0.6)?'negatif ağırlıklı':'karma / yön birliği zayıf';
  const details=[`Günlük yön: ${positive.length} gösterge yükselişte, ${negative.length} düşüşte, ${neutral} yatay (toplam ${items.length}).`,`En güçlü günlük değişim: ${best.label} (${best.change>=0?'+':''}${best.change.toFixed(2)}%).`,`En zayıf günlük değişim: ${worst.label} (${worst.change>=0?'+':''}${worst.change.toFixed(2)}%).`];
  const vix=market.vix;if(vix&&vix.ok)details.push(`VIX oynaklık endeksi: ${vix.price.toFixed(2)}; günlük değişim ${vix.change===null?'yok':(vix.change>=0?'+':'')+vix.change.toFixed(2)+'%'}.`);
  if(macro.fedFunds&&macro.fedFunds.ok)details.push(`ABD efektif federal fonlama faizi: %${macro.fedFunds.value} (${macro.fedFunds.date}).`);
  if(macro.usClaims&&macro.usClaims.ok)details.push(`ABD ilk işsizlik maaşı başvuruları: ${macro.usClaims.value.toFixed(0)} bin (${macro.usClaims.date}).`);
  if(macro.usCurve&&macro.usCurve.ok)details.push(`ABD 10 yıl-2 yıl tahvil farkı: %${macro.usCurve.value.toFixed(2)} (${macro.usCurve.date}).`);
  return {status:'ok',headline:`Gösterge dağılımı: ${tone}`,details,method:'Çoklu piyasa yönü ve makro göstergelerle oluşturulmuş kural tabanlı özet; üretken AI değildir ve yatırım tavsiyesi değildir.'};
}
async function ecbSeries(flow, key, label) {
  return cached('ecb:'+flow+':'+key, async()=>{
    const url='https://data-api.ecb.europa.eu/service/data/'+flow+'/'+key+'?format=csvdata&detail=dataonly&lastNObservations=1';
    const csv=await fetchText(url);
    const lines=csv.trim().split(/\r?\n/);
    if(lines.length<2) throw new Error('ECB serisi boş');
    const headers=lines[0].split(',');
    const row=lines[lines.length-1].split(',');
    const dateIndex=headers.indexOf('TIME_PERIOD'), valueIndex=headers.indexOf('OBS_VALUE');
    const date=row[dateIndex], value=Number(row[valueIndex]);
    if(!date || !Number.isFinite(value)) throw new Error('ECB verisi okunamadı');
    return {value,date,source:'ECB Data Portal · '+label};
  },3600000);
}
async function safeEcb(flow,key,label){try{return {ok:true,...await ecbSeries(flow,key,label)};}catch(e){return {ok:false,error:'ECB veri kaynağına ulaşılamadı'};}}
async function evdsSeries(code, formula=0) {
  if(!process.env.EVDS_API_KEY) return {ok:false,error:'TCMB EVDS API anahtarı gerekli'};
  return cached('evds:'+code+':'+formula,async()=>{
    const now=new Date(), pad=n=>String(n).padStart(2,'0');
    const end=pad(now.getDate())+'-'+pad(now.getMonth()+1)+'-'+now.getFullYear();
    const url='https://evds3.tcmb.gov.tr/igmevdsms-dis/series='+code+'&startDate=01-01-2025&endDate='+end+'&type=json&formulas='+formula;
    const response=await fetch(url,{signal:AbortSignal.timeout(12000),headers:{'User-Agent':'FinanceRadarAI/1.0','Accept':'application/json','key':process.env.EVDS_API_KEY}});
    if(!response.ok) throw new Error('EVDS HTTP '+response.status);
    const payload=await response.json(), rows=Array.isArray(payload.items)?payload.items:[];
    const field=code.replace(/\./g,'_');
    const row=[...rows].reverse().find(x=>x[field]!==null&&x[field]!==undefined&&String(x[field]).trim()!=='');
    if(!row) throw new Error('EVDS serisi boş');
    const value=Number(String(row[field]).replace(',','.'));
    if(!Number.isFinite(value)) throw new Error('EVDS sayısal değer okunamadı');
    return {ok:true,value,date:row.Tarih||row.TARIH||'',source:'TCMB EVDS · '+code};
  },3600000);
}
async function safeEvds(code,formula=0){try{return await evdsSeries(code,formula);}catch(e){return {ok:false,error:'EVDS verisi alınamadı; API anahtarı veya seri erişimini kontrol edin'};}}
async function worldBankLatest(indicator,label) {
  return cached('wb:'+indicator,async()=>{
    const data=await fetchJson('https://api.worldbank.org/v2/country/TUR/indicator/'+encodeURIComponent(indicator)+'?format=json&per_page=20');
    if(!Array.isArray(data)||!Array.isArray(data[1])) throw new Error('World Bank response unavailable');
    const row=data[1].find(x=>x&&x.value!==null&&Number.isFinite(Number(x.value)));
    if(!row) throw new Error('World Bank series empty');
    return {ok:true,value:Number(row.value),date:String(row.date),source:'World Bank · Türkiye · '+label+' (yıllık)'};
  },86400000);
}
async function safeWorldBank(indicator,label) {
  try{return await worldBankLatest(indicator,label);}
  catch(e){return {ok:false,error:'Türkiye '+label+' verisi alınamadı'};}
}
async function safeTurkeyCpi() {
  const evds=await safeEvds('TP.TUKFIY2025.GENEL',3);
  if(evds.ok) return evds;
  try {
    return await cached('tcmb:cpi-page',async()=>{
      const url='https://www.tcmb.gov.tr/wps/wcm/connect/TR/TCMB%2BTR%20/Main%2BMenu/Istatistikler/Enflasyon%2BVerileri/Tuketici%2BFiyatlari';
      const html=await fetchText(url);
      const start=html.indexOf('Fiyat Endeksi (Tüketici Fiyatları)');
      if(start<0) throw new Error('TCMB TÜFE tablosu bulunamadı');
      const tableMatch=html.slice(start).match(/<table\b[\s\S]*?<\/table>/i);
      if(!tableMatch) throw new Error('TCMB TÜFE tablosu okunamadı');
      const rows=[...tableMatch[0].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)];
      for(const row of rows.reverse()) {
        const cells=[...row[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(x=>decode(x[1]));
        if(cells.length<2 || !/^\d{2}-\d{4}$/.test(cells[0])) continue;
        const value=Number(cells[1].replace(',','.'));
        if(!Number.isFinite(value)) continue;
        const [month,year]=cells[0].split('-');
        return {ok:true,value,date:year+'-'+month,source:'TCMB · TÜFE yıllık değişim (resmî tablo)'};
      }
      throw new Error('TCMB TÜFE tablosunda geçerli gözlem yok');
    },3600000);
  } catch(e) {
    return await safeWorldBank('FP.CPI.TOTL.ZG','TÜFE yıllık enflasyonu');
  }
}
function buildQuantFallback(market,reason='AI sağlayıcısı şu an yanıt vermiyor') {
  const make=(rows,side)=>{
    const scored=(rows||[]).filter(x=>x&&x.ok!==false&&Number.isFinite(x.price)&&Number.isFinite(x.sma20)&&Number.isFinite(x.rsi14)&&Number.isFinite(x.change5d)).map(x=>{
      const bullish=[x.price>x.sma20,x.sma50!==null&&x.sma50!==undefined&&x.price>x.sma50,x.rsi14>=52&&x.rsi14<=68,x.change5d>0,x.volumeRatio>=1].filter(Boolean).length;
      const bearish=[x.price<x.sma20,x.sma50!==null&&x.sma50!==undefined&&x.price<x.sma50,x.rsi14<45,x.change5d<0,x.volumeRatio>=1].filter(Boolean).length;
      return {...x,score:side==='buy'?bullish:bearish};
    }).filter(x=>x.score>=3).sort((a,b)=>b.score-a.score).slice(0,4);
    return scored;
  };
  const format=(rows,side)=>rows.length?rows.map(x=>{
    const symbol=String(x.symbol||'').replace('.IS','');
    const action=side==='buy'?(x.score>=4?'GÜÇLÜ İZLEME ADAYI':'İZLE'):'RİSK / ZAYIFLIK';
    const range=Number.isFinite(x.atr14)?'ATR '+Number(x.atr14).toFixed(2):'ATR yok';
    return '- '+(x.name||symbol)+' ('+symbol+') · '+action+' · Son fiyat '+Number(x.price).toFixed(2)+' · Günlük '+(x.change1d>=0?'+':'')+Number(x.change1d||0).toFixed(2)+'% · RSI '+Number(x.rsi14).toFixed(1)+' · 5 günlük '+(x.change5d>=0?'+':'')+Number(x.change5d).toFixed(2)+'% · '+range;
  }).join('\n'):'- Şu an eşik üstünde yeterli teknik sinyal bulunamadı.';
  const sections=[];
  for(const [label,rows] of [['BIST',market.bistStocks],['ABD',market.usStocks]]) {
    sections.push(label+' · OLUMLU TEKNİK GÖRÜNÜM\n'+format(make(rows,'buy'),'buy'));
    sections.push(label+' · ZAYIF TEKNİK GÖRÜNÜM\n'+format(make(rows,'sell'),'sell'));
  }
  return {status:'fallback',headline:'Otomatik hisse taraması · üretken AI bağlantısı beklemede',text:sections.join('\n\n')+'\n\nNot: Bu bölüm tüm alınabilen hisselerde SMA20/50, RSI, 5 günlük momentum ve hacim koşullarını tarayan kural tabanlı yedektir; üretken AI yorumu değildir. '+reason,source:'Finance Radar · yerel teknik tarama',updatedAt:new Date().toISOString()};
}
function rankStocksForAi(rows,limit=20) {
  const usable=(rows||[]).filter(x=>x&&x.ok!==false&&Number.isFinite(x.price)&&Number.isFinite(x.sma20)&&Number.isFinite(x.rsi14));
  const score=x=>(x.price>x.sma20?2:0)+(x.sma50!==null&&x.sma50!==undefined&&x.price>x.sma50?2:0)+(x.rsi14>=50&&x.rsi14<=68?1:0)+(x.change5d>0?1:0)+(x.volumeRatio>=1?1:0);
  const strong=[...usable].sort((a,b)=>score(b)-score(a)||(b.change5d||0)-(a.change5d||0)).slice(0,Math.ceil(limit*0.65));
  const weak=[...usable].sort((a,b)=>score(a)-score(b)||(a.change5d||0)-(b.change5d||0)).slice(0,Math.floor(limit*0.35));
  const seen=new Set();return [...strong,...weak].filter(x=>{if(seen.has(x.symbol))return false;seen.add(x.symbol);return true;}).slice(0,limit);
}

function ageHours(value) {
  const t=Date.parse(value||'');
  return Number.isFinite(t)?(Date.now()-t)/3600000:Infinity;
}
function freshness(record,maxHours) {
  const age=ageHours(record&&record.time);
  return {fresh:age>=-1&&age<=maxHours,ageHours:Number.isFinite(age)?Math.max(0,Math.round(age)):null,time:record&&record.time||null,source:record&&record.source||'Kaynak belirtilmemiş'};
}
function buildDataQuality(market,macro) {
  const checks=[];
  const add=(label,record,maxHours)=>{if(record&&record.ok&&Number.isFinite(record.price)){const f=freshness(record,maxHours);checks.push({label,...f});}};
  for(const [key,label] of [['bist100','BIST 100'],['sp500','S&P 500'],['nasdaq','Nasdaq'],['vix','VIX'],['gold','COMEX ons altın vadeli'],['silver','Gümüş'],['brent','Brent'],['btc','Bitcoin'],['dxy','DXY']]) add(label,market[key],key==='btc'?36:120);
  add('USD/TRY',market.usdtry,120); add('EUR/TRY',market.eurtry,120);
  const stocks=[...(market.bistStocks||[]),...(market.usStocks||[])];
  const stockTimes=stocks.filter(x=>x&&x.ok).map(x=>({label:x.name||x.symbol,...freshness(x,120)}));
  const stale=[...checks.filter(x=>!x.fresh),...stockTimes.filter(x=>!x.fresh)];
  const macroChecks=[];
  for(const [key,label,maxHours] of [['treasury10y','ABD 10 yıllık faiz',240],['fedFunds','Fed politika faizi',1440],['cpi','ABD TÜFE',1440],['usClaims','ABD işsizlik başvuruları',480],['usGdp','ABD GSYH',12000],['turkeyGdp','Türkiye GSYH',24000],['turkeyUnemployment','Türkiye işsizlik',24000],['turkeyCurrentAccount','Türkiye cari denge',24000]]) {
    const x=macro[key]; if(x&&x.ok&&x.date) {
      const date=/^\d{4}-\d{2}$/.test(x.date)?x.date+'-15':/^\d{4}$/.test(x.date)?x.date+'-07-01':x.date;
      const age=ageHours(date+'T12:00:00Z');
      macroChecks.push({label,date:x.date,source:x.source,ageDays:Number.isFinite(age)?Math.max(0,Math.round(age/24)):null,fresh:age>=-24&&age<=maxHours});
    }
  }
  const staleMacro=macroChecks.filter(x=>!x.fresh);
  return {checkedAt:new Date().toISOString(),market:checks,stockCoverage:{available:stocks.filter(x=>x&&x.ok).length,total:stocks.length},staleCount:stale.length,staleLabels:stale.slice(0,12).map(x=>x.label),macro:macroChecks,staleMacro:staleMacro.map(x=>x.label)};
}
function matchRecommendationData(rec,market) {
  const text=String(rec.asset||'').toUpperCase().replace(/\s+/g,'');
  const stocks=[...(market.bistStocks||[]),...(market.usStocks||[])];
  const stock=stocks.find(x=>text.includes(String(x.symbol||'').toUpperCase())||text.includes(String(x.symbol||'').replace('.IS','').toUpperCase()));
  if(stock) return {record:stock,label:stock.name||stock.symbol,maxHours:120};
  const assets=market.assetSignals||[];
  const asset=assets.find(x=>text.includes(String(x.symbol||'').toUpperCase())||text.includes(String(x.key||'').toUpperCase())||text.includes(String(x.name||'').toUpperCase().replace(/\s+/g,'')));
  if(asset) return {record:asset,label:asset.name,maxHours:asset.category==='Kripto'?36:120};
  if(/USD\/TRY|DOLAR|USDTRY/.test(text)) return {record:market.usdtry,label:'USD/TRY',maxHours:120};
  if(/EUR\/TRY|EURO.*TRY|EURTRY/.test(text)) return {record:market.eurtry,label:'EUR/TRY',maxHours:120};
  if(/BIST.?100|XU100/.test(text)) return {record:market.bist100,label:'BIST 100',maxHours:120};
  if(/NASDAQ/.test(text)) return {record:market.nasdaq,label:'Nasdaq',maxHours:120};
  if(/S&P|SP500/.test(text)) return {record:market.sp500,label:'S&P 500',maxHours:120};
  if(/VIX/.test(text)) return {record:market.vix,label:'VIX',maxHours:120};
  return null;
}
function guardRecommendations(recommendations,market) {
  return (recommendations||[]).map(rec=>{
    const match=matchRecommendationData(rec,market);
    if(!match||!match.record||match.record.ok===false) return {...rec,action:'BEKLE',entry:'belirlenemiyor',target:'belirlenemiyor',stop:'belirlenemiyor',reason:String(rec.reason||'')+' Veri kaynağı eşleştirilemedi; işlem önerisi güvenlik nedeniyle BEKLE konumuna alındı.'};
    const state=freshness(match.record,match.maxHours);
    if(!state.fresh) return {...rec,action:'BEKLE',entry:'belirlenemiyor',target:'belirlenemiyor',stop:'belirlenemiyor',reason:String(rec.reason||'')+' '+match.label+' verisi güncel değil veya zaman damgası yok; yeni veri gelene kadar işlem yok.'};
    return rec;
  });
}

async function getAiAnalysis(market,macro,news,ruleBased) {
  if(!process.env.GEMINI_API_KEY&&!process.env.OPENROUTER_API_KEY) return buildQuantFallback(market,'Gemini veya OpenRouter API anahtarı tanımlı değil.');
  const dataQuality=buildDataQuality(market,macro);
  const compactMarket=Object.fromEntries(Object.entries(market).filter(([k])=>!['bistStocks','usStocks','assetSignals','stocks','bistMovers','usMovers'].includes(k)).map(([k,v])=>[k,v&&v.ok?{price:v.price,change:v.change,currency:v.currency,time:v.time,source:v.source}:null]));
  const compactMacro=Object.fromEntries(Object.entries(macro).map(([k,v])=>[k,v&&v.ok?{value:v.value,date:v.date,source:v.source}:null]));
  const headlines=(news||[]).slice(0,3).map((n,index)=>({index,title:String(n.translatedTitle||n.title||'').slice(0,180),summary:String(n.translatedSummary||n.summary||'').slice(0,220),source:n.source,published:n.published}));
  const rank=(rows,limit=20)=>{
    const usable=(rows||[]).filter(x=>x&&x.ok!==false&&Number.isFinite(x.price)&&Number.isFinite(x.sma20)&&Number.isFinite(x.rsi14));
    const score=x=>(x.price>x.sma20?2:0)+(x.sma50!==null&&x.sma50!==undefined&&x.price>x.sma50?2:0)+(x.rsi14>=50&&x.rsi14<=68?1:0)+(x.change5d>0?1:0)+(x.volumeRatio>=1?1:0);
    const strong=[...usable].sort((a,b)=>score(b)-score(a)||(b.change5d||0)-(a.change5d||0)).slice(0,Math.ceil(limit*.65));
    const weak=[...usable].sort((a,b)=>score(a)-score(b)||(a.change5d||0)-(b.change5d||0)).slice(0,Math.floor(limit*.35));
    const seen=new Set();return [...strong,...weak].filter(x=>{if(seen.has(x.symbol))return false;seen.add(x.symbol);return true;}).slice(0,limit);
  };
  const bistStocks=rank(market.bistStocks,4),usStocks=rank(market.usStocks,4);
  const assetSignals=(market.assetSignals||[]).filter(x=>x&&x.ok!==false&&Number.isFinite(x.price)).slice(0,8).map(x=>({name:x.name,category:x.category,symbol:x.symbol,price:x.price,currency:x.currency,time:x.time,source:x.source,change1d:x.change1d,change5d:x.change5d,rsi14:x.rsi14,sma20:x.sma20,sma50:x.sma50,atr14:x.atr14,high20:x.high20,low20:x.low20,volumeRatio:x.volumeRatio}));
  const systemPrompt='Sen Finance Radar AI için çalışan kıdemli, çok varlıklı piyasa araştırma analistisin. Kullanıcıya genel piyasa özeti değil, açık ve gerekçeli işlem kararı üret. BIST, ABD hisseleri, döviz, altın/gümüş, petrol ve kriptoyu ayrı varlık sınıfları olarak değerlendir. SADECE verilen verileri kullan; eksik veriyi, güncelliği veya kaynağı belirsiz seviyeyi uydurma. Her fiyat ve göstergenin time/date ve source alanını kontrol et; eski veya zaman damgası olmayan veriyi güncelmiş gibi anlatma. Tarihi farklı kaynakları aynı günün verisiymiş gibi birleştirme. Veride olmayan VIX, DXY, tahvil faizi, fiyat veya yüzdeyi asla üretme. Güncellik kontrolü belirsizse işlem kararı BEKLE olsun. Veri zamanı eskiyse bunu açıkça söyle. Her varlık için eylem seçenekleri: AL, KADEMELİ AL, SAT, BEKLE, UZAK DUR. SAT mevcut uzun pozisyonu azalt/çık anlamındadır; açığa satış veya kaldıraç önerme. Dövizde AL/SAT hangi para biriminin alınıp satıldığını açık yaz (ör. USD/TRY AL = TL karşılığında USD almak). Altında ons altın ile yaklaşık gram altın TL verisini birbirinden ayır; yerel makas/prim dahil değilse belirt. Her piyasayı ayrı değerlendir. Teknikte fiyatın SMA20/SMA50 konumu, RSI14, 5g momentum, ATR14, 20g tepe/dip ve hacim teyidini kullan. Makroda enflasyon, faiz, istihdam, büyüme ve tahvil eğrisini; haberlerde yalnızca verilen başlık/özetleri dikkate al. Bir günlük hareketi tek başına AL/SAT nedeni yapma. Çok yükselmiş varlığı kovalamayı önerme; düşmüş varlığı otomatik ucuz sayma. Açıkça karar ver: koşullar yeterliyse AL veya KADEMELİ AL de; değilse BEKLE/UZAK DUR de. Her öneride 1-4 hafta veya 1-3 ay vade, güven düzeyi (0-100), giriş bölgesi, hedef bölgesi, zarar-kes/geçersizlik seviyesi ve ana gerekçe ver. Bu seviyeler veriden hesaplanamıyorsa “belirlenemiyor” yaz, rakam uydurma. En fazla 8 öneri üret; BIST/ABD/döviz-altın-emtiayı dengeli kapsa. Önce en güçlü fırsatları, sonra SAT/UZAK DUR kararlarını sırala. Kişinin portföyünü ve risk profilini bilmediğini unutma; kesin kazanç vaadi verme. Yalnızca geçerli JSON döndür: {"analysis":"Türkçe, net piyasa görünümü ve bugün ne yapılmalı özeti","recommendations":[{"asset":"varlık adı/kodu","category":"BIST|ABD|Döviz|Altın|Emtia|Kripto","action":"AL|KADEMELİ AL|SAT|BEKLE|UZAK DUR","horizon":"1-4 hafta veya 1-3 ay","confidence":0,"entry":"giriş bölgesi veya belirlenemiyor","target":"hedef veya belirlenemiyor","stop":"zarar-kes/geçersizlik veya belirlenemiyor","reason":"veriye dayalı kısa gerekçe","risk":"ana risk"}],"portfolio_note":"portföy bilinmediği için pozisyon büyüklüğü konusunda kısa uyarı"}.';
  const compactMovers=m=>({coverage:m&&m.coverage,total:m&&m.total,gainers:(m&&m.gainers||[]).slice(0,5).map(x=>({symbol:x.symbol,name:x.name,price:x.price,change1d:x.change1d})),losers:(m&&m.losers||[]).slice(0,5).map(x=>({symbol:x.symbol,name:x.name,price:x.price,change1d:x.change1d}))});
  const userPayload={asOf:new Date().toISOString(),dataQuality,market:compactMarket,macro:compactMacro,assetSignals,bistStocks,usStocks,bistMovers:compactMovers(market.bistMovers),usMovers:compactMovers(market.usMovers),headlines,ruleBasedSummary:{headline:ruleBased&&ruleBased.headline,details:(ruleBased&&ruleBased.details||[]).slice(0,3)}};
  try {
    const result=await cached('ai:multi-asset-decision-analysis',async()=>{
      let content='',usedModel='',usedSource='',lastError='AI sağlayıcısı içerik döndürmedi';
      if(process.env.GEMINI_API_KEY){
        try{
          const startedAt=Date.now();
          const requestBody={
            systemInstruction:{parts:[{text:systemPrompt}]},
            contents:[{role:'user',parts:[{text:JSON.stringify(userPayload)}]}],
            generationConfig:{maxOutputTokens:3200,thinkingConfig:{thinkingLevel:'LOW'}}
          };
          const payloadBytes=Buffer.byteLength(JSON.stringify(requestBody));
          console.log('[ai] Gemini request started: '+payloadBytes+' bytes');
          const response=await fetchJsonPost('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent',requestBody,{'x-goog-api-key':process.env.GEMINI_API_KEY},60000);
          const candidate=response.candidates&&response.candidates[0];
          if(candidate&&candidate.finishReason&&candidate.finishReason!=='STOP') throw new Error('Gemini yanıtı tamamlanmadı: '+candidate.finishReason);
          content=(candidate&&candidate.content&&candidate.content.parts||[]).map(x=>x.text||'').join('').trim();
          console.log('[ai] Gemini response received in '+(Date.now()-startedAt)+'ms; finishReason='+(candidate&&candidate.finishReason||'unknown'));
          if(content){usedModel='gemini-3.8-flash';usedSource='Google Gemini API · ücretsiz katman';}
          else lastError='Gemini boş yanıt döndürdü';
        }catch(err){lastError='Gemini: '+String(err&&err.message||err).slice(0,150);console.warn('[ai] Gemini request failed:',String(err&&err.message||err).slice(0,220));}
      }
      if(!content&&process.env.OPENROUTER_API_KEY){
        const models=['openrouter/free','nvidia/nemotron-3-ultra-550b-a55b:free','baidu/ernie-5.5-flash-preview:free'];
        for(const model of models){
          try{
            const response=await fetchJsonPost('https://openrouter.ai/api/v1/chat/completions',{
              model,temperature:0.15,max_tokens:6000,provider:{sort:'throughput',allow_fallbacks:true},
              messages:[{role:'system',content:systemPrompt},{role:'user',content:JSON.stringify(userPayload)}]
            },{'Authorization':'Bearer '+process.env.OPENROUTER_API_KEY,'HTTP-Referer':'https://finance-radar-ai.onrender.com','X-Title':'Finance Radar AI'});
            const raw=response&&response.choices&&response.choices[0]&&response.choices[0].message&&response.choices[0].message.content;
            content=(Array.isArray(raw)?raw.map(x=>x&&x.text||'').join(''):raw||'').trim();
            if(content){usedModel=response.model||model;usedSource='OpenRouter · ücretsiz model rotası';break;}
            lastError='OpenRouter boş yanıt ('+model+')';
          }catch(err){lastError='OpenRouter: '+String(err&&err.message||err).slice(0,150);}
        }
      }
      if(!content)throw new Error(lastError);
      let parsed;
      try{parsed=JSON.parse(content);}
      catch(e){const raw=String(content),first=raw.indexOf('{'),last=raw.lastIndexOf('}');if(first>=0&&last>first)parsed=JSON.parse(raw.slice(first,last+1));else throw new Error('AI yanıtı JSON biçiminde değil');}
      if(!parsed.analysis)throw new Error('AI yanıtında analiz alanı boş');
      return {analysis:String(parsed.analysis),recommendations:guardRecommendations(Array.isArray(parsed.recommendations)?parsed.recommendations.slice(0,8):[],market),portfolioNote:String(parsed.portfolio_note||''),model:usedModel,source:usedSource};
    },900000);
    const recommendationText=(result.recommendations||[]).map((r,i)=>[
      (i+1)+'. '+String(r.action||'BEKLE').toUpperCase()+' · '+String(r.asset||'Varlık belirtilmedi')+' ('+String(r.category||'Piyasa')+')',
      'Vade: '+String(r.horizon||'Belirtilmedi')+' · Güven: '+(Number.isFinite(Number(r.confidence))?Math.max(0,Math.min(100,Number(r.confidence)))+'/100':'Belirtilmedi'),
      'Giriş: '+String(r.entry||'Belirlenemiyor')+' · Hedef: '+String(r.target||'Belirlenemiyor')+' · Zarar-kes/geçersizlik: '+String(r.stop||'Belirlenemiyor'),
      'Gerekçe: '+String(r.reason||'Belirtilmedi')+' · Risk: '+String(r.risk||'Belirtilmedi')
    ].join('\n')).join('\n\n');
    const qualityLine='VERİ KALİTESİ\nKontrol zamanı: '+dataQuality.checkedAt+' · Güncellik kontrolü yapılan piyasa göstergesi: '+dataQuality.market.length+' · Hisse verisi: '+dataQuality.stockCoverage.available+'/'+dataQuality.stockCoverage.total+' · Eski/zaman damgası eksik piyasa verisi: '+dataQuality.staleCount+(dataQuality.staleLabels.length?' ('+dataQuality.staleLabels.join(', ')+')':'')+'. Makro serilerde eski gözlem: '+dataQuality.staleMacro.length+(dataQuality.staleMacro.length?' ('+dataQuality.staleMacro.join(', ')+')':'')+'.';
    const text=[result.analysis,recommendationText?'İŞLEM KARARLARI\n'+recommendationText:'',result.portfolioNote?'PORTFÖY NOTU\n'+result.portfolioNote:'',qualityLine].filter(Boolean).join('\n\n');
    return {status:'ok',headline:'Üretken AI · çoklu varlık al/sat değerlendirmesi',text,source:result.source,model:result.model,updatedAt:new Date().toISOString()};
  }catch(e){
    console.warn('[ai] multi-asset analysis failed:',e&&e.message?String(e.message).slice(0,180):'unknown');
    return buildQuantFallback(market,'Üretken AI şu an yanıt veremedi: '+(e&&e.message?String(e.message).slice(0,140):'AI isteği başarısız'));
  }
}

let dailyAiRunDate = '';
let dailyAiRunning = false;
function istanbulDateParts(date=new Date()) {
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Istanbul',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(date);
  return Object.fromEntries(parts.map(p=>[p.type,p.value]));
}
async function maybeRunDailyAi(market,macro,news,analysis) {
  const now=istanbulDateParts();
  const today=now.year+'-'+now.month+'-'+now.day;
  if(Number(now.hour)<12 || dailyAiRunDate===today || dailyAiRunning) return;
  dailyAiRunDate=today;
  dailyAiRunning=true;
  latestAiAnalysis={status:'pending',headline:'Günün AI analizi hazırlanıyor',text:'AI değerlendirmesi Türkiye saatiyle 12.00 sonrasında günde bir kez hazırlanır.'};
  if(dashboardData){dashboardData={...dashboardData,aiAnalysis:latestAiAnalysis};cache.set('dashboard',{value:dashboardData,at:dashboardAt});}
  console.log('[ai] daily analysis started for '+today+' (Europe/Istanbul)');
  try {
    const ai=await getAiAnalysis(market,macro,news,analysis);
    latestAiAnalysis={...ai,analysisDate:today,scheduledTime:'12:00 Europe/Istanbul'};
    if(dashboardData){dashboardData={...dashboardData,aiAnalysis:latestAiAnalysis};cache.set('dashboard',{value:dashboardData,at:dashboardAt});}
    console.log('[ai] daily analysis finished for '+today+'; status='+(ai.status||'unknown'));
  } catch(err) {
    latestAiAnalysis=buildQuantFallback(market,'Günlük AI denemesi başarısız: '+String(err&&err.message||err).slice(0,120));
    latestAiAnalysis.analysisDate=today;
    if(dashboardData){dashboardData={...dashboardData,aiAnalysis:latestAiAnalysis};cache.set('dashboard',{value:dashboardData,at:dashboardAt});}
    console.warn('[ai] daily analysis failed for '+today+': '+String(err&&err.message||err).slice(0,160));
  } finally { dailyAiRunning=false; }
}
function scheduleDailyAiCheck() {
  const now=new Date();
  const parts=istanbulDateParts(now);
  const next=new Date(now.getTime());
  const alreadyNoon=Number(parts.hour)>=12;
  const addDays=alreadyNoon?1:0;
  const targetDate=new Date(Date.UTC(Number(parts.year),Number(parts.month)-1,Number(parts.day)+addDays,9,0,0));
  const delay=Math.max(1000,targetDate.getTime()-now.getTime());
  setTimeout(()=>{
    if(dashboardData&&dashboardData.market&&dashboardData.macro) {
      maybeRunDailyAi(dashboardData.market,dashboardData.macro,dashboardData.news||[],dashboardData.analysis||{});
    }
    scheduleDailyAiCheck();
  },Math.min(delay,2147480000)).unref?.();
}

async function allData() {
  const symbols={
    bist100:'XU100.IS', gold:'GC=F', silver:'SI=F', copper:'HG=F', brent:'BZ=F', wti:'CL=F', natgas:'NG=F',
    sp500:'^GSPC', nasdaq:'^IXIC', dow:'^DJI', russell:'^RUT', dax:'^GDAXI', ftse:'^FTSE', nikkei:'^N225', shanghai:'000001.SS',
    vix:'^VIX', eurusd:'EURUSD=X', gbpusd:'GBPUSD=X', usdjpy:'JPY=X', dxy:'DX-Y.NYB', btc:'BTC-USD', eth:'ETH-USD'
  };
  const keys=Object.keys(symbols);
  const bistSymbols=[
    ['AEFES','Anadolu Efes'],['AGHOL','Anadolu Grubu Holding'],['AHGAZ','Ahlatcı Doğalgaz'],['AKBNK','Akbank'],['AKCNS','Akçansa'],['AKFYE','Akfen Yenilenebilir Enerji'],['AKSA','Aksa Akrilik'],['AKSEN','Aksa Enerji'],['ALARK','Alarko Holding'],['ALBRK','Albaraka Türk'],['ALTNY','Altınay Savunma'],['ANHYT','Anadolu Hayat Emeklilik'],['ANSGR','Anadolu Sigorta'],['ARCLK','Arçelik'],['ASELS','Aselsan'],['ASTOR','Astor Enerji'],['AYGAZ','Aygaz'],['BERA','Bera Holding'],['BIMAS','BİM Mağazalar'],['BINHO','1000 Yatırımlar Holding'],['BRSAN','Borusan Boru'],['BRYAT','Borusan Yatırım'],['BTCIM','Batıçim'],['CANTE','Çan2 Termik'],['CCOLA','Coca-Cola İçecek'],['CIMSA','Çimsa'],['CVKMD','CVK Maden'],['CWENE','CW Enerji'],['DOAS','Doğuş Otomotiv'],['DOHOL','Doğan Holding'],['ECILC','Eczacıbaşı İlaç'],['ECZYT','Eczacıbaşı Yatırım'],['EGEEN','Ege Endüstri'],['EGGUB','Ege Gübre'],['EKGYO','Emlak Konut GYO'],['ENERY','Enerya Enerji'],['ENJSA','Enerjisa Enerji'],['ENKAI','Enka İnşaat'],['ENTRA','IC Enterra Yenilenebilir Enerji'],['EREGL','Ereğli Demir Çelik'],['EUREN','Europen Endüstri'],['FENER','Fenerbahçe'],['FROTO','Ford Otosan'],['GARAN','Garanti BBVA'],['GLRMK','Gülermak'],['GLYHO','Global Yatırım Holding'],['GRSEL','Gür-Sel Turizm'],['GUBRF','Gübre Fabrikaları'],['GWIND','Galata Wind'],['HALKB','Halkbank'],['HEKTS','Hektaş'],['ISCTR','İş Bankası C'],['ISDMR','İskenderun Demir Çelik'],['ISMEN','İş Yatırım'],['KARSN','Karsan'],['KATMR','Katmerciler'],['KCAER','Kocaer Çelik'],['KCHOL','Koç Holding'],['KORDS','Kordsa'],['KRDMD','Kardemir D'],['LMKDC','Limak Doğu Anadolu Çimento'],['MAVI','Mavi Giyim'],['MGROS','Migros'],['MPARK','MLP Sağlık'],['OBAMS','Oba Makarnacılık'],['ODAS','Odaş Elektrik'],['OTKAR','Otokar'],['OYAKC','Oyak Çimento'],['PAHOL','Pasifik Holding'],['PETKM','Petkim'],['PGSUS','Pegasus'],['RGYAS','Rönesans Gayrimenkul'],['RYSAS','Reysaş Lojistik'],['SAHOL','Sabancı Holding'],['SASA','Sasa Polyester'],['SISE','Şişecam'],['SNGYO','Sinpaş GYO'],['SOKM','Şok Marketler'],['TABGD','Tab Gıda'],['TAVHL','TAV Havalimanları'],['TCELL','Turkcell'],['TCKRC','Kıraç Galvaniz'],['THYAO','Türk Hava Yolları'],['TKFEN','Tekfen Holding'],['TOASO','Tofaş'],['TRALT','Türk Altın İşletmeleri'],['TRENJ','Tera Yatırım Enerji'],['TRGYO','Torunlar GYO'],['TRMET','Tera Yatırım Menkul Değerler'],['TSKB','TSKB'],['TTKOM','Türk Telekom'],['TTRAK','Türk Traktör'],['TUKAS','Tukaş'],['TUPRS','Tüpraş'],['TURSG','Türkiye Sigorta'],['ULKER','Ülker Bisküvi'],['VAKBN','VakıfBank'],['VESTL','Vestel'],['YKBNK','Yapı Kredi'],['ZOREN','Zorlu Enerji']
  ].map(([symbol,name])=>({symbol:symbol+'.IS',name}));
  const usSymbols=[
    ['AAPL','Apple'],['ABBV','AbbVie'],['ABT','Abbott'],['ACN','Accenture'],['ADBE','Adobe'],['AIG','American International Group'],['AMD','AMD'],['AMGN','Amgen'],['AMT','American Tower'],['AMZN','Amazon'],['AVGO','Broadcom'],['AXP','American Express'],['BA','Boeing'],['BAC','Bank of America'],['BK','BNY Mellon'],['BKNG','Booking Holdings'],['BLK','BlackRock'],['BMY','Bristol Myers Squibb'],['BRK-B','Berkshire Hathaway'],['C','Citigroup'],['CAT','Caterpillar'],['CHTR','Charter Communications'],['CL','Colgate-Palmolive'],['CMCSA','Comcast'],['COF','Capital One'],['COP','ConocoPhillips'],['COST','Costco'],['CRM','Salesforce'],['CSCO','Cisco'],['CVS','CVS Health'],['CVX','Chevron'],['DHR','Danaher'],['DIS','Disney'],['DOW','Dow'],['DUK','Duke Energy'],['EMR','Emerson Electric'],['EXC','Exelon'],['F','Ford'],['FDX','FedEx'],['GD','General Dynamics'],['GE','GE Aerospace'],['GEV','GE Vernova'],['GILD','Gilead Sciences'],['GM','General Motors'],['GOOGL','Alphabet'],['GOOG','Alphabet Class C'],['HONA','Honeywell Aerospace'],['GS','Goldman Sachs'],['HD','Home Depot'],['IBM','IBM'],['INTC','Intel'],['JNJ','Johnson & Johnson'],['JPM','JPMorgan Chase'],['KHC','Kraft Heinz'],['KO','Coca-Cola'],['LIN','Linde'],['LLY','Eli Lilly'],['LMT','Lockheed Martin'],['LOW','Lowe’s'],['MA','Mastercard'],['MCD','McDonald’s'],['MDLZ','Mondelez'],['MDT','Medtronic'],['META','Meta Platforms'],['MMM','3M'],['MO','Altria'],['MRK','Merck'],['MS','Morgan Stanley'],['MSFT','Microsoft'],['NEE','NextEra Energy'],['NFLX','Netflix'],['NKE','Nike'],['NVDA','Nvidia'],['ORCL','Oracle'],['PEP','PepsiCo'],['PFE','Pfizer'],['PG','Procter & Gamble'],['PM','Philip Morris'],['QCOM','Qualcomm'],['RTX','RTX'],['SBUX','Starbucks'],['SCHW','Charles Schwab'],['SO','Southern Company'],['SPG','Simon Property Group'],['T','AT&T'],['TGT','Target'],['TMO','Thermo Fisher'],['TMUS','T-Mobile'],['TSLA','Tesla'],['TXN','Texas Instruments'],['UNH','UnitedHealth'],['UNP','Union Pacific'],['UPS','UPS'],['USB','U.S. Bancorp'],['V','Visa'],['VZ','Verizon'],['WBA','Walgreens'],['WFC','Wells Fargo'],['WMT','Walmart'],['XOM','Exxon Mobil']
  ].map(([symbol,name])=>({symbol,name}));
  const assetDefs=[
    {key:'usdtry',symbol:'USDTRY=X',name:'ABD doları / Türk lirası',category:'Döviz'},
    {key:'eurtry',symbol:'EURTRY=X',name:'Euro / Türk lirası',category:'Döviz'},
    {key:'gold',symbol:'GC=F',name:'COMEX ons altın vadeli',category:'Altın'},
    {key:'silver',symbol:'SI=F',name:'Ons gümüş',category:'Altın'},
    {key:'eurusd',symbol:'EURUSD=X',name:'EUR/USD',category:'Döviz'},
    {key:'dxy',symbol:'DX-Y.NYB',name:'Dolar endeksi (DXY)',category:'Döviz'},
    {key:'brent',symbol:'BZ=F',name:'Brent petrol',category:'Emtia'},
    {key:'btc',symbol:'BTC-USD',name:'Bitcoin',category:'Kripto'}
  ];
  const [vals,bistResults,usResults,assetResults]=await Promise.all([
    mapLimit(keys,12,k=>safeYahoo(symbols[k])),
    mapLimit(bistSymbols,10,async x=>({...await safeYahooStock(x.symbol),name:x.name})),
    mapLimit(usSymbols,10,async x=>({...await safeYahooStock(x.symbol),name:x.name})),
    mapLimit(assetDefs,8,async x=>({...await safeYahooStock(x.symbol),name:x.name,category:x.category,key:x.key}))
  ]);
  const market={}; keys.forEach((k,i)=>market[k]=vals[i]);
  const rankMovers=rows=>rows.filter(x=>x&&x.ok&&Number.isFinite(x.change1d)).sort((a,b)=>b.change1d-a.change1d);
  market.bistStocks=bistResults.filter(x=>x&&x.ok); market.usStocks=usResults.filter(x=>x&&x.ok); market.stocks=market.bistStocks;
  market.bistMovers={gainers:rankMovers(bistResults).slice(0,10),losers:rankMovers(bistResults).slice(-10).reverse(),coverage:market.bistStocks.length,total:bistSymbols.length};
  market.usMovers={gainers:rankMovers(usResults).slice(0,10),losers:rankMovers(usResults).slice(-10).reverse(),coverage:market.usStocks.length,total:usSymbols.length};
  const [fxResults,newsResults,macroResults]=await Promise.all([
    Promise.allSettled([bestFx('USD','TRY','USDTRY'),bestFx('EUR','TRY','EURTRY')]),
    Promise.allSettled([
      cached('rss:bloomberght',()=>rss('https://www.bloomberght.com/rss/tum-haberler.xml','Bloomberg HT · Türkçe'),300000),
      cached('rss:trt-ekonomi',()=>rss('https://www.trthaber.com/ekonomi_articles.rss','TRT Haber Ekonomi · Türkçe'),300000),
      cached('rss:bbc-turkce',()=>rss('https://feeds.bbci.co.uk/turkce/rss.xml','BBC Türkçe'),300000),

    ]),
    Promise.allSettled([
      safeUsCpi(),safeFred('FEDFUNDS'),safeFred('UNRATE'),safeFred('DGS10'),
      safeEcb('FM','D.U2.EUR.4F.KR.DFR.LEV','Euro Bölgesi mevduat faizi'),safeEcb('HICP','M.U2.N.000000.4D0.ANR','Euro Bölgesi yıllık enflasyonu'),
      safeTurkeyCpi(),safeFred('A191RL1Q225SBEA'),safeFred('PAYEMS'),safeFred('ICSA'),safeFred('T10Y2Y'),safeFred('PCEPI'),safeFred('INDPRO'),safeFred('RSAFS'),safeFred('UMCSENT'),
      safeWorldBank('NY.GDP.MKTP.KD.ZG','GSYH büyümesi'),safeWorldBank('SL.UEM.TOTL.ZS','işsizlik oranı'),safeWorldBank('BN.CAB.XOKA.GD.ZS','cari denge / GSYH')
    ])
  ]);
  const usdtry=fxResults[0],eurtry=fxResults[1];
  const rawNews=newsResults.flatMap(r=>r.status==='fulfilled'?r.value:[]).sort((a,b)=>new Date(b.published)-new Date(a.published)).filter((x,i,a)=>a.findIndex(y=>y.link===x.link)===i).slice(0,12);
  const news=rawNews;
  market.usdtry=usdtry.status==='fulfilled'?usdtry.value:{ok:false};
  market.eurtry=eurtry.status==='fulfilled'?eurtry.value:{ok:false};
  market.assetSignals=assetResults.filter(x=>x&&x.ok).map(x=>{
    const live=market[x.key];
    return {...x,price:live&&live.ok?live.price:x.price,change1d:live&&live.ok&&Number.isFinite(live.change)?live.change:x.change1d,currency:live&&live.ok?live.currency:x.currency,time:live&&live.ok?live.time:x.time,source:live&&live.ok?('Anlık fiyat: '+live.source+'; teknik göstergeler: Yahoo Finance OHLCV'):x.source};
  });
  const goldSignal=market.assetSignals.find(x=>x.key==='gold'),fxSignal=market.assetSignals.find(x=>x.key==='usdtry');
  if(goldSignal&&fxSignal&&Number.isFinite(goldSignal.price)&&Number.isFinite(fxSignal.price)){
    market.assetSignals.push({ok:true,key:'gramgold',symbol:'XAU/TRY',name:'Gram altın (yaklaşık TL)',category:'Altın',price:goldSignal.price*fxSignal.price/31.1034768,currency:'TRY',change1d:Number.isFinite(goldSignal.change1d)&&Number.isFinite(fxSignal.change1d)?((1+goldSignal.change1d/100)*(1+fxSignal.change1d/100)-1)*100:null,change5d:Number.isFinite(goldSignal.change5d)&&Number.isFinite(fxSignal.change5d)?((1+goldSignal.change5d/100)*(1+fxSignal.change5d/100)-1)*100:null,rsi14:goldSignal.rsi14,sma20:goldSignal.sma20,sma50:goldSignal.sma50,atr14:goldSignal.atr14,high20:goldSignal.high20,low20:goldSignal.low20,volumeRatio:goldSignal.volumeRatio,source:'Ons altın × USD/TRY / 31,1034768; yerel makas/prim hariç'});
  }
  const mr=macroResults;
  const macro={cpi:mr[0].status==='fulfilled'?mr[0].value:{ok:false},fedFunds:mr[1].status==='fulfilled'?mr[1].value:{ok:false},unemployment:mr[2].status==='fulfilled'?mr[2].value:{ok:false},treasury10y:mr[3].status==='fulfilled'?mr[3].value:{ok:false},euroRate:mr[4].status==='fulfilled'?mr[4].value:{ok:false},euroInflation:mr[5].status==='fulfilled'?mr[5].value:{ok:false},turkeyInflation:mr[6].status==='fulfilled'?mr[6].value:{ok:false},usGdp:mr[7].status==='fulfilled'?mr[7].value:{ok:false},usPayroll:mr[8].status==='fulfilled'?mr[8].value:{ok:false},usClaims:mr[9].status==='fulfilled'?mr[9].value:{ok:false},usCurve:mr[10].status==='fulfilled'?mr[10].value:{ok:false},usPce:mr[11].status==='fulfilled'?mr[11].value:{ok:false},usIndustrialProduction:mr[12].status==='fulfilled'?mr[12].value:{ok:false},usRetailSales:mr[13].status==='fulfilled'?mr[13].value:{ok:false},usSentiment:mr[14].status==='fulfilled'?mr[14].value:{ok:false},turkeyGdp:mr[15].status==='fulfilled'?mr[15].value:{ok:false},turkeyUnemployment:mr[16].status==='fulfilled'?mr[16].value:{ok:false},turkeyCurrentAccount:mr[17].status==='fulfilled'?mr[17].value:{ok:false}};
  const analysis=buildMarketAssessment(market,macro);
  const pendingNews=news.map(n=>({...n,translatedTitle:n.title,translatedSummary:n.summary||'',translationStatus:'pending'}));
  mapLimit(news,3,translateNewsItem).then(async translatedNews=>{
    if(dashboardData){dashboardData={...dashboardData,news:translatedNews};cache.set('dashboard',{value:dashboardData,at:dashboardAt});}
    await maybeRunDailyAi(market,macro,translatedNews,analysis);
  }).catch(err=>console.warn('[news/ai] background task failed:',String(err&&err.message||err).slice(0,140)));
  return {updatedAt:new Date().toISOString(),market,news:pendingNews,macro,analysis,aiAnalysis:latestAiAnalysis,newsStatus:pendingNews.length?'ok':'unavailable'};
}
let calendarCache={at:0,value:null};
async function translateCalendarName(name) {
  const original=String(name||'').trim();
  if(!original) return {translatedName:original,translationStatus:'unavailable'};
  const normalized=original.toLowerCase().replace(/[’']/g,"'").replace(/\\s+/g,' ').trim();
  const known=[
    [/consumer price index|\\bcpi\\b.*(yoy|mom|annual|monthly)|inflation rate/i,'Tüketici Fiyat Endeksi / enflasyon'],
    [/producer price index|\\bppi\\b/i,'Üretici Fiyat Endeksi'],
    [/non.?farm payroll|nonfarm employment/i,'Tarım dışı istihdam'],
    [/unemployment rate/i,'İşsizlik oranı'],
    [/initial jobless claims|jobless claims/i,'İşsizlik maaşı başvuruları'],
    [/federal funds rate|fed interest rate decision|interest rate decision/i,'Fed faiz kararı'],
    [/gross domestic product|\\bgdp\\b/i,'Gayrisafi yurt içi hasıla (GSYH)'],
    [/retail sales/i,'Perakende satışlar'],
    [/industrial production/i,'Sanayi üretimi'],
    [/pce price index|personal consumption expenditures/i,'Kişisel tüketim harcamaları fiyat endeksi (PCE)'],
    [/consumer confidence/i,'Tüketici güveni'],
    [/manufacturing pmi/i,'İmalat sektörü PMI'],
    [/services pmi/i,'Hizmet sektörü PMI'],
    [/purchasing managers.? index|\\bpmi\\b/i,'Satın alma yöneticileri endeksi (PMI)'],
    [/trade balance/i,'Dış ticaret dengesi'],
    [/current account/i,'Cari işlemler dengesi'],
    [/housing starts/i,'Konut başlangıçları'],
    [/building permits/i,'İnşaat izinleri'],
    [/durable goods orders/i,'Dayanıklı mal siparişleri'],
    [/crude oil inventories/i,'Ham petrol stokları'],
    [/central bank.*decision|monetary policy decision/i,'Merkez bankası para politikası kararı']
  ];
  for(const [pattern,label] of known) if(pattern.test(normalized)) {
    const suffix=original.match(/(yoy|mom|qoq|y\/y|m\/m|q\/q|annual|monthly|quarterly)/i);
    return {translatedName:label+(suffix?' · '+suffix[0].toUpperCase():''),translationStatus:'translated'};
  }
  const usable=value=>{
    const candidate=String(value||'').trim();
    if(!candidate || candidate.toLowerCase()===original.toLowerCase()) return '';
    return candidate;
  };
  try {
    const googleUrl='https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=tr&dt=t&q='+encodeURIComponent(original.slice(0,450));
    const result=await fetchJson(googleUrl);
    const chunks=Array.isArray(result)&&Array.isArray(result[0])?result[0]:[];
    const translated=usable(chunks.map(x=>Array.isArray(x)?String(x[0]||''):'').join(''));
    if(translated) return {translatedName:translated,translationStatus:'translated'};
  } catch(e) {}
  try {
    const memoryUrl='https://api.mymemory.translated.net/get?q='+encodeURIComponent(original.slice(0,450))+'&langpair=en|tr';
    const memory=await fetchJson(memoryUrl);
    const translated=usable(memory&&memory.responseStatus===200&&memory.responseData&&memory.responseData.translatedText);
    if(translated && !/MYMEMORY WARNING|PLEASE SELECT|QUERY LENGTH LIMIT/i.test(translated)) {
      return {translatedName:decode(translated),translationStatus:'translated'};
    }
  } catch(e) {}
  return {translatedName:original,translationStatus:'original'};
}
async function getEconomicCalendar() {
  if(calendarCache.value&&Date.now()-calendarCache.at<900000) return calendarCache.value;
  const rows=await fetchJson('https://biquote.io/api/calendar/upcoming?limit=150&countries=TR&importance=medium');
  if(!Array.isArray(rows)) throw new Error('Takvim kaynağı beklenmeyen yanıt verdi');
  const isUsEvent=x=>{
    const text=String([x.name,x.country,x.countryName,x.currency,x.description].filter(Boolean).join(' ')).toLocaleLowerCase('tr-TR');
    const foreignCentralBank=/fed|federal reserve|fomc|powell|abd merkez bank|amerika merkez bank|abd faiz|abd enflasyon|abd istihdam|us federal|united states|\busa\b|\bu\\.s\\.\b/i.test(text);
    const usMacro=/non.?farm|payroll|jobless claims|unemployment claims|ism manufacturing|ism services|us cpi|pce price|treasury yield|beige book|adp employment|jolts|durable goods|retail sales.*us/i.test(text);
    return foreignCentralBank||usMacro||String(x.countryCode||'').toUpperCase()!=='TR';
  };
  const valid=rows.filter(x=>x&&x.name&&x.time&&!isUsEvent(x))
    .sort((a,b)=>new Date(a.time)-new Date(b.time));
  const now=Date.now();
  const officialDates=[
    ['2026-12-10','TCMB Para Politikası Kurulu faiz kararı','high','TCMB'],
    ['2026-12-17','TCMB Para Politikası Kurulu toplantı özeti','medium','TCMB'],
    ['2027-01-21','TCMB Para Politikası Kurulu faiz kararı','high','TCMB'],
    ['2027-01-28','TCMB Para Politikası Kurulu toplantı özeti','medium','TCMB'],
    ['2027-02-11','TCMB Enflasyon Raporu','high','TCMB'],
    ['2027-03-18','TCMB Para Politikası Kurulu faiz kararı','high','TCMB'],
    ['2027-03-25','TCMB Para Politikası Kurulu toplantı özeti','medium','TCMB'],
    ['2027-04-22','TCMB Para Politikası Kurulu faiz kararı','high','TCMB'],
    ['2027-04-29','TCMB Para Politikası Kurulu toplantı özeti','medium','TCMB'],
    ['2027-05-13','TCMB Enflasyon Raporu','high','TCMB'],
    ['2027-05-28','TCMB Finansal İstikrar Raporu','medium','TCMB'],
    ['2027-06-10','TCMB Para Politikası Kurulu faiz kararı','high','TCMB'],
    ['2027-06-17','TCMB Para Politikası Kurulu toplantı özeti','medium','TCMB']
  ].map(([date,name,importance,sourceName])=>({countryCode:'TR',name,time:date+'T11:00:00+03:00',timeMode:'date',importance,sourceName,sourceUrl:'https://www.tcmb.gov.tr/wps/wcm/connect/TR/TCMB+TR/Main+Menu/Duyurular/Takvim'}))
    .filter(x=>new Date(x.time).getTime()>=now);
  const turkeyRaw=[...officialDates,...valid].sort((a,b)=>new Date(a.time)-new Date(b.time));
  const seen=new Set();
  const turkey=turkeyRaw.filter(x=>{
    const key=new Date(x.time).toISOString().slice(0,10)+'|'+String(x.name).toLowerCase();
    if(seen.has(key))return false;seen.add(key);return true;
  }).slice(0,14);
  const usRows=await fetchJson('https://biquote.io/api/calendar/upcoming?limit=100&countries=US&importance=medium');
  const us=Array.isArray(usRows)?usRows.filter(x=>x&&String(x.countryCode).toUpperCase()==='US'&&x.name&&x.time).sort((a,b)=>new Date(a.time)-new Date(b.time)).slice(0,14):[];
  const translateEvents=events=>mapLimit(events,4,async ev=>({...ev,...(ev.sourceName?{translatedName:ev.name,translationStatus:'official-turkish'}:await translateCalendarName(ev.name))}));
  const [turkeyTranslated,translatedUs]=await Promise.all([translateEvents(turkey),translateEvents(us)]);
  const looksTurkish=name=>/[çğıöşüİ]/i.test(String(name||''))||/(faiz|enflasyon|işsizlik|istihdam|tüketici|üretici|sanayi|perakende|büyüme|cari açık|dış ticaret|para politikası|toplantı|kurulu|rezerv|bütçe|güven endeksi)/i.test(String(name||''));
  // Türkiye panelinde İngilizce kalan satırları göstermiyoruz; çeviri başarısızsa satır düşer.
  const translatedTurkey=turkeyTranslated.filter(ev=>ev.sourceName||ev.translationStatus==='translated'||looksTurkish(ev.name));
  const value={updatedAt:new Date().toISOString(),source:'Türkiye: Türkçe doğrulanmış etkinlikler + TCMB resmî takvimi; ABD: biquote US',turkey:translatedTurkey,us:translatedUs};
  calendarCache={at:Date.now(),value};return value;
}
const server=http.createServer(async(req,res)=>{
  const headers={'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Access-Control-Allow-Origin':'*'};
  if(req.url==='/health'){res.writeHead(200,{'Content-Type':'text/plain'});return res.end('ok');}
  if(req.url==='/api/calendar'){
    try{const data=await getEconomicCalendar();res.writeHead(200,headers);return res.end(JSON.stringify(data));}
    catch(e){console.warn('[calendar] fetch failed:',String(e&&e.message||e).slice(0,140));res.writeHead(502,headers);return res.end(JSON.stringify({error:'Ekonomik takvim şu anda alınamıyor'}));}
  }
  if(req.url==='/api/market'||req.url==='/api/dashboard'){
    if(dashboardData){
      res.writeHead(200,headers);res.end(JSON.stringify(dashboardData));
      if(Date.now()-dashboardAt>TTL) refreshDashboard();
      return;
    }
    try{
      const pending=new Promise(resolve=>dashboardWaiters.push(resolve));
      refreshDashboard();
      const data=await Promise.race([pending,new Promise(resolve=>setTimeout(()=>resolve(null),55000))]);
      if(data){res.writeHead(200,headers);return res.end(JSON.stringify(data));}
      res.writeHead(503,headers);return res.end(JSON.stringify({error:'İlk veri hazırlığı sürüyor; kısa süre sonra tekrar deneyin'}));
    }catch(e){res.writeHead(502,headers);return res.end(JSON.stringify({error:'Veri servisi geçici olarak yanıt vermedi'}));}
  }
  const pathname=req.url.split('?')[0], file=pathname==='/'?'index.html':path.basename(pathname);
  const filePath=path.join(__dirname,'public',file);
  fs.readFile(filePath,(err,body)=>{if(err){res.writeHead(404);return res.end('Not found');}res.writeHead(200,{'Content-Type':file.endsWith('.html')?'text/html; charset=utf-8':'application/octet-stream'});res.end(body);});
});
server.listen(PORT,'0.0.0.0',()=>{console.log('Finance Radar listening on '+PORT);scheduleDailyAiCheck();refreshDashboard();});
