const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.PORT || 10000);
let cache = { value: null, at: 0 };
const CACHE_MS = 60_000;

async function getJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(9000), headers: { 'User-Agent': 'FinanceRadarAI/1.0' } });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response.json();
}

async function marketData() {
  if (cache.value && Date.now() - cache.at < CACHE_MS) return cache.value;
  const fxPairs = [
    ['USD','TRY'], ['EUR','TRY'], ['XAU','TRY']
  ];
  const results = await Promise.allSettled([
    ...fxPairs.map(([base, quote]) => getJson('https://api.frankfurter.dev/v2/rate/' + base.toLowerCase() + '/' + quote.toLowerCase())),
    getJson('https://data-api.binance.vision/api/v3/ticker/price?symbol=BTCUSDT'),
    getJson('https://data-api.binance.vision/api/v3/ticker/price?symbol=ETHUSDT')
  ]);
  const item = (r, source, unit) => r.status === 'fulfilled'
    ? { value: Number(r.value.rate ?? r.value.price), date: r.value.date || null, source, unit, ok: true }
    : { value: null, date: null, source, unit, ok: false, error: 'Veri kaynağına şu an ulaşılamadı' };
  const fx = results.slice(0,3);
  const btc = results[3], eth = results[4];
  const gold = item(fx[2], 'Frankfurter · merkez bankası referansları', 'TRY / troy ounce');
  if (gold.ok) gold.value = gold.value / 31.1034768;
  const data = {
    updatedAt: new Date().toISOString(),
    usdtry: item(fx[0], 'Frankfurter · günlük referans kur', 'TRY'),
    eurtry: item(fx[1], 'Frankfurter · günlük referans kur', 'TRY'),
    gramGold: gold,
    btc: item(btc, 'Binance Spot', 'USDT'),
    eth: item(eth, 'Binance Spot', 'USDT')
  };
  cache = { value: data, at: Date.now() };
  return data;
}

const server = http.createServer(async (req, res) => {
  if (req.url === '/health') { res.writeHead(200, {'Content-Type':'text/plain'}); return res.end('ok'); }
  if (req.url === '/api/market') {
    try {
      const data = await marketData();
      res.writeHead(200, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Access-Control-Allow-Origin':'*'});
      return res.end(JSON.stringify(data));
    } catch (e) {
      res.writeHead(502, {'Content-Type':'application/json; charset=utf-8'});
      return res.end(JSON.stringify({ error: 'Piyasa verisi şu an alınamadı.' }));
    }
  }
  const pathname = req.url.split('?')[0];
  const file = pathname === '/' ? 'index.html' : path.basename(pathname);
  const filePath = path.join(__dirname, 'public', file);
  fs.readFile(filePath, (err, body) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    const type = file.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/octet-stream';
    res.writeHead(200, {'Content-Type':type});
    res.end(body);
  });
});
server.listen(PORT, '0.0.0.0', () => console.log('Finance Radar listening on ' + PORT));
