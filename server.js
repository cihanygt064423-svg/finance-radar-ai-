const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const PORT = Number(process.env.PORT || 10000);
const cache = new Map();
const TTL = 60_000;

async function fetchText(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'Mozilla/5.0 FinanceRadarAI/1.0', 'Accept': 'application/json,text/xml,text/csv,*/*' } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.text();
}
async function fetchJson(url) { return JSON.parse(await fetchText(url)); }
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
async function translateToTurkish(text) {
  const clean=String(text||'').trim();
  if(!clean) return '';
  return cached('tr:'+clean,async()=>{
    const primaryText=clean.slice(0,700);
    try {
      const url='https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=tr&dt=t&q='+encodeURIComponent(primaryText);
      const data=await fetchJson(url);
      const translated=Array.isArray(data[0])?data[0].map(x=>x[0]||'').join(''):'';
      if(translated) return translated;
      console.warn('[translation] Google returned empty result');
    } catch(e) {
      console.warn('[translation] Google API host failed:',e && e.message ? String(e.message).slice(0,120) : 'unknown');
    }
    try {
      const alternate='https://translate.google.com/translate_a/single?client=gtx&sl=auto&tl=tr&dt=t&q='+encodeURIComponent(primaryText);
      const data=await fetchJson(alternate);
      const translated=Array.isArray(data[0])?data[0].map(x=>x[0]||'').join(''):'';
      if(translated) return translated;
      console.warn('[translation] Google alternate host returned empty result');
    } catch(e) {
      console.warn('[translation] Google alternate host failed:',e && e.message ? String(e.message).slice(0,120) : 'unknown');
    }
    let fallbackText='';
    for(const ch of clean) {
      if(Buffer.byteLength(fallbackText+ch,'utf8')>400) break;
      fallbackText+=ch;
    }
    if(!fallbackText) throw new Error('Çevrilecek metin boş');
    const fallback='https://api.mymemory.translated.net/get?q='+encodeURIComponent(fallbackText)+'&langpair=en%7Ctr';
    let data;
    try {
      data=await fetchJson(fallback);
    } catch(e) {
      console.warn('[translation] MyMemory request failed:',e && e.message ? String(e.message).slice(0,120) : 'unknown');
      throw new Error('Çeviri sağlayıcılarına ulaşılamadı');
    }
    const translated=data && data.responseData && data.responseData.translatedText;
    if(!translated || Number(data.responseStatus)!==200) {
      console.warn('[translation] MyMemory rejected request:',data && data.responseStatus, data && data.responseDetails ? String(data.responseDetails).slice(0,120) : '');
      throw new Error('MyMemory çeviri yanıtı geçersiz');
    }
    return translated;
  },86400000);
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
async function safeFred(id) { try{return {ok:true,...await cached('fred:'+id,()=>fred(id),3600000)};}catch(e){return {ok:false};} }
async function mapLimit(items, limit, fn) {
  const out=new Array(items.length); let next=0;
  await Promise.all(Array.from({length:Math.min(limit,items.length)},async()=>{while(true){const i=next++;if(i>=items.length)break;out[i]=await fn(items[i],i);}}));
  return out;
}
function buildMarketAssessment(market,macro) {
  const items=[];
  const add=(label,key)=>{const x=market[key];if(x&&x.ok&&Number.isFinite(x.change))items.push({label,change:x.change});};
  add('BIST 100','bist100');add('S&P 500','sp500');add('Nasdaq','nasdaq');add('DAX','dax');add('Ons altın','gold');add('Brent petrol','brent');add('Bitcoin','btc');
  if(!items.length)return {status:'insufficient',headline:'Yeterli piyasa verisi yok',details:['Değerlendirme için günlük değişim bilgisi bulunan en az bir piyasa göstergesi gerekli.'],method:'Şeffaf yön genişliği kuralları; üretken yapay zekâ değildir.'};
  const positive=items.filter(x=>x.change>0.10), negative=items.filter(x=>x.change< -0.10), neutral=items.length-positive.length-negative.length;
  const best=[...items].sort((a,b)=>b.change-a.change)[0],worst=[...items].sort((a,b)=>a.change-b.change)[0];
  const tone=positive.length>=Math.ceil(items.length*0.6)?'pozitif ağırlıklı':negative.length>=Math.ceil(items.length*0.6)?'negatif ağırlıklı':'karma / yön birliği zayıf';
  const details=[`Günlük yön: ${positive.length} gösterge yükselişte, ${negative.length} düşüşte, ${neutral} yatay (toplam ${items.length}).`,`En güçlü günlük değişim: ${best.label} (${best.change>=0?'+':''}${best.change.toFixed(2)}%).`,`En zayıf günlük değişim: ${worst.label} (${worst.change>=0?'+':''}${worst.change.toFixed(2)}%).`];
  if(macro.fedFunds&&macro.fedFunds.ok)details.push(`Son mevcut efektif federal fonlama faizi verisi: %${macro.fedFunds.value} (${macro.fedFunds.date}); açıklanma gecikmesi olabilir.`);
  return {status:'ok',headline:`Gösterge dağılımı: ${tone}`,details,method:'Varlıklar eşit sayılır; günlük değişim yönü esas alınır. Kural tabanlıdır, haberleri yorumlamaz ve yatırım tavsiyesi değildir.'};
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
    return {ok:false,error:'Türkiye TÜFE verisi alınamadı'};
  }
}
async function allData() {
  const symbols={
    bist100:'XU100.IS', gold:'GC=F', brent:'BZ=F', sp500:'^GSPC',
    nasdaq:'^IXIC', dax:'^GDAXI', eurusd:'EURUSD=X', dxy:'DX-Y.NYB', btc:'BTC-USD', eth:'ETH-USD'
  };
  const keys=Object.keys(symbols);
  const vals=await Promise.all(keys.map(k=>safeYahoo(symbols[k])));
  const market={}; keys.forEach((k,i)=>market[k]=vals[i]);
  const [usdtry,eurtry,cnbc,bbc,cpi,fed,unemp,yield10,ecbRate,ecbInflation,trAofm,trCpi,gdp,payroll]=await Promise.allSettled([
    safeFx('USD','TRY'),safeFx('EUR','TRY'),
    cached('rss:cnbc',()=>rss('https://www.cnbc.com/id/100003114/device/rss/rss.html','CNBC'),300000),
    cached('rss:bbc',()=>rss('https://feeds.bbci.co.uk/news/business/rss.xml','BBC Business'),300000),
    safeFred('CPIAUCSL'),safeFred('FEDFUNDS'),safeFred('UNRATE'),safeFred('DGS10'),
    safeEcb('FM','D.U2.EUR.4F.KR.DFR.LEV','Euro Bölgesi mevduat faizi'),safeEcb('HICP','M.U2.N.000000.4D0.ANR','Euro Bölgesi yıllık enflasyonu'),
    safeEvds('TP.APIFON4',0),safeTurkeyCpi(),
    safeFred('A191RL1Q225SBEA'),safeFred('PAYEMS')
  ]);
  const rawNews=[...(cnbc.status==='fulfilled'?cnbc.value:[]),...(bbc.status==='fulfilled'?bbc.value:[])].sort((a,b)=>new Date(b.published)-new Date(a.published)).slice(0,8);
  const news=await mapLimit(rawNews,2,async n=>{
    const marker='\n\n###SUMMARY###\n';
    const title=String(n.title||'').trim().slice(0,180);
    const summary=String(n.summary||'').trim().slice(0,200);
    const combined=summary?title+marker+summary:title;
    try {
      const translated=await translateToTurkish(combined);
      const markerAt=translated.indexOf('###SUMMARY###');
      const translatedTitle=(markerAt>=0?translated.slice(0,markerAt):translated).trim();
      const translatedSummary=markerAt>=0?translated.slice(markerAt+'###SUMMARY###'.length).trim():'';
      console.info('[translation] item translated', {source:n.source,summary:!!translatedSummary});
      return {...n,translatedTitle:translatedTitle||'Haber başlığı çevrilemedi',translatedSummary:translatedSummary||'Türkçe özet mevcut değil.',translationStatus:translatedTitle?(translatedSummary?'ok':'partial'):'unavailable'};
    } catch(error) {
      console.warn('[translation] item failed', {source:n.source,error:error&&error.message?String(error.message).slice(0,120):'unknown'});
      return {...n,translatedTitle:'Haber başlığı Türkçeye çevrilemedi',translatedSummary:'Bu haberin Türkçe özeti şu anda alınamıyor.',translationStatus:'unavailable'};
    }
  });
  market.usdtry=usdtry.status==='fulfilled'?usdtry.value:{ok:false};
  market.eurtry=eurtry.status==='fulfilled'?eurtry.value:{ok:false};
  const macro={cpi:cpi.status==='fulfilled'?cpi.value:{ok:false},fedFunds:fed.status==='fulfilled'?fed.value:{ok:false},unemployment:unemp.status==='fulfilled'?unemp.value:{ok:false},treasury10y:yield10.status==='fulfilled'?yield10.value:{ok:false},euroRate:ecbRate.status==='fulfilled'?ecbRate.value:{ok:false},euroInflation:ecbInflation.status==='fulfilled'?ecbInflation.value:{ok:false},turkeyFunding:trAofm.status==='fulfilled'?trAofm.value:{ok:false},turkeyInflation:trCpi.status==='fulfilled'?trCpi.value:{ok:false},usGdp:gdp.status==='fulfilled'?gdp.value:{ok:false},usPayroll:payroll.status==='fulfilled'?payroll.value:{ok:false}};
  const analysis=buildMarketAssessment(market,macro);
  return {updatedAt:new Date().toISOString(),market,news,macro,analysis,newsStatus:news.length?'ok':'unavailable'};
}
const server=http.createServer(async(req,res)=>{
  const headers={'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Access-Control-Allow-Origin':'*'};
  if(req.url==='/health'){res.writeHead(200,{'Content-Type':'text/plain'});return res.end('ok');}
  if(req.url==='/api/market'||req.url==='/api/dashboard'){
    try{const data=await cached('dashboard',allData,60000);res.writeHead(200,headers);return res.end(JSON.stringify(data));}
    catch(e){res.writeHead(502,headers);return res.end(JSON.stringify({error:'Veri servisi geçici olarak yanıt vermedi'}));}
  }
  const pathname=req.url.split('?')[0], file=pathname==='/'?'index.html':path.basename(pathname);
  const filePath=path.join(__dirname,'public',file);
  fs.readFile(filePath,(err,body)=>{if(err){res.writeHead(404);return res.end('Not found');}res.writeHead(200,{'Content-Type':file.endsWith('.html')?'text/html; charset=utf-8':'application/octet-stream'});res.end(body);});
});
server.listen(PORT,'0.0.0.0',()=>console.log('Finance Radar listening on '+PORT));
