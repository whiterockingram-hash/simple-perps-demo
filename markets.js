// Which markets Simple Perps offers, built from Hyperliquid's live lists.
//
// Crypto: Hyperliquid gives established coins 5x leverage or more and caps risky new listings at 3x,
// so we take coins with 5x+ that trade at least $250k a day (BTC, ETH and SOL always).
// That keeps the real projects and the big meme coins and leaves out the junk.
// Stocks, pre-IPO, indexes, commodities and FX: every market on XYZ and Entropy that actually trades
// ($100k a day or $1M open interest). When both list the same company, the busier one wins.
// Anything under $1M a day gets a "Low volume" label in the app.

const { hlPost } = require('./budget');

const PROVIDERS = ['', 'xyz', 'io'];
const CRYPTO_MIN_LEV = 5, CRYPTO_MIN_VOL = 250e3, OTHER_MIN_VOL = 100e3, OTHER_MIN_OI = 1e6, LOW_VOL = 1e6;
const ALWAYS = new Set(['BTC', 'ETH', 'SOL']);

const COINS = {
  BTC: 'Bitcoin', ETH: 'Ethereum', SOL: 'Solana', HYPE: 'Hyperliquid', XRP: 'XRP', BNB: 'BNB', DOGE: 'Dogecoin',
  ADA: 'Cardano', TRX: 'Tron', LINK: 'Chainlink', AVAX: 'Avalanche', SUI: 'Sui', DOT: 'Polkadot', LTC: 'Litecoin',
  BCH: 'Bitcoin Cash', NEAR: 'Near', APT: 'Aptos', UNI: 'Uniswap', AAVE: 'Aave', ATOM: 'Cosmos', ARB: 'Arbitrum',
  OP: 'Optimism', INJ: 'Injective', TIA: 'Celestia', SEI: 'Sei', TAO: 'Bittensor', RENDER: 'Render', FET: 'Fetch.ai',
  WLD: 'Worldcoin', ENA: 'Ethena', ONDO: 'Ondo', JUP: 'Jupiter', PENDLE: 'Pendle', LDO: 'Lido', CRV: 'Curve',
  ETC: 'Ethereum Classic', FIL: 'Filecoin', HBAR: 'Hedera', XLM: 'Stellar', ICP: 'Internet Computer', POL: 'Polygon',
  STX: 'Stacks', XMR: 'Monero', ZEC: 'Zcash', DASH: 'Dash', TON: 'Toncoin', ALGO: 'Algorand', RUNE: 'THORChain',
  STRK: 'Starknet', MNT: 'Mantle', PYTH: 'Pyth', BERA: 'Berachain', KAITO: 'Kaito', W: 'Wormhole', EIGEN: 'EigenLayer',
  JTO: 'Jito', VIRTUAL: 'Virtuals', APE: 'ApeCoin', ZRO: 'LayerZero', ETHFI: 'Ether.fi', MORPHO: 'Morpho',
  PAXG: 'PAX Gold', WLFI: 'World Liberty', LIT: 'Lighter', PUMP: 'Pump.fun', ASTER: 'Aster', XPL: 'Plasma', MON: 'Monad',
  TRUMP: 'Official Trump', FARTCOIN: 'Fartcoin', WIF: 'dogwifhat', PENGU: 'Pudgy Penguins', SPX: 'SPX6900',
  POPCAT: 'Popcat', BRETT: 'Brett', MOODENG: 'Moo Deng', AVNT: 'Avantis', IP: 'Story', S: 'Sonic',
  kPEPE: 'Pepe', kSHIB: 'Shiba Inu', kBONK: 'Bonk', kFLOKI: 'Floki', kLUNC: 'Terra Classic',
};
// [name, kind] for XYZ / Entropy markets. kind: stock | etf | preipo | index | commodity | fx. Unknown tickers show as the ticker.
const OTHERS = {
  NVDA: ['Nvidia'], TSLA: ['Tesla'], AAPL: ['Apple'], MSFT: ['Microsoft'], AMZN: ['Amazon'], GOOGL: ['Google'], META: ['Meta'],
  NFLX: ['Netflix'], AMD: ['AMD'], INTC: ['Intel'], MU: ['Micron'], AVGO: ['Broadcom'], TSM: ['TSMC'], ASML: ['ASML'],
  ARM: ['Arm'], QCOM: ['Qualcomm'], MRVL: ['Marvell'], AMAT: ['Applied Materials'], LRCX: ['Lam Research'], SNDK: ['SanDisk'],
  WDC: ['Western Digital'], DELL: ['Dell'], IBM: ['IBM'], ORCL: ['Oracle'], PLTR: ['Palantir'], NOW: ['ServiceNow'],
  CRWD: ['CrowdStrike'], PANW: ['Palo Alto Networks'], NET: ['Cloudflare'], ZM: ['Zoom'], COIN: ['Coinbase'], HOOD: ['Robinhood'],
  MSTR: ['Strategy'], CRCL: ['Circle'], BMNR: ['BitMine'], IREN: ['IREN'], CRWV: ['CoreWeave'], NBIS: ['Nebius'],
  RKLB: ['Rocket Lab'], GME: ['GameStop'], BB: ['BlackBerry'], NOK: ['Nokia'], RIVN: ['Rivian'], RDDT: ['Reddit'],
  HIMS: ['Hims & Hers'], MRNA: ['Moderna'], LLY: ['Eli Lilly'], COST: ['Costco'], EBAY: ['eBay'], DKNG: ['DraftKings'],
  TTWO: ['Take-Two'], BX: ['Blackstone'], ICE: ['ICE'], CVX: ['Chevron'], GEV: ['GE Vernova'], GLW: ['Corning'],
  BE: ['Bloom Energy'], LITE: ['Lumentum'], AAOI: ['Applied Optoelectronics'], UMC: ['UMC'], TWST: ['Twist Bioscience'],
  BABA: ['Alibaba'], TCNT: ['Tencent'], XIAOMI: ['Xiaomi'], SOFTBANK: ['SoftBank'], SMSN: ['Samsung'], HYUNDAI: ['Hyundai'],
  KIOXIA: ['Kioxia'], CXMT: ['CXMT'], UNITREE: ['Unitree'], ZHIPU: ['Zhipu AI'], MINIMAX: ['MiniMax'], CAMBRICON: ['Cambricon'],
  GIGADEV: ['GigaDevice'], RELIANCE: ['Reliance'], JIO: ['Jio'], IONQ: ['IonQ'], GPRO: ['GoPro'],
  SPCX: ['SpaceX', 'preipo'], ANT: ['Anthropic', 'preipo'], ANTH: ['Anthropic', 'preipo'], OAI: ['OpenAI', 'preipo'], SHEIN: ['Shein', 'preipo'],
  SOXL: ['Chips 3x Bull ETF', 'etf'], SOXS: ['Chips 3x Bear ETF', 'etf'], SMH: ['Semiconductor ETF', 'etf'], TQQQ: ['Nasdaq 3x ETF', 'etf'],
  TLT: ['20+ Yr Treasury ETF', 'etf'], XLE: ['Energy ETF', 'etf'], XBI: ['Biotech ETF', 'etf'], MAGS: ['Magnificent 7 ETF', 'etf'],
  URNM: ['Uranium Miners ETF', 'etf'], EWY: ['South Korea ETF', 'etf'], KORU: ['South Korea 3x ETF', 'etf'], EWT: ['Taiwan ETF', 'etf'],
  EWJ: ['Japan ETF', 'etf'], EWZ: ['Brazil ETF', 'etf'],
  SP500: ['S&P 500', 'index'], XYZ100: ['US Tech 100', 'index'], JP225: ['Nikkei 225', 'index'], KR200: ['KOSPI 200', 'index'], NIFTY: ['Nifty 50', 'index'],
  GOLD: ['Gold', 'commodity'], SILVER: ['Silver', 'commodity'], PLATINUM: ['Platinum', 'commodity'], PALLADIUM: ['Palladium', 'commodity'],
  COPPER: ['Copper', 'commodity'], CL: ['WTI Crude Oil', 'commodity'], BRENTOIL: ['Brent Crude Oil', 'commodity'],
  NATGAS: ['Natural Gas', 'commodity'], HO: ['Heating Oil', 'commodity'],
  EUR: ['Euro', 'fx'], JPY: ['Japanese Yen', 'fx'], GBP: ['British Pound', 'fx'],
};
const TAGS = { stock: 'Stock', etf: 'ETF', preipo: 'Pre-IPO', index: 'Index', commodity: 'Commodity', fx: 'FX' };

