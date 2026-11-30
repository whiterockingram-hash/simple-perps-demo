// node test-security.js — checks the protections added in the security review
const assert = require('assert');
const { createBudget, weightOf } = require('./budget');
const { largestNewOrderUsd } = require('./server');
const { planFollow } = require('./social');
const { pricesByAsset } = require('./markets');

let n = 0; const t = (name, fn) => { fn(); n++; console.log('ok   ' + name); };

// ---- Hyperliquid allowance ----
t('weights follow Hyperliquid docs', () => {
  assert.strictEqual(weightOf({ type: 'clearinghouseState' }), 2);
  assert.strictEqual(weightOf({ type: 'frontendOpenOrders' }), 20);
  assert.strictEqual(weightOf({ action: { type: 'order', orders: [{}] } }), 1);
  assert.strictEqual(weightOf({ action: { type: 'order', orders: Array(80).fill({}) } }), 3);
});
t('background work stops first, trades keep going', () => {
  let now = 0; const b = createBudget({ capacity: 1000, now: () => now });
  while (b.take(20, 'background')) {} // leaderboard burns down to its reserve
  assert.ok(b.left() >= 500 && b.left() < 520, 'background keeps 500 back: ' + b.left());
  assert.ok(b.take(20, 'copy'), 'copy engine still runs');
  while (b.take(20, 'copy')) {}
  assert.ok(b.left() >= 150 && b.left() < 170);
  assert.ok(b.take(1, 'trade'), 'trades still go through');
  now += 30000; assert.ok(b.left() > 600, 'refills over time');
});
t('after a "too many requests", background work pauses but trades do not', () => {
  let now = 0; const b = createBudget({ capacity: 1000, now: () => now });
  b.throttled(30000); now += 20000;
  assert.ok(!b.take(2, 'background')); assert.ok(!b.take(2, 'copy')); assert.ok(b.take(1, 'trade'));
  now += 15000; assert.ok(b.take(2, 'copy'));
});

// ---- trade-size cap ----
const priceOf = a => ({ 0: 60000, 5: 100 }[a] || 0);
t('stop-entry orders count toward the cap', () => {
  const a = { type: 'order', orders: [{ a: 5, b: true, p: '101', s: '50', r: false, t: { trigger: { isMarket: true, triggerPx: '101', tpsl: 'tp' } } }] };
  assert.ok(largestNewOrderUsd(a, priceOf) >= 5000);
});
t('a silly-low limit price cannot shrink a short below the cap', () => {
  const a = { type: 'order', orders: [{ a: 0, b: false, p: '1', s: '1', r: false, t: { limit: { tif: 'Ioc' } } }] };
  assert.strictEqual(largestNewOrderUsd(a, priceOf), 60000);
});
t('closing and stop-losses are never capped', () => {
  const a = { type: 'order', orders: [{ a: 0, b: false, p: '59000', s: '10', r: true, t: { trigger: { isMarket: true, triggerPx: '59000', tpsl: 'sl' } } }] };
  assert.strictEqual(largestNewOrderUsd(a, priceOf), 0);
});
t('market prices are indexed by Hyperliquid asset number (incl. stock providers)', () => {
  const rows = { '': [{ universe: [{ name: 'BTC' }] }, [{ markPx: '60000' }]], xyz: [{ universe: [{ name: 'xyz:TSLA' }, { name: 'xyz:GOLD' }] }, [{ markPx: '400' }, { markPx: '3600' }]] };
  const p = pricesByAsset(rows, [null, { name: 'xyz' }]);
  assert.strictEqual(p.get(0), 60000); assert.strictEqual(p.get(110001), 3600);
});

// ---- auto-follow ----
t('auto-follow does not open trades in low-volume markets', () => {
  const r = planFollow({ follow: { per_trade_usd: 50, max_total_usd: 500, status: 'active', ignore: {} }, copies: [],
    leader: new Map([['xyz:THIN', { szi: 10, lev: 5 }], ['BTC', { szi: 0.1, lev: 5 }]]), follower: new Map(),
    mids: { 'xyz:THIN': 10, BTC: 60000 }, meta: { 'xyz:THIN': { szDecimals: 2, maxLeverage: 10 }, BTC: { szDecimals: 5, maxLeverage: 40 } },
    cap: 1000, copyable: new Set(['BTC']) });
  assert.ok(r.actions.some(a => a.kind === 'open' && a.coin === 'BTC'));
  assert.ok(!r.actions.some(a => a.kind === 'open' && a.coin === 'xyz:THIN'));
  assert.ok(r.actions.some(a => a.kind === 'skip' && a.coin === 'xyz:THIN'));
});
t('copies already open in a market that turns low-volume still get closed', () => {
  const r = planFollow({ follow: { per_trade_usd: 50, max_total_usd: 500, status: 'active', ignore: {} },
    copies: [{ id: 1, coin: 'xyz:THIN', side: 'long', leader_sz: 10, follower_sz: 5 }], leader: new Map(), follower: new Map([['xyz:THIN', 5]]),
    mids: { 'xyz:THIN': 10 }, meta: { 'xyz:THIN': { szDecimals: 2 } }, cap: 1000, copyable: new Set() });
  assert.ok(r.actions.some(a => a.kind === 'close' && a.coin === 'xyz:THIN'));
});
console.log(`all ${n} security checks passed`);
