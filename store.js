// Ape Nation stores: Bananas (🍌) are store points, earned from the app fees a trader pays.
//
// - Earning: 20% of the app fees a wallet pays comes back as Bananas. 1 Banana = 1 cent of store value, so
//   $10 of fees = $2 of store value = 200 Bananas. Double-points events multiply what's earned during the event.
// - Referral earnings can be cashed out in USDC (sent by hand for now) or turned into Bananas with a 1.5x bonus.
// - Bananas never turn into cash. They only buy things in the two stores:
//     the Gear store (live): ape drip such as frames, name colours, badges, trade effects and rare apes;
//     the Superstore (hidden until SUPERSTORE_OPEN=1): the luxury catalogue. Prices equal the real-world value in
//     cents, so whoever saves up for an item has already paid five times its value in fees.
// Everything is an append-only ledger, so a balance is always the sum of its history.

const EARN_SHARE = 0.2, BANANAS_PER_USD = 100, REF_BONUS = 1.5, WELCOME = 300;
const STORE_START = Date.UTC(2026, 11, 1); // fees paid from Dec 1 2026 count
const isAddr = w => /^0x[0-9a-f]{40}$/.test(String(w || ''));

const GEAR = [
  { id: 'frame-gold', slot: 'frame', name: 'Gold ring', price: 300, emoji: '🟡' },
  { id: 'frame-neon', slot: 'frame', name: 'Neon glow', price: 500, emoji: '💚' },
  { id: 'frame-fire', slot: 'frame', name: 'Fire ring', price: 1000, emoji: '🔥' },
  { id: 'frame-diamond', slot: 'frame', name: 'Diamond ice', price: 2500, emoji: '💎' },
  { id: 'frame-rainbow', slot: 'frame', name: 'Rainbow aura', price: 5000, emoji: '🌈' },
  { id: 'name-gold', slot: 'name', name: 'Gold name', price: 800, emoji: '✨' },
  { id: 'name-rainbow', slot: 'name', name: 'Rainbow name', price: 3000, emoji: '🌈' },
  { id: 'badge-diamond', slot: 'badge', name: 'Diamond Hands badge', price: 400, emoji: '💎' },
  { id: 'badge-banana', slot: 'badge', name: 'Banana Baron badge', price: 600, emoji: '🍌' },
  { id: 'badge-rocket', slot: 'badge', name: 'Moon Mission badge', price: 600, emoji: '🚀' },
  { id: 'badge-crown', slot: 'badge', name: 'Royalty badge', price: 1500, emoji: '👑' },
  { id: 'fx-banana', slot: 'effect', name: 'Banana rain', price: 1200, emoji: '🍌' },
  { id: 'fx-money', slot: 'effect', name: 'Money rain', price: 2000, emoji: '💵' },
  { id: 'fx-gold', slot: 'effect', name: 'Gold fireworks', price: 4000, emoji: '✨' },
  { id: 'bling-clock', slot: 'bling', name: 'Big Clock chain', price: 3000, img: '/store/blingclock.webp' },
  { id: 'bling-rocket', slot: 'bling', name: 'Rocket chain', price: 4500, img: '/store/blingrocket.webp' },
  { id: 'bling-cuban', slot: 'bling', name: 'Iced Cuban', price: 7500, img: '/store/blingcuban.webp' },
  { id: 'bling-medallion', slot: 'bling', name: 'Ape medallion', price: 12000, img: '/store/blingmedallion.webp' },
  { id: 'bling-banana', slot: 'bling', name: 'Iced Banana chain', price: 6000, img: '/store/blingbanana.webp' },
  { id: 'bling-bull', slot: 'bling', name: 'Triple rope + bull', price: 9000, img: '/store/blingbull.webp' },
  { id: 'bling-chart', slot: 'bling', name: 'Green candle chain', price: 15000, img: '/store/blingchart.webp' },
  { id: 'hat-snapback', slot: 'hat', name: 'Banana snapback', price: 2000, img: '/store/hatsnapback.webp' },
  { id: 'hat-halo', slot: 'hat', name: 'Golden halo', price: 3500, img: '/store/hathalo.webp' },
  { id: 'hat-cowboy', slot: 'hat', name: 'Gold cowboy hat', price: 5000, img: '/store/hatcowboy.webp' },
  { id: 'hat-crown', slot: 'hat', name: 'Royal crown', price: 8000, img: '/store/hatcrown.webp' },
  { id: 'hat-icecrown', slot: 'hat', name: 'Iced-out crown', price: 20000, img: '/store/haticecrown.webp' },
  { id: 'stash-bananas', slot: 'stash', name: 'Banana pile', price: 1500, img: '/store/stashbananas.webp' },
  { id: 'stash-cash', slot: 'stash', name: 'Cash stacks', price: 5000, img: '/store/stashcash.webp' },
  { id: 'stash-diamonds', slot: 'stash', name: 'Diamond pile', price: 8000, img: '/store/stashdiamonds.webp' },
  { id: 'stash-gold', slot: 'stash', name: 'Gold bricks', price: 12000, img: '/store/stashgold.webp' },
  { id: 'stash-chest', slot: 'stash', name: 'Treasure chest', price: 18000, img: '/store/stashchest.webp' },
  { id: 'ape-gold', slot: 'ape', name: 'Golden Ape', price: 10000, img: '/apes/gold.webp' },
  { id: 'ape-diamond', slot: 'ape', name: 'Diamond Ape', price: 25000, img: '/apes/diamond.webp' },
  { id: 'ape-laser', slot: 'ape', name: 'Laser Ape', price: 50000, img: '/apes/laser.webp' },
];
const SUPER = [
  { id: 'lux-chain', name: 'Diamond banana chain', value: 10000, img: '/store/chain.webp',
    blurb: 'A custom iced-out banana pendant on a heavy gold chain. The flex every ape deserves.',
    details: ['Solid gold chain with a diamond-set banana pendant', 'Custom made for you', 'Shipped insured to your door'] },
  { id: 'lux-grill', name: 'Diamond grill', value: 5000, img: '/store/grill.webp',
    blurb: 'A custom-fitted gold grill with diamonds. Smile at your P&L.',
    details: ['Gold with diamond settings', 'Custom fitted by a jeweller from a mould of your teeth', 'Mould kit and insured shipping included'] },
  { id: 'lux-watch', name: 'Gold diamond watch', value: 15000, img: '/store/watch.webp',
    blurb: 'A luxury gold watch with a diamond bezel. Time to take profit.',
    details: ['Gold case with a diamond bezel', 'Automatic movement', 'Box, papers and insured shipping included'] },
  { id: 'lux-supercar', name: 'Supercar', value: 300000, img: '/store/supercar.webp',
    blurb: 'A brand-new V10 or V12 supercar. Pure supercar energy, delivered.',
    details: ['Brand-new car from an authorized dealer', 'Model and options picked with you, up to the listed value', 'Delivered to a dealer near you'] },
  { id: 'lux-yacht', name: 'Superyacht', value: 2000000, img: '/store/yacht.webp',
    blurb: 'Your own luxury motor yacht. Trade from the top deck.',
    details: ['Luxury motor yacht, new or nearly new', 'Picked with you, up to the listed value', 'Handover at a marina near you'] },
  { id: 'lux-mansion', name: 'Hilltop mansion', value: 3000000, img: '/store/mansion.webp',
    blurb: 'A home with a view worthy of a whale.',
    details: ['A home of your choice, up to the listed value', 'Purchase handled with a licensed agent'] },
  { id: 'lux-jet', name: 'Private jet', value: 5000000, img: '/store/jet.webp',
    blurb: 'A pre-owned light or midsize private jet. Wheels up.',
    details: ['Pre-owned business jet, up to the listed value', 'Pre-purchase inspection included', 'Handover at an airport near you'] },
  { id: 'lux-rocket', name: 'The Grail: a private rocket', value: 70000000, img: '/store/rocket.webp',
    blurb: 'The legend. A seat on a private spaceflight. For the ape who has everything.',
    details: ['A seat on a commercial private spaceflight, up to the listed value', 'Training and travel included'] },
].map(x => ({ ...x, slot: 'super', price: x.value * BANANAS_PER_USD }));
const MAX_CHAINS = 3;
const ITEMS = new Map([...GEAR, ...SUPER].map(x => [x.id, x]));

