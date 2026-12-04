// Simple Perps server
// Serves the app and is the only route trades take to Hyperliquid, so the location
// rules below can't be skipped by editing the page in a browser.
//
// Settings (Render → Environment):
//   HL_NETWORK       testnet | mainnet            (default testnet)
//   MAX_ORDER_USD    largest new trade per order   (default 1000, 0 = no cap)
//   PROXYCHECK_KEY   optional proxycheck.io key, turns on VPN/proxy blocking
//   DATABASE_URL     Postgres for the leaderboard and auto-follow (off without it)
//   COPY_KEY_SECRET  64 hex chars; encrypts stored auto-follow keys (auto-follow off without it)
//   PORT             set by Render automatically

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const geoip = require('geoip-lite');
const { createSocial } = require('./social');
const { createIgBot } = require('./ig-bot');
const { createMarkets } = require('./markets');
const { hlPost } = require('./budget');

const NETWORK = process.env.HL_NETWORK === 'mainnet' ? 'mainnet' : 'testnet';
const HL_API = NETWORK === 'mainnet' ? 'https://api.hyperliquid.xyz' : 'https://api.hyperliquid-testnet.xyz';
const MAX_ORDER_USD = Number(process.env.MAX_ORDER_USD ?? 1000) || 0;
const PROXYCHECK_KEY = process.env.PROXYCHECK_KEY || '';
const PORT = process.env.PORT || 3000;

// Markets the app offers: built from Hyperliquid's live lists (see markets.js), refreshed every 10 minutes.
// The page, the leaderboard and auto-follow all use this one list.
const CORE_MARKETS = ['BTC', 'ETH', 'SOL', 'xyz:TSLA', 'xyz:NVDA', 'xyz:AAPL', 'xyz:SPCX', 'xyz:ANT', 'io:OAI'];
const markets = createMarkets({ hlApi: HL_API });
markets.ready();
const MARKETS = () => { const l = markets.ids(); return l.length ? l : CORE_MARKETS; };
const OLD_BUILDER = '0x96405e5cf188526d6f0d2e8a7a403aa1e6d11b00', BUILDER_FEE = 30; // 0.03% app fee
// App fees move to the dedicated fee wallet once it holds the 100 USDC Hyperliquid asks of a fee receiver,
// the same rule the app uses, so copy trades and hand trades always pay the same wallet.
const FEE_WALLET = String(process.env.FEE_WALLET || '0x60778f359ee9fb73384dca85e3138cf7ee781aac').toLowerCase();
let BUILDER = OLD_BUILDER;

// ---- Who can't open trades -------------------------------------------------
// Matches Hyperliquid's Terms of Use: the United States, Ontario, and sanctioned territories.
// Region codes are ISO 3166-2 subdivisions (UA-43 Crimea, UA-40 Sevastopol, UA-14 Donetsk, UA-09 Luhansk).
const BLOCKED_COUNTRIES = new Set(['US', 'CU', 'IR', 'KP', 'SY', 'PR', 'GU', 'VI', 'AS', 'MP', 'UM']);
const BLOCKED_REGIONS = new Set(['CA-ON', 'UA-43', 'UA-40', 'UA-14', 'UA-09']);

function isBlockedPlace(country, region) {
  if (!country) return false;
  return BLOCKED_COUNTRIES.has(country) || BLOCKED_REGIONS.has(`${country}-${region}`);
}

function clientIp(req) {
  const cf = req.headers['cf-connecting-ip'];
  if (cf) return cf;
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket.remoteAddress || '';
}

const isPrivateIp = ip => /^(::1|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::ffff:127\.|fc|fd)/i.test(ip.replace(/^::ffff:/, '')) || ip === '::1';

