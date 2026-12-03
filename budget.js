// Hyperliquid allows each server address 1200 "weight" of requests per minute, shared by EVERYTHING this
// server sends: every user's trades, auto-follow, the leaderboard and market data. Running out means
// nobody can trade until it refills. This keeps a running estimate and makes background work give way:
//   trades       never wait (they only need what's left)
//   copy engine  keeps 150 in reserve for trades
//   leaderboard  and market data keep 500 in reserve, so they're the first to slow down
// Weights follow Hyperliquid's docs: exchange actions 1, l2Book/allMids/clearinghouseState 2, other info 20.

const CAPACITY = 1150; // a little under Hyperliquid's 1200, to leave room for estimate error
const RESERVE = { trade: 0, copy: 150, chart: 250, background: 500 }; // chart = candles someone is looking at right now
const CHEAP_INFO = new Set(['l2Book', 'allMids', 'clearinghouseState', 'orderStatus', 'spotClearinghouseState', 'exchangeStatus']);

const weightOf = body => {
  if (!body || typeof body !== 'object') return 20;
  if (body.action) return 1 + Math.floor((body.action.orders?.length || body.action.cancels?.length || 0) / 40);
  return CHEAP_INFO.has(body.type) ? 2 : 20;
};

function createBudget({ capacity = CAPACITY, now = () => Date.now() } = {}) {
  let tokens = capacity, at = now(), throttledUntil = 0;
  const refill = () => { const t = now(); tokens = Math.min(capacity, tokens + (t - at) * capacity / 60000); at = t; };
  return {
    // Ask for room: returns true (and spends it) if this kind of work may go ahead now
    take(weight, kind = 'background') {
      refill();
      if (kind !== 'trade' && now() < throttledUntil - (kind === 'chart' ? 25000 : 0)) return false; // charts wait 5s after a 429, background 30s
      if (tokens - weight < (RESERVE[kind] ?? RESERVE.background)) return false;
      tokens -= weight; return true;
    },
    // Hyperliquid said "too many requests": back off background work for a while
    throttled(ms = 30000) { throttledUntil = now() + ms; tokens = Math.min(tokens, 0); },
    left() { refill(); return Math.round(tokens); },
  };
}

// One budget for the whole server process
const budget = createBudget();

// fetch() for Hyperliquid's /info and /exchange that respects the budget.
// kind: 'trade' | 'copy' | 'background'. Throws a "busy" error instead of sending when there's no room.
async function hlPost(url, body, kind = 'background', { timeoutMs = 15000, fetchImpl = fetch } = {}) {
  if (!budget.take(weightOf(body), kind)) throw Object.assign(new Error('Hyperliquid is busy, try again in a moment'), { busy: true });
  const r = await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  if (r.status === 429) budget.throttled();
  return r;
}

module.exports = { createBudget, budget, hlPost, weightOf };
