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
async function fetchJsonPost(url, body, headers={}) {
  const r=await fetch(url,{method:'POST',signal:AbortSignal.timeout(45000),headers:{'Content-Type':'application/json','User-Agent':'FinanceRadarAI/1.0',...headers},body:JSON.stringify(body)});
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
    return {symbol,price:last,change1d:prev?(last/prev-1)*100:null,change5d:cs.length>5?(last/cs.at(-6)-1)*100:null,rsi14:Number(rsi.toFixed(1)),sma20:Number(sma(20).toFixed(4)),sma50:cs.length>=50?Number(sma(50).toFixed(4)):null,atr14:Number(atr.toFixed(4)),volumeRatio:volAvg?Number((vol/volAvg).toFixed(2)):null,high20:Number(Math.max(...rows.slice(-20).map(x=>x.h)).toFixed(4)),low20:Number(Math.min(...rows.slice(-20).map(x=>x.l)).toFixed(4)),currency:r.meta.currency||'TRY',time:r.meta.regularMarketTime?new Date(r.meta.regularMarketTime*1000).toISOString():null};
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

async function frankfurter(base, quote) {
  return cached('fx:'+base+':'+quote, async()=>{
    const j=await fetchJson('https://api.frankfurter.dev/v1/latest?base='+encodeURIComponent(base)+'&symbols='+encodeURIComponent(quote));
    const price=Number(j.rates && j.rates[quote]);
    if(!Number.isFinite(price)) throw new Error('Kur bulunamadı');
    return {price,change:null,currency:quote,time:j.date+'T00:00:00Z',source:'Frankfurter · günlük referans kur'};
  },300000);
}
async function safeFx(base, quote) {try{return {ok:true,...await frankfurter(base,quote)};}catch(e){return {ok:false,error:'Kur kaynağı yanıt vermedi'};}}
async function fred(id) {
  const csv=await fetchText('https://fred.stlouisfed.org/graph/fredgraph.csv?id='+encodeURIComponent(id));
  const rows=csv.trim().split(/\r?\n/).slice(1).map(x=>x.split(',')).filter(x=>x[1]&&x[1]!=='.'&&Number.isFinite(Number(x[1])));
  if(!rows.length) throw new Error('FRED seri yok');
  const [date,raw]=rows[rows.length-1], value=Number(raw);
  if(id==='CPIAUCSL') {
    const prior=rows.find(x=>x[0]===String(Number(date.slice(0,4))-1)+date.slice(4));
    if(!prior||!Number(prior[1])) throw new Error('FRED TÜFE karşılaştırma verisi yok');
    return {value:(value/Number(prior[1])-1)*100,date,source:'FRED · ABD TÜFE yıllık değişim'};
  }
  if(id==='PAYEMS') {
    const previous=Number(rows.at(-2)?.[1]);
    if(!Number.isFinite(previous)) throw new Error('FRED istihdam karşılaştırma verisi yok');
    return {value:value-previous,date,source:'FRED / BLS · ABD tarım dışı istihdam aylık değişim (bin kişi)'};
  }
  if(id==='A191RL1Q225SBEA') return {value,date,source:'FRED / BEA · ABD reel GSYH çeyreklik büyüme, yıllıklandırılmış'};
  return {value,date,source:'FRED · ABD resmî ekonomik veri serisi'};
}
async function safeFred(id) { try{return {ok:true,...await cached('fred:'+id,()=>fred(id),3600000)};}catch(e){return {ok:false,error:'FRED serisi alınamadı: '+id};} }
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
async function getAiAnalysis(market,macro,news,ruleBased) {
  if(!process.env.OPENROUTER_API_KEY) return buildQuantFallback(market,'OpenRouter API anahtarı tanımlı değil.');
  const compactMarket=Object.fromEntries(Object.entries(market).map(([k,v])=>[k,v&&v.ok?{price:v.price,change:v.change,currency:v.currency,time:v.time}:null]));
  const compactMacro=Object.fromEntries(Object.entries(macro).map(([k,v])=>[k,v&&v.ok?{value:v.value,date:v.date,source:v.source}:null]));
  const headlines=news.slice(0,12).map((n,index)=>({index,title:n.title,summary:n.summary,source:n.source}));
  try {
    const result=await cached('ai:market-analysis-and-translation',async()=>{
      const models=['openrouter/free','nvidia/nemotron-3-ultra-550b-a55b:free','baidu/ernie-5.5-flash-preview:free'];
      let response=null, content='', lastError='AI sağlayıcısı içerik döndürmedi';
      for(const model of models) {
        try {
          const candidate=await fetchJsonPost('https://openrouter.ai/api/v1/chat/completions',{
            model,temperature:0.1,max_tokens:4500,
            provider:{sort:'throughput'},
            messages:[
              {role:'system',content:'Sen iki ayrı piyasa için hisse araştırma analistisin: Borsa İstanbul (BIST) ve ABD (NYSE/Nasdaq). Verileri asla birbirine karıştırma. Yalnızca sağlanan bistStocks ve usStocks verilerini kullan. Her piyasayı ayrı başlıkta değerlendir. Fiyat, günlük/5 günlük değişim, RSI14, SMA20/50, ATR14, 20 günlük tepe-dip ve hacim oranını dikkate al. Her hisse için AL, KADEMELİ AL, İZLE veya UZAK DUR sinyali seç; trend ve momentum desteklemiyorsa AL deme, RSI aşırı alımdaysa kovalamayı önermemelisin. Veri zayıfsa İZLE de. Önce BIST, sonra ABD için en fazla üç güçlü aday ve üç riskli hisseyi seç. Her hisse ayrı maddede: kod, karar, gerekçe, fiyat, yaklaşık destek/direnç ve ATR bazlı risk. Seviyeleri yalnızca verilen 20g tepe-dip ve ATR14 ile türet; veri yetersizse belirt. Günlükte çok yükselmiş hisseyi otomatik AL sayma; sert düşüşü de otomatik fırsat sayma. Çıktı sırası: BIST PİYASA GÖRÜNÜMÜ, BIST ALIM ADAYLARI, BIST UZAK DUR/İZLE, ABD PİYASA GÖRÜNÜMÜ, ABD ALIM ADAYLARI, ABD UZAK DUR/İZLE, RADARIN ÖZETİ. Kısa, net, maddeli Türkçe yaz. Kesin getiri vaadi veya kişiye özel portföy tavsiyesi verme. Risk ve zaman ufkunun önemli olduğunu belirt. Haberleri çevirme. Yalnızca geçerli JSON döndür: {"analysis":"satır sonları ve madde işaretleri içeren Türkçe metin","translations":[]}.'},
              {role:'user',content:JSON.stringify({market:compactMarket,macro:compactMacro,bistStocks:(market.bistStocks||[]).slice().sort((a,b)=>Math.abs(b.change1d||0)-Math.abs(a.change1d||0)).slice(0,15),usStocks:(market.usStocks||[]).slice().sort((a,b)=>Math.abs(b.change1d||0)-Math.abs(a.change1d||0)).slice(0,15),bistMovers:market.bistMovers||{},usMovers:market.usMovers||{},headlines:[],ruleBasedSummary:ruleBased})}
            ]
          },{'Authorization':'Bearer '+process.env.OPENROUTER_API_KEY,'HTTP-Referer':'https://finance-radar-ai.onrender.com','X-Title':'Finance Radar AI'});
          const message=candidate&&candidate.choices&&candidate.choices[0]&&candidate.choices[0].message;
          const rawContent=message&&message.content;
          const textContent=Array.isArray(rawContent)?rawContent.map(x=>x&&x.text?x.text:'').join(''):rawContent;
          if(textContent&&String(textContent).trim()) {response=candidate;content=String(textContent).trim();break;}
          const choice=candidate&&candidate.choices&&candidate.choices[0];
          lastError='Boş yanıt ('+model+', finish_reason='+(choice&&choice.finish_reason||'bilinmiyor')+', completion_tokens='+((candidate.usage&&candidate.usage.completion_tokens)||0)+')';
        } catch(err) {lastError=String(err&&err.message||err).slice(0,160);if(lastError.includes('429')||/rate limit|quota/i.test(lastError))break;}
      }
      if(!content)throw new Error(lastError);
      let parsed;
      try{parsed=JSON.parse(String(content).trim());}
      catch(e){const raw=String(content),first=raw.indexOf('{'),last=raw.lastIndexOf('}');if(first>=0&&last>first)parsed=JSON.parse(raw.slice(first,last+1));else throw new Error('AI yanıtı JSON biçiminde değil');}
      if(!parsed.analysis)throw new Error('AI yanıtında analiz alanı boş'); return {analysis:String(parsed.analysis),translations:Array.isArray(parsed.translations)?parsed.translations:[]};
    },3600000);
    return {status:'ok',headline:'AI piyasa değerlendirmesi',text:result.analysis,translations:result.translations,source:'OpenRouter · ücretsiz model',updatedAt:new Date().toISOString()};
  } catch(e) {
    console.warn('[ai] analysis/translation failed:',e&&e.message?String(e.message).slice(0,140):'unknown');
    return buildQuantFallback(market,'AI bağlantı hatası: '+(e&&e.message?String(e.message).slice(0,120):'AI isteği başarısız'));
  }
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
  const [vals,bistResults,usResults]=await Promise.all([
    mapLimit(keys,12,k=>safeYahoo(symbols[k])),
    mapLimit(bistSymbols,10,async x=>({...await safeYahooStock(x.symbol),name:x.name})),
    mapLimit(usSymbols,10,async x=>({...await safeYahooStock(x.symbol),name:x.name}))
  ]);
  const market={}; keys.forEach((k,i)=>market[k]=vals[i]);
  const rankMovers=rows=>rows.filter(x=>x&&x.ok&&Number.isFinite(x.change1d)).sort((a,b)=>b.change1d-a.change1d);
  market.bistStocks=bistResults.filter(x=>x&&x.ok); market.usStocks=usResults.filter(x=>x&&x.ok); market.stocks=market.bistStocks;
  market.bistMovers={gainers:rankMovers(bistResults).slice(0,10),losers:rankMovers(bistResults).slice(-10).reverse(),coverage:market.bistStocks.length,total:bistSymbols.length};
  market.usMovers={gainers:rankMovers(usResults).slice(0,10),losers:rankMovers(usResults).slice(-10).reverse(),coverage:market.usStocks.length,total:usSymbols.length};
  const [fxResults,newsResults,macroResults]=await Promise.all([
    Promise.allSettled([safeFx('USD','TRY'),safeFx('EUR','TRY')]),
    Promise.allSettled([
      cached('rss:bloomberght',()=>rss('https://www.bloomberght.com/rss/tum-haberler.xml','Bloomberg HT · Türkçe'),300000),
      cached('rss:trt-ekonomi',()=>rss('https://www.trthaber.com/ekonomi_articles.rss','TRT Haber Ekonomi · Türkçe'),300000),
      cached('rss:bbc-turkce',()=>rss('https://feeds.bbci.co.uk/turkce/rss.xml','BBC Türkçe'),300000),

    ]),
    Promise.allSettled([
      safeFred('CPIAUCSL'),safeFred('FEDFUNDS'),safeFred('UNRATE'),safeFred('DGS10'),
      safeEcb('FM','D.U2.EUR.4F.KR.DFR.LEV','Euro Bölgesi mevduat faizi'),safeEcb('HICP','M.U2.N.000000.4D0.ANR','Euro Bölgesi yıllık enflasyonu'),
      safeTurkeyCpi(),safeFred('A191RL1Q225SBEA'),safeFred('PAYEMS'),safeFred('ICSA'),safeFred('T10Y2Y'),safeFred('PCEPI'),safeFred('INDPRO'),safeFred('RSAFS'),safeFred('UMCSENT'),
      safeWorldBank('NY.GDP.MKTP.KD.ZG','GSYH büyümesi'),safeWorldBank('SL.UEM.TOTL.ZS','işsizlik oranı'),safeWorldBank('BN.CAB.XOKA.GD.ZS','cari denge / GSYH')
    ])
  ]);
  const usdtry=fxResults[0],eurtry=fxResults[1];
  const rawNews=newsResults.flatMap(r=>r.status==='fulfilled'?r.value:[]).sort((a,b)=>new Date(b.published)-new Date(a.published)).filter((x,i,a)=>a.findIndex(y=>y.link===x.link)===i).slice(0,12);
  const news=rawNews.map(n=>({...n,translatedTitle:n.title,translatedSummary:n.summary||'',translationStatus:'pending'}));
  market.usdtry=usdtry.status==='fulfilled'?usdtry.value:{ok:false};
  market.eurtry=eurtry.status==='fulfilled'?eurtry.value:{ok:false};
  const mr=macroResults;
  const macro={cpi:mr[0].status==='fulfilled'?mr[0].value:{ok:false},fedFunds:mr[1].status==='fulfilled'?mr[1].value:{ok:false},unemployment:mr[2].status==='fulfilled'?mr[2].value:{ok:false},treasury10y:mr[3].status==='fulfilled'?mr[3].value:{ok:false},euroRate:mr[4].status==='fulfilled'?mr[4].value:{ok:false},euroInflation:mr[5].status==='fulfilled'?mr[5].value:{ok:false},turkeyInflation:mr[6].status==='fulfilled'?mr[6].value:{ok:false},usGdp:mr[7].status==='fulfilled'?mr[7].value:{ok:false},usPayroll:mr[8].status==='fulfilled'?mr[8].value:{ok:false},usClaims:mr[9].status==='fulfilled'?mr[9].value:{ok:false},usCurve:mr[10].status==='fulfilled'?mr[10].value:{ok:false},usPce:mr[11].status==='fulfilled'?mr[11].value:{ok:false},usIndustrialProduction:mr[12].status==='fulfilled'?mr[12].value:{ok:false},usRetailSales:mr[13].status==='fulfilled'?mr[13].value:{ok:false},usSentiment:mr[14].status==='fulfilled'?mr[14].value:{ok:false},turkeyGdp:mr[15].status==='fulfilled'?mr[15].value:{ok:false},turkeyUnemployment:mr[16].status==='fulfilled'?mr[16].value:{ok:false},turkeyCurrentAccount:mr[17].status==='fulfilled'?mr[17].value:{ok:false}};
  const analysis=buildMarketAssessment(market,macro);
  const translatedNews=news.map(n=>({...n,translatedTitle:n.title,translatedSummary:n.summary||'',translationStatus:'ok',translationError:''}));
  getAiAnalysis(market,macro,news,analysis).then(ai=>{latestAiAnalysis=ai;if(dashboardData){dashboardData={...dashboardData,aiAnalysis:ai};cache.set('dashboard',{value:dashboardData,at:dashboardAt});}}).catch(err=>console.warn('[ai] background analysis failed:',String(err&&err.message||err).slice(0,140)));
  return {updatedAt:new Date().toISOString(),market,news:translatedNews,macro,analysis,aiAnalysis:latestAiAnalysis,newsStatus:translatedNews.length?'ok':'unavailable'};
}
let calendarCache={at:0,value:null};
async function getEconomicCalendar() {
  if(calendarCache.value&&Date.now()-calendarCache.at<900000) return calendarCache.value;
  const rows=await fetchJson('https://biquote.io/api/calendar/upcoming?limit=100&countries=TR,US&importance=medium');
  if(!Array.isArray(rows)) throw new Error('Takvim kaynağı beklenmeyen yanıt verdi');
  const valid=rows.filter(x=>x&&['TR','US'].includes(x.countryCode)&&x.name&&x.time)
    .sort((a,b)=>new Date(a.time)-new Date(b.time));
  const value={updatedAt:new Date().toISOString(),source:'biquote economic calendar · upstream schedule',turkey:valid.filter(x=>x.countryCode==='TR'),us:valid.filter(x=>x.countryCode==='US')};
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
server.listen(PORT,'0.0.0.0',()=>{console.log('Finance Radar listening on '+PORT);refreshDashboard();});
