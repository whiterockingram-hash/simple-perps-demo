'use strict';
// 🤖 Dan's paper trading bot (play money only — it never places real orders).
// Rule (from the backtest study, Dec 2026):
//   15-minute candles. After 3 closed candles the same colour in a row, enter the same way.
//   Stop = 3 × ATR(14) from entry. Once in, a trailing stop sits 4 × ATR behind the best price and only tightens.
//   Stopped out → wait for the next signal and go again. One position per market at a time.
// Each paper trade is $1,000 with no leverage. Fees + slippage of 0.055% are charged on entry and exit.

const MARKETS = ['BTC', 'ETH', 'SOL', 'HYPE', 'xyz:TSLA', 'xyz:NVDA'];
const NAMES = { 'xyz:TSLA': 'Tesla', 'xyz:NVDA': 'Nvidia' };
const IV = '15m', STEP = 900e3, STREAK = 3, STOP_ATR = 3, TRAIL_ATR = 4, FEE = 0.00055, SIZE = 1000;
const TICK_MS = 20000;

function atrOf(cs) {
  let atr = null;
  for (let i = 1; i < cs.length; i++) {
    const h = +cs[i].h, l = +cs[i].l, pc = +cs[i - 1].c;
    const tr = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    atr = atr == null ? tr : atr + (2 / 15) * (tr - atr);
  }
  return atr;
}
// Which way the last STREAK closed candles all went: 1 = all green, -1 = all red, 0 = mixed.
function streakOf(closed) {
  const last = closed.slice(-STREAK);
  if (last.length < STREAK) return 0;
  if (last.every(c => +c.c > +c.o)) return 1;
  if (last.every(c => +c.c < +c.o)) return -1;
  return 0;
}
// Pure step for one market, so it can be tested without a network. Returns { pos, closedTrade, opened }.
function step(pos, { price, closed, now }) {
  let closedTrade = null, opened = false;
  if (pos) {
    const s = pos.side;
    pos.best = s > 0 ? Math.max(pos.best, price) : Math.min(pos.best, price);
    const trail = s > 0 ? pos.best - pos.trailDist : pos.best + pos.trailDist;
    // the trail only takes over once it is tighter than the starting stop, and it never loosens
    pos.stop = s > 0 ? Math.max(pos.stop, trail) : Math.min(pos.stop, trail);
    if ((s > 0 && price <= pos.stop) || (s < 0 && price >= pos.stop)) {
      const ret = s * (price - pos.entry) / pos.entry - 2 * FEE;
      closedTrade = { coin: pos.coin, side: s, entry: pos.entry, exit: price, entryT: pos.entryT, exitT: now, ret, pnl: ret * SIZE,
        reason: (s > 0 ? price > pos.entry : price < pos.entry) ? 'trailing stop (profit)' : 'stop' };
      pos = null;
    }
  }
  const lastT = closed.length ? closed[closed.length - 1].t : 0;
  if (!pos && !closedTrade && closed.length > 30) {
    const sig = streakOf(closed);
    if (sig && lastT > (step.lastSignal[closed.coin] || 0)) {
      const atr = atrOf(closed);
      if (atr > 0) {
        pos = { coin: closed.coin, side: sig, entry: price, best: price, stop: price - sig * STOP_ATR * atr, trailDist: TRAIL_ATR * atr, entryT: now, signalT: lastT };
        opened = true;
      }
    }
  }
  if (opened) step.lastSignal[closed.coin] = lastT; // one entry per signal candle
  return { pos, closedTrade, opened };
}
step.lastSignal = {};

