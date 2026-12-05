// Trailing stop engine: follows the price, never moves a stop backwards, places the new stop before cancelling the old.
const assert = require('assert');
const { createSocial, makeVault } = require('./social');
(async () => {
  const dbUrl = process.env.DATABASE_URL;
  const W = '0x2222222222222222222222222222222222222222';
  const meta = { BTC: { asset: 0, szDecimals: 5, maxLeverage: 40, dex: '' } };
  let mid = 50000, pos = { coin: 'BTC', szi: 0.01, entryPx: 50000 }, trig = [];
  const orders = [], cancels = [];
  const fakeClient = { order: async o => { orders.push(o); const t = o.orders[0]; trig.push({ coin: 'BTC', kind: 'sl', px: Number(t.t.trigger.triggerPx), oid: 100 + orders.length }); return {}; },
    cancel: async c => { cancels.push(c); const ids = c.cancels.map(x => x.o); trig = trig.filter(t => !ids.includes(t.oid)); } };
  const hl = { ready: async () => {}, meta: () => meta, mids: async () => ({ BTC: mid }), state: async () => ({ positions: pos ? [pos] : [] }),
    triggers: async () => trig.map(t => ({ ...t })), agents: async () => [], client: async () => fakeClient };
  const social = createSocial({ network: 'testnet', hlApi: 'x', markets: Object.keys(meta), databaseUrl: dbUrl, secret: '33'.repeat(32), hl, log: () => {} });
  await social.init();
  const q = social.query;
  await q(`DELETE FROM trails WHERE wallet = $1`, [W]);
  await q(`INSERT INTO copy_keys (follower, agent_address, key_enc) VALUES ($1, '0xa', $2) ON CONFLICT (follower) DO UPDATE SET key_enc = EXCLUDED.key_enc`, [W, makeVault('33'.repeat(32)).seal('0x' + '44'.repeat(32))]);
  trig = [{ coin: 'BTC', kind: 'sl', px: 47000, oid: 1 }]; // their own stop is further away than 3%
  let r = await social.startTrail(W, { coin: 'BTC', distPct: 3 });
  assert.strictEqual(r[0], 200, JSON.stringify(r));
  await new Promise(x => setTimeout(x, 300)); await social.trailTick();
  assert.strictEqual(orders.length, 1, 'placed a trailing stop at 3% under 50,000');
  assert.strictEqual(Number(orders[0].orders[0].t.trigger.triggerPx), 48500);
  assert.strictEqual(orders[0].orders[0].b, false, 'sell to close a long'); assert.strictEqual(orders[0].orders[0].r, true, 'reduce only');
  assert.deepStrictEqual(cancels[0].cancels, [{ a: 0, o: 1 }], 'old stop cancelled after the new one went in');
  // price runs up: stop follows
  mid = 55000; await q(`UPDATE trails SET updated_at = now()`); await social.trailTick(); // throttled: <10 s since last move
  assert.strictEqual(orders.length, 1, 'throttled');
  // pretend time passed
  const realNow = Date.now; Date.now = () => realNow() + 11000;
  await social.trailTick();
  assert.strictEqual(orders.length, 2); assert.strictEqual(Number(orders[1].orders[0].t.trigger.triggerPx), 53350);
  // price dips: stop must not move back
  mid = 54000; Date.now = () => realNow() + 22000; await social.trailTick();
  assert.strictEqual(orders.length, 2, 'never moves backwards');
  // user tightened their own stop above the trail: leave it alone
  trig = [{ coin: 'BTC', kind: 'sl', px: 54500, oid: 9 }]; mid = 56000; Date.now = () => realNow() + 33000; await social.trailTick();
  assert.strictEqual(orders.length, 2, 'own tighter stop kept'); // 56000*0.97 = 54320 < 54500
  // user deletes every stop: the trail puts its stop back on the next check
  trig = []; Date.now = () => realNow() + 95000; await social.trailTick();
  assert.strictEqual(orders.length, 3, 'stop restored after the user removed all stops');
  assert.strictEqual(Number(orders[2].orders[0].t.trigger.triggerPx), 54320);
  // trade closed: trail switches off
  pos = null; Date.now = () => realNow() + 200000; await social.trailTick();
  const [t] = await q(`SELECT active, status_reason FROM trails WHERE wallet = $1`, [W]);
  assert.strictEqual(t.active, false); assert.strictEqual(t.status_reason, 'trade closed');
  Date.now = realNow;
  await q(`DELETE FROM trails WHERE wallet = $1`, [W]); await q(`DELETE FROM copy_keys WHERE follower = $1`, [W]);
  console.log('trailing stop tests passed');
  await social.end(); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
