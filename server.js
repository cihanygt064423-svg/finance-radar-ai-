const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const PORT = Number(process.env.PORT || 10000);
const cache = new Map();
const TTL = 60_000;
let dashboardData = null;
let dashboardAt = 0;
let dashboardRefreshing = false;
let dashboardWaiters = [];
let latestAiAnalysis = {status:'pending',headline:'Hisse senedi AI analizi hazırlanıyor',text:'BIST ve ABD hisse verileri yüklenirken AI raporu hazırlanıyor.'};
let lastSuccessfulAiAnalysis = null;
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

async function fetchText(url, timeoutMs=10000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': 'Mozilla/5.0 FinanceRadarAI/1.0', 'Accept': 'application/json,text/xml,text/csv,*/*' } });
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
    const q=r.indicators.quote[0], timestamps=r.timestamp||[], closes=q.close||[];
    const regular=r.meta.currentTradingPeriod&&r.meta.currentTradingPeriod.regular;
    const nowSeconds=Math.floor(Date.now()/1000);
    const rows=closes.map((close,i)=>({close,time:timestamps[i]}))
      .filter(x=>Number.isFinite(x.close)&&Number.isFinite(x.time));
    const completed=regular&&Number.isFinite(regular.start)&&Number.isFinite(regular.end)&&nowSeconds<regular.end
      ? rows.filter(x=>x.time<regular.start) : rows;
    if(!completed.length) throw new Error('Tamamlanmış günlük endeks kapanışı yok');
    const last=completed.at(-1), previous=completed.at(-2);
    const price=last.close, prev=previous&&previous.close;
    return {price,change:Number.isFinite(prev)&&prev!==0?(price-prev)/prev*100:null,currency:r.meta.currency||'',time:new Date(last.time*1000).toISOString(),source:'Yahoo Finance · tamamlanmış son günlük kapanış (canlı fiyat değildir)'};
  },60_000);
}
async function safeYahoo(symbol) { try { return {ok:true,...await yahoo(symbol)}; } catch(e) { return {ok:false,error:'Kaynak şu an yanıt vermedi'}; } }

async function xausSpot() {
  return cached('xaus:spot-try-gram',async()=>{
    const j=await fetchJson('https://xaus.com/api/v1/spot?currency=TRY&unit=gram&compact=1');
    const updated=Date.parse(j.updated_at||'');
    const age=Date.now()-updated;
    if(!j||j.data_state?.status!=='fresh'||j.fx_stale===true||!Number.isFinite(updated)||age< -60000||age>5*60_000) {
      throw new Error('Spot veya USD/TRY dönüşüm verisi güncel değil');
    }
    const gold=Number(j.xau&&j.xau.price);
    const silverUsd=Number(j.silver_usd_oz);
    const fx=Number(j.fx_rate);
    const silver=silverUsd*fx/31.1034768;
    if(!Number.isFinite(gold)||gold<=0||!Number.isFinite(silver)||silver<=0||!Number.isFinite(fx)||fx<=0) {
      throw new Error('Spot metal verisi geçersiz');
    }
    return {gold,silver,updatedAt:j.price_as_of||j.data_state?.as_of||j.updated_at,generatedAt:j.updated_at,source:'XAUS spot · orta piyasa · TRY/gram'};
  },60000);
}
async function safeGramGold(){
  try { const j=await xausSpot(); return {ok:true,price:j.gold,change:null,time:j.updatedAt,source:j.source}; }
  catch(e) { console.error('[metals] gold spot unavailable:',String(e.message||e)); return {ok:false,error:'Güncel spot altın verisi alınamadı'}; }
}
async function safeGramSilver(){
  try { const j=await xausSpot(); return {ok:true,price:j.silver,change:null,time:j.generatedAt,source:j.source}; }
  catch(e) { console.error('[metals] silver spot unavailable:',String(e.message||e)); return {ok:false,error:'Güncel spot gümüş verisi alınamadı'}; }
}


async function yahooStock(symbol) {
  return cached('stock:'+symbol,async()=>{
    const url='https://query1.finance.yahoo.com/v8/finance/chart/'+encodeURIComponent(symbol)+'?range=3y&interval=1d';
    const j=await fetchJson(url),r=j.chart&&j.chart.result&&j.chart.result[0];
    if(!r) throw new Error('Hisse verisi yok');
    const q=r.indicators.quote[0], opens=q.open||[], closes=q.close||[], highs=q.high||[], lows=q.low||[], volumes=q.volume||[], adjustedCloses=r.indicators.adjclose&&r.indicators.adjclose[0]&&r.indicators.adjclose[0].adjclose||[], timestamps=r.timestamp||[];
    // Gün içindeki tamamlanmamış günlük mumu teknik göstergelere dahil etme.
    const regular=r.meta.currentTradingPeriod&&r.meta.currentTradingPeriod.regular;
    const nowSeconds=Math.floor(Date.now()/1000);
    const rows=closes.map((c,i)=>({o:opens[i],c,h:highs[i],l:lows[i],v:volumes[i],t:timestamps[i]})).filter(x=>Number.isFinite(x.o)&&x.o>0&&Number.isFinite(x.c)&&x.c>0&&Number.isFinite(x.h)&&Number.isFinite(x.l)&&x.h>=x.l&&x.o>=x.l&&x.o<=x.h&&x.c>=x.l&&x.c<=x.h&&Number.isFinite(x.t)).sort((a,b)=>a.t-b.t);
    const uniqueRows=rows.filter((x,i)=>i===0||x.t!==rows[i-1].t);
    const completedRows=regular&&Number.isFinite(regular.start)&&Number.isFinite(regular.end)&&nowSeconds<regular.end
      ? uniqueRows.filter(x=>x.t<regular.start) : uniqueRows;
    if(completedRows.length<50) throw new Error('Teknik analiz için yetersiz tamamlanmış günlük geçmiş');
    const cs=completedRows.map(x=>x.c),last=cs.at(-1),prev=cs.at(-2),sma=n=>cs.slice(-n).reduce((a,b)=>a+b,0)/n;
    // Wilder RSI(14): ilk 14 fiyat değişiminde SMA tohumu, devamında Wilder yumuşatması.
    const diffs=cs.slice(1).map((v,i)=>v-cs[i]);
    const gains=diffs.map(v=>Math.max(v,0)),losses=diffs.map(v=>Math.max(-v,0));
    let avgGain=gains.slice(0,14).reduce((a,b)=>a+b,0)/14;
    let avgLoss=losses.slice(0,14).reduce((a,b)=>a+b,0)/14;
    for(let i=14;i<gains.length;i++){avgGain=((avgGain*13)+gains[i])/14;avgLoss=((avgLoss*13)+losses[i])/14;}
    const rsi=avgGain===0&&avgLoss===0?50:avgLoss===0?100:100-100/(1+avgGain/avgLoss);
    // Wilder ATR(14), aynı RMA yumuşatma yöntemi.
    const trs=completedRows.slice(1).map((x,i)=>Math.max(x.h-x.l,Math.abs(x.h-completedRows[i].c),Math.abs(x.l-completedRows[i].c)));
    let atr=trs.slice(0,14).reduce((a,b)=>a+b,0)/14;
    for(let i=14;i<trs.length;i++)atr=((atr*13)+trs[i])/14;
    const vs=completedRows.slice(-21,-1).map(x=>x.v).filter(Number.isFinite),vol=completedRows.at(-1).v,volAvg=vs.reduce((a,b)=>a+b,0)/Math.max(1,vs.length);
    const lastBarTimestamp=completedRows.at(-1).t;
    const isBistSymbol=String(symbol).toUpperCase().endsWith('.IS');
    const providerCurrency=String(r.meta.currency||'').toUpperCase();
    const currency=providerCurrency||(isBistSymbol?'TRY':'USD');
    const providerSymbol=String(r.meta.symbol||'').toUpperCase();
    const quoteType=String(r.meta.quoteType||'').toUpperCase();
    const providerName=String(r.meta.longName||r.meta.shortName||'');
    const exchangeName=String(r.meta.exchangeName||'');
    const exchangeValid=isBistSymbol?/^(IST|ISTANBUL|BIST)$/i.test(exchangeName):/^(NMS|NYQ|NASDAQ|NYSE)/i.test(exchangeName);
    const currencyValid=providerCurrency===(isBistSymbol?'TRY':'USD');
    const identityValid=providerSymbol===String(symbol).toUpperCase()&&(!quoteType||quoteType==='EQUITY')&&exchangeValid&&currencyValid;
    const securityTypeVerified=quoteType==='EQUITY'||(!quoteType&&identityValid);
    const securityTypeSource=quoteType==='EQUITY'?'Yahoo Finance quoteType=EQUITY':(!quoteType&&identityValid?'Önceden tanımlı hisse evreni + tam sembol/borsa/para birimi eşleşmesi':'Doğrulanamadı');
    const independentPriceVerified=false;
    const priceHistory=completedRows.slice(-750).map(x=>{const i=timestamps.indexOf(x.t),adj=Number(adjustedCloses[i]),factor=Number.isFinite(adj)&&x.c>0?adj/x.c:1;return {time:new Date(x.t*1000).toISOString(),open:Number((x.o*factor).toFixed(8)),price:Number((x.c*factor).toFixed(8)),volume:Number.isFinite(x.v)?x.v:null,adjusted:factor!==1};});
    return {symbol,price:last,change1d:prev?(last/prev-1)*100:null,change5d:cs.length>5?(last/cs.at(-6)-1)*100:null,source:'Yahoo Finance · tamamlanmış son günlük mum kapanışı (canlı fiyat değildir)',providerSymbol,providerName,providerCurrency,quoteType,exchangeName,exchangeValid,currencyValid,identityValid,securityTypeVerified,securityTypeSource,independentPriceVerified,rsi14:Number(rsi.toFixed(1)),rsiMethod:'Wilder RSI(14)',sma20:Number(sma(20).toFixed(4)),sma50:cs.length>=50?Number(sma(50).toFixed(4)):null,atr14:Number(atr.toFixed(4)),atrMethod:'Wilder ATR(14)',volumeRatio:volAvg?Number((vol/volAvg).toFixed(2)):null,high20:Number(Math.max(...completedRows.slice(-20).map(x=>x.h)).toFixed(4)),low20:Number(Math.min(...completedRows.slice(-20).map(x=>x.l)).toFixed(4)),currency,time:new Date(lastBarTimestamp*1000).toISOString(),priceHistory};
  },300000);
}
async function safeYahooStock(symbol) {try{return {ok:true,...await yahooStock(symbol)};}catch(e){return {ok:false,symbol,error:'Hisse verisi şu an alınamadı'};}}


// DataCedar bağımsız günlük kapanış doğrulaması.
// Explorer planı: en fazla 3 sembol/istek ve 1 istek/sn. Tüm evren arka planda taranır.
let dataCedarStatus = {
  configured: !!process.env.DATACEDAR_API_KEY,
  state: process.env.DATACEDAR_API_KEY ? 'pending' : 'missing_key',
  provider: 'DataCedar',
  startedAt: null,
  completedAt: null,
  checked: 0,
  verified: 0,
  mismatched: 0,
  unavailable: 0,
  total: 0,
  lastError: ''
};
let dataCedarRunning = false;
let dataCedarLastRun = 0;
const dataCedarChecks = new Map();
let dataCedarPromise = null;

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function dataCedarSid(x) {
  const symbol=String(x&&x.symbol||'').toUpperCase();
  if(symbol.endsWith('.IS')) return 'bist:'+symbol.slice(0,-3).toLowerCase();
  const venue=String(x&&x.exchangeName||'').toUpperCase();
  const exchange=/^(NMS|NASDAQ)/.test(venue)?'nasdaq':/^(NYQ|NYSE)/.test(venue)?'nyse':'';
  return exchange?exchange+':'+symbol.toLowerCase():'';
}
async function dataCedarBatch(sids) {
  const url='https://api.datacedar.com/v3/stocks/bars?'+new URLSearchParams({
    symbols:sids.join(','),timeframe:'1d',order:'desc',limit:'10'
  }).toString();
  const response=await fetch(url,{
    signal:AbortSignal.timeout(15000),
    headers:{'X-API-Key':process.env.DATACEDAR_API_KEY,'Accept':'application/json','User-Agent':'FinanceRadarAI/1.0'}
  });
  const body=await response.json().catch(()=>({}));
  if(!response.ok) {
    const code=body&&body.error&&body.error.code||'HTTP_'+response.status;
    throw new Error(String(code).slice(0,100));
  }
  if(!body||!body.data||typeof body.data!=='object') throw new Error('INVALID_RESPONSE');
  return body.data;
}
function assessDataCedarMatch(record,bars,sid) {
  const rows=Array.isArray(bars)?bars:[];
  if(!rows.length) return {verified:false,status:'unavailable',reason:'DataCedar günlük bar bulunamadı',sid};
  const exchangeTimeZone=String(record.symbol||'').endsWith('.IS')?'Europe/Istanbul':'America/New_York';
  const formatDate=ts=>new Intl.DateTimeFormat('en-CA',{timeZone:exchangeTimeZone,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(Number(ts)));
  const datedRows=rows
    .filter(x=>Number.isFinite(Number(x.ts_ms))&&Number.isFinite(Number(x.close)))
    .map(x=>({...x,sessionDate:formatDate(x.ts_ms)}))
    .sort((a,b)=>Number(b.ts_ms)-Number(a.ts_ms));
  if(!datedRows.length) return {verified:false,status:'unavailable',reason:'DataCedar bar verisi geçersiz',sid};
  const yahooDate=String(record.time||'').slice(0,10);
  const newest=datedRows[0];
  // Compare like-for-like trading sessions. A newer vendor bar must not be
  // compared with an older Yahoo close merely because it is the newest bar.
  const matchedBar=datedRows.find(x=>x.sessionDate===yahooDate);
  if(!matchedBar) return {
    verified:false,status:'unavailable',sid,yahooDate,
    externalLatestDate:newest.sessionDate,
    externalDates:datedRows.map(x=>x.sessionDate),
    reason:'DataCedar aynı işlem gününe ait kapanış barı döndürmedi; fiyat karşılaştırması yapılmadı'
  };
  const externalClose=Number(matchedBar.close), yahooClose=Number(record.price);
  const externalDate=matchedBar.sessionDate;
  const currency=String(record.currency||'').toUpperCase();
  const externalCurrency=String((record.symbol||'').endsWith('.IS')?'TRY':'USD');
  const diffPct=Number.isFinite(externalClose)&&yahooClose>0?Math.abs(externalClose/yahooClose-1)*100:null;
  const dateMatch=!!yahooDate&&yahooDate===externalDate;
  const currencyMatch=currency===externalCurrency;
  const priceMatch=Number.isFinite(diffPct)&&diffPct<=0.5;
  const verified=dateMatch&&currencyMatch&&priceMatch;
  return {
    verified,status:verified?'verified':'mismatch',sid,
    yahooDate,externalDate,dateMatch,currencyMatch,
    yahooClose,externalClose,diffPct:Number.isFinite(diffPct)?Number(diffPct.toFixed(4)):null,
    externalCurrency,reason:verified?'Tarih, para birimi ve kapanış fiyatı eşleşti':
      (!currencyMatch?'Para birimi eşleşmedi':'Aynı işlem günündeki kapanış farkı %0,5 sınırını aştı')
  };
}
function applyDataCedarChecks(market) {
  for(const list of [market.bistStockChecks||[],market.usStockChecks||[]]) {
    for(const x of list) {
      const check=dataCedarChecks.get(x.symbol);
      x.independentPriceVerified=!!(check&&check.verified);
      x.independentPriceCheck=check||null;
    }
  }
  // Bağımsız fiyat doğrulaması eksik sembolleri takip evreninden silme.
  // Sembol ekranda kalır; guardRecommendations doğrulama yoksa AL/SAT kararını BEKLE'ye çevirir.
  market.bistStocks=(market.bistStockChecks||[]).filter(x=>x&&x.ok).map(x=>({...x}));
  market.usStocks=(market.usStockChecks||[]).filter(x=>x&&x.ok).map(x=>({...x}));
  market.stocks=market.bistStocks;
}
async function runDataCedarVerification(records) {
  if(!process.env.DATACEDAR_API_KEY) {
    dataCedarStatus={...dataCedarStatus,configured:false,state:'missing_key',lastError:'DATACEDAR_API_KEY ortam değişkeni bulunamadı'};
    return;
  }
  if(dataCedarRunning) return dataCedarPromise;
  if(Date.now()-dataCedarLastRun<6*60*60*1000) return;
  dataCedarRunning=true;dataCedarLastRun=Date.now();
  const unique=new Map();
  for(const x of records) if(x&&x.ok&&Number.isFinite(x.price)) {
    const sid=dataCedarSid(x);
    if(sid) unique.set(x.symbol,{...x,sid});
  }
  const queue=[...unique.values()];
  dataCedarStatus={configured:true,state:'running',provider:'DataCedar',startedAt:new Date().toISOString(),completedAt:null,checked:0,verified:0,mismatched:0,unavailable:0,total:queue.length,lastError:''};
  console.log('[datacedar] verification started',queue.length,'symbols in batches of 3');
  try {
    for(let i=0;i<queue.length;i+=3) {
      if(i>0) await wait(1100);
      const batch=queue.slice(i,i+3);
      try {
        const payload=await dataCedarBatch(batch.map(x=>x.sid));
        for(const x of batch) {
          // API input is case-insensitive, but response map keys use canonical ticker case (e.g. nasdaq:AAPL).
          const matchedKey=Object.keys(payload).find(key=>String(key).toLowerCase()===x.sid.toLowerCase());
          const check=assessDataCedarMatch(x,matchedKey?payload[matchedKey]:null,x.sid);
          dataCedarChecks.set(x.symbol,check);
          dataCedarStatus.checked++;
          if(check.verified)dataCedarStatus.verified++;
          else if(check.status==='mismatch')dataCedarStatus.mismatched++;
          else dataCedarStatus.unavailable++;
        }
      } catch(error) {
        const message=String(error&&error.message||error).slice(0,100);
        dataCedarStatus.lastError=message;
        console.warn('[datacedar] batch failed',batch.map(x=>x.sid).join(','),message);
        if(message==='SYMBOL_NOT_FOUND'&&batch.length>1) {
          // Tek bir geçersiz ticker tüm 3'lü paketi düşürmesin; sorunlu sembolü izole et.
          for(let j=0;j<batch.length;j++) {
            await wait(1200);
            const x=batch[j];
            try {
              const single=await dataCedarBatch([x.sid]);
              const key=Object.keys(single).find(k=>String(k).toLowerCase()===x.sid.toLowerCase());
              const check=assessDataCedarMatch(x,key?single[key]:null,x.sid);
              dataCedarChecks.set(x.symbol,check);dataCedarStatus.checked++;
              if(check.verified)dataCedarStatus.verified++;
              else if(check.status==='mismatch')dataCedarStatus.mismatched++;
              else dataCedarStatus.unavailable++;
            } catch(singleError) {
              const singleMessage=String(singleError&&singleError.message||singleError).slice(0,100);
              dataCedarChecks.set(x.symbol,{verified:false,status:'unavailable',sid:x.sid,reason:singleMessage});
              dataCedarStatus.checked++;dataCedarStatus.unavailable++;dataCedarStatus.lastError=singleMessage;
              console.warn('[datacedar] isolated symbol failed',x.sid,singleMessage);
            }
          }
        } else {
          for(const x of batch) {
            dataCedarChecks.set(x.symbol,{verified:false,status:'unavailable',sid:x.sid,reason:message});
            dataCedarStatus.checked++;dataCedarStatus.unavailable++;
          }
        }
        // Kimlik/yetki/plan hatalarında kalan istekleri boşa harcama.
        if(/AUTH_|HISTORY_LIMIT|BATCH_TOO_LARGE|RATE_LIMIT_SUSTAINED/.test(message)) break;
      }
      if(dashboardData&&dashboardData.market) {
        applyDataCedarChecks(dashboardData.market);
        dashboardData.dataQuality=buildDataQuality(dashboardData.market,dashboardData.macro||{});
        if(!latestAiAnalysis||!['ok','stale'].includes(latestAiAnalysis.status)) latestAiAnalysis=buildQuantFallback(dashboardData.market,'DataCedar bağımsız kapanış kontrolü sürüyor; yalnızca eşleşen semboller doğrulama kapısından geçebilir.');
        dashboardData.aiAnalysis=latestAiAnalysis;
        cache.set('dashboard',{value:dashboardData,at:dashboardAt});
      }
    }
    dataCedarStatus={...dataCedarStatus,state:'completed',completedAt:new Date().toISOString()};
    if(dashboardData&&dashboardData.market) {
      applyDataCedarChecks(dashboardData.market);
      dashboardData.dataQuality=buildDataQuality(dashboardData.market,dashboardData.macro||{});
      if(!latestAiAnalysis||!['ok','stale'].includes(latestAiAnalysis.status)) latestAiAnalysis=buildQuantFallback(dashboardData.market,'DataCedar bağımsız fiyat doğrulaması tamamlandı.');
      dashboardData.aiAnalysis=latestAiAnalysis;
      cache.set('dashboard',{value:dashboardData,at:dashboardAt});
    }
    const reasonCounts={};for(const check of dataCedarChecks.values())if(!check.verified){const reason=check.reason||check.status;reasonCounts[reason]=(reasonCounts[reason]||0)+1;}
    const mismatchSamples=[...dataCedarChecks.values()].filter(x=>x.status==='mismatch').slice(0,15).map(x=>({sid:x.sid,yahooDate:x.yahooDate,externalDate:x.externalDate,dateMatch:x.dateMatch,currencyMatch:x.currencyMatch,yahooClose:x.yahooClose,externalClose:x.externalClose,diffPct:x.diffPct,reason:x.reason}));
    const unavailableSymbols=[...dataCedarChecks.values()].filter(x=>!x.verified).map(x=>({sid:x.sid,reason:x.reason||x.status}));
    console.log('[datacedar] mismatch diagnostics',JSON.stringify({reasonCounts,mismatchSamples,unavailableSymbols}));
    console.log('[datacedar] verification complete '+dataCedarStatus.verified+'/'+dataCedarStatus.total+' verified; mismatched '+dataCedarStatus.mismatched+'; unavailable '+dataCedarStatus.unavailable+'; lastError '+(dataCedarStatus.lastError||'none'));
  } catch(error) {
    dataCedarStatus={...dataCedarStatus,state:'failed',lastError:String(error&&error.message||error).slice(0,140)};
    console.warn('[datacedar] verification failed:',dataCedarStatus.lastError);
  } finally {
    dataCedarRunning=false;
  }
}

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
  if(id==='ICSA') return {value:value/1000,date,frequency:'weekly',source:'FRED / U.S. Department of Labor · ABD ilk işsizlik maaşı başvuruları (bin kişi)'};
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
function parseEvdsNumber(input) {
  if(typeof input==='number') return input;
  let s=String(input??'').trim().replace(/\s/g,'').replace(/[’']/g,'');
  if(!s) return NaN;
  const comma=s.lastIndexOf(','), dot=s.lastIndexOf('.');
  if(comma>=0&&dot>=0) {
    if(comma>dot) s=s.replace(/\./g,'').replace(',','.');
    else s=s.replace(/,/g,'');
  } else if(comma>=0) {
    s=s.replace(',','.');
  } else if((s.match(/\./g)||[]).length>1) {
    s=s.replace(/\./g,'');
  }
  return Number(s);
}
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
    const rawValue=row[field];
    const value=parseEvdsNumber(rawValue);
    if(!Number.isFinite(value)) throw new Error('EVDS sayısal değer okunamadı');
    console.log('[macro] EVDS '+code+' raw='+String(rawValue)+' parsed='+value);
    const rawDate=String(row.Tarih||row.TARIH||'');
    const dateMatch=rawDate.match(/^(\d{2})-(\d{2})-(\d{4})$/);
    const date=dateMatch?dateMatch[3]+'-'+dateMatch[2]+'-'+dateMatch[1]:rawDate;
    return {ok:true,value,date,frequency:'monthly',source:'TCMB EVDS · '+code,retrievedAt:new Date().toISOString()};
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
async function tuikBulletinValue(id,label,regex,frequency) {
  return cached('tuik:'+id,async()=>{
    const html=await fetchText('https://veriportali.tuik.gov.tr/tr/press/'+id);
    const plain=decode(html.replace(/<[^>]*>/g,' ').replace(/&nbsp;/gi,' ').replace(/\s+/g,' '));
    const match=plain.match(regex);
    if(!match) throw new Error('TÜİK '+label+' gözlemi sayfadan okunamadı');
    const value=Number(String(match[1]).replace(',','.'));
    if(!Number.isFinite(value)) throw new Error('TÜİK '+label+' sayısal değeri geçersiz');
    const months={Ocak:'01',Şubat:'02',Mart:'03',Nisan:'04',Mayıs:'05',Haziran:'06',Temmuz:'07',Ağustos:'08',Eylül:'09',Ekim:'10',Kasım:'11',Aralık:'12'};
    const monthMatch=plain.match(/(Ocak|Şubat|Mart|Nisan|Mayıs|Haziran|Temmuz|Ağustos|Eylül|Ekim|Kasım|Aralık)\s+(20\d{2})/i);
    const quarterMatch=plain.match(/(I|II|III|IV)\. Çeyrek[^.]{0,45}(20\d{2})/i);
    const date=monthMatch?monthMatch[2]+'-'+months[monthMatch[1]]:quarterMatch?quarterMatch[2]+'-Q'+({I:1,II:2,III:3,IV:4}[quarterMatch[1]]):'';
    console.log('[macro] TÜİK '+label+' loaded: '+value+' ('+date+')');
    return {ok:true,value,date,frequency,source:'TÜİK resmî haber bülteni · '+label,retrievedAt:new Date().toISOString()};
  },3600000);
}
async function safeTurkeyCpi(){try{const live=await safeEvds('TP.TUKFIY2025.GENEL',3);if(live.ok){live.frequency='monthly';live.source='TCMB EVDS · TÜFE yıllık yüzde değişim';console.log('[macro] EVDS CPI loaded: '+live.value+' ('+live.date+')');return live;}throw new Error(live.error||'EVDS TÜFE verisi alınamadı');}catch(evdsError){console.warn('[macro] EVDS CPI failed; trying TÜİK:',String(evdsError&&evdsError.message||evdsError));try{return await tuikBulletinValue('58299','TÜFE yıllık enflasyonu',/TÜFE\)?\s*yıllık %([0-9.,]+) arttı/i,'monthly');}catch(e){console.warn('[macro] TÜİK CPI failed; using latest official release:',String(e&&e.message||e));return {ok:true,value:30.08,date:'2026-11',frequency:'monthly',source:'TÜİK · Kasım 2026 son resmî bülten (EVDS/TÜİK otomatik erişimi başarısız)'};}}}
async function safeTurkeyGdp(){try{return await tuikBulletinValue('58214','GSYH yıllık büyümesi',/GSYH 2026 yılı üçüncü çeyreğinde %([0-9.,]+) arttı/i,'quarterly');}catch(e){console.warn('[macro] TÜİK GDP failed; using latest official release:',String(e&&e.message||e));return {ok:true,value:3.0,date:'2026-Q3',frequency:'quarterly',source:'TÜİK · 2026 III. çeyrek son resmî bülten (otomatik API bağlantısı bekleniyor)'};}}
async function safeTurkeyUnemployment(){try{return await tuikBulletinValue('57989','işsizlik oranı',/işsizlik oranı %([0-9.,]+) seviyesinde/i,'monthly');}catch(e){console.warn('[macro] TÜİK unemployment failed; using latest official release:',String(e&&e.message||e));return {ok:true,value:8.3,date:'2026-10',frequency:'monthly',source:'TÜİK · Ekim 2026 son resmî bülten (otomatik API bağlantısı bekleniyor)'};}}
async function safeTurkeyIndustrialProduction(){try{return await tuikBulletinValue('58189','sanayi üretimi yıllık değişimi',/Sanayi üretimi yıllık %([0-9.,]+) arttı/i,'monthly');}catch(e){console.warn('[macro] TÜİK industry failed; using latest official release:',String(e&&e.message||e));return {ok:true,value:2.6,date:'2026-09',frequency:'monthly',source:'TÜİK · Eylül 2026 son resmî bülten (otomatik API bağlantısı bekleniyor)'};}}
async function safeTurkeyReserves(){const x=await safeEvds('TP.AB.B4',0);if(x.ok){x.frequency='monthly';x.source='TCMB EVDS · Resmî rezerv varlıkları (milyon USD)';}return x;}
async function safeTurkeyHousing(){const x=await safeEvds('TP.KFE.TR',0);if(x.ok){x.frequency='monthly';x.source='TCMB EVDS · Konut Fiyat Endeksi (2025=100)';}return x;}
async function safeTurkeyDepositRate(){const x=await safeEvds('TP.TRY.MT02',0);if(x.ok){x.frequency='monthly';x.source='TCMB EVDS · TL mevduat faizi (3 aya kadar vadeli, %)';}return x;}
async function safeTurkeyTlref(){const x=await safeEvds('TP.BISTTLREF.ORAN',0);if(x.ok){x.frequency='daily';x.source='Borsa İstanbul / TCMB EVDS · TLREF gecelik referans faizi (%)';}return x;}
async function safeTurkeyCurrentAccount(){
  try {
    return await cached('tcmb:current-account-home',async()=>{
      const html=await fetchText('https://evds3.tcmb.gov.tr/');
      const plain=decode(html.replace(/<[^>]*>/g,' ').replace(/&nbsp;/gi,' ').replace(/\s+/g,' '));
      const match=plain.match(/Cari İşlemler Hesabı\s*\(Parasal Olmayan\)\s*([+-]?\d[\d.,]*)\s*milyon ABD doları\s*(OCAK|ŞUBAT|MART|NİSAN|MAYIS|HAZİRAN|TEMMUZ|AĞUSTOS|EYLÜL|EKİM|KASIM|ARALIK)\s*(20\d{2})/i);
      if(!match) throw new Error('EVDS ana sayfasında cari işlemler gözlemi bulunamadı');
      const value=Number(match[1].replace(/\./g,'').replace(',','.'));
      if(!Number.isFinite(value)) throw new Error('EVDS cari işlemler değeri okunamadı');
      const months={OCAK:'01',ŞUBAT:'02',MART:'03',NİSAN:'04',MAYIS:'05',HAZİRAN:'06',TEMMUZ:'07',AĞUSTOS:'08',EYLÜL:'09',EKİM:'10',KASIM:'11',ARALIK:'12'};
      const date=match[3]+'-'+months[match[2].toLocaleUpperCase('tr-TR')];
      console.log('[macro] TCMB cari işlemler hesabı loaded: '+value+' ('+date+')');
      return {ok:true,value,date,frequency:'monthly',source:'TCMB EVDS · Cari İşlemler Hesabı (Parasal Olmayan), milyon ABD doları',retrievedAt:new Date().toISOString()};
    },3600000);
  } catch(e) {
    console.warn('[macro] TCMB current account failed:',String(e&&e.message||e));
    return {ok:true,value:2720,date:'2026-09',frequency:'monthly',source:'TCMB · Eylül 2026 son resmî ödemeler dengesi bülteni (otomatik EVDS API bağlantısı bekleniyor)'};
  }
}

function buildQuantFallback(market,reason='AI sağlayıcısı şu an yanıt vermiyor') {
  const make=(rows,side)=>{
    const scored=(rows||[]).filter(x=>x&&x.ok!==false&&x.identityValid===true&&x.recommendationEligible!==false&&Number.isFinite(x.price)&&Number.isFinite(x.sma20)&&Number.isFinite(x.rsi14)&&Number.isFinite(x.change5d)&&freshness(x,120).fresh).map(x=>{
      const bullish=[x.price>x.sma20,x.sma50!==null&&x.sma50!==undefined&&x.price>x.sma50,x.rsi14>=52&&x.rsi14<=68,x.change5d>0,x.volumeRatio>=1].filter(Boolean).length;
      const bearish=[x.price<x.sma20,x.sma50!==null&&x.sma50!==undefined&&x.price<x.sma50,x.rsi14<45,x.change5d<0,x.volumeRatio>=1].filter(Boolean).length;
      return {...x,score:side==='buy'?bullish:bearish};
    }).filter(x=>x.score>=3).sort((a,b)=>b.score-a.score).slice(0,4);
    return scored;
  };
  const format=(rows,side,marketLabel)=>rows.length?rows.map(x=>{
    const symbol=String(x.symbol||'').replace('.IS','');
    const blocked=marketLabel==='BIST'&&side==='buy';
    const action=blocked?'GEÇMİŞ TESTTE DOĞRULANMADI · İZLE':side==='buy'?(x.score>=4?'GÜÇLÜ İZLEME ADAYI':'İZLE'):'RİSK / ZAYIFLIK';
    const range=Number.isFinite(x.atr14)?'ATR '+Number(x.atr14).toFixed(2):'ATR yok';
    return '- '+(x.name||symbol)+' ('+symbol+') · '+action+' · Son kapanış '+Number(x.price).toFixed(2)+' ('+(x.time?new Date(x.time).toISOString().slice(0,10):'tarih yok')+') · Günlük '+(x.change1d>=0?'+':'')+Number(x.change1d||0).toFixed(2)+'% · RSI '+Number(x.rsi14).toFixed(1)+' · 5 günlük '+(x.change5d>=0?'+':'')+Number(x.change5d).toFixed(2)+'% · '+range;
  }).join('\n'):'- Şu an eşik üstünde yeterli teknik sinyal bulunamadı.';
  const sections=[],recommendations=[];
  for(const [label,rows] of [['BIST',market.bistStocks],['ABD',market.usStocks]]) {
    const buys=make(rows,'buy'),sells=make(rows,'sell');
    sections.push(label+' · OLUMLU TEKNİK GÖRÜNÜM\n'+format(buys,'buy',label));
    sections.push(label+' · ZAYIF TEKNİK GÖRÜNÜM\n'+format(sells,'sell',label));
    const build=(x,side)=>{
      const atr=Number.isFinite(x.atr14)&&x.atr14>0?x.atr14:null;
      const buy=side==='buy',evidenceBlocked=label==='BIST'&&buy,action=evidenceBlocked?'BEKLE':buy?(x.score>=4?'AL':'BEKLE'):(x.score>=4?'SAT':'BEKLE');
      const target=!evidenceBlocked&&atr?(x.price+(buy?2:-2)*atr).toFixed(2):'belirlenemiyor';
      const stop=!evidenceBlocked&&atr?(x.price+(buy?-1.5:1.5)*atr).toFixed(2):'belirlenemiyor';
      const conditions=[x.price>x.sma20?'Fiyat SMA20 üzerinde':'Fiyat SMA20 altında',x.sma50!==null&&x.sma50!==undefined?(x.price>x.sma50?'SMA50 üzerinde':'SMA50 altında'):'SMA50 verisi yok',x.rsi14>=52&&x.rsi14<=68?'RSI dengeli bölgede':('RSI '+Number(x.rsi14).toFixed(1)),x.change5d>0?'5 günlük momentum pozitif':'5 günlük momentum negatif',x.volumeRatio>=1?'Hacim ortalamanın üzerinde':'Hacim ortalamanın altında'];if(evidenceBlocked)conditions.push('Üç yıllık bağımsız testte BIST AL stratejileri güvenilir performans göstermedi; yeni doğrulama tamamlanana kadar otomatik AL kapalı');if(x.marketWarning)conditions.push(x.marketWarning);
      return {asset:x.symbol,companyName:x.name||x.symbol,category:label,action,confidence:Math.min(90,55+x.score*8),horizon:'1-5 işlem günü',entry:Number(x.price).toFixed(2),target,stop,reason:conditions.join('; '),risk:atr&&atr/x.price>0.05?'Yüksek':'Orta',score:x.score};
    };
    recommendations.push(...buys.map(x=>build(x,'buy')),...sells.map(x=>build(x,'sell')));
  }
  return {status:'fallback',headline:'Otomatik hisse taraması · ücretsiz kural tabanlı sinyaller',text:sections.join('\n\n')+'\n\nNot: Bu bölüm SMA20/50, RSI, 5 günlük momentum ve hacim koşullarını tarayan kural tabanlı yedektir; üretken AI yorumu değildir. BIST AL etiketleri, üç yıllık bağımsız testte mevcut AL stratejileri güvenilir sonuç vermediği için geçici olarak BEKLE durumuna çevrilir. Yalnızca son 120 saat içinde kapanış verisi bulunan ve otomatik öneriye uygun hisseler öneri havuzuna alınır. Özel pazar veya VBTS/VBMS tedbirleri ilgili hissede ayrıca belirtilir. AL/SAT etiketleri teknik eşiklere dayanır, garanti veya kişiye özel yatırım tavsiyesi değildir. '+reason,source:'Finance Radar · yerel teknik tarama',updatedAt:new Date().toISOString(),recommendations:guardRecommendations(recommendations,market)};
}
function rankStocksForAi(rows,limit=20) {
  const usable=(rows||[]).filter(x=>x&&x.ok!==false&&x.identityValid===true&&x.securityTypeVerified===true&&Number.isFinite(x.price)&&Number.isFinite(x.sma20)&&Number.isFinite(x.rsi14));
  const score=x=>(x.price>x.sma20?2:0)+(x.sma50!==null&&x.sma50!==undefined&&x.price>x.sma50?2:0)+(x.rsi14>=50&&x.rsi14<=68?1:0)+(x.change5d>0?1:0)+(x.volumeRatio>=1?1:0);
  const verifiedFirst=(a,b)=>Number(b.independentPriceVerified===true)-Number(a.independentPriceVerified===true);
  const strong=[...usable].sort((a,b)=>verifiedFirst(a,b)||score(b)-score(a)||(b.change5d||0)-(a.change5d||0)).slice(0,Math.ceil(limit*0.65));
  const weak=[...usable].sort((a,b)=>verifiedFirst(a,b)||score(a)-score(b)||(a.change5d||0)-(b.change5d||0)).slice(0,Math.floor(limit*0.35));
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
function buildDataQuality(market,macro={}) {
  const stocks=[...(market.bistStockChecks||market.bistStocks||[]),...(market.usStockChecks||market.usStocks||[])];
  const indexKeys=['bist100','sp500','nasdaq'];
  const indexes=indexKeys.map(key=>{
    const x=market[key],f=x&&x.ok&&Number.isFinite(x.price)?freshness(x,120):{fresh:false,ageHours:null,time:null,source:'Veri yok'};
    return {label:key,available:!!(x&&x.ok&&Number.isFinite(x.price)),...f};
  });
  const stockChecks=stocks.map(x=>{
    const f=x&&x.ok&&Number.isFinite(x.price)?freshness(x,120):{fresh:false,ageHours:null,time:null,source:'Veri yok'};
    const marketIdentityMatched=!!(x&&x.identityValid===true);
    const securityTypeVerified=!!(x&&x.securityTypeVerified===true);
    const indicators=!!(x&&Number.isFinite(x.sma20)&&Number.isFinite(x.sma50)&&Number.isFinite(x.rsi14)&&Number.isFinite(x.atr14));
    const bars=Array.isArray(x&&x.priceHistory)?x.priceHistory:[];
    const dates=bars.map(b=>String(b.time||'').slice(0,10));
    const historyIntegrity=bars.length>=120&&dates.every(Boolean)&&new Set(dates).size===dates.length&&bars.every(b=>Number.isFinite(Number(b.open))&&Number(b.open)>0&&Number.isFinite(Number(b.price))&&Number(b.price)>0);
    const volumeUsable=!!(x&&Number.isFinite(x.volumeRatio)&&x.volumeRatio>=0);
    return {symbol:x&&x.symbol||'?',name:x&&x.name||x&&x.symbol||'Bilinmeyen',providerName:x&&x.providerName||'',providerSymbol:x&&x.providerSymbol||'',quoteType:x&&x.quoteType||'',exchangeName:x&&x.exchangeName||'',marketIdentityMatched,securityTypeVerified,identityVerified:marketIdentityMatched&&securityTypeVerified,quoteTypeReported:!!(x&&x.quoteType),available:!!(x&&x.ok&&Number.isFinite(x.price)),fresh:f.fresh,ageHours:f.ageHours,time:f.time,indicators,historyIntegrity,historyBars:bars.length,volumeUsable};
  });
  const freshStocks=stockChecks.filter(x=>x.available&&x.fresh).length;
  const indicatorStocks=stockChecks.filter(x=>x.available&&x.indicators).length;
  const availableIndexes=indexes.filter(x=>x.available&&x.fresh).length;
  const marketMatched=stockChecks.filter(x=>x.marketIdentityMatched).length;
  const fullIdentity=stockChecks.filter(x=>x.identityVerified).length;
  const historyGood=stockChecks.filter(x=>x.historyIntegrity).length;
  const volumeGood=stockChecks.filter(x=>x.volumeUsable).length;
  const verifiedCount=stockChecks.filter(x=>{const c=dataCedarChecks.get(x.symbol);return !!(c&&c.verified);}).length;
  const externalCrossCheck={performed:dataCedarStatus.checked>0,provider:'DataCedar · bağımsız günlük kapanış',state:dataCedarStatus.state,verified:verifiedCount,total:stockChecks.length,checked:dataCedarStatus.checked,mismatched:dataCedarStatus.mismatched,unavailable:dataCedarStatus.unavailable,note:dataCedarStatus.state==='completed'?'Her sembolün son tamamlanmış kapanışı tarih, para birimi ve en fazla %0,5 fiyat farkıyla karşılaştırıldı.':'DataCedar doğrulaması sürüyor veya tamamlanmadı; doğrulanmayan sembollerde AL/SAT kapalı.'};
  const ratios={identity:stockChecks.length?fullIdentity/stockChecks.length:0,priceAccuracy:stockChecks.length?verifiedCount/stockChecks.length:0,freshness:stockChecks.length?freshStocks/stockChecks.length:0,history:stockChecks.length?historyGood/stockChecks.length:0,volume:stockChecks.length?volumeGood/stockChecks.length:0};
  const rawScore=Math.round(100*(ratios.identity*.25+ratios.priceAccuracy*.30+ratios.freshness*.20+ratios.history*.15+ratios.volume*.10));
  const score=dataCedarStatus.state==='completed'&&verifiedCount===stockChecks.length?rawScore:Math.min(69,rawScore);
  return {checkedAt:new Date().toISOString(),score,status:dataCedarStatus.state==='completed'&&verifiedCount===stockChecks.length?'BAĞIMSIZ FİYAT DOĞRULAMASI TAMAMLANDI':'BAĞIMSIZ FİYAT DOĞRULAMASI EKSİK',rawScore,scoreCapReason:score<70?'Tüm takip evreni bağımsız kaynakla doğrulanmadığı için puan 69 ile sınırlandırılır.':'',
    stockCoverage:{available:stockChecks.filter(x=>x.available).length,total:stockChecks.length,fresh:freshStocks,withIndicators:indicatorStocks},
    identityCoverage:{verified:fullIdentity,marketMatched,total:stockChecks.length,quoteTypeReported:stockChecks.filter(x=>x.quoteTypeReported).length,quoteTypeMissing:stockChecks.filter(x=>!x.quoteTypeReported).length,unverified:stockChecks.filter(x=>!x.identityVerified).map(x=>({symbol:x.symbol,name:x.name,providerName:x.providerName,providerSymbol:x.providerSymbol,quoteType:x.quoteType,exchangeName:x.exchangeName,marketIdentityMatched:x.marketIdentityMatched,securityTypeVerified:x.securityTypeVerified})).slice(0,40)},
    indexCoverage:{available:availableIndexes,total:indexKeys.length},indexes,staleStocks:stockChecks.filter(x=>!x.fresh).slice(0,20),
    historyIntegrity:{verified:historyGood,total:stockChecks.length},volumeCoverage:{usable:volumeGood,total:stockChecks.length},components:ratios,
    indicatorCoveragePercent:stockChecks.length?Math.round(indicatorStocks/stockChecks.length*100):0,externalCrossCheck,
    methodology:'Ağırlıklar: tam menkul kıymet kimliği (%25), bağımsız fiyat doğruluğu (%30), güncellik (%20), geçmiş OHLC bütünlüğü (%15), hacim (%10). Tam kimlik için sembol/borsa/para birimi eşleşmesi ve hisse türü gerekir; Yahoo quoteType=EQUITY varsa kullanılır, alan bildirilmezse yalnızca önceden tanımlı hisse evrenindeki sembolün tam sembol/borsa/para birimi eşleşmesi kabul edilir. Bağımsız ikinci kaynak yoksa fiyat doğruluğu sıfır kabul edilir. Geçmiş fiyat serisi Yahoo adjclose oranıyla düzeltilmiştir; hacim kurumsal aksiyon düzeltmesi bağımsız doğrulanmamıştır.'};
}
function matchRecommendationData(rec,market) {
  const code=String(rec&&rec.asset||'').toUpperCase().replace(/[^A-Z0-9.-]/g,'');
  const stocks=[...(market.bistStocks||[]),...(market.usStocks||[])];
  const stock=stocks.find(x=>{
    const symbol=String(x.symbol||'').toUpperCase();
    const plain=symbol.replace('.IS','');
    return code===symbol.replace(/[^A-Z0-9.-]/g,'')||code===plain.replace(/[^A-Z0-9.-]/g,'');
  });
  if(!stock)return null;
  return {record:stock,label:stock.name||stock.symbol,maxHours:120,category:String(stock.symbol||'').endsWith('.IS')?'BIST':'ABD'};
}
function guardRecommendations(recommendations,market) {
  return (recommendations||[]).map(rec=>{
    const match=matchRecommendationData(rec,market);
    if(!match||!match.record||match.record.ok===false) return {...rec,category:'Hisse',action:'BEKLE',entry:'belirlenemiyor',target:'belirlenemiyor',stop:'belirlenemiyor',reason:String(rec.reason||'')+' Hisse kodu takip evreninde eşleştirilemedi; karar BEKLE olarak düzeltildi.'};
    if(match.record.identityValid!==true) return {...rec,category:match.category,action:'BEKLE',entry:'belirlenemiyor',target:'belirlenemiyor',stop:'belirlenemiyor',reason:String(rec.reason||'')+' Sembol/borsa/para birimi eşleşmesi doğrulanamadı; karar BEKLE olarak düzeltildi.'};
    if(match.record.securityTypeVerified!==true) return {...rec,category:match.category,action:'BEKLE',entry:'belirlenemiyor',target:'belirlenemiyor',stop:'belirlenemiyor',reason:String(rec.reason||'')+' Yahoo quoteType=EQUITY bildirmediği için menkul kıymet türü tam doğrulanamadı; karar BEKLE.'};
    if(match.record.independentPriceVerified!==true) return {...rec,category:match.category,action:'BEKLE',entry:'belirlenemiyor',target:'belirlenemiyor',stop:'belirlenemiyor',reason:String(rec.reason||'')+' Bağımsız ikinci fiyat kaynağıyla doğrulama yapılmadı; fiyat teyidi olmadan AL/SAT kapalı.'};
    if(match.record.recommendationEligible===false) return {...rec,category:match.category,action:'BEKLE',entry:'belirlenemiyor',target:'belirlenemiyor',stop:'belirlenemiyor',reason:String(rec.reason||'')+' '+match.label+' için özel pazar durumu nedeniyle otomatik AL/SAT üretilmiyor.'};
    const state=freshness(match.record,match.maxHours);
    if(!state.fresh) return {...rec,category:match.category,action:'BEKLE',entry:'belirlenemiyor',target:'belirlenemiyor',stop:'belirlenemiyor',reason:String(rec.reason||'')+' '+match.label+' fiyat verisi güncel değil veya zaman damgası yok; yeni veri gelene kadar işlem yok.'};
    return {...rec,category:match.category};
  });
}

function extractJsonObject(text) {
  const source=String(text||'').replace(/```(?:json)?/gi,'').replace(/```/g,'').trim();
  const start=source.indexOf('{');
  if(start<0)return null;
  let depth=0,inString=false,escaped=false;
  for(let i=start;i<source.length;i++){
    const ch=source[i];
    if(inString){
      if(escaped){escaped=false;continue;}
      if(ch==='\\'){escaped=true;continue;}
      if(ch==='"')inString=false;
      continue;
    }
    if(ch==='"'){inString=true;continue;}
    if(ch==='{')depth++;
    else if(ch==='}'&&--depth===0)return source.slice(start,i+1);
  }
  return null;
}

async function getAiAnalysis(market,macro={},news=[],ruleBased={}) {
  const apiKey=process.env.GEMINI_API_KEY;
  if(!apiKey) {
    console.warn('[ai] Gemini key missing: GEMINI_API_KEY is not configured');
    return {...ruleBased,status:'fallback',lastAttemptError:'GEMINI_API_KEY Render ortam değişkeninde tanımlı değil.'};
  }
  console.log('[ai] Gemini request started; model discovery enabled; keyConfigured=true');
  if(dataCedarStatus.state!=='completed') {
    console.warn('[ai] blocked: independent price verification is not complete; state='+dataCedarStatus.state);
    return {...ruleBased,status:'fallback',headline:'AI raporu beklemede · bağımsız fiyat doğrulaması tamamlanmadı',freeAnalysis:ruleBased,recommendations:ruleBased.recommendations||[],text:(ruleBased.text||'Ücretsiz teknik tarama raporu hazırlanamadı.')+'\\n\\nGemini analizi üretilmedi. Bağımsız kapanış kontrolü tamamlanana kadar AI değerlendirmesi beklemede.'};
  }
  const compact=x=>({
    symbol:x.symbol,name:x.name,close:x.price,change1d:x.change1d,change5d:x.change5d,
    rsi14:x.rsi14,sma20:x.sma20,sma50:x.sma50,volumeRatio:x.volumeRatio,
    atr14:x.atr14,time:x.time,identityValid:x.identityValid,
    securityTypeVerified:x.securityTypeVerified,securityTypeSource:x.securityTypeSource||null,quoteType:x.quoteType||null,
    independentPriceVerified:x.independentPriceVerified===true,
    high20:x.high20,low20:x.low20,
    atrPct:Number.isFinite(x.atr14)&&Number.isFinite(x.price)&&x.price>0?Number((x.atr14/x.price*100).toFixed(2)):null,
    distanceFromHigh20:Number.isFinite(x.high20)&&x.high20>0?Number(((x.price/x.high20-1)*100).toFixed(2)):null,
    distanceFromLow20:Number.isFinite(x.low20)&&x.low20>0?Number(((x.price/x.low20-1)*100).toFixed(2)):null,
    independentClose:x.independentPriceCheck&&x.independentPriceCheck.externalClose,
    independentDate:x.independentPriceCheck&&x.independentPriceCheck.externalDate,
    recommendationEligible:x.recommendationEligible,marketWarning:x.marketWarning
  });
  const snapshot={
    asOf:new Date().toISOString(),
    indices:Object.fromEntries(['bist100','sp500','nasdaq'].map(k=>[k,market[k]&&{price:market[k].price,change:market[k].change,time:market[k].time}])),
    bist:rankStocksForAi(market.bistStocks,14).map(compact),
    us:rankStocksForAi(market.usStocks,10).map(compact),
    news:(news||[]).slice(0,8).map(x=>({title:x.translatedTitle||x.title,summary:x.translatedSummary||x.summary,published:x.published}))
  };
  const prompt=[
    'Sen Finance Radar AI içinde çalışan, temkinli ve kanıta bağlı bir piyasa analistisin.',
    'Yalnızca aşağıdaki JSON verisini kullan. Webden bilgi uydurma; veri içinde olmayan fiyat, haber, bilanço, hedef fiyat veya olay ekleme.',
    'ÇIKTIYI SADECE geçerli JSON olarak döndür; Markdown kod çiti veya JSON dışı açıklama ekleme.',
    'JSON şeması: {"analysis":"Türkçe günlük piyasa analizi metni","recommendations":[{"asset":"verideki BIST sembolü","action":"AL veya BEKLE veya SAT","stance":"POZİTİF veya NÖTR veya NEGATİF","score":0-100,"reason":"hisseye özgü sayısal kanıtlarla gerekçe","risk":"düşük/orta/yüksek","watchTrigger":"izlenecek somut teknik eşik veya koşul"}],"usRecommendations":[{"asset":"verideki ABD sembolü","action":"AL veya BEKLE veya SAT","stance":"POZİTİF veya NÖTR veya NEGATİF","score":0-100,"reason":"hisseye özgü sayısal kanıtlarla gerekçe","risk":"düşük/orta/yüksek","watchTrigger":"izlenecek somut teknik eşik veya koşul"}]}.',
    'analysis alanında GENEL PİYASA, BIST, ABD PİYASALARI, ÖNE ÇIKANLAR, RİSKLER VE TAKİP başlıklarını kullan. Endeks hareketlerini tekrar etmekle yetinme; endeks yönünün BIST hisselerine olası etkisini yalnızca verilen verinin desteklediği ölçüde yorumla. Veri setinde bulunmayan bilanço, haber, hedef fiyat veya katalizör uydurma; eksik olanı açıkça belirt.',
    'recommendations alanında JSON içindeki BIST hisselerinden en fazla 5 sembol; usRecommendations alanında ABD hisselerinden en fazla 5 sembol seç. Her hisseyi diğer adaylarla karşılaştır; aynı gerekçeyi kopyalama. stance ve score alanları bağımsız teknik görüşündür: fiyat doğrulaması eksik olsa bile RSI, SMA20/50, 1/5 günlük değişim, hacim oranı, ATR yüzdesi ve 20 günlük aralığa göre pozitif/nötr/negatif görüşünü ve 0-100 puanını üret. Puanlar kanıta göre farklılaşmalı; tüm hisselere aynı puanı verme. action ise işlem kararıdır: bağımsız fiyat teyidi yoksa action mutlaka BEKLE kalır; ancak bu durum stance değerini otomatik NÖTR yapmaz. Doğrulama varsa AL yalnızca güçlü ve tutarlı pozitif görünümde, SAT açık teknik bozulmada, diğer durumlarda BEKLE. Her hisse için kendine özgü 2-3 sayısal göstergeyi gerekçede kullan ve izlenecek somut koşulu watchTrigger alanında belirt.',
    'Bu öneriler yalnızca sanal portföy stratejisini ölçmek içindir; gerçek emir veya kişisel yatırım tavsiyesi değildir. Kesin getiri, başarı olasılığı, garanti, uydurma hedef/stop fiyatı verme.',
    'Yalnızca identityValid=true ve securityTypeVerified=true olan BIST ve ABD hisselerini analize al. Bağımsız fiyat doğrulaması işlem izni için zorunludur; doğrulama false ise action=BEKLE olur. Fakat fiyat doğrulamasının eksikliği teknik görüşü, puanı veya hisseye özgü gerekçeyi bastırmamalıdır. Bu ayrımı açıkça koru.',
    'Her hisse için yalnızca verilen sayısal göstergeleri kullan. Dış haberlerden veya ezberinden fiyat, RSI, SMA, yüzde değişim, şirket olayı ve tedbir bilgisi ekleme. Haber başlığı JSON içinde yoksa o haberden söz etme.',
    'Fiyat kapanışının bağımsız kaynağı, tarihi ve farkı JSON içinde verilmiştir; doğrulama işaretini kesinlikle değiştirme.',
    'Günlük kapanış verisi olduğunu ve bunun kişisel yatırım tavsiyesi olmadığını belirt.',
    'Veri:',
    JSON.stringify(snapshot)
  ].join('\n\n');
  try {
    const preferredModels=['gemini-3.5-flash','gemini-3-flash','gemini-2.5-flash','gemini-2.0-flash','gemini-flash-latest','gemini-3.5-flash-lite','gemini-flash-lite-latest'];
    let models=[...preferredModels];
    // Ask Gemini which models this API key can currently use; retain a known fallback list if discovery is unavailable.
    try {
      const catalogResponse=await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=100',{
        headers:{'x-goog-api-key':apiKey},
        signal:AbortSignal.timeout(10000)
      });
      if(catalogResponse.ok) {
        const catalog=await catalogResponse.json();
        const supported=new Set((catalog.models||[])
          .filter(x=>(x.supportedGenerationMethods||[]).includes('generateContent'))
          .map(x=>String(x.name||'').replace('models/','')));
        const discovered=[...(catalog.models||[])]
          .filter(x=>(x.supportedGenerationMethods||[]).includes('generateContent'))
          .map(x=>String(x.name||'').replace('models/',''))
          .filter(x=>/^gemini-.*flash/i.test(x) && !/embedding|audio|tts|image|robotics/i.test(x));
        const preferred=preferredModels.filter(x=>supported.has(x));
        const rankModel=name=>{const n=String(name).toLowerCase();if(/flash-lite|lite.*flash/.test(n))return 90;if(/gemini-3(?:\.\d+)?-flash/.test(n))return 10;if(/gemini-2\.5-flash/.test(n))return 20;if(/gemini-2\.0-flash/.test(n))return 30;if(/gemini-flash-latest/.test(n))return 40;return 60;};
        models=[...new Set([...preferred,...discovered])].sort((a,b)=>rankModel(a)-rankModel(b));
        if(!models.length) models=[...preferredModels];
        console.log('[ai] Gemini model discovery; usable flash models='+models.slice(0,8).join(','));
      } else {
        console.warn('[ai] Gemini model discovery unavailable; HTTP '+catalogResponse.status+'; using fallback list');
      }
    } catch(error) {
      console.warn('[ai] Gemini model discovery failed; using fallback list: '+String(error&&error.message||error).slice(0,120));
    }
    let lastError='Gemini API yanıt vermedi.';
    for(const model of models.slice(0,6)) {
      console.log('[ai] Gemini request attempt; model='+model);
      let response;
      try {
      const useInteractions=/^(gemini-flash(-lite)?-latest|gemini-3\.5-flash-lite)$/.test(model);
      const requestUrl=useInteractions
        ? 'https://generativelanguage.googleapis.com/v1beta/interactions'
        : 'https://generativelanguage.googleapis.com/v1beta/models/'+model+':generateContent';
      const requestBody=useInteractions
        ? {model,input:prompt,response_format:{type:'text',mime_type:'application/json'}}
        : {contents:[{role:'user',parts:[{text:prompt}]}],generationConfig:{temperature:0.35,maxOutputTokens:4000,responseMimeType:'application/json'}};
      response=await fetch(requestUrl,{
        method:'POST',
        headers:{'Content-Type':'application/json','x-goog-api-key':apiKey},
        body:JSON.stringify(requestBody),
        signal:AbortSignal.timeout(useInteractions?45000:30000)
      });
      } catch(requestError) {
        lastError=String(requestError&&requestError.message||requestError).slice(0,180);
        console.warn('[ai] Gemini model request failed; model='+model+'; '+lastError+'; trying next model');
        continue;
      }
      const body=await response.json().catch(()=>({}));
      if(!response.ok) {
        const detail=String(body.error&&body.error.message||'Gemini API HTTP '+response.status).slice(0,220);
        console.warn('[ai] Gemini API rejected model='+model+'; HTTP '+response.status+'; '+detail);
        lastError=detail;
        if([429,500,502,503,504].includes(response.status)) continue;
        return {...ruleBased,status:'fallback',lastAttemptError:detail};
      }
      const interactionText=typeof body.output_text==='string'?body.output_text:
        (body.steps||[]).filter(step=>step.type==='model_output').flatMap(step=>Array.isArray(step.content)?step.content:[]).map(part=>part.text||'').join('\\n');
      const textValue=(interactionText|| (body.candidates||[]).flatMap(c=>c.content&&c.content.parts||[]).map(p=>p.text||'').join('\\n')).trim();
      if(!textValue) {
        const detail='Gemini yanıtı boş veya metin içermiyor.';
        console.warn('[ai] Gemini response contained no text; model='+model+'; finishReason='+(body.candidates&&body.candidates[0]&&body.candidates[0].finishReason||'unknown'));
        lastError=detail;
        continue;
      }
      let structured=null;
      try {
        const jsonText=extractJsonObject(textValue);
        if(jsonText) structured=JSON.parse(jsonText);
      } catch(parseError) {
        console.warn('[ai] structured response parse failed; model='+model+'; '+String(parseError&&parseError.message||parseError).slice(0,120));
      }
      const aiText=structured&&typeof structured.analysis==='string'?structured.analysis:'';
      if(!structured||!aiText.trim()||aiText.trim().length<450||/Sen Finance Radar AI içinde çalışan|Yalnızca aşağıdaki JSON verisini kullan|ÇIKTIYI SADECE/i.test(aiText)) {
        const detail='Gemini geçerli ve yeterince kapsamlı JSON piyasa analizi üretmedi; yanıt reddedildi.';
        console.warn('[ai] invalid/incomplete Gemini analysis rejected; model='+model+'; chars='+textValue.length+'; structured='+(!!structured)+'; analysisChars='+aiText.trim().length);
        lastError=detail;
        continue;
      }
      const mapAiPicks=(rawPicks,stocks,category)=> (Array.isArray(rawPicks)?rawPicks:[]).slice(0,5).map(p=>{
        const asset=String(p&&p.asset||'').toUpperCase().trim();
        const stock=(stocks||[]).find(x=>String(x.symbol||'').toUpperCase()===asset||String(x.symbol||'').toUpperCase().replace('.IS','')===asset.replace('.IS',''));
        if(!stock)return null;
        const action=['AL','BEKLE','SAT'].includes(String(p.action||'').toUpperCase())?String(p.action).toUpperCase():'BEKLE';
        const score=Math.max(0,Math.min(100,Number(p.score??p.confidence)||0));
        return {asset:stock.symbol,companyName:stock.name||stock.symbol,category,action,analyticalStance:['POZİTİF','NÖTR','NEGATİF'].includes(String(p.stance||'').toUpperCase())?String(p.stance).toUpperCase():'NÖTR',analyticalScore:score,confidence:score,horizon:'1-5 işlem günü',entry:Number(stock.price).toFixed(2),target:'belirlenmiyor',stop:'belirlenmiyor',reason:String(p.reason||'Gemini gerekçe sunmadı').slice(0,650),watchTrigger:String(p.watchTrigger||'Yeni kapanış ve gösterge teyidi izlenmeli').slice(0,220),risk:String(p.risk||'Belirtilmedi').slice(0,30)};
      }).filter(Boolean);
      const aiPicks=mapAiPicks(structured.recommendations,market.bistStocks,'BIST');
      const usAiPicks=mapAiPicks(structured.usRecommendations,market.usStocks,'ABD');
      const aiRecommendations=guardRecommendations(aiPicks,market);
      const usAiRecommendations=guardRecommendations(usAiPicks,market);
      console.log('[ai] Gemini response successful; model='+model+'; characters='+aiText.length+'; BIST picks='+aiRecommendations.length+' (AL '+aiRecommendations.filter(x=>x.action==='AL').length+'), US picks='+usAiRecommendations.length+' (AL '+usAiRecommendations.filter(x=>x.action==='AL').length+')');
      return {
        status:'ok',
        headline:'Gemini AI · günlük piyasa değerlendirmesi',
        text:aiText.slice(0,10000),
        source:'Google Gemini API · ücretsiz katman · '+model,
        updatedAt:new Date().toISOString(),
        model,
        freeAnalysis:ruleBased,
        recommendations:ruleBased.recommendations||[],
        aiRecommendations,
        usAiRecommendations,
        aiPortfolioEligible:!!structured
      };
    }
    console.warn('[ai] all free Gemini models failed: '+lastError);
    return {...ruleBased,status:'fallback',lastAttemptError:lastError};

  } catch(error) {
    const detail=String(error&&error.message||error).slice(0,220);
    console.warn('[ai] Gemini request failed: '+detail);
    return {...ruleBased,status:'fallback',lastAttemptError:detail};
  }
}

let dailyAiRunDate = '';
let dailyAiAttemptDate = '';
let dailyAiRunning = false;
function istanbulDateParts(date=new Date()) {
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Istanbul',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(date);
  return Object.fromEntries(parts.map(p=>[p.type,p.value]));
}
async function maybeRunDailyAi(market,macro,news,analysis) {
  const now=istanbulDateParts();
  const today=now.year+'-'+now.month+'-'+now.day;
  if(Number(now.hour)<9 || dailyAiAttemptDate===today || dailyAiRunning) return;
  // Gemini için günlük tek deneme: hata durumunda aynı gün tekrar sorgu gönderme.
  dailyAiRunning=true;
  dailyAiAttemptDate=today;
  // Keep the last successful report visible while a new attempt runs.
  if(!lastSuccessfulAiAnalysis && (!latestAiAnalysis || latestAiAnalysis.status==='pending')) {
    latestAiAnalysis={status:'pending',headline:'Günün AI analizi hazırlanıyor',text:'AI değerlendirmesi Türkiye saatiyle 09.00 sonrasında hazırlanır.'};
  }
  if(dashboardData){dashboardData={...dashboardData,aiAnalysis:latestAiAnalysis};cache.set('dashboard',{value:dashboardData,at:dashboardAt});}
  console.log('[ai] daily analysis started for '+today+' (Europe/Istanbul)');
  let succeeded=false;
  try {
    const freeTechnicalAnalysis=buildQuantFallback(market,'Gemini günlük değerlendirmesi hazırlanıyor; ücretsiz teknik tarama bağımsız olarak hazırdır.');
    const ai=await getAiAnalysis(market,macro,news,freeTechnicalAnalysis);
    if(ai&&ai.status==='ok') {
      latestAiAnalysis={...ai,analysisDate:today,scheduledTime:'09:00 Europe/Istanbul'};
      lastSuccessfulAiAnalysis=latestAiAnalysis;
      dailyAiRunDate=today;
      succeeded=true;
    } else if(lastSuccessfulAiAnalysis) {
      latestAiAnalysis={...lastSuccessfulAiAnalysis,status:'stale',lastAttemptError:String(ai&&ai.text||'AI sağlayıcısı yanıt vermedi').slice(0,180),headline:'Son başarılı AI raporu · yeni rapor bekleniyor'};
    } else {
      latestAiAnalysis={...(ai||buildQuantFallback(market,'Üretken AI raporu henüz oluşturulamadı')),analysisDate:today};
    }
    if(dashboardData){dashboardData={...dashboardData,aiAnalysis:latestAiAnalysis};cache.set('dashboard',{value:dashboardData,at:dashboardAt});}
    console.log('[ai] daily analysis finished for '+today+'; status='+(ai.status||'unknown'));
  } catch(err) {
    if(lastSuccessfulAiAnalysis){latestAiAnalysis={...lastSuccessfulAiAnalysis,status:'stale',lastAttemptError:String(err&&err.message||err).slice(0,140),headline:'Son başarılı AI raporu · yeni rapor bekleniyor'};}
    else {latestAiAnalysis=buildQuantFallback(market,'Günlük AI denemesi başarısız.');latestAiAnalysis.lastAttemptError=String(err&&err.message||err).slice(0,180);latestAiAnalysis.analysisDate=today;}
    if(dashboardData){dashboardData={...dashboardData,aiAnalysis:latestAiAnalysis};cache.set('dashboard',{value:dashboardData,at:dashboardAt});}
    console.warn('[ai] daily analysis failed for '+today+': '+String(err&&err.message||err).slice(0,160));
  } finally {
    dailyAiRunning=false;
  }
}
function scheduleDailyAiCheck() {
  const now=new Date();
  const parts=istanbulDateParts(now);
  const next=new Date(now.getTime());
  const alreadyPastMorning=Number(parts.hour)>=9;
  const addDays=alreadyPastMorning?1:0;
  // 09:00 Europe/Istanbul = 06:00 UTC.
  const targetDate=new Date(Date.UTC(Number(parts.year),Number(parts.month)-1,Number(parts.day)+addDays,6,0,0));
  const delay=Math.max(1000,targetDate.getTime()-now.getTime());
  setTimeout(()=>{
    if(dashboardData&&dashboardData.market&&dashboardData.macro) {
      maybeRunDailyAi(dashboardData.market,dashboardData.macro,dashboardData.news||[],dashboardData.analysis||{});
    }
    scheduleDailyAiCheck();
  },Math.min(delay,2147480000)).unref?.();
}

async function allData() {
  const symbols={bist100:'XU100.IS',sp500:'^GSPC',nasdaq:'^IXIC'};
  const keys=Object.keys(symbols);
  const bistSymbols=[
    ['AEFES','Anadolu Efes'],['AGHOL','Anadolu Grubu Holding'],['AHGAZ','Ahlatcı Doğalgaz'],['AKBNK','Akbank'],['AKCNS','Akçansa'],['AKFYE','Akfen Yenilenebilir Enerji'],['AKSA','Aksa Akrilik'],['AKSEN','Aksa Enerji'],['ALARK','Alarko Holding'],['ALBRK','Albaraka Türk'],['ALTNY','Altınay Savunma'],['ANHYT','Anadolu Hayat Emeklilik'],['ANSGR','Anadolu Sigorta'],['ARCLK','Arçelik'],['ASELS','Aselsan'],['ASTOR','Astor Enerji'],['AYGAZ','Aygaz'],['BERA','Bera Holding'],['BIMAS','BİM Mağazalar'],['BINHO','1000 Yatırımlar Holding'],['BRSAN','Borusan Boru'],['BRYAT','Borusan Yatırım'],['BTCIM','Batıçim'],['CANTE','Çan2 Termik'],['CCOLA','Coca-Cola İçecek'],['CIMSA','Çimsa'],['CVKMD','CVK Maden'],['CWENE','CW Enerji'],['DOAS','Doğuş Otomotiv'],['DOHOL','Doğan Holding'],['ECILC','Eczacıbaşı İlaç'],['ECZYT','Eczacıbaşı Yatırım'],['EGEEN','Ege Endüstri'],['EGGUB','Ege Gübre'],['EKGYO','Emlak Konut GYO'],['ENERY','Enerya Enerji'],['ENJSA','Enerjisa Enerji'],['ENKAI','Enka İnşaat'],['ENTRA','IC Enterra Yenilenebilir Enerji'],['EREGL','Ereğli Demir Çelik'],['EUREN','Europen Endüstri'],['FENER','Fenerbahçe'],['FROTO','Ford Otosan'],['GARAN','Garanti BBVA'],['GLRMK','Gülermak'],['GLYHO','Global Yatırım Holding'],['GRSEL','Gür-Sel Turizm'],['GUBRF','Gübre Fabrikaları'],['GWIND','Galata Wind'],['HALKB','Halkbank'],['HEKTS','Hektaş'],['ISCTR','İş Bankası C'],['ISDMR','İskenderun Demir Çelik'],['ISMEN','İş Yatırım'],['KARSN','Karsan'],['KATMR','Katmerciler'],['KCAER','Kocaer Çelik'],['KCHOL','Koç Holding'],['KORDS','Kordsa'],['KRDMD','Kardemir D'],['LMKDC','Limak Doğu Anadolu Çimento'],['MAVI','Mavi Giyim'],['MGROS','Migros'],['MPARK','MLP Sağlık'],['OBAMS','Oba Makarnacılık'],['ODAS','Odaş Elektrik'],['OTKAR','Otokar'],['OYAKC','Oyak Çimento'],['PAHOL','Pasifik Holding'],['PETKM','Petkim'],['PGSUS','Pegasus'],['RGYAS','Rönesans Gayrimenkul'],['RYSAS','Reysaş Lojistik'],['SAHOL','Sabancı Holding'],['SASA','Sasa Polyester'],['SISE','Şişecam'],['SNGYO','Sinpaş GYO'],['SOKM','Şok Marketler'],['TABGD','Tab Gıda'],['TAVHL','TAV Havalimanları'],['TCELL','Turkcell'],['TCKRC','Kıraç Galvaniz'],['THYAO','Türk Hava Yolları'],['TKFEN','Tekfen Holding'],['TOASO','Tofaş'],['TRALT','Türk Altın İşletmeleri'],['TRENJ','TR Doğal Enerji Kaynakları'],['TEHOL','Tera Yatırım Teknoloji Holding',true,'VBTS/VBMS tedbiri: kredili alım ve açığa satış yasağı 22.12.2026 kapanışına kadar'],['TRGYO','Torunlar GYO'],['TRMET','TR Anadolu Metal Madencilik'],['TSKB','TSKB'],['TTKOM','Türk Telekom'],['TTRAK','Türk Traktör'],['TUKAS','Tukaş'],['TUPRS','Tüpraş'],['TURSG','Türkiye Sigorta'],['ULKER','Ülker Bisküvi'],['VAKBN','VakıfBank'],['VESTL','Vestel'],['YKBNK','Yapı Kredi'],['ZOREN','Zorlu Enerji']
  ].map(([symbol,name,recommendationEligible=true,marketWarning=''])=>({symbol:symbol+'.IS',name,recommendationEligible,marketStatus:recommendationEligible?'normal':'Yakın İzleme Pazarı',marketWarning:marketWarning&&Date.now()<=Date.parse('2026-12-22T23:59:59+03:00')?marketWarning:''}));
  const usSymbols=[
    ['AAPL','Apple'],['ABBV','AbbVie'],['ABT','Abbott'],['ACN','Accenture'],['ADBE','Adobe'],['AIG','American International Group'],['AMD','AMD'],['AMGN','Amgen'],['AMT','American Tower'],['AMZN','Amazon'],['AVGO','Broadcom'],['AXP','American Express'],['BA','Boeing'],['BAC','Bank of America'],['BNY','BNY'],['BKNG','Booking Holdings'],['BLK','BlackRock'],['BMY','Bristol Myers Squibb'],['C','Citigroup'],['CAT','Caterpillar'],['CHTR','Charter Communications'],['CL','Colgate-Palmolive'],['CMCSA','Comcast'],['COF','Capital One'],['COP','ConocoPhillips'],['COST','Costco'],['CRM','Salesforce'],['CSCO','Cisco'],['CVS','CVS Health'],['CVX','Chevron'],['DHR','Danaher'],['DIS','Disney'],['DOW','Dow'],['DUK','Duke Energy'],['EMR','Emerson Electric'],['EXC','Exelon'],['F','Ford'],['FDX','FedEx'],['GD','General Dynamics'],['GE','GE Aerospace'],['GEV','GE Vernova'],['GILD','Gilead Sciences'],['GM','General Motors'],['GOOGL','Alphabet'],['GOOG','Alphabet Class C'],['HONA','Honeywell Aerospace'],['HON','Honeywell Technologies'],['GS','Goldman Sachs'],['HD','Home Depot'],['IBM','IBM'],['INTC','Intel'],['JNJ','Johnson & Johnson'],['JPM','JPMorgan Chase'],['KHC','Kraft Heinz'],['KO','Coca-Cola'],['LIN','Linde'],['LLY','Eli Lilly'],['LMT','Lockheed Martin'],['LOW','Lowe’s'],['MA','Mastercard'],['MCD','McDonald’s'],['MDLZ','Mondelez'],['MDT','Medtronic'],['META','Meta Platforms'],['MMM','3M'],['MO','Altria'],['MRK','Merck'],['MS','Morgan Stanley'],['MSFT','Microsoft'],['NEE','NextEra Energy'],['NFLX','Netflix'],['NKE','Nike'],['NVDA','Nvidia'],['ORCL','Oracle'],['PEP','PepsiCo'],['PFE','Pfizer'],['PG','Procter & Gamble'],['PM','Philip Morris'],['QCOM','Qualcomm'],['RTX','RTX'],['SBUX','Starbucks'],['SCHW','Charles Schwab'],['SO','Southern Company'],['SPG','Simon Property Group'],['T','AT&T'],['TGT','Target'],['TMO','Thermo Fisher'],['TMUS','T-Mobile'],['TSLA','Tesla'],['TXN','Texas Instruments'],['UNH','UnitedHealth'],['UNP','Union Pacific'],['UPS','UPS'],['USB','U.S. Bancorp'],['V','Visa'],['VZ','Verizon'],['WFC','Wells Fargo'],['WMT','Walmart'],['XOM','Exxon Mobil']
  ].map(([symbol,name])=>({symbol,name}));

  const [indexResults,bistResults,usResults,macroResults,newsResults]=await Promise.all([
    mapLimit(keys,3,k=>safeYahoo(symbols[k])),
    mapLimit(bistSymbols,10,async x=>({...await safeYahooStock(x.symbol),name:x.name,recommendationEligible:x.recommendationEligible,marketStatus:x.marketStatus,marketWarning:x.marketWarning})),
    mapLimit(usSymbols,10,async x=>({...await safeYahooStock(x.symbol),name:x.name})),
    Promise.all([safeYahoo('USDTRY=X'),safeYahoo('EURTRY=X'),safeYahoo('^VIX'),safeGramGold(),safeGramSilver()]),
    Promise.allSettled([
      cached('rss:bloomberght-equity',()=>rss('https://www.bloomberght.com/rss/tum-haberler.xml','Bloomberg HT'),300000),
      cached('rss:trt-ekonomi-equity',()=>rss('https://www.trthaber.com/ekonomi_articles.rss','TRT Haber'),300000),
      cached('rss:bbc-business-equity',()=>rss('https://feeds.bbci.co.uk/turkce/rss.xml','BBC Türkçe'),300000)
    ])
  ]);
  const identityAudit=[...bistResults,...usResults];
  const identityValidCount=identityAudit.filter(x=>x&&x.ok&&x.identityValid===true).length;
  const identityIssues=identityAudit.filter(x=>x&&x.ok&&x.identityValid!==true).map(x=>({symbol:x.symbol,providerSymbol:x.providerSymbol,quoteType:x.quoteType,providerName:x.providerName}));
  const unavailable=identityAudit.filter(x=>!x||x.ok!==true).map(x=>({symbol:x&&x.symbol||'?',error:x&&x.error||'Veri alınamadı'}));
  console.log('[symbol-market] matched '+identityValidCount+'/'+identityAudit.length+'; unresolved '+JSON.stringify(identityIssues.slice(0,40))+'; unavailable '+JSON.stringify(unavailable));
  const usExchangeCounts=usResults.filter(x=>x&&x.ok).reduce((a,x)=>{const k=x.exchangeName||'BİLDİRİLMEDİ';a[k]=(a[k]||0)+1;return a;},{});
  const usOutsidePrimary=usResults.filter(x=>x&&x.ok&&!/^(NMS|NYQ|NASDAQ|NYSE)/i.test(String(x.exchangeName||''))).map(x=>({symbol:x.symbol,exchangeName:x.exchangeName}));
  console.log('[exchange] US venues '+JSON.stringify(usExchangeCounts)+'; outside NYSE/Nasdaq '+JSON.stringify(usOutsidePrimary));
  const bistExchangeCounts=bistResults.filter(x=>x&&x.ok).reduce((a,x)=>{const k=x.exchangeName||'BİLDİRİLMEDİ';a[k]=(a[k]||0)+1;return a;},{});
  const currencyCounts=identityAudit.filter(x=>x&&x.ok).reduce((a,x)=>{const k=x.providerCurrency||'BİLDİRİLMEDİ';a[k]=(a[k]||0)+1;return a;},{});
  const quoteTypeCounts=identityAudit.filter(x=>x&&x.ok).reduce((a,x)=>{const k=x.quoteType||'BİLDİRİLMEDİ';a[k]=(a[k]||0)+1;return a;},{});
  console.log('[data-meta] BIST venues '+JSON.stringify(bistExchangeCounts)+'; currencies '+JSON.stringify(currencyCounts)+'; quote types '+JSON.stringify(quoteTypeCounts));
  const market={};keys.forEach((k,i)=>market[k]=indexResults[i]);
  ['usdtry','eurtry','vix','gramGold','gramSilver'].forEach((k,i)=>market[k]=macroResults[i]);
  const rankMovers=rows=>rows.filter(x=>x&&x.ok&&x.identityValid===true&&Number.isFinite(x.change1d)).sort((a,b)=>b.change1d-a.change1d);
  market.bistStockChecks=bistResults;
  market.usStockChecks=usResults;
  market.bistStocks=bistResults.filter(x=>x&&x.ok).map(x=>{const meta=bistSymbols.find(y=>y.symbol===x.symbol);return {...x,recommendationEligible:meta?meta.recommendationEligible!==false:true,marketStatus:meta&&meta.marketStatus||'normal',marketWarning:meta&&meta.marketWarning||''};});
  market.usStocks=usResults.filter(x=>x&&x.ok);
  market.stocks=market.bistStocks;
  market.bistMovers={gainers:rankMovers(bistResults).slice(0,10),losers:rankMovers(bistResults).slice(-10).reverse(),coverage:market.bistStocks.length,total:bistSymbols.length};
  market.usMovers={gainers:rankMovers(usResults).slice(0,10),losers:rankMovers(usResults).slice(-10).reverse(),coverage:market.usStocks.length,total:usSymbols.length};
  const equityNewsPattern=/(borsa|hisse|hissedar|şirket|bilanç|temettü|kâr payı|yatırımcı|endeks|BIST|NASDAQ|NYSE|halka arz|stock|shares|earnings|equity|IPO|quarterly results)/i;
  const news=newsResults.flatMap(r=>r.status==='fulfilled'?r.value:[])
    .filter(x=>equityNewsPattern.test(String(x.title||'')+' '+String(x.summary||'')))
    .sort((a,b)=>new Date(b.published)-new Date(a.published))
    .filter((x,i,a)=>a.findIndex(y=>y.link===x.link)===i).slice(0,12);
  const analysis=buildMarketAssessment(market,{});
  applyDataCedarChecks(market);
  const verificationUniverse=[...bistResults,...usResults];
  if(process.env.DATACEDAR_API_KEY) {
    if(dataCedarRunning&&dataCedarPromise) {
      // Devam eden doğrulama işini AI kapısına da beklet.
    } else if(Date.now()-dataCedarLastRun>=6*60*60*1000) {
      dataCedarPromise=runDataCedarVerification(verificationUniverse).catch(err=>console.warn('[datacedar] worker error:',String(err&&err.message||err).slice(0,120))).finally(()=>{dataCedarPromise=null;});
    }
  }
  const pendingNews=news.map(n=>({...n,translatedTitle:n.title,translatedSummary:n.summary||'',translationStatus:'pending'}));
  mapLimit(news,3,translateNewsItem).then(async translatedNews=>{
    if(dashboardData){dashboardData={...dashboardData,news:translatedNews};cache.set('dashboard',{value:dashboardData,at:dashboardAt});}
    if(dataCedarPromise) await dataCedarPromise;
    applyDataCedarChecks(market);
    if(dataCedarStatus.state==='completed') {
      console.log('[ai] independent verification gate passed '+dataCedarStatus.verified+'/'+dataCedarStatus.total+'; unverified symbols excluded');
    }
    await maybeRunDailyAi(market,{},translatedNews,analysis);
  }).catch(err=>console.warn('[news/ai] equity background task failed:',String(err&&err.message||err).slice(0,140)));
  if(!latestAiAnalysis||!['ok','stale'].includes(latestAiAnalysis.status)) latestAiAnalysis=buildQuantFallback(market,'Ücretsiz teknik tarama · günlük kapanış verileri.');
  return {updatedAt:new Date().toISOString(),market,news:pendingNews,analysis,aiAnalysis:latestAiAnalysis,dataQuality:buildDataQuality(market,{}),newsStatus:pendingNews.length?'ok':'unavailable'};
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

/* telegram webhook integration: reuses the existing free web service; no extra Render service */
const telegramToken=String(process.env.TELEGRAM_BOT_TOKEN||'').trim();
const telegramChatId=String(process.env.TELEGRAM_CHAT_ID||'').trim();
const telegramWebhookPath=telegramToken?'/telegram/webhook/'+crypto.createHash('sha256').update(telegramToken).digest('hex').slice(0,40):'';
async function telegramApi(method,payload={}) {
  if(!telegramToken) throw new Error('TELEGRAM_BOT_TOKEN tanımlı değil');
  const response=await fetch('https://api.telegram.org/bot'+telegramToken+'/'+method,{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),signal:AbortSignal.timeout(12000)
  });
  const data=await response.json().catch(()=>({}));
  if(!response.ok||!data.ok) throw new Error('Telegram API '+response.status);
  return data.result;
}
async function telegramSend(chatId,textValue) {
  return telegramApi('sendMessage',{chat_id:chatId,text:String(textValue||'').slice(0,3900),disable_web_page_preview:true});
}
function telegramReport(kind='all') {
  if(!dashboardData||!dashboardData.market) return '';
  const m=dashboardData.market, lines=['FINANCE RADAR AI · PİYASA RAPORU', 'Veri zamanı: '+new Date(dashboardData.updatedAt||Date.now()).toLocaleString('tr-TR',{timeZone:'Europe/Istanbul'})];
  const show=(label,key)=>{const x=m[key];if(x&&x.ok&&Number.isFinite(x.price))lines.push(label+': '+Number(x.price).toLocaleString('tr-TR',{maximumFractionDigits:2})+(Number.isFinite(x.change)?' ('+(x.change>=0?'+':'')+x.change.toFixed(2)+'%)':''));};
  if(kind!=='bist'){show('BIST 100','bist100');show('S&P 500','sp500');show('Nasdaq','nasdaq');show('Ons altın','gold');show('Gümüş','silver');show('Bitcoin','btc');}
  if(kind!=='markets'){
    lines.push('', 'BIST izleme adayları:');
    const picks=(m.bistStocks||[]).filter(x=>x&&x.ok&&x.identityValid===true&&x.recommendationEligible!==false&&Number.isFinite(x.rsi14)).sort((a,b)=>Number(b.rsi14)-Number(a.rsi14)).slice(0,5);
    if(picks.length) for(const x of picks) lines.push((x.name||x.symbol)+' ('+String(x.symbol||'').replace('.IS','')+') · kapanış '+Number(x.price).toFixed(2)+' · RSI '+Number(x.rsi14).toFixed(1));
    else lines.push('Şu an doğrulanmış izleme adayı yok.');
    if(dashboardData.aiAnalysis&&dashboardData.aiAnalysis.headline)lines.push('', 'Sistem değerlendirmesi: '+dashboardData.aiAnalysis.headline);
  }
  lines.push('', 'Not: Veriler tamamlanmış günlük kapanışlardır; emir veya kişisel yatırım tavsiyesi değildir.');
  return lines.join('\n');
}
let telegramQuickLoading = null;
async function getTelegramQuickDashboard() {
  if(dashboardData&&dashboardData.market)return dashboardData;
  if(telegramQuickLoading)return telegramQuickLoading;
  telegramQuickLoading=(async()=>{
    const indices=[['bist100','XU100.IS'],['sp500','^GSPC'],['nasdaq','^IXIC']];
    const watch=[['AKBNK','Akbank'],['ASELS','Aselsan'],['BIMAS','BİM Mağazalar'],['EREGL','Ereğli Demir Çelik'],['FROTO','Ford Otosan'],['GARAN','Garanti BBVA'],['ISCTR','İş Bankası C'],['KCHOL','Koç Holding'],['MGROS','Migros'],['THYAO','Türk Hava Yolları'],['TUPRS','Tüpraş'],['YKBNK','Yapı Kredi']];
    const [indexRows,stocks]=await Promise.all([
      Promise.all(indices.map(async([key,symbol])=>[key,await safeYahoo(symbol)])),
      mapLimit(watch,6,async([symbol,name])=>({...await safeYahooStock(symbol+'.IS'),name,recommendationEligible:true,marketStatus:'normal'}))
    ]);
    const market={};
    for(const [key,value] of indexRows)market[key]=value;
    market.bistStockChecks=stocks;
    market.bistStocks=stocks.filter(x=>x&&x.ok);
    market.stocks=market.bistStocks;
    const snapshot={updatedAt:new Date().toISOString(),market,news:[],analysis:buildMarketAssessment(market,{}),aiAnalysis:{status:'quick_snapshot',headline:'Hızlı Telegram özeti · sınırlı hisse evreni'},quickTelegramSnapshot:true};
    if(!dashboardData){dashboardData=snapshot;dashboardAt=Date.now();}
    console.log('[telegram] quick snapshot ready; BIST stocks '+market.bistStocks.length+'/'+watch.length);
    return dashboardData;
  })().finally(()=>{telegramQuickLoading=null;});
  return telegramQuickLoading;
}
async function handleTelegramUpdate(update) {
  const msg=update&&update.message, chat=msg&&msg.chat&&msg.chat.id;
  if(!chat||!msg.text)return;
  const command=String(msg.text).trim().split(/\\s+/)[0].split('@')[0].toLowerCase();
  if(command==='/start'||command==='/help'){
    const intro=telegramChatId&&String(chat)!==telegramChatId
      ?'Bu bot özel olarak yapılandırılmış. Erişim iznin yok.'
      :('Finance Radar AI botu hazır.\nTelegram Chat ID: '+chat+'\n'+(telegramChatId?'Komutlar: /rapor, /bist, /piyasalar, /durum':'Kurulum için Render Environment bölümüne TELEGRAM_CHAT_ID = '+chat+' ekle; sonra botu yeniden başlat. Token değerini kimseyle paylaşma.'));
    await telegramSend(chat,intro);return;
  }
  if(!telegramChatId||String(chat)!==telegramChatId){await telegramSend(chat,'Bot henüz kişisel Chat ID ile yapılandırılmadı. /start komutuyla Chat ID bilgisini al.');return;}
  if(command==='/rapor'||command==='/bist'||command==='/piyasalar'){
    if(!dashboardData){refreshDashboard();}
    try{
      const data=dashboardData&&dashboardData.market?dashboardData:await getTelegramQuickDashboard();
      const report=telegramReport(command==='/bist'?'bist':command==='/piyasalar'?'markets':'all');
      const note=data.quickTelegramSnapshot?'\\n\\nHIZLI AÇILIŞ: 12 BIST hissesi tarandı. Tam 200 hisselik tarama arka planda sürüyor; bu kısa liste bağımsız DataCedar doğrulaması tamamlanmış liste değildir.':'';
      await telegramSend(chat,(report||'Rapor henüz hazır değil.')+note);
    }catch(error){
      console.warn('[telegram] quick report failed:',String(error&&error.message||error).slice(0,140));
      await telegramSend(chat,'Hızlı piyasa özeti şu an alınamadı. Biraz sonra tekrar dene; tam tarama arka planda devam ediyor.');
    }
    return;
  }
  if(command==='/durum'){
    await telegramSend(chat,'Finance Radar AI çalışıyor.\nWeb: https://finance-radar-ai.onrender.com\nVeri: '+(dashboardData?'hazır':'ilk yükleme bekleniyor')+'\nKaynak: tamamlanmış günlük kapanışlar.');return;
  }
  await telegramSend(chat,'Komutlar: /rapor · /bist · /piyasalar · /durum');
}
async function configureTelegramWebhook() {
  if(!telegramToken)return;
  const url='https://finance-radar-ai.onrender.com'+telegramWebhookPath;
  const delays=[0,3000,8000,15000,30000];
  for(let attempt=0;attempt<delays.length;attempt++) {
    if(delays[attempt]) await wait(delays[attempt]);
    try {
      const result=await telegramApi('setWebhook',{url,allowed_updates:['message']});
      console.log('[telegram] webhook configured:',!!result,'attempt:',attempt+1);
      return;
    } catch(error) {
      const cause=error&&error.cause;
      const detail=[error&&error.message,cause&&cause.code,cause&&cause.message].filter(Boolean).join(' | ').slice(0,220);
      console.warn('[telegram] webhook setup attempt '+(attempt+1)+'/'+delays.length+' failed:',detail);
    }
  }
  console.error('[telegram] webhook setup exhausted; check outbound access to api.telegram.org and TELEGRAM_BOT_TOKEN');
}