function createBot({ q, hl, log = () => {} }) {
  const positions = {}; // coin -> pos
  let timer = null, busy = false, lastTickAt = 0, lastError = '';

  async function init() {
    await q(`CREATE TABLE IF NOT EXISTS bot_trades (id SERIAL PRIMARY KEY, coin TEXT NOT NULL, side INT NOT NULL, entry DOUBLE PRECISION NOT NULL,
      exit DOUBLE PRECISION NOT NULL, entry_t BIGINT NOT NULL, exit_t BIGINT NOT NULL, ret DOUBLE PRECISION NOT NULL, pnl DOUBLE PRECISION NOT NULL, reason TEXT)`);
    await q(`CREATE TABLE IF NOT EXISTS bot_state (coin TEXT PRIMARY KEY, pos JSONB, last_signal BIGINT NOT NULL DEFAULT 0)`);
    await q(`CREATE TABLE IF NOT EXISTS bot_meta (k TEXT PRIMARY KEY, v TEXT)`);
    await q(`INSERT INTO bot_meta (k, v) VALUES ('started', $1) ON CONFLICT DO NOTHING`, [String(Date.now())]);
    for (const r of await q(`SELECT coin, pos, last_signal FROM bot_state`)) {
      if (r.pos) positions[r.coin] = r.pos;
      step.lastSignal[r.coin] = Number(r.last_signal) || 0;
    }
  }

  async function tickOne(coin) {
    const now = Date.now();
    const cs = await hl.info({ type: 'candleSnapshot', req: { coin, interval: IV, startTime: now - 120 * STEP, endTime: now } }, 'background');
    if (!Array.isArray(cs) || cs.length < 40) return;
    const live = cs[cs.length - 1], price = +live.c;
    const closed = cs.filter(c => c.t + STEP <= now); closed.coin = coin;
    if (!(price > 0)) return;
    const { pos, closedTrade, opened } = step(positions[coin] || null, { price, closed, now });
    if (closedTrade) {
      await q(`INSERT INTO bot_trades (coin, side, entry, exit, entry_t, exit_t, ret, pnl, reason) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [coin, closedTrade.side, closedTrade.entry, closedTrade.exit, closedTrade.entryT, closedTrade.exitT, closedTrade.ret, closedTrade.pnl, closedTrade.reason]);
      log(`bot: closed ${coin} ${closedTrade.side > 0 ? 'long' : 'short'} ${(closedTrade.ret * 100).toFixed(2)}%`);
    }
    if (opened) log(`bot: opened ${coin} ${pos.side > 0 ? 'long' : 'short'} at ${price}`);
    if (pos) positions[coin] = pos; else delete positions[coin];
    await q(`INSERT INTO bot_state (coin, pos, last_signal) VALUES ($1, $2, $3) ON CONFLICT (coin) DO UPDATE SET pos = $2, last_signal = $3`,
      [coin, pos ? JSON.stringify(pos) : null, step.lastSignal[coin] || 0]);
    if (pos) pos.price = price;
  }

  async function tick() {
    if (busy) return; busy = true;
    try {
      for (const coin of MARKETS) await tickOne(coin).catch(e => { lastError = coin + ': ' + e.message; });
      lastTickAt = Date.now();
    } finally { busy = false; }
  }

  async function summary() {
    const trades = await q(`SELECT coin, side, entry, exit, entry_t, exit_t, ret, pnl, reason FROM bot_trades ORDER BY exit_t DESC LIMIT 500`);
    const [meta] = await q(`SELECT v FROM bot_meta WHERE k = 'started'`);
    const by = {};
    for (const m of MARKETS) by[m] = { coin: m, name: NAMES[m] || m, trades: 0, wins: 0, pnl: 0 };
    for (const t of trades) { const b = by[t.coin]; if (!b) continue; b.trades++; b.wins += t.ret > 0 ? 1 : 0; b.pnl += t.pnl; }
    const open = Object.values(positions).map(p => ({ coin: p.coin, name: NAMES[p.coin] || p.coin, side: p.side, entry: p.entry, stop: p.stop, price: p.price || p.entry,
      upnl: p.price ? (p.side * (p.price - p.entry) / p.entry - 2 * FEE) * SIZE : 0, entryT: p.entryT }));
    const total = trades.reduce((a, t) => a + t.pnl, 0);
    return { started: meta ? Number(meta.v) : null, size: SIZE, rule: `15-min candles · ${STREAK} in a row → follow · stop ${STOP_ATR}×ATR · trail ${TRAIL_ATR}×ATR`,
      total, trades: trades.length, wins: trades.filter(t => t.ret > 0).length, markets: Object.values(by), open,
      recent: trades.slice(0, 25).map(t => ({ ...t, name: NAMES[t.coin] || t.coin })), lastTickAt, lastError };
  }

  return {
    async start() { await init(); await tick(); timer = setInterval(() => tick().catch(e => log('bot tick failed', e.message)), TICK_MS); log('Paper bot on'); },
    stop() { clearInterval(timer); }, tick, summary,
  };
}

module.exports = { createBot, step, streakOf, atrOf, MARKETS };