// Bananas earned from a list of fills, applying any double-points event live at each fill's time (pure, tested)
function earnedFrom(fills, events = []) {
  let total = 0;
  for (const f of fills) {
    const fee = Number(f.builderFee) || 0;
    if (!(fee > 0)) continue;
    const t = Number(f.time);
    const mult = Math.max(1, ...events.filter(e => t >= Number(e.starts_at) && t < Number(e.ends_at)).map(e => Number(e.mult) || 1));
    total += fee * EARN_SHARE * BANANAS_PER_USD * mult;
  }
  return Math.floor(total);
}

function createStore({ q, hl, community, refStats, admins = [], log = () => {}, onGear = () => {}, superOpen = process.env.SUPERSTORE_OPEN === '1' }) {
  const adminSet = new Set(admins.map(a => String(a).toLowerCase()));
  const isAdmin = w => adminSet.has(w);
  const fills = (user, startTime) => hl.info({ type: 'userFillsByTime', user, startTime, aggregateByTime: true }, 'background');

  async function init() {
    await q(`
      CREATE TABLE IF NOT EXISTS banana_ledger (
        id SERIAL PRIMARY KEY, wallet TEXT NOT NULL, delta BIGINT NOT NULL, reason TEXT NOT NULL, ref TEXT UNIQUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now());
      CREATE INDEX IF NOT EXISTS banana_ledger_wallet ON banana_ledger(wallet);
      CREATE TABLE IF NOT EXISTS banana_sync (wallet TEXT PRIMARY KEY, last_time BIGINT NOT NULL);
      CREATE TABLE IF NOT EXISTS store_owned (wallet TEXT NOT NULL, item TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (wallet, item));
      CREATE TABLE IF NOT EXISTS store_gear (wallet TEXT PRIMARY KEY, frame TEXT, name TEXT, badge TEXT, effect TEXT);
      ALTER TABLE store_gear ADD COLUMN IF NOT EXISTS bling TEXT;
      ALTER TABLE store_gear ADD COLUMN IF NOT EXISTS hat TEXT;
      ALTER TABLE store_gear ADD COLUMN IF NOT EXISTS stash TEXT;
      CREATE TABLE IF NOT EXISTS points_events (id SERIAL PRIMARY KEY, name TEXT NOT NULL, mult REAL NOT NULL, starts_at BIGINT NOT NULL, ends_at BIGINT NOT NULL);
      CREATE TABLE IF NOT EXISTS ref_cashouts (id SERIAL PRIMARY KEY, wallet TEXT NOT NULL, usd NUMERIC NOT NULL, kind TEXT NOT NULL,
        bananas BIGINT, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
    `);
  }

  const balanceOf = async w => Number((await q(`SELECT COALESCE(SUM(delta), 0)::bigint AS b FROM banana_ledger WHERE wallet = $1`, [w]))[0].b);
  const events = async () => q(`SELECT * FROM points_events WHERE ends_at > $1 ORDER BY starts_at`, [Date.now() - 30 * 864e5]);
  const liveEvent = evs => evs.find(e => Date.now() >= Number(e.starts_at) && Date.now() < Number(e.ends_at)) || null;

  // Credit Bananas for fees paid since the last sync
  const syncing = new Map();
  async function sync(wallet) {
    if (syncing.has(wallet)) return syncing.get(wallet);
    const run = (async () => {
      const [row] = await q(`SELECT last_time FROM banana_sync WHERE wallet = $1`, [wallet]);
      const since = Math.max(STORE_START, Number(row?.last_time) || 0);
      if (row && Date.now() - since < 60e3) return;
      const f = (await fills(wallet, since)).filter(x => Number(x.time) >= since);
      const until = f.length ? Math.max(...f.map(x => Number(x.time))) + 1 : since;
      const got = earnedFrom(f, await events());
      if (got > 0) await q(`INSERT INTO banana_ledger (wallet, delta, reason, ref) VALUES ($1, $2, 'fees', $3) ON CONFLICT (ref) DO NOTHING`, [wallet, got, `fees:${wallet}:${since}:${until}`]);
      await q(`INSERT INTO banana_sync (wallet, last_time) VALUES ($1, $2) ON CONFLICT (wallet) DO UPDATE SET last_time = $2`, [wallet, Math.max(until, row ? since : STORE_START)]);
    })().catch(e => { if (!e.busy) log('banana sync failed', e.message); }).finally(() => syncing.delete(wallet));
    syncing.set(wallet, run);
    return run;
  }

  async function refAvailable(wallet) {
    const [, r] = await refStats(wallet);
    const [{ used }] = await q(`SELECT COALESCE(SUM(usd), 0)::float AS used FROM ref_cashouts WHERE wallet = $1`, [wallet]);
    return { earned: Number(r?.earned) || 0, available: Math.max(0, Math.floor(((Number(r?.earned) || 0) - used) * 100) / 100) };
  }

  const catalog = viewer => ({
    gearItems: GEAR, superstore: superOpen || isAdmin(viewer) ? SUPER : null, superOpen,
    rates: { earnShare: EARN_SHARE, bananasPerUsd: BANANAS_PER_USD, refBonus: REF_BONUS, welcome: WELCOME },
  });

  async function me(wallet) {
    await sync(wallet);
    const [owned, gear, evs, bal, ref] = await Promise.all([
      q(`SELECT item FROM store_owned WHERE wallet = $1`, [wallet]), q(`SELECT * FROM store_gear WHERE wallet = $1`, [wallet]),
      events(), balanceOf(wallet), refAvailable(wallet).catch(() => ({ earned: 0, available: 0 }))]);
    const g = gear[0] || {};
    return [200, { bananas: bal, owned: owned.map(o => o.item), gear: { frame: g.frame || null, name: g.name || null, badge: g.badge || null, effect: g.effect || null, bling: g.bling || null, hat: g.hat || null, stash: g.stash || null },
      event: liveEvent(evs), upcoming: evs.filter(e => Number(e.starts_at) > Date.now()), referral: ref, admin: isAdmin(wallet), ...catalog(wallet) }];
  }

  async function buy(wallet, id) {
    const item = ITEMS.get(String(id));
    if (!item) return [404, 'No such item'];
    if (item.slot === 'super' && !superOpen && !isAdmin(wallet)) return [403, 'The Superstore opens soon'];
    const [have] = await q(`SELECT 1 FROM store_owned WHERE wallet = $1 AND item = $2`, [wallet, item.id]);
    if (have) return [400, 'You already own that'];
    await sync(wallet);
    // one statement: only spends if the balance covers it, so two quick taps can't overspend
    const [spent] = await q(`INSERT INTO banana_ledger (wallet, delta, reason, ref)
        SELECT $1, -$2::bigint, 'buy', $3 WHERE (SELECT COALESCE(SUM(delta), 0) FROM banana_ledger WHERE wallet = $1) >= $2::bigint
        ON CONFLICT (ref) DO NOTHING RETURNING id`, [wallet, item.price, `buy:${wallet}:${item.id}`]);
    if (!spent) return [400, `You need ${item.price.toLocaleString('en-US')} 🍌 for that`];
    await q(`INSERT INTO store_owned (wallet, item) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [wallet, item.id]);
    if (['frame', 'name', 'badge', 'effect', 'bling', 'hat', 'stash'].includes(item.slot)) await equip(wallet, item.slot, item.id);
    return me(wallet);
  }

  async function equip(wallet, slot, id) {
    if (!['frame', 'name', 'badge', 'effect', 'bling', 'hat', 'stash'].includes(slot)) return [400, 'Bad slot'];
    if (id) {
      const item = ITEMS.get(String(id));
      if (!item || item.slot !== slot) return [400, 'Bad item'];
      const [have] = await q(`SELECT 1 FROM store_owned WHERE wallet = $1 AND item = $2`, [wallet, id]);
      if (!have) return [400, 'Buy it first'];
    }
    let val = id || null;
    if ((slot === 'bling' || slot === 'stash') && id) { // chains stack: up to 3 at once; tapping one you wear takes it off
      const [g] = await q(`SELECT ${slot} AS v FROM store_gear WHERE wallet = $1`, [wallet]);
      let list = String((g && g.v) || '').split(',').filter(x => ITEMS.has(x));
      list = list.includes(id) ? list.filter(x => x !== id) : [...list, id].slice(-MAX_CHAINS);
      val = list.join(',') || null;
    }
    await q(`INSERT INTO store_gear (wallet, ${slot}) VALUES ($1, $2) ON CONFLICT (wallet) DO UPDATE SET ${slot} = $2`, [wallet, val]);
    onGear(wallet);
    return me(wallet);
  }

  // Referral earnings: turn into Bananas (1.5x) here, or ask for USDC (recorded, sent by hand)
  async function cashout(wallet, b) {
    const usd = Math.floor(Number(b.usd) * 100) / 100, kind = b.kind === 'usdc' ? 'usdc' : 'bananas';
    if (!(usd > 0)) return [400, 'Enter an amount'];
    const { available } = await refAvailable(wallet);
    if (usd > available + 1e-9) return [400, `You have $${available.toFixed(2)} of referral earnings available`];
    if (kind === 'usdc' && usd < 10) return [400, 'USDC payouts start at $10'];
    const bananas = kind === 'bananas' ? Math.floor(usd * BANANAS_PER_USD * REF_BONUS) : null;
    const [row] = await q(`INSERT INTO ref_cashouts (wallet, usd, kind, bananas) VALUES ($1, $2, $3, $4) RETURNING id`, [wallet, usd, kind, bananas]);
    if (bananas) await q(`INSERT INTO banana_ledger (wallet, delta, reason, ref) VALUES ($1, $2, 'referral', $3)`, [wallet, bananas, `ref:${row.id}`]);
    return me(wallet);
  }

  async function welcome(wallet) {
    await q(`INSERT INTO banana_ledger (wallet, delta, reason, ref) VALUES ($1, $2, 'welcome', $3) ON CONFLICT (ref) DO NOTHING`, [wallet, WELCOME, `welcome:${wallet}`]);
  }

  // Admin: double-points events, gifts (contest prizes, testing), and the list of USDC payouts to send
  async function startEvent(wallet, b) {
    if (!isAdmin(wallet)) return [403, 'Admins only'];
    const mult = Number(b.mult) || 2, hours = Number(b.hours) || 24, starts = Number(b.startsAt) || Date.now();
    if (!(mult > 1 && mult <= 10) || !(hours > 0 && hours <= 24 * 14)) return [400, 'Bad event'];
    await q(`INSERT INTO points_events (name, mult, starts_at, ends_at) VALUES ($1, $2, $3, $4)`, [String(b.name || `${mult}x Bananas`).slice(0, 40), mult, starts, starts + hours * 36e5]);
    return me(wallet);
  }
  async function endEvent(wallet) {
    if (!isAdmin(wallet)) return [403, 'Admins only'];
    await q(`UPDATE points_events SET ends_at = $1 WHERE ends_at > $1 AND starts_at <= $1`, [Date.now()]);
    return me(wallet);
  }
  async function grant(wallet, b) {
    if (!isAdmin(wallet)) return [403, 'Admins only'];
    const to = String(b.wallet || wallet).toLowerCase(), amount = Math.floor(Number(b.amount));
    if (!isAddr(to) || !(Math.abs(amount) > 0 && Math.abs(amount) <= 1e9)) return [400, 'Bad gift'];
    await q(`INSERT INTO banana_ledger (wallet, delta, reason, ref) VALUES ($1, $2, 'gift', $3)`, [to, amount, `gift:${to}:${Date.now()}`]);
    return me(wallet);
  }
  async function payouts(wallet) {
    if (!isAdmin(wallet)) return [403, 'Admins only'];
    return [200, { payouts: await q(`SELECT id, wallet, usd, created_at FROM ref_cashouts WHERE kind = 'usdc' ORDER BY id DESC LIMIT 100`) }];
  }

  // What others see: equipped gear, by wallet (joined into the ape lists)
  const owns = async (wallet, id) => (await q(`SELECT 1 FROM store_owned WHERE wallet = $1 AND item = $2`, [wallet, id])).length > 0;

  async function route(req, res, url, { send, readJson }) {
    if (!url.pathname.startsWith('/api/store/')) return false;
    const p = url.pathname.slice('/api/store/'.length);
    const reply = ([code, msg]) => send(res, code, code === 200 ? { ok: true, ...msg } : { error: msg });
    try {
      const viewer = await community.sessionWallet(req);
      if (req.method === 'GET' && p === 'catalog') { reply([200, catalog(viewer)]); return true; }
      if (!viewer) { send(res, 401, { error: 'Sign in first' }); return true; }
      if (req.method === 'GET') {
        if (p === 'me') reply(await me(viewer));
        else if (p === 'payouts') reply(await payouts(viewer));
        else send(res, 404, { error: 'Not found' });
        return true;
      }
      if (req.method !== 'POST') { send(res, 404, { error: 'Not found' }); return true; }
      const b = await readJson(req);
      if (p === 'buy') reply(await buy(viewer, b.item));
      else if (p === 'equip') reply(await equip(viewer, b.slot, b.item));
      else if (p === 'cashout') reply(await cashout(viewer, b));
      else if (p === 'event') reply(await startEvent(viewer, b));
      else if (p === 'event-end') reply(await endEvent(viewer));
      else if (p === 'grant') reply(await grant(viewer, b));
      else send(res, 404, { error: 'Not found' });
    } catch (e) {
      if (e.busy) send(res, 503, { error: 'Busy, try again in a minute' });
      else { log('store error', e.message); send(res, 500, { error: 'Something went wrong' }); }
    }
    return true;
  }

  return { init, route, me, buy, equip, cashout, welcome, startEvent, endEvent, grant, owns, sync, balanceOf };
}

module.exports = { createStore, earnedFrom, GEAR, SUPER, ITEMS, EARN_SHARE, BANANAS_PER_USD, REF_BONUS, WELCOME };