// VPN / proxy check (only when a proxycheck.io key is set). Results cached for an hour.
const vpnCache = new Map();
async function isVpn(ip) {
  if (!PROXYCHECK_KEY || isPrivateIp(ip)) return false;
  const hit = vpnCache.get(ip);
  if (hit && hit.until > Date.now()) return hit.vpn;
  try {
    const r = await fetch(`https://proxycheck.io/v2/${encodeURIComponent(ip)}?key=${PROXYCHECK_KEY}&vpn=1`, { signal: AbortSignal.timeout(3000) });
    const j = await r.json();
    const vpn = j[ip]?.proxy === 'yes';
    vpnCache.set(ip, { vpn, until: Date.now() + 3600e3 });
    return vpn;
  } catch { return false; } // don't lock everyone out if the checker is down
}

// The full location verdict for one request
async function checkLocation(req) {
  const ip = clientIp(req);
  // Cloudflare (once the domain sits behind it) gives the country directly
  const cfCountry = req.headers['cf-ipcountry'];
  const geo = geoip.lookup(ip.replace(/^::ffff:/, ''));
  const country = (cfCountry && cfCountry !== 'XX' ? cfCountry : geo?.country) || '';
  const region = geo?.region || '';

  if (!country) {
    if (isPrivateIp(ip)) return { allowed: true, country: 'LOCAL', region: '', reason: '' }; // running on your own laptop
    return { allowed: false, country: '', region: '', reason: "We couldn't confirm your location" };
  }
  if (isBlockedPlace(country, region)) return { allowed: false, country, region, reason: 'Trading is not available in your location' };
  if (await isVpn(ip)) return { allowed: false, country, region, reason: 'Turn off your VPN or proxy to trade' };
  return { allowed: true, country, region, reason: '' };
}

// ---- What counts as opening risk --------------------------------------------
// Opening, adding to, flipping or re-opening a position is blocked for restricted users.
// Closing, cancelling, stop-loss changes on existing trades, and adding margin stay allowed,
// so nobody is ever stuck in a trade.
function opensRisk(action) {
  if (!action || typeof action !== 'object') return false;
  switch (action.type) {
    case 'order': return (action.orders || []).some(o => !o.r);
    case 'modify': return !action.order?.r;
    case 'batchModify': return (action.modifies || []).some(m => !m.order?.r);
    case 'twapOrder': return !action.twap?.r;
    default: return false;
  }
}

// Largest new (non-reduce-only) order value in USD. Stop-entry (trigger) orders count too, and each order is
// valued at the higher of its own price and the market price, so a far-off limit price can't shrink it.
// priceOf(asset) gives the current market price (0 if unknown).
function largestNewOrderUsd(action, priceOf = () => 0) {
  const list = action?.type === 'order' ? action.orders || []
    : action?.type === 'modify' ? [action.order]
    : action?.type === 'batchModify' ? (action.modifies || []).map(m => m.order) : [];
  return Math.max(0, ...list.filter(o => o && !o.r).map(o => {
    const px = Math.max(Number(o.p) || 0, Number(o.t?.trigger?.triggerPx) || 0, Number(priceOf(o.a)) || 0);
    return px * (Number(o.s) || 0);
  }));
}

// The only Hyperliquid actions this app sends. Anything else (withdrawals, transfers, TWAPs, vault moves...)
// people can still do on Hyperliquid itself, just not through our server.
const ALLOWED_ACTIONS = new Set(['order', 'cancel', 'cancelByCloid', 'modify', 'batchModify', 'updateLeverage',
  'updateIsolatedMargin', 'approveAgent', 'approveBuilderFee', 'agentEnableDexAbstraction']);

// Per-visitor speed limit on trade requests, so one person can't burn the server's Hyperliquid allowance
const RATE = { windowMs: 60000, max: 40, burstMs: 5000, burst: 12 };
const hits = new Map();
function tooFast(ip) {
  const now = Date.now(), list = (hits.get(ip) || []).filter(t => now - t < RATE.windowMs);
  list.push(now); hits.set(ip, list);
  return list.length > RATE.max || list.filter(t => now - t < RATE.burstMs).length > RATE.burst;
}
setInterval(() => { const now = Date.now(); for (const [ip, l] of hits) if (!l.some(t => now - t < RATE.windowMs)) hits.delete(ip); }, 60000).unref();