// rows: { [provider]: [meta, assetCtxs] } straight from Hyperliquid's metaAndAssetCtxs
function buildMarkets(rows) {
  const out = [], others = new Map();
  for (const dex of PROVIDERS) {
    const [meta, ctxs] = rows[dex] || [{ universe: [] }, []];
    meta.universe.forEach((u, i) => {
      if (u.isDelisted) return;
      const c = ctxs[i] || {}, vol = Number(c.dayNtlVlm) || 0, oi = (Number(c.openInterest) || 0) * (Number(c.markPx) || 0);
      const base = { id: u.name, vol: Math.round(vol), oi: Math.round(oi), lev: u.maxLeverage, low: vol < LOW_VOL };
      if (!dex) {
        if (!ALWAYS.has(u.name) && (u.maxLeverage < CRYPTO_MIN_LEV || vol < CRYPTO_MIN_VOL)) return;
        const k = /^k[A-Z]/.test(u.name);
        out.push({ ...base, name: COINS[u.name] || u.name, short: k ? u.name.slice(1) : u.name, group: 'crypto', kind: 'crypto',
          ...(k ? { note: `Priced per 1,000 ${u.name.slice(1)}.` } : {}) });
        return;
      }
      if (vol < OTHER_MIN_VOL && oi < OTHER_MIN_OI) return;
      const t = u.name.split(':')[1], [name, kind = 'stock'] = OTHERS[t] || [t];
      const m = { ...base, name, short: t, group: 'stocks', kind, tag: TAGS[kind] };
      const prev = others.get(name);
      if (!prev || vol > prev.vol) others.set(name, m); // same company on two providers: keep the busier one
    });
  }
  return [...out, ...others.values()];
}

