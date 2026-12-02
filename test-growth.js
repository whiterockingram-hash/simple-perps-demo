// Tests for price alerts, referrals and Ape of the Week.
//   node test-growth.js   (database part runs when TEST_DATABASE_URL is set)
const assert = require('assert');
const { scoreWeek, refEarnings, weekStart, refMessage, RULES } = require('./growth');
const { createSocial } = require('./social');
const { sessionMessage } = require('./community');

const DAY = 864e5;

// ---- week boundaries: Monday 00:00 UTC ----
const wed = Date.UTC(2026, 11, 2, 15); // Wed 2 Dec 2026
assert.strictEqual(weekStart(wed), Date.UTC(2026, 10, 30));
assert.strictEqual(weekStart(Date.UTC(2026, 10, 30)), Date.UTC(2026, 10, 30), 'Monday midnight starts the week');
assert.strictEqual(weekStart(Date.UTC(2026, 11, 6, 23)), Date.UTC(2026, 10, 30), 'Sunday night is still the same week');

// ---- points ----
const s0 = weekStart(wed);
const fill = (day, usd, pnl = 0, fee = 0) => ({ time: s0 + day * DAY + 3600e3, px: '100', sz: String(usd / 100), closedPnl: String(pnl), fee: String(fee) });
assert.deepStrictEqual(scoreWeek([], s0).points, 0);
// one day, $500: 10 + 5
assert.strictEqual(scoreWeek([fill(0, 500)], s0).points, 15);
// volume points are capped at 20 a day, so one huge day can't win the week
assert.strictEqual(scoreWeek([fill(0, 1e6)], s0).points, 10 + RULES.volCapDay);
// three small days beat one huge day
assert(scoreWeek([fill(0, 20), fill(1, 20), fill(2, 20)], s0).points > scoreWeek([fill(0, 1e6)], s0).points);
// under $10 on a day earns nothing
assert.strictEqual(scoreWeek([fill(0, 5)], s0).points, 0);
// losses count, capped at 10 a day
assert.strictEqual(scoreWeek([fill(0, 100, -50)], s0).points, 10 + 1 + 5);
assert.strictEqual(scoreWeek([fill(0, 100, -5000)], s0).points, 10 + 1 + RULES.lossCapDay);
// fills outside the week are ignored
assert.strictEqual(scoreWeek([fill(-1, 500), fill(7, 500)], s0).points, 0);
assert.strictEqual(scoreWeek([fill(0, 50), fill(1, 50)], s0).days, 2);

// ---- referral earnings: 20% of the builder fees referred wallets paid ----
const e = refEarnings([[{ px: '100', sz: '2', builderFee: '0.1' }, { px: '100', sz: '1', builderFee: '0.05' }], [], [{ px: '50', sz: '2' }]]);
assert.strictEqual(e.volume, 400);
assert(Math.abs(e.fees - 0.15) < 1e-9);
assert(Math.abs(e.earned - 0.03) < 1e-9);
assert.strictEqual(e.active, 2);

console.log('growth unit checks passed');