// ---- HTTP -------------------------------------------------------------------
// Browser safety headers on every response
const BASE_HEADERS = {
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
};
// What the page may load and talk to. Scripts: only our own files plus the page's one inline script
// (allowed by its exact fingerprint, worked out at start-up), so injected scripts can't run and the
// trading key can't be sent to anyone else's server.
const inlineScriptHashes = file => {
  const html = fs.readFileSync(path.join(__dirname, file), 'utf8');
  return [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)]
    .map(m => `'sha256-${crypto.createHash('sha256').update(m[1]).digest('base64')}'`).join(' ');
};
const cspFor = file => [
  "default-src 'self'",
  `script-src 'self' ${inlineScriptHashes(file)}`,
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: blob:",
  "media-src 'self'",
  "connect-src 'self' https://api.hyperliquid.xyz https://api.hyperliquid-testnet.xyz wss://api.hyperliquid.xyz wss://api.hyperliquid-testnet.xyz"
    // WalletConnect (connect the MetaMask phone app from any browser)
    + " wss://relay.walletconnect.org wss://relay.walletconnect.com https://rpc.walletconnect.org https://rpc.walletconnect.com"
    + " https://pulse.walletconnect.org https://verify.walletconnect.org https://verify.walletconnect.com https://echo.walletconnect.com",
  "frame-src https://verify.walletconnect.org https://verify.walletconnect.com",
  "worker-src 'self'", "manifest-src 'self'",
  "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'", "object-src 'none'",
].join('; ');
const CSP = { 'index.html': cspFor('index.html'), 'privacy.html': cspFor('privacy.html'), 'admin.html': cspFor('admin.html') };
// lab.html: test page for Reown email / social login (embedded wallets talk to Reown's servers and secure iframe)
const REOWN = 'https://*.walletconnect.org https://*.walletconnect.com wss://*.walletconnect.org wss://*.walletconnect.com https://*.reown.com https://*.web3modal.org';
CSP['lab.html'] = [
  "default-src 'self'", `script-src 'self' ${inlineScriptHashes('lab.html')}`,
  "style-src 'self' 'unsafe-inline' https://fonts.reown.com https://fonts.googleapis.com", "font-src 'self' https://fonts.reown.com https://fonts.gstatic.com",
  `img-src 'self' data: blob: https://*.walletconnect.org https://*.walletconnect.com https://*.reown.com https://*.web3modal.org`,
  `connect-src 'self' https://api.hyperliquid.xyz https://api.hyperliquid-testnet.xyz ${REOWN}`,
  "frame-src https://secure.walletconnect.org https://secure-mobile.walletconnect.org https://verify.walletconnect.org https://verify.walletconnect.com",
  "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'", "object-src 'none'",
].join('; ');