// Mark price for every asset number (all providers), so the trade cap can value orders at the real price
function pricesByAsset(rows, dexList) {
  const out = new Map();
  for (const dex of PROVIDERS) {
    const [meta, ctxs] = rows[dex] || [{ universe: [] }, []];
    const di = dex ? dexList.findIndex(d => d && d.name === dex) : 0;
    if (di < 0) continue;
    meta.universe.forEach((u, i) => { const px = Number(ctxs[i]?.markPx); if (px) out.set(dex ? 100000 + di * 10000 + i : i, px); });
  }
  return out;
}

function createMarkets({ hlApi, log = console.log, fetchImpl = fetch }) {
  let list = [], at = 0, loading = null, prices = new Map();
  const info = body => hlPost(`${hlApi}/info`, body, 'background', { fetchImpl }).then(r => { if (!r.ok) throw new Error('Hyperliquid ' + r.status); return r.json(); });
  async function load() {
    const dexList = await info({ type: 'perpDexs' });
    const rows = {};
    await Promise.all(PROVIDERS.map(async dex => {
      if (dex && !dexList.some(d => d && d.name === dex)) return; // provider not on this network
      rows[dex] = await info({ type: 'metaAndAssetCtxs', ...(dex ? { dex } : {}) });
    }));
    const next = buildMarkets(rows);
    if (next.length) { list = next; at = Date.now(); prices = pricesByAsset(rows, dexList); }
  }
  function refresh() {
    if (!loading) loading = load().catch(e => log('markets: ' + e.message)).finally(() => { loading = null; });
    return loading;
  }
  return {
    ready: refresh,
    list() { if (Date.now() - at > 600000) refresh(); return list; },
    ids() { return this.list().map(m => m.id); },
    // markets auto-follow may open trades in: not the low-volume ones (too easy to push the price around)
    copyable() { return new Set(this.list().filter(m => !m.low).map(m => m.id)); },
    priceOf: asset => prices.get(Number(asset)) || 0,
    at: () => at,
  };
}

module.exports = { buildMarkets, createMarkets, pricesByAsset, PROVIDERS };