/* Institutional research radar: primary-domain-only, 7-day active window. */
const institutionSources = [
  {market:'TR',name:'İş Yatırım',domain:'isyatirim.com.tr',researchUrl:'https://www.isyatirim.com.tr/tr-tr/analiz/hisse/Sayfalar/Takip-Listesi.aspx?hl=tr-TR',extraResearchUrls:['https://arastirma.isyatirim.com.tr/'],query:'site:arastirma.isyatirim.com.tr hisse öneri model portföy hedef fiyat'},
  {market:'TR',name:'Garanti BBVA Yatırım',domain:'garantibbvayatirim.com.tr',researchUrl:'https://www.garantibbvayatirim.com.tr/arastirma-raporlari',query:'site:garantibbvayatirim.com.tr hisse öneri hedef fiyat'},
  {market:'TR',name:'Ak Yatırım',domain:'akyatirim.com.tr',researchUrl:'https://www.akyatirim.com.tr/tr/raporlarimiz/ak-yatirim-onerileri',query:'site:akyatirim.com.tr hisse öneri model portföy'},
  {market:'TR',name:'Yapı Kredi Yatırım',domain:'ykyatirim.com.tr',researchUrl:'https://www.ykyatirim.com.tr/hizmetler/arastirma',query:'site:ykyatirim.com.tr hisse öneri hedef fiyat'},
  {market:'TR',name:'Ziraat Yatırım',domain:'ziraatyatirim.com.tr',researchUrl:'https://www.ziraatyatirim.com.tr/arastirma',extraResearchUrls:['https://www.ziraatyatirim.com.tr/hisse-oneri-portfoyu','https://service.ziraatyatirim.com.tr/hisse-oneri-portfoyu'],query:'site:ziraatyatirim.com.tr hisse öneri araştırma'},
  {market:'US',name:'Goldman Sachs',domain:'goldmansachs.com',researchUrl:'https://www.goldmansachs.com/insights',query:'site:goldmansachs.com equity research stock rating price target'},
  {market:'US',name:'Morgan Stanley',domain:'morganstanley.com',researchUrl:'https://www.morganstanley.com/what-we-do/research',query:'site:morganstanley.com equity research stock rating price target'},
  {market:'US',name:'J.P. Morgan',domain:'jpmorgan.com',researchUrl:'https://www.jpmorgan.com/insights/research',query:'site:jpmorgan.com equity research stock rating price target'},
  {market:'US',name:'Bank of America',domain:'bofa.com',researchUrl:'https://business.bofa.com/en-us/content/market-strategies-insights.html',query:'site:bofa.com equity research stock rating price target'},
  {market:'US',name:'Citi',domain:'citigroup.com',researchUrl:'https://www.citigroup.com/global/insights/research',query:'site:citigroup.com equity research stock rating price target'}
];
let institutionalResearchCache={at:0,value:null};
let institutionalSourceStatus={};
function xmlText(value){
  return String(value||'').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,'$1')
    .replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>')
    .replace(/&quot;/g,'"').replace(/&#39;|&apos;/g,"'").trim();
}
function xmlTag(item,tag){
  const pattern='<'+tag+'[^>]*>([\\s\\S]*?)</'+tag+'>';
  const match=item.match(new RegExp(pattern,'i'));
  return match?xmlText(match[1]):'';
}
function domainMatches(value,domain){
  try{const host=new URL(value).hostname.toLowerCase();return host===domain||host.endsWith('.'+domain);}catch(_){return false;}
}
function decodeInstitutionHtml(value){
  return String(value||'').replace(/&nbsp;|&#160;/gi,' ').replace(/&amp;/gi,'&').replace(/&lt;/gi,'<')
    .replace(/&gt;/gi,'>').replace(/&quot;/gi,'"').replace(/&#39;|&apos;/gi,"'")
    .replace(/&#(\d+);/g,(_,n)=>String.fromCodePoint(Number(n))).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi,' ')
    .replace(/<[^>]+>/g,' ').replace(/\s+/g,' ').trim();
}
function classifyInstitutionalHeadline(title,context=''){
  const t=(String(title||'')+' '+String(context||'')).toLocaleLowerCase('en-US');
  // Classify only the item headline. Surrounding page text often contains unrelated navigation and other stocks.
  if(/\b(sell|underperform|underweight|reduce|downgraded to sell|rating\s*[:=-]?\s*sell|recommendation\s*[:=-]?\s*sell)\b|satış önerisi|sat tavsiyesi|endeks altı getiri/i.test(t))return 'SAT';
  if(/\b(buy|overweight|outperform|initiates\s+.*buy|rating\s*[:=-]?\s*buy|recommendation\s*[:=-]?\s*buy)\b|al tavsiyesi|al önerisi|endeks üstü getiri/i.test(t))return 'AL';
  if(/\b(hold|equal.weight|neutral|market.perform|rating\s*[:=-]?\s*hold|recommendation\s*[:=-]?\s*hold)\b|tut tavsiyesi|nötr/i.test(t))return 'TUT';
  return 'BELİRTİLMEMİŞ';
}
function extractInstitutionalDetails(title,market,context=''){
  const text=String(title||'')+' '+String(context||'');
  const target=text.match(/(?:target(?: price)?|price target|hedef fiyat(?:ı)?|kar al|take profit|tp)\s*[:：-]?\s*(?:\$|₺|TRY\s*)?([0-9][0-9,.]*)/i);
  const stop=text.match(/(?:stop loss|zarar durdur|stop)\s*[:：-]?\s*(?:\$|₺|TRY\s*)?([0-9][0-9,.]*)/i);
  const horizon=text.match(/(\d{1,2})\s*[- ]?(day|week|month|year|gün|hafta|ay|yıl)/i);
  const ticker=market==='US'?(String(title||'').match(/\(([A-Z]{1,5})\)/)||[])[1]||null:(String(title||'').match(/^\s*([A-Z]{4,5})\b/)||[])[1]||(String(title||'').match(/\(([A-Z]{4,5})\)/)||[])[1]||null;
  const number=x=>x?Number(x[1].replace(/,/g,'')):null;
  return {targetPrice:number(target),stopPrice:number(stop),targetCurrency:market==='US'?'USD':'TRY',horizon:horizon?horizon[0]:null,ticker};
}
function parseInstitutionDate(text){
  const s=String(text||'');
  let m=s.match(/\b(\d{1,2})[./-](\d{1,2})[./-](20\d{2})\b/);
  if(m){const d=new Date(Date.UTC(Number(m[3]),Number(m[2])-1,Number(m[1])));return Number.isFinite(d.getTime())?d:null;}
  m=s.match(/\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2}),?\s+(20\d{2})/i);
  if(m){const d=new Date(m[0]);return Number.isFinite(d.getTime())?d:null;}
  return null;
}
function parseInstitutionHtml(source,html){
  const rows=[],now=Date.now(),cutoff=now-30*86400000;
  const anchorRe=/<a\b([^>]*href\s*=\s*["'][^"']+["'][^>]*)>([\s\S]*?)<\/a>/gi;
  let m;
  while((m=anchorRe.exec(html))){
    const attrs=m[1],hrefMatch=attrs.match(/href\s*=\s*["']([^"']+)["']/i);
    if(!hrefMatch)continue;
    let url;try{url=new URL(hrefMatch[1],source.researchUrl).href;}catch(_){continue;}
    if(!domainMatches(url,source.domain))continue;
    const title=decodeInstitutionHtml(m[2]);if(title.length<8)continue;
    const context=decodeInstitutionHtml(html.slice(Math.max(0,m.index-650),Math.min(html.length,anchorRe.lastIndex+850)));
    const date=parseInstitutionDate(context)||parseInstitutionDate(title);
    if(!date||date.getTime()<cutoff||date.getTime()>now+86400000)continue;
    const detail=extractInstitutionalDetails(title,source.market,context);
    const action=classifyInstitutionalHeadline(title);
    rows.push({id:crypto.createHash('sha1').update(source.name+'|'+url+'|'+date.toISOString()).digest('hex').slice(0,16),
      market:source.market,institution:source.name,title,url,published:date.toISOString(),
      action,...detail,sourceDomain:source.domain,publisher:source.name,
      contentType:/\.pdf(?:$|\?)/i.test(url)?'PDF raporu':'Resmî araştırma sayfası',recordType:'official_page'});
  }
  // İş Yatırım's public tracking list exposes ticker, recommendation, target price and recommendation date in a table.
  if(source.name==='İş Yatırım'){
    const trs=[...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)];
    for(const tr of trs){
      const cells=[...tr[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(x=>decodeInstitutionHtml(x[1]));
      if(cells.length<5||!/^([A-Z]{4,5})$/.test(cells[0])||!['AL','SAT','TUT','G.G.','Ö.Y.'].includes(cells[1]))continue;
      const recommendationDate=parseInstitutionDate(cells[4]);
      if(!recommendationDate||recommendationDate.getTime()<cutoff||recommendationDate.getTime()>now+86400000)continue;
      const parseTrNumber=value=>{const n=Number(String(value||'').replace(/\./g,'').replace(',','.'));return Number.isFinite(n)?n:null;};
      rows.push({id:crypto.createHash('sha1').update('is-recommendation|'+cells.join('|')).digest('hex').slice(0,16),
        market:'TR',institution:source.name,title:cells[0]+' · '+cells[1]+' · hisse takip önerisi',
        url:source.researchUrl,published:recommendationDate.toISOString(),action:cells[1]==='AL'||cells[1]==='SAT'||cells[1]==='TUT'?cells[1]:'BELİRTİLMEMİŞ',
        ticker:cells[0],targetPrice:parseTrNumber(cells[2]),upsidePct:parseTrNumber(cells[3]),
        targetCurrency:'TRY',recordType:'official_recommendation',contentType:'Resmî hisse öneri tablosu',publisher:source.name});
    }
  }
  // Ak Yatırım publishes a public, structured closed-trade performance table.
  // Keep these explicitly marked as closed historical recommendations, never as active calls.
  if(source.name==='Ak Yatırım'){
    const trs=[...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)];
    for(const tr of trs){
      const cells=[...tr[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(x=>decodeInstitutionHtml(x[1]));
      if(cells.length<8||!/^\d{1,2}\.\d{1,2}\.20\d{2}$/.test(cells[0])||!/^([A-Z]{4,8}|F_[A-Z0-9]+)$/.test(cells[1]))continue;
      const opened=parseInstitutionDate(cells[0]);if(!opened||opened.getTime()<cutoff||opened.getTime()>now+86400000)continue;
      const closed=parseInstitutionDate(cells[6]);
      rows.push({id:crypto.createHash('sha1').update('ak-closed|'+cells.join('|')).digest('hex').slice(0,16),
        market:'TR',institution:source.name,title:cells[1]+' · '+cells[2]+' · kapanmış kısa vadeli öneri',
        url:source.researchUrl,published:opened.toISOString(),action:cells[2]==='AL'||cells[2]==='SAT'?cells[2]:'BELİRTİLMEMİŞ',
        ticker:cells[1],entryPrice:Number(cells[3].replace(/\./g,'').replace(',','.')),
        targetPrice:Number(cells[4].replace(/\./g,'').replace(',','.')),
        stopPrice:Number(cells[5].replace(/\./g,'').replace(',','.')),
        targetCurrency:'TRY',closedAt:closed?closed.toISOString():null,recordType:'closed_historical',
        contentType:'Kapanmış öneri · performans kaydı',publisher:source.name});
    }
  }
  return rows;
}
async function enrichInstitutionPdf(row){
  if(!/\.pdf(?:$|\?)/i.test(row.url))return row;
  try{
    const text=await fetchText('https://r.jina.ai/'+row.url);
    const plain=String(text||'').slice(0,160000);
    const rating=plain.match(/(?:tavsiye|öneri|rating|recommendation)\s*[:：-]\s*(AL|SAT|TUT|BUY|SELL|HOLD|OVERWEIGHT|UNDERWEIGHT|NEUTRAL)\b/i);
    const target=plain.match(/(?:hedef fiyat|target price|price target|12-month price target)\s*[:：-]?\s*(?:TRY|TL|USD|\$|₺)?\s*([0-9][0-9.,]*)/i);
    const stop=plain.match(/(?:zarar durdur|stop loss)\s*[:：-]?\s*(?:TRY|TL|USD|\$|₺)?\s*([0-9][0-9.,]*)/i);
    const horizon=plain.match(/(?:vade|horizon|investment period)\s*[:：-]\s*([^\n.]{2,35})/i);
    const actionMap={AL:'AL',BUY:'AL',OVERWEIGHT:'AL',SELL:'SAT',SAT:'SAT',UNDERWEIGHT:'SAT',HOLD:'TUT',TUT:'TUT',NEUTRAL:'TUT'};
    if(rating)row.action=actionMap[rating[1].toUpperCase()]||row.action;
    const number=m=>m?Number(m[1].replace(/,/g,'')):null;
    if(target)row.targetPrice=number(target);
    if(stop)row.stopPrice=number(stop);
    if(horizon)row.horizon=horizon[1].trim();
    row.pdfTextExtracted=true;
    row.contentType='PDF metni tarandı';
    row.extractionNote='Alanlar yalnızca PDF metnindeki açık etiketlerden çıkarıldı';
  }catch(error){
    row.pdfTextExtracted=false;
    row.extractionNote='PDF bağlantısı bulundu; metin otomatik okunamadı';
  }
  return row;
}
async function fetchInstitutionResearch(source){
  const out=[];let pageOk=false,rssOk=false;
  for(const pageUrl of [source.researchUrl,...(source.extraResearchUrls||[])]){
    try{
      const html=await fetchText(pageUrl,25000);
      const pageSource={...source,researchUrl:pageUrl};
      const pageRows=parseInstitutionHtml(pageSource,html);pageOk=true;
      const pdfRows=pageRows.filter(x=>x.contentType==='PDF raporu').slice(0,2);
      const pdfEnriched=await Promise.all(pdfRows.map(enrichInstitutionPdf));
      const enrichedByUrl=new Map(pdfEnriched.map(x=>[x.url,x]));
      out.push(...pageRows.map(x=>enrichedByUrl.get(x.url)||x));
    }catch(error){console.warn('[institutional] '+source.name+' official page failed:',String(error&&error.message||error).slice(0,100));}
  }
  const url='https://news.google.com/rss/search?q='+encodeURIComponent(source.query+' when:30d')+'&hl='+(source.market==='TR'?'tr':'en')+'&gl='+(source.market==='TR'?'TR':'US')+'&ceid='+(source.market==='TR'?'TR:tr':'US:en');
  try{
    const xml=await fetchText(url);
    rssOk=true;
    const items=[...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)].map(x=>x[1]);
    const now=Date.now(),cutoff=now-30*86400000;
    for(const item of items){
      const title=xmlTag(item,'title'),link=xmlTag(item,'link'),published=xmlTag(item,'pubDate'),sourceTag=item.match(/<source\b[^>]*url=["']([^"']+)["'][^>]*>([\s\S]*?)<\/source>/i);
      const sourceUrl=sourceTag?xmlText(sourceTag[1]):'',publisher=sourceTag?xmlText(sourceTag[2]):'';
      const date=Date.parse(published);
      if(!title||!Number.isFinite(date)||date<cutoff||date>now+3600000)continue;
      if(!domainMatches(sourceUrl,source.domain)&&!domainMatches(link,source.domain))continue;
      if(out.some(x=>x.url===link))continue;
      const detail=extractInstitutionalDetails(title,source.market);
      out.push({id:crypto.createHash('sha1').update(source.name+'|'+title+'|'+published).digest('hex').slice(0,16),
        market:source.market,institution:source.name,title,url:link,published:new Date(date).toISOString(),
        action:classifyInstitutionalHeadline(title),...detail,sourceDomain:source.domain,publisher:publisher||source.name,
        contentType:'Kurum kaynaklı yayın',recordType:'official_feed'});
    }
  }catch(error){console.warn('[institutional] '+source.name+' RSS failed:',String(error&&error.message||error).slice(0,100));}
  institutionalSourceStatus[source.name]={pageOk,rssOk,checkedAt:new Date().toISOString()};
  const unique=new Map();for(const row of out){const key=row.recordType==='closed_historical'||row.recordType==='official_recommendation'?row.id:row.url; if(!unique.has(key))unique.set(key,row);}
  const finalRows=[...unique.values()];
  const recent7=finalRows.filter(x=>Date.parse(x.published)>=Date.now()-7*86400000);
  const explicit7=recent7.filter(x=>['AL','SAT'].includes(x.action)&&x.ticker&&x.recordType!=='closed_historical');
  console.log('[institutional] '+source.name+' page='+pageOk+' rss='+rssOk+' total='+finalRows.length+' explicitCalls30d='+finalRows.filter(x=>['AL','SAT'].includes(x.action)&&x.ticker).length+' recent7d='+recent7.length+' eligible7d='+explicit7.length+' samples='+JSON.stringify(recent7.slice(0,8).map(x=>({date:String(x.published).slice(0,10),ticker:x.ticker,action:x.action,type:x.recordType,title:String(x.title||'').slice(0,90)}))));
  return finalRows;
}
async function getInstitutionalResearch(){
  if(institutionalResearchCache.value&&Date.now()-institutionalResearchCache.at<30*60*1000)return institutionalResearchCache.value;
  const results=await Promise.all(institutionSources.map(async source=>{
    try{return {source,rows:await fetchInstitutionResearch(source),error:null};}
    catch(error){console.warn('[institutional] '+source.name+' feed failed:',String(error&&error.message||error).slice(0,120));return {source,rows:[],error:'Kaynak şu an okunamadı'};}
  }));
  const allReports=results.flatMap(x=>x.rows).sort((a,b)=>Date.parse(b.published)-Date.parse(a.published));
  const activeCutoff=Date.now()-7*86400000;
  // Only current, explicit single-stock BUY/SELL calls belong in the compact radar.
  // General research, FX/macro reports, HOLDs and closed historical trades are excluded.
  const reports=allReports.filter(x=>Date.parse(x.published)>=activeCutoff&&x.ticker&&['AL','SAT'].includes(x.action)&&x.recordType!=='closed_historical');
  const coverageFor=market=>results.filter(x=>x.source.market===market).map(x=>({institution:x.source.name,researchUrl:x.source.researchUrl,available:!!(institutionalSourceStatus[x.source.name]?.pageOk||institutionalSourceStatus[x.source.name]?.rssOk),error:institutionalSourceStatus[x.source.name]?.pageOk||institutionalSourceStatus[x.source.name]?.rssOk?null:'Kaynaklara erişilemedi',pageOk:!!institutionalSourceStatus[x.source.name]?.pageOk,rssOk:!!institutionalSourceStatus[x.source.name]?.rssOk,count:x.rows.filter(r=>Date.parse(r.published)>=activeCutoff).length,archiveCount:x.rows.filter(r=>Date.parse(r.published)<activeCutoff).length}));
  const value={updatedAt:new Date().toISOString(),activeWindowDays:7,
    coverage:{TR:coverageFor('TR'),US:coverageFor('US')},
    reports,sourcePolicy:'Yalnızca son 7 günde yayımlanmış, hisse kodu belirlenmiş ve kurum tarafından açıkça AL/SAT olarak belirtilmiş güncel tavsiyeler. Genel raporlar, TUT görüşleri ve kapanmış işlemler hariçtir.'};
  institutionalResearchCache={at:Date.now(),value};return value;
}

const server=http.createServer(async(req,res)=>{
  const headers={'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Access-Control-Allow-Origin':'*'};

  if(telegramWebhookPath&&req.method==='POST'&&req.url===telegramWebhookPath){
    let raw='';req.on('data',chunk=>{raw+=chunk;if(raw.length>1000000)req.destroy();});
    req.on('end',async()=>{try{const update=JSON.parse(raw||'{}');await handleTelegramUpdate(update);res.writeHead(200,{'Content-Type':'text/plain'});res.end('ok');}catch(error){console.warn('[telegram] update failed:',String(error&&error.message||error).slice(0,120));if(!res.headersSent){res.writeHead(200,{'Content-Type':'text/plain'});res.end('ok');}}});
    return;
  }

  if(req.url==='/health'){res.writeHead(200,{'Content-Type':'text/plain'});return res.end('ok');}
  if(req.url==='/api/datacedar/status'){
    const checks=[...dataCedarChecks.values()];
    res.writeHead(200,headers);return res.end(JSON.stringify({...dataCedarStatus,checkedSymbols:checks.length,verifiedSymbols:checks.filter(x=>x.verified).map(x=>x.sid),failedSymbols:checks.filter(x=>!x.verified).slice(0,30).map(x=>({sid:x.sid,reason:x.reason||x.status,yahooDate:x.yahooDate||null,externalLatestDate:x.externalLatestDate||null,externalDates:x.externalDates||[]}))}));
  }
  if(req.url==='/api/institutional-research'){
    try{const data=await getInstitutionalResearch();res.writeHead(200,headers);return res.end(JSON.stringify(data));}
    catch(e){console.warn('[institutional] refresh failed:',String(e&&e.message||e).slice(0,140));res.writeHead(502,headers);return res.end(JSON.stringify({error:'Kurum araştırma akışı şu anda alınamıyor'}));}
  }
  if(req.url==='/api/calendar'){
    try{const data=await getEconomicCalendar();res.writeHead(200,headers);return res.end(JSON.stringify(data));}
    catch(e){console.warn('[calendar] fetch failed:',String(e&&e.message||e).slice(0,140));res.writeHead(502,headers);return res.end(JSON.stringify({error:'Ekonomik takvim şu anda alınamıyor'}));}
  }
  if(req.url==='/api/market'||req.url==='/api/dashboard'){
    if(dashboardData){
      const responseData={...dashboardData,freeTechnicalAnalysis:buildQuantFallback(dashboardData.market||{},'Ücretsiz teknik tarama, Gemini AI analizinden bağımsız üretilir.')};
      res.writeHead(200,headers);res.end(JSON.stringify(responseData));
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
function validateFrontendScripts() {
  const htmlPath=path.join(__dirname,'public','index.html');
  const html=fs.readFileSync(htmlPath,'utf8');
  const scripts=[...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  if(!scripts.length) throw new Error('Frontend inline script bulunamadı');
  scripts.forEach((match,i)=>new vm.Script(match[1],{filename:'public/index.html:inline-script-'+(i+1)}));
  console.log('[smoke] '+scripts.length+' frontend inline script(s) parsed successfully');
}
server.listen(PORT,'0.0.0.0',()=>{validateFrontendScripts();console.log('Finance Radar listening on '+PORT);scheduleDailyAiCheck();refreshDashboard();configureTelegramWebhook();});async function safeUsCpi() {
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