const send = (res, code, body) => {
  res.writeHead(code, { ...BASE_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

const readBody = req => new Promise((ok, fail) => {
  let data = '';
  req.on('data', c => { data += c; if (data.length > 1e6) { fail(new Error('too large')); req.destroy(); } });
  req.on('end', () => ok(data));
  req.on('error', fail);
});

async function handleExchange(req, res) {
  if (tooFast(clientIp(req))) return send(res, 429, { status: 'err', response: 'Too many requests, slow down a little' });
  let payload;
  try { payload = JSON.parse(await readBody(req)); } catch { return send(res, 400, { status: 'err', response: 'Bad request' }); }
  const action = payload?.action;
  if (!action || !ALLOWED_ACTIONS.has(action.type)) return send(res, 400, { status: 'err', response: 'That action is not available in Simple Perps' });

  if (opensRisk(action)) {
    const loc = await checkLocation(req);
    const declared = String(req.headers['x-residence'] || '');
    const [dc, dr] = declared.split('-');
    if (!loc.allowed) {
      console.log(`blocked trade: ${loc.country}-${loc.region} ${clientIp(req)} (${loc.reason})`);
      return send(res, 403, { status: 'err', response: loc.reason });
    }
    if (!declared) return send(res, 403, { status: 'err', response: 'Confirm where you live before trading' });
    if (isBlockedPlace(dc, dr)) return send(res, 403, { status: 'err', response: 'Trading is not available where you live' });
    const usd = largestNewOrderUsd(action, markets.priceOf);
    if (MAX_ORDER_USD && usd > MAX_ORDER_USD * 1.02) // small allowance for the slippage built into market orders
      return send(res, 403, { status: 'err', response: `Max trade size is $${MAX_ORDER_USD.toLocaleString()} for now` });
  }

  try {
    const r = await hlPost(`${HL_API}/exchange`, payload, 'trade');
    const text = await r.text();
    res.writeHead(r.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(text);
  } catch (e) {
    if (e.busy) return send(res, 503, { status: 'err', response: 'Hyperliquid is busy, try again in a moment' });
    send(res, 502, { status: 'err', response: 'Hyperliquid did not respond, try again' });
  }
}

const readJson = req => readBody(req).then(t => { try { return JSON.parse(t || '{}'); } catch { return {}; } });

const social = createSocial({ network: NETWORK, hlApi: HL_API, cap: MAX_ORDER_USD, markets: MARKETS, copyable: () => markets.copyable(),
  builder: () => BUILDER, builderFee: BUILDER_FEE, checkLocation, isBlockedPlace });
async function checkFeeWallet() {
  if (BUILDER === FEE_WALLET) return;
  try {
    const ask = body => fetch(HL_API + '/info', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
    const [perp, spot] = await Promise.all([ask({ type: 'clearinghouseState', user: FEE_WALLET }), ask({ type: 'spotClearinghouseState', user: FEE_WALLET })]);
    const usd = Math.max(Number(perp?.marginSummary?.accountValue) || 0, Number((spot?.balances || []).find(x => x.coin === 'USDC')?.total) || 0);
    if (usd >= 100) { BUILDER = FEE_WALLET; console.log('App fees now go to the fee wallet', FEE_WALLET); }
  } catch {}
}
if (NETWORK === 'mainnet' && !process.env.NO_FEE_SWITCH) { checkFeeWallet(); setInterval(checkFeeWallet, 5 * 60e3).unref(); }

const igBot = createIgBot();

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.webp': 'image/webp', '.woff2': 'font/woff2',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.webmanifest': 'application/manifest+json' };
const ROOT = __dirname;
const PUBLIC = new Set(['index.html', 'manifest.json', 'sw.js', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png', 'mascot.png', 'mascot-lg.jpg', 'og.png', 'qr.png', 'privacy.html', 'lab.html', 'admin.html', 'i18n.js']);

function serveFile(req, res) {
  let name = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '') || 'index.html';
  if (name === 'privacy') name = 'privacy.html';
  if (name === 'lab') name = 'lab.html';
  if (name === 'admin' || name === 'hq') name = 'admin.html';
  // only the app's own files are served, plus marketing images in ig/ (used for Instagram posts)
  // and the trading-desk beats in audio/ (Pro page vibes)
  const isAudio = /^audio\/[a-z0-9-]+\.mp3$/.test(name);
  const isApe = /^(apes|store|game|merch)\/[a-z]+\.webp$/.test(name) || /^fonts\/[a-z]+\.woff2$/.test(name); // Ape Nation avatars, store items, Game mode worlds, our fonts
  const isVendor = /^vendor\/[a-z0-9.-]+\.js$/.test(name) || /^vendor\/lab\/appkit-[A-Za-z0-9-]+\.js$/.test(name); // pinned third-party code (versioned file names)
  if (!PUBLIC.has(name) && !/^ig\/[a-z0-9-]+\.(jpg|mp4)$/.test(name) && !isAudio && !isVendor && !isApe) name = 'index.html';
  fs.readFile(path.join(ROOT, name), (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    if (isAudio) {
      // phones (iPhone Safari especially) only play audio when the server answers byte-range requests
      const base = { ...BASE_HEADERS, 'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=86400' };
      const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      if (!m) { res.writeHead(200, { ...base, 'Content-Length': buf.length }); return res.end(buf); }
      let start = m[1] === '' ? buf.length - Number(m[2]) : Number(m[1]);
      let end = m[1] !== '' && m[2] !== '' ? Number(m[2]) : buf.length - 1;
      start = Math.max(0, start); end = Math.min(end, buf.length - 1);
      if (!(start <= end)) { res.writeHead(416, { 'Content-Range': `bytes */${buf.length}` }); return res.end(); }
      res.writeHead(206, { ...base, 'Content-Range': `bytes ${start}-${end}/${buf.length}`, 'Content-Length': end - start + 1 });
      return res.end(buf.subarray(start, end + 1));
    }
    res.writeHead(200, { ...BASE_HEADERS, ...(CSP[name] ? { 'Content-Security-Policy': CSP[name] } : {}),
      'Content-Type': TYPES[path.extname(name)] || 'application/octet-stream',
      'Cache-Control': name.endsWith('.html') || name === 'sw.js' ? 'no-cache' : isVendor ? 'public, max-age=31536000, immutable' : 'public, max-age=3600' });
    res.end(buf);
  });
}

// Chart candles, shared by everyone and cached briefly. Browsers fetch candles here first, so a busy home
// network (several tabs and phones on one connection) doesn't run into Hyperliquid's per-address rate limit.
const TF_SEC = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 };
const candleCache = new Map();
async function candles(coin, interval) {
  const key = coin + '|' + interval, hit = candleCache.get(key);
  if (hit?.rows && Date.now() - hit.at < 15000) return hit.rows;
  if (hit?.pending) return hit.pending;
  const end = Date.now();
  const pending = hlPost(`${HL_API}/info`, { type: 'candleSnapshot', req: { coin, interval, startTime: end - TF_SEC[interval] * 1000 * 120, endTime: end } }, 'chart')
    .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then(rows => { if (!Array.isArray(rows)) throw new Error('bad reply'); candleCache.set(key, { at: Date.now(), rows }); if (candleCache.size > 500) candleCache.delete(candleCache.keys().next().value); return rows; })
    .catch(e => { // Hyperliquid busy: show the last chart we had (a little old beats a blank chart)
      const old = candleCache.get(key);
      candleCache.set(key, { at: old?.at || 0, rows: old?.rows });
      if (old?.rows && Date.now() - old.at < 30 * 60e3) return old.rows;
      throw e;
    });
  candleCache.set(key, { ...(hit || {}), pending });
  return pending;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/api/markets') { res.setHeader('Cache-Control', 'public, max-age=120'); return send(res, 200, { at: markets.at(), markets: markets.list() }); }
    if (url.pathname === '/api/candles') {
      const coin = url.searchParams.get('coin') || '', interval = url.searchParams.get('interval') || '';
      if (!/^[A-Za-z0-9:@._-]{1,40}$/.test(coin) || !TF_SEC[interval]) return send(res, 400, { error: 'Bad request' });
      try { res.setHeader('Cache-Control', 'public, max-age=10'); return send(res, 200, await candles(coin, interval)); }
      catch (e) { return send(res, 503, { error: 'Busy, try again' }); }
    }
    if (url.pathname === '/api/config') return send(res, 200, { network: NETWORK, maxOrderUsd: MAX_ORDER_USD });
    if (url.pathname === '/api/geo') return send(res, 200, await checkLocation(req));
    if (url.pathname === '/api/exchange' && req.method === 'POST') return handleExchange(req, res);
    if (await igBot.route(req, res, url, { send })) return;
    if (await social.route(req, res, url, { send, readJson })) return;
    if (url.pathname.startsWith('/api/')) return send(res, 404, { status: 'err', response: 'Not found' });
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    serveFile(req, res);
  } catch (e) {
    console.error(e);
    send(res, 500, { status: 'err', response: 'Server error' });
  }
});
if (require.main === module) {
  server.listen(PORT, () => console.log(`Simple Perps on :${PORT} (${NETWORK}, max order $${MAX_ORDER_USD || '∞'})`));
  social.start().catch(e => console.error('Leaderboard failed to start:', e.message));
  igBot.start().catch(e => console.error('Instagram bot failed to start:', e.message));
}

module.exports = { opensRisk, largestNewOrderUsd, isBlockedPlace };