// ---- database: alerts, referrals, the weekly board ----
(async () => {
  const dbUrl = process.env.TEST_DATABASE_URL;
  if (!dbUrl) return console.log('Growth database tests skipped (set TEST_DATABASE_URL)');
  const { privateKeyToAccount, generatePrivateKey } = await import('viem/accounts');
  const acct = () => privateKeyToAccount(generatePrivateKey());
  const A = acct(), B = acct(), AGENT_B = acct(), STRANGER = acct();
  const a = A.address.toLowerCase(), b = B.address.toLowerCase();

  const meta = { BTC: { asset: 0, szDecimals: 5, maxLeverage: 40 } };
  let mids = { BTC: 60000 };
  const fillsOf = {};
  const hl = { ready: async () => {}, meta: () => meta, mids: async () => mids, state: async () => ({ positions: [] }), triggers: async () => [],
    agents: async u => (u === b ? [{ name: 'simple', address: AGENT_B.address }] : []), builderOk: async () => false, client: async () => ({}),
    info: async body => (body.type === 'userFillsByTime' ? (fillsOf[body.user] || []).filter(f => f.time >= body.startTime) : []) };
  const pushed = [];
  const push = { sendNotification: async (sub, payload) => { pushed.push({ to: sub.endpoint, ...JSON.parse(payload) }); } };
  const social = createSocial({ network: 'testnet', hlApi: 'x', cap: 100, markets: Object.keys(meta), builder: '0xbuilder', builderFee: 30,
    checkLocation: async () => ({ allowed: true, country: 'CA', region: 'BC' }), isBlockedPlace: () => false,
    databaseUrl: dbUrl, secret: '33'.repeat(32), hl, push, admins: [], log: () => {} });
  await social.init();
  await social.query(`TRUNCATE price_alerts, ref_codes, referrals, aotw_winners`);

  const call = async (method, path, body, token) => {
    let out;
    const send = (_r, code, x) => { out = { code, ...x }; };
    await social.route({ method, headers: token ? { 'x-session': token } : {} }, {}, new URL('http://x/api/' + path), { send, readJson: async () => body });
    return out;
  };
  const signIn = async ac => {
    const w = ac.address.toLowerCase(), ts = Date.now();
    const r = await call('POST', 'social/session', { wallet: w, ts, sig: await ac.signMessage({ message: sessionMessage(w, ts) }) });
    assert.strictEqual(r.code, 200, JSON.stringify(r)); return r.token;
  };
  const tA = await signIn(A);

  // Alerts need sign-in, a sensible price, and fire once
  assert.strictEqual((await call('POST', 'growth/alert', { coin: 'BTC', px: 65000 })).code, 401);
  assert.strictEqual((await call('POST', 'growth/alert', { coin: 'BTC', px: 0 }, tA)).code, 400);
  assert.strictEqual((await call('POST', 'growth/alert', { coin: 'NOPE', px: 5 }, tA)).code, 400);
  let r = await call('POST', 'growth/alert', { coin: 'BTC', px: 65000 }, tA);
  assert.strictEqual(r.code, 200); assert.strictEqual(r.alerts.length, 1); assert.strictEqual(r.alerts[0].above, true);
  r = await call('POST', 'growth/alert', { coin: 'BTC', px: 55000 }, tA);
  assert.strictEqual(r.alerts.length, 2); assert.strictEqual(r.alerts[1].above, false);
  await call('POST', 'social/push-sub', { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/aaa', keys: { p256dh: 'x', auth: 'y' } } }, tA);
  await social.growth.checkAlerts();
  assert.strictEqual(pushed.length, 0, 'nothing fires before the price gets there');
  mids = { BTC: 65010 };
  await social.growth.checkAlerts(); await social.growth.checkAlerts();
  assert.strictEqual(pushed.length, 1, 'fires once');
  assert(/BTC is above \$65,000/.test(pushed[0].title), pushed[0].title);
  r = await call('GET', 'growth/alerts', null, tA);
  assert.strictEqual(r.alerts.length, 1, 'fired alert is gone from the list');
  r = await call('POST', 'growth/alert-delete', { id: r.alerts[0].id }, tA);
  assert.strictEqual(r.alerts.length, 0);
  // another wallet can't delete your alerts
  await call('POST', 'growth/alert', { coin: 'BTC', px: 70000 }, tA);
  const tB = await signIn(B);
  const mineA = (await call('GET', 'growth/alerts', null, tA)).alerts;
  await call('POST', 'growth/alert-delete', { id: mineA[0].id }, tB);
  assert.strictEqual((await call('GET', 'growth/alerts', null, tA)).alerts.length, 1);

  // Referrals: A gets a code; B claims it by signing with B's approved trading key
  r = await call('GET', 'growth/ref?wallet=' + a);
  assert.strictEqual(r.code, 200); assert.strictEqual(r.referred, 0); assert.strictEqual(r.ref, a.slice(2, 10));
  const refCode = (await social.query(`SELECT code FROM ref_codes WHERE wallet = $1`, [a]))[0].code;
  assert.strictEqual(refCode, a.slice(2, 10));
  const claim = async (signer, wallet, c = refCode) => { const ts = Date.now();
    return call('POST', 'growth/ref-claim', { wallet, code: c, ts, sig: await signer.signMessage({ message: refMessage(wallet, c, ts) }) }); };
  assert.strictEqual((await claim(STRANGER, b)).code, 403, 'a key the wallet never approved is refused');
  assert.strictEqual((await claim(B, b)).code, 403, 'only the one-tap trading key counts');
  assert.strictEqual((await claim(AGENT_B, b, 'ffffffff')).code, 404);
  assert.strictEqual((await claim(AGENT_B, b)).code, 200);
  assert.strictEqual((await claim(AGENT_B, b)).already, true, 'first referral sticks');
  assert.strictEqual((await claim(A, a)).code, 400, 'no self-referral');
  fillsOf[b] = [{ time: Date.now() + 1000, px: '100', sz: '10', builderFee: '0.5', closedPnl: '0', fee: '0.5' }];
  r = await call('GET', 'growth/ref?wallet=' + a);
  assert.strictEqual(r.referred, 1); assert.strictEqual(r.volume, 1000); assert(Math.abs(r.earned - 0.1) < 1e-9, JSON.stringify(r));
  assert(!JSON.stringify(r).includes(b), 'referred wallets are not exposed');

  // Ape of the Week: leaderboard members only, ranked by points
  await social.query(`INSERT INTO leaders (wallet, nickname) VALUES ($1, 'Ape A'), ($2, 'Ape B') ON CONFLICT (wallet) DO NOTHING`, [a, b]);
  const ws = weekStart();
  fillsOf[a] = [0, 1, 2].map(d => ({ time: ws + d * DAY + 1000, px: '100', sz: '1', closedPnl: '0', fee: '0' })).filter(f => f.time < Date.now());
  fillsOf[b] = [{ time: ws + 1000, px: '100', sz: '100', closedPnl: '0', fee: '0' }];
  r = await call('GET', 'growth/week?wallet=' + b);
  assert.strictEqual(r.code, 200);
  assert.strictEqual(r.standings[0].nickname, fillsOf[a].length >= 3 ? 'Ape A' : r.standings[0].nickname);
  assert(r.me && r.me.nickname === 'Ape B');
  assert(!JSON.stringify(r).includes('0x'), 'no wallet addresses in the standings');

  // Ape Nation: build an ape; names are unique, Mr Ape is reserved, bad picks are refused
  r = await call('POST', 'growth/ape', { style: 'king', color: '#B26BFF', emoji: '👑', name: 'Royal Banana' }, tA);
  assert.strictEqual(r.code, 200, JSON.stringify(r)); assert.strictEqual(r.ape.name, 'Royal Banana');
  assert.strictEqual((await call('POST', 'growth/ape', { style: 'mr', color: '#8CFF4A', emoji: '🚀', name: 'Copycat' }, tB)).code, 400, 'only admins get Mr Ape');
  assert.strictEqual((await call('POST', 'growth/ape', { style: 'drip', color: '#8CFF4A', emoji: '🚀', name: 'mr ape' }, tB)).code, 400, 'Mr Ape name reserved');
  assert.strictEqual((await call('POST', 'growth/ape', { style: 'drip', color: '#8CFF4A', emoji: '🚀', name: 'royal banana' }, tB)).code, 400, 'names are unique');
  assert.strictEqual((await call('POST', 'growth/ape', { style: 'drip', color: '#123456', emoji: '🚀', name: 'Colour Hacker' }, tB)).code, 400);
  assert.strictEqual((await call('POST', 'growth/ape', { style: 'drip', color: '#8CFF4A', emoji: '<b>', name: 'Emoji Hacker' }, tB)).code, 400);
  assert.strictEqual((await call('POST', 'growth/ape', { style: 'drip', color: '#8CFF4A', emoji: '🚀', name: '<script>' }, tB)).code, 400);
  assert.strictEqual((await call('POST', 'growth/ape', { style: 'drip', color: '#8CFF4A', emoji: '🚀', name: 'Drip Lord' })).code, 401);
  r = await call('GET', 'growth/apes');
  assert(Object.values(r.leaders).some(x => x.name === 'Royal Banana'), 'leaderboard apes listed');
  assert(!JSON.stringify(r).includes('0x'), 'no wallets in the ape list');

  await social.end();
  console.log('growth database checks passed');
})().catch(e => { console.error(e); process.exit(1); });
