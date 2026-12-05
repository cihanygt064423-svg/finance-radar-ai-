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
async function fetchJsonPost(url, body, headers={}) {
  const r=await fetch(url,{method:'POST',signal:AbortSignal.timeout(20000),headers:{'Content-Type':'application/json','User-Agent':'FinanceRadarAI/1.0',...headers},body:JSON.stringify(body)});
  if(!r.ok) throw new Error('HTTP '+r.status);
  return r.json();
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
  if(!process.env.AZURE_TRANSLATOR_KEY || !process.env.AZURE_TRANSLATOR_REGION) {
    throw new Error('Azure Translator anahtarı ve bölgesi gerekli; ücretsiz F0 katmanı kullanılabilir');
  }
  return cached('tr:'+clean,async()=>{
    const url='https://api.cognitive.microsofttranslator.com/translate?api-version=3.0&to=tr';
    const result=await fetchJsonPost(url,[{Text:clean.slice(0,4500)}],{
      'Ocp-Apim-Subscription-Key':process.env.AZURE_TRANSLATOR_KEY,
      'Ocp-Apim-Subscription-Region':process.env.AZURE_TRANSLATOR_REGION
    });
    const translated=result&&result[0]&&result[0].translations&&result[0].translations[0]&&result[0].translations[0].text;
    if(!translated) throw new Error('Azure Translator boş yanıt verdi');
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
async function getAiAnalysis(market,macro,news,ruleBased) {
  if(!process.env.OPENROUTER_API_KEY) return {status:'needs_key',headline:'Gerçek AI analizi etkin değil',details:['OpenRouter ücretsiz model erişimi için OPENROUTER_API_KEY gerekiyor.','Anahtar eklenene kadar aşağıdaki kural tabanlı piyasa özeti gösterilir.'],source:'OpenRouter · ücretsiz model yönlendiricisi'};
  const compactMarket=Object.fromEntries(Object.entries(market).map(([k,v])=>[k,v&&v.ok?{price:v.price,change:v.change,currency:v.currency,time:v.time}:null]));
  const compactMacro=Object.fromEntries(Object.entries(macro).map(([k,v])=>[k,v&&v.ok?{value:v.value,date:v.date,source:v.source}:null]));
  const headlines=news.slice(0,8).map(n=>({title:n.translatedTitle||n.title,summary:n.translatedSummary||n.summary,source:n.source}));
  try {
    const response=await cached('ai:market-analysis',async()=>{
      const result=await fetchJsonPost('https://openrouter.ai/api/v1/chat/completions',{
        model:'openrouter/free',
        temperature:0.2,
        max_tokens:650,
        messages:[
          {role:'system',content:'Sen finansal piyasa analistisin. Yalnızca verilen verilerden Türkçe, kısa ve dengeli bir piyasa değerlendirmesi üret. Veri olmayan konuda çıkarım yapma. Fiyat yönü, risk iştahı, döviz/emtia ilişkisi ve makro görünümü değerlendir. Haber başlıklarını doğrulanmış gerçek gibi değil, kaynak başlığı olarak ele al. Yatırım tavsiyesi, kesin tahmin veya al-sat emri verme. Yanıtı 3-5 kısa paragraf olarak yaz.'},
          {role:'user',content:JSON.stringify({market:compactMarket,macro:compactMacro,headlines,ruleBasedSummary:ruleBased})}
        ]
      },{'Authorization':'Bearer '+process.env.OPENROUTER_API_KEY,'HTTP-Referer':'https://finance-radar-ai.onrender.com','X-Title':'Finance Radar AI'});
      const content=result&&result.choices&&result.choices[0]&&result.choices[0].message&&result.choices[0].message.content;
      if(!content)throw new Error('AI sağlayıcısından boş yanıt');
      return String(content).trim();
    },900000);
    return {status:'ok',headline:'AI piyasa değerlendirmesi',text:response,source:'OpenRouter · seçilen ücretsiz model',updatedAt:new Date().toISOString()};
  } catch(e) {
    console.warn('[ai] analysis failed:',e&&e.message?String(e.message).slice(0,140):'unknown');
    return {status:'error',headline:'AI analizi şu anda üretilemedi',details:['OpenRouter isteği başarısız oldu; kural tabanlı özet kullanılabilir.'],error:e&&e.message?String(e.message).slice(0,120):'AI isteği başarısız'};
  }
}
async function allData() {
  const symbols={
    bist100:'XU100.IS', gold:'GC=F', silver:'SI=F', copper:'HG=F', brent:'BZ=F', wti:'CL=F', natgas:'NG=F',
    sp500:'^GSPC', nasdaq:'^IXIC', dow:'^DJI', russell:'^RUT', dax:'^GDAXI', ftse:'^FTSE', nikkei:'^N225', shanghai:'000001.SS',
    vix:'^VIX', eurusd:'EURUSD=X', gbpusd:'GBPUSD=X', usdjpy:'JPY=X', dxy:'DX-Y.NYB', btc:'BTC-USD', eth:'ETH-USD'
  };
  const keys=Object.keys(symbols);
  const vals=await mapLimit(keys,6,k=>safeYahoo(symbols[k]));
  const market={}; keys.forEach((k,i)=>market[k]=vals[i]);
  const [fxResults,newsResults,macroResults]=await Promise.all([
    Promise.allSettled([safeFx('USD','TRY'),safeFx('EUR','TRY')]),
    Promise.allSettled([
      cached('rss:cnbc',()=>rss('https://www.cnbc.com/id/100003114/device/rss/rss.html','CNBC'),300000),
      cached('rss:bbc',()=>rss('https://feeds.bbci.co.uk/news/business/rss.xml','BBC Business'),300000),
      cached('rss:google-tr',()=>rss('https://news.google.com/rss/search?q=borsa+OR+enflasyon+OR+faiz+OR+alt%C4%B1n+OR+petrol+OR+Fed&hl=tr&gl=TR&ceid=TR%3Atr','Google News · Türkçe'),300000)
    ]),
    Promise.allSettled([
      safeFred('CPIAUCSL'),safeFred('FEDFUNDS'),safeFred('UNRATE'),safeFred('DGS10'),
      safeEcb('FM','D.U2.EUR.4F.KR.DFR.LEV','Euro Bölgesi mevduat faizi'),safeEcb('HICP','M.U2.N.000000.4D0.ANR','Euro Bölgesi yıllık enflasyonu'),
      safeEvds('TP.APIFON4',0),safeTurkeyCpi(),safeFred('A191RL1Q225SBEA'),safeFred('PAYEMS'),
      safeFred('ICSA'),safeFred('T10Y2Y'),safeFred('PCEPI'),safeFred('INDPRO'),safeFred('RSAFS'),safeFred('UMCSENT')
    ])
  ]);
  const usdtry=fxResults[0],eurtry=fxResults[1],cnbc=newsResults[0],bbc=newsResults[1];
  const rawNews=[...(cnbc.status==='fulfilled'?cnbc.value:[]),...(bbc.status==='fulfilled'?bbc.value:[]),...(newsResults[2].status==='fulfilled'?newsResults[2].value:[])].sort((a,b)=>new Date(b.published)-new Date(a.published)).filter((x,i,a)=>a.findIndex(y=>y.link===x.link)===i).slice(0,10);
  const news=await mapLimit(rawNews,1,async n=>{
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
      const reason=error&&error.message?String(error.message):'Çeviri yapılamadı';
      return {...n,translatedTitle:n.title,translatedSummary:n.summary||'Bu haberin Türkçe özeti şu anda alınamıyor.',translationStatus:'unavailable',translationError:reason};
    }
  });
  market.usdtry=usdtry.status==='fulfilled'?usdtry.value:{ok:false};
  market.eurtry=eurtry.status==='fulfilled'?eurtry.value:{ok:false};
  const mr=macroResults;
  const macro={cpi:mr[0].status==='fulfilled'?mr[0].value:{ok:false},fedFunds:mr[1].status==='fulfilled'?mr[1].value:{ok:false},unemployment:mr[2].status==='fulfilled'?mr[2].value:{ok:false},treasury10y:mr[3].status==='fulfilled'?mr[3].value:{ok:false},euroRate:mr[4].status==='fulfilled'?mr[4].value:{ok:false},euroInflation:mr[5].status==='fulfilled'?mr[5].value:{ok:false},turkeyFunding:mr[6].status==='fulfilled'?mr[6].value:{ok:false},turkeyInflation:mr[7].status==='fulfilled'?mr[7].value:{ok:false},usGdp:mr[8].status==='fulfilled'?mr[8].value:{ok:false},usPayroll:mr[9].status==='fulfilled'?mr[9].value:{ok:false},usClaims:mr[10].status==='fulfilled'?mr[10].value:{ok:false},usCurve:mr[11].status==='fulfilled'?mr[11].value:{ok:false},usPce:mr[12].status==='fulfilled'?mr[12].value:{ok:false},usIndustrialProduction:mr[13].status==='fulfilled'?mr[13].value:{ok:false},usRetailSales:mr[14].status==='fulfilled'?mr[14].value:{ok:false},usSentiment:mr[15].status==='fulfilled'?mr[15].value:{ok:false}};
  const analysis=buildMarketAssessment(market,macro);
  const aiAnalysis=await getAiAnalysis(market,macro,news,analysis);
  return {updatedAt:new Date().toISOString(),market,news,macro,analysis,aiAnalysis,newsStatus:news.length?'ok':'unavailable'};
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
