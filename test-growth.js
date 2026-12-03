// Tests for price alerts, referrals and Ape of the Week.
//   node test-growth.js   (database part runs when TEST_DATABASE_URL is set)
const assert = require('assert');
const { scoreWeek, refEarnings, weekStart, refMessage, RULES } = require('./growth');
const { earnedFrom } = require('./store');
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

// ---- Bananas: 20% of app fees, 1 banana = 1 cent; events multiply ----
assert.strictEqual(earnedFrom([{ time: 5, builderFee: '10' }]), 200);
assert.strictEqual(earnedFrom([{ time: 5, builderFee: '10' }, { time: 6, fee: '3' }]), 200, 'only app fees count');
assert.strictEqual(earnedFrom([{ time: 5, builderFee: '10' }, { time: 50, builderFee: '10' }], [{ starts_at: 0, ends_at: 10, mult: 2 }]), 600);
console.log('growth unit checks passed');

// ---- database: alerts, referrals, the weekly board ----
(async () => {
  const dbUrl = process.env.TEST_DATABASE_URL;
  if (!dbUrl) return console.log('Growth database tests skipped (set TEST_DATABASE_URL)');
  const { privateKeyToAccount, generatePrivateKey } = await import('viem/accounts');
  const acct = () => privateKeyToAccount(generatePrivateKey());
  const A = acct(), B = acct(), AGENT_B = acct(), STRANGER = acct(), ADMIN = acct();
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
    databaseUrl: dbUrl, secret: '33'.repeat(32), hl, push, admins: [ADMIN.address.toLowerCase()], log: () => {} });
  await social.init();
  await social.query(`TRUNCATE price_alerts, ref_codes, referrals, aotw_winners, attribution`);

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

  // ---- Store ----
  const st = (m, path, body, tok) => call(m, 'store/' + path, body, tok);
  assert.strictEqual((await st('GET', 'me')).code, 401);
  r = await st('GET', 'me', null, tA);
  assert.strictEqual(r.code, 200, JSON.stringify(r));
  assert.strictEqual(r.superstore, null, 'superstore hidden from non-admins');
  const welcome = r.bananas; assert(welcome >= 300, 'welcome bananas for building an ape: ' + welcome);
  // fees paid earn bananas (A's referred wallet B paid 0.5 builder fee earlier; A's own fills have none yet)
  fillsOf[a] = [...(fillsOf[a] || []), { time: Date.now() - 5000, px: '100', sz: '100', builderFee: '25', closedPnl: '0', fee: '25' }];
  await social.query(`DELETE FROM banana_sync`);
  r = await st('GET', 'me', null, tA);
  assert.strictEqual(r.bananas, welcome + 500, 'fees -> bananas: ' + r.bananas);
  r = await st('GET', 'me', null, tA); assert.strictEqual(r.bananas, welcome + 500, 'no double credit');
  // buy, can't buy twice, can't overspend, equip shows on the ape
  r = await st('POST', 'buy', { item: 'frame-gold' }, tA); assert.strictEqual(r.code, 200, JSON.stringify(r));
  assert(r.owned.includes('frame-gold')); assert.strictEqual(r.gear.frame, 'frame-gold', 'auto-wear');
  assert.strictEqual((await st('POST', 'buy', { item: 'frame-gold' }, tA)).code, 400);
  assert.strictEqual((await st('POST', 'buy', { item: 'ape-laser' }, tA)).code, 400, 'not enough bananas');
  assert.strictEqual((await st('POST', 'buy', { item: 'lux-supercar' }, tA)).code, 403, 'superstore closed');
  assert.strictEqual((await st('POST', 'equip', { slot: 'frame', item: 'frame-fire' }, tA)).code, 400, 'must own to wear');
  r = await call('GET', 'growth/apes');
  assert(Object.values(r.leaders).some(x => x.gear && x.gear.frame === 'frame-gold'), 'gear shows with the ape');
  // rare apes stay locked until bought
  assert.strictEqual((await call('POST', 'growth/ape', { style: 'laser', color: '#B26BFF', emoji: '👑', name: 'Royal Banana' }, tA)).code, 400);
  // admin-only tools
  assert.strictEqual((await st('POST', 'grant', { amount: 1e6 }, tA)).code, 403);
  assert.strictEqual((await st('POST', 'event', { mult: 2, hours: 24 }, tA)).code, 403);
  // referral earnings -> bananas at 1.5x (A earned $0.10 from B earlier); can't take more than earned
  assert.strictEqual((await st('POST', 'cashout', { usd: 5, kind: 'bananas' }, tA)).code, 400);
  const before = (await st('GET', 'me', null, tA)).bananas;
  r = await st('POST', 'cashout', { usd: 0.1, kind: 'bananas' }, tA);
  assert.strictEqual(r.code, 200, JSON.stringify(r)); assert.strictEqual(r.bananas, before + 15);
  assert.strictEqual(r.referral.available, 0);
  assert.strictEqual((await st('POST', 'cashout', { usd: 0.1, kind: 'bananas' }, tA)).code, 400, 'can only convert once');

  // ---- Ad tracking ----
  const vid1 = 'abcdefabcdef1234', vid2 = 'zzzzzzzzzzzz9999';
  assert.strictEqual((await call('POST', 'growth/track', { vid: 'x', src: 'tendies', event: 'visit' })).code, 400);
  assert.strictEqual((await call('POST', 'growth/track', { vid: vid1, src: 'tendies', event: 'visit' })).code, 200);
  await call('POST', 'growth/track', { vid: vid1, src: 'other', event: 'visit' });
  await call('POST', 'growth/track', { vid: vid2, src: 'instagram', event: 'visit' });
  assert.strictEqual((await call('POST', 'growth/track', { vid: vid1, src: 'tendies', event: 'connect', wallet: 'nope' })).code, 400);
  await call('POST', 'growth/track', { vid: vid1, src: 'tendies', event: 'connect', wallet: a });
  assert.strictEqual((await call('GET', 'growth/track-stats?days=7')).code, 401);
  assert.strictEqual((await call('GET', 'growth/track-stats?days=7', null, tA)).code, 403, 'admins only');
  fillsOf[a].push({ time: Date.now() + 1000, px: '100', sz: '100', builderFee: '25', closedPnl: '0', fee: '25' }); // a trade after landing
  const tAdmin = await signIn(ADMIN);
  r = await call('GET', 'growth/track-stats?days=7', null, tAdmin);
  assert.strictEqual(r.code, 200, JSON.stringify(r));
  const t1 = r.sources.find(x => x.src === 'tendies');
  assert.strictEqual(t1.visitors, 1, 'first source wins'); assert.strictEqual(t1.connected, 1);
  assert.strictEqual(t1.traded, 1); assert(t1.fees >= 25, 'fees from that wallet: ' + t1.fees);
  assert.strictEqual(r.sources.find(x => x.src === 'instagram').connected, 0);
  assert(!r.sources.some(x => x.src === 'other'));

  // ---- Trade alerts: a closed trade sends one phone alert; switching off stops them ----
  pushed.length = 0;
  await social.query(`DELETE FROM trade_watch`);
  await social.growth.checkTrades(); // first run just starts watching A (A has a phone subscription)
  fillsOf[a].push({ time: Date.now() + 5000, coin: 'BTC', dir: 'Close Long', oid: 77, px: '65000', sz: '0.01', closedPnl: '12.5', fee: '0.2' });
  await social.query(`UPDATE trade_watch SET last_time = $1`, [Date.now()]);
  await social.growth.checkTrades(); await social.growth.checkTrades();
  assert.strictEqual(pushed.filter(x => /closed in profit/.test(x.title)).length, 1, JSON.stringify(pushed));
  assert(/\+\$12\.30 after fees/.test(pushed[0].body), pushed[0].body);
  r = await call('POST', 'growth/trade-alerts', { on: false }, tA); assert.strictEqual(r.on, false);
  pushed.length = 0;
  fillsOf[a].push({ time: Date.now() + 9000, coin: 'BTC', dir: 'Close Long', oid: 78, px: '65000', sz: '0.01', closedPnl: '1', fee: '0' });
  await social.growth.checkTrades();
  assert.strictEqual(pushed.length, 0, 'off means off');

  // ---- Owner dashboard: heartbeat counts who's here; only admins can read it ----
  r = await call('POST', 'growth/ping', { vid: 'abcdefabcdef99', wallet: a, mode: 'pro' }); assert.strictEqual(r.code, 200);
  r = await call('POST', 'growth/ping', { vid: 'bad' }); assert.strictEqual(r.code, 400);
  r = await call('GET', 'growth/dashboard', null, tA); assert.strictEqual(r.code, 403, 'not for regular users');
  r = await call('GET', 'growth/dashboard', null, tAdmin);
  assert.strictEqual(r.code, 200, JSON.stringify(r));
  assert(r.online.now >= 1 && r.online.withWallet >= 1 && r.online.pro >= 1, JSON.stringify(r.online));
  assert(r.active.today >= 1); assert.strictEqual(r.series.length, 30);
  assert(r.funnel.visitors >= 2 && r.funnel.connected >= 1);
  assert(!JSON.stringify(r).includes(a), 'no wallet addresses in the dashboard');

  await social.end();
  console.log('growth database checks passed');
})().catch(e => { console.error(e); process.exit(1); });
