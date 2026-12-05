// Simple Perps growth features: price alerts, referrals and the weekly "Ape of the Week" competition.
//
// Price alerts: a signed-in wallet saves "tell me when BTC goes above $65,000". The server checks prices
//   every 20 seconds and sends a phone alert (the same push alerts used for followed traders).
// Referrals: there are no accounts, so the wallet is the account. A trader shares simpleperps.com/?ref=<code>.
//   When a new wallet opens that link and connects, the browser proves it owns the wallet by signing with
//   its one-tap trading key (a Hyperliquid "agent" key that the wallet approved), and the server records
//   who referred it. The referrer earns REF_SHARE of the app fees that wallet pays. Payouts are sent by hand
//   from the fee wallet for now, so this only tracks what is owed.
// Ape of the Week: everyone on the leaderboard is in. Points reward showing up, not just size:
//   10 points for each day you trade at least $10, plus 1 point per $100 traded (max 15 a day),
//   plus 1 point per $10 lost (max 10 a day) so a bad week still counts. Daily caps stop wash trading.

const REF_SHARE = 0.2;
// Ape Nation: every trader builds their own ape. 'mr' (Mr Ape, the original mascot) is reserved for the app's admins.
const RARE_APES = ['gold', 'diamond', 'laser']; // bought in the Gear store with Bananas
const APE_STYLES = ['drip', 'suit', 'glitch', 'surfer', 'moonshot', 'chef', 'biker', 'cowboy', 'king', 'dj', 'degen', 'skater',
  'explorer', 'diver', 'commander', 'racer', 'boss', // these five match the Game mode worlds
  'queen', 'ceo', 'glam', 'fit', 'diva', 'sunny']; // the ape queens
const APE_COLORS = ['#8CFF4A', '#FFD23F', '#FF3B5C', '#3BD5FF', '#B26BFF', '#FF8A00', '#FF5FD2', '#F7F4FF'];
const APE_EMOJI = ['🚀', '💎', '🙌', '🍗', '🔥', '🌙', '🐂', '🐻', '💀', '🎯', '👑', '⚡', '🍌', '🦍', '💰', '🧠'];
const RESERVED = /mr\.?\s*ape|simple\s*perps|admin|moderator/i;
const ALERT_MAX = 10;
const DAY = 864e5;
const RULES = { dayPts: 10, minDayUsd: 10, volPer: 100, volCapDay: 15, lossPer: 10, lossCapDay: 10 };
const isAddr = w => /^0x[0-9a-f]{40}$/.test(String(w || ''));
const refMessage = (wallet, code, ts) => `Simple Perps referral\nWallet: ${wallet}\nCode: ${code}\nTime: ${ts}`;

// Monday 00:00 UTC of the week containing `now`
function weekStart(now = Date.now()) {
  const d = new Date(now), back = (d.getUTCDay() + 6) % 7;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - back);
}

// Points for one trader's fills in one week (pure, unit-tested)
function scoreWeek(fills, start, end = start + 7 * DAY, rules = RULES) {
  const days = new Map();
  for (const f of fills) {
    const t = Number(f.time);
    if (!(t >= start && t < end)) continue;
    const k = Math.floor(t / DAY), d = days.get(k) || { vol: 0, pnl: 0 };
    d.vol += Math.abs(Number(f.px) * Number(f.sz)) || 0;
    d.pnl += (Number(f.closedPnl) || 0) - (Number(f.fee) || 0);
    days.set(k, d);
  }
  let points = 0, active = 0, volume = 0, pnl = 0;
  for (const d of days.values()) {
    volume += d.vol; pnl += d.pnl;
    if (d.vol < rules.minDayUsd) continue;
    active++;
    points += rules.dayPts + Math.min(rules.volCapDay, Math.floor(d.vol / rules.volPer))
      + (d.pnl < 0 ? Math.min(rules.lossCapDay, Math.floor(-d.pnl / rules.lossPer)) : 0);
  }
  return { points, days: active, volume, pnl };
}

// What a referrer has earned from their referred wallets' fills (pure, unit-tested)
function refEarnings(fillsByWallet, share = REF_SHARE) {
  let volume = 0, fees = 0, active = 0;
  for (const fills of fillsByWallet) {
    if (fills.length) active++;
    for (const f of fills) { volume += Math.abs(Number(f.px) * Number(f.sz)) || 0; fees += Number(f.builderFee) || 0; }
  }
  return { volume, fees, earned: fees * share, active };
}

function createGrowth({ q, hl, community, log = () => {}, prize = process.env.AOTW_PRIZE || '', admins = [] }) {
  const adminSet = new Set(admins.map(a => String(a).toLowerCase()));
  // Team wallets (admins, the fee wallet, the old builder wallet). Any device that connects one of these is a team
  // device: its visits are left out of the HQ numbers so they only show real visitors.
  const teamWallets = new Set([...adminSet, String(process.env.FEE_WALLET || '0x60778f359ee9fb73384dca85e3138cf7ee781aac').toLowerCase(),
    '0x96405e5cf188526d6f0d2e8a7a403aa1e6d11b00', ...String(process.env.TEAM_WALLETS || '').toLowerCase().split(',').map(x => x.trim()).filter(Boolean)]);
  const staffVids = new Set();
  async function markStaff(vid) {
    if (!vid || staffVids.has(vid)) return; staffVids.add(vid); online.delete(vid);
    await q(`INSERT INTO staff_vids (vid) VALUES ($1) ON CONFLICT DO NOTHING`, [vid]).catch(() => {});
    await q(`DELETE FROM attribution WHERE vid = $1`, [vid]).catch(() => {});
    await q(`DELETE FROM daily_active WHERE vid = $1`, [vid]).catch(() => {});
  }
  let store = null;
  const setStore = s => { store = s; };
  let bot = null; const setBot = b => { bot = b; };
  const fills = (user, startTime, kind = 'background') => hl.info({ type: 'userFillsByTime', user, startTime, aggregateByTime: true }, kind);

  async function initStaff() {
    await q(`CREATE TABLE IF NOT EXISTS staff_vids (vid TEXT PRIMARY KEY, at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    const tw = [...teamWallets];
    const have = async t => (await q(`SELECT to_regclass($1) AS r`, [t]))[0].r;
    if (await have('attribution')) await q(`INSERT INTO staff_vids (vid) SELECT DISTINCT vid FROM attribution WHERE wallet = ANY($1) ON CONFLICT DO NOTHING`, [tw]);
    if (await have('daily_active')) await q(`INSERT INTO staff_vids (vid) SELECT DISTINCT vid FROM daily_active WHERE wallet = ANY($1) ON CONFLICT DO NOTHING`, [tw]);
    for (const r of await q(`SELECT vid FROM staff_vids`)) staffVids.add(r.vid);
    if (await have('attribution')) await q(`DELETE FROM attribution WHERE vid IN (SELECT vid FROM staff_vids) OR wallet = ANY($1)`, [tw]);
    if (await have('daily_active')) await q(`DELETE FROM daily_active WHERE vid IN (SELECT vid FROM staff_vids) OR wallet = ANY($1)`, [tw]);
  }
  async function init() {
    await initStaff().catch(e => log('staff init failed: ' + e.message));
    await q(`
      CREATE TABLE IF NOT EXISTS price_alerts (
        id SERIAL PRIMARY KEY, wallet TEXT NOT NULL, coin TEXT NOT NULL, px DOUBLE PRECISION NOT NULL,
        above BOOLEAN NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), fired_at TIMESTAMPTZ);
      CREATE INDEX IF NOT EXISTS price_alerts_live ON price_alerts(coin) WHERE fired_at IS NULL;
      CREATE TABLE IF NOT EXISTS ref_codes (code TEXT PRIMARY KEY, wallet TEXT UNIQUE NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
      CREATE TABLE IF NOT EXISTS referrals (
        wallet TEXT PRIMARY KEY, referrer TEXT NOT NULL, code TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
      CREATE INDEX IF NOT EXISTS referrals_by ON referrals(referrer);
      CREATE TABLE IF NOT EXISTS apes (
        wallet TEXT PRIMARY KEY, style TEXT NOT NULL, color TEXT NOT NULL, emoji TEXT NOT NULL, name TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
      CREATE UNIQUE INDEX IF NOT EXISTS apes_name ON apes (lower(name));
      CREATE TABLE IF NOT EXISTS trade_watch (wallet TEXT PRIMARY KEY, last_time BIGINT NOT NULL, liq_warned_at BIGINT NOT NULL DEFAULT 0, off BOOLEAN NOT NULL DEFAULT false);
      CREATE TABLE IF NOT EXISTS attribution (
        vid TEXT PRIMARY KEY, src TEXT NOT NULL, detail TEXT, landed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        wallet TEXT, connected_at TIMESTAMPTZ);
      CREATE INDEX IF NOT EXISTS attribution_src ON attribution(src, landed_at);
      CREATE TABLE IF NOT EXISTS daily_active (day DATE NOT NULL, vid TEXT NOT NULL, wallet TEXT, mode TEXT,
        PRIMARY KEY (day, vid));
      CREATE TABLE IF NOT EXISTS aotw_winners (
        week_start BIGINT PRIMARY KEY, leader_id INT NOT NULL, nickname TEXT NOT NULL, points INT NOT NULL);
    `);
  }

  // ---- price alerts ----
  async function listAlerts(wallet) {
    const rows = await q(`SELECT id, coin, px, above, created_at FROM price_alerts WHERE wallet = $1 AND fired_at IS NULL ORDER BY id`, [wallet]);
    return [200, { alerts: rows }];
  }
  async function addAlert(wallet, b) {
    const coin = String(b.coin || ''), px = Number(b.px);
    if (!(px > 0) || !isFinite(px)) return [400, 'Enter a price'];
    const mids = await hl.mids('background').catch(() => ({}));
    const mid = mids[coin];
    if (!mid) return [400, 'Unknown market'];
    if (Math.abs(px - mid) / mid < 0.0005) return [400, 'That is the price right now. Pick one above or below it.'];
    const [{ n }] = await q(`SELECT count(*)::int AS n FROM price_alerts WHERE wallet = $1 AND fired_at IS NULL`, [wallet]);
    if (n >= ALERT_MAX) return [400, `You can have up to ${ALERT_MAX} alerts. Delete one first.`];
    await q(`INSERT INTO price_alerts (wallet, coin, px, above) VALUES ($1, $2, $3, $4)`, [wallet, coin, px, px > mid]);
    return listAlerts(wallet);
  }
  async function deleteAlert(wallet, id) {
    await q(`DELETE FROM price_alerts WHERE wallet = $1 AND id = $2`, [wallet, Number(id)]);
    return listAlerts(wallet);
  }
  const fmt = px => '$' + Number(px).toLocaleString('en-US', { maximumFractionDigits: px >= 100 ? 2 : px >= 1 ? 4 : 8 });
  const nameOf = coin => (String(coin).includes(':') ? String(coin).split(':')[1] : coin);
  let checking = false;
  async function checkAlerts() {
    if (checking) return;
    checking = true;
    try {
      const live = await q(`SELECT * FROM price_alerts WHERE fired_at IS NULL`);
      if (!live.length) return;
      const mids = await hl.mids('background');
      for (const a of live) {
        const mid = mids[a.coin];
        if (!mid || (a.above ? mid < a.px : mid > a.px)) continue;
        const [hit] = await q(`UPDATE price_alerts SET fired_at = now() WHERE id = $1 AND fired_at IS NULL RETURNING id`, [a.id]);
        if (!hit) continue;
        await community.alertWallets([a.wallet], {
          title: `🔔 ${nameOf(a.coin)} ${a.above ? 'is above' : 'is below'} ${fmt(a.px)}`,
          body: `Now ${fmt(mid)}. Tap to trade.`, tag: `alert-${a.id}`, url: `/?m=${encodeURIComponent(a.coin)}`,
        }).catch(e => log('alert push failed', e.message));
      }
    } catch (e) { if (!e.busy) log('alert check failed', e.message); }
    finally { checking = false; }
  }

  // ---- referrals ----
  async function codeFor(wallet) {
    const [have] = await q(`SELECT code FROM ref_codes WHERE wallet = $1`, [wallet]);
    if (have) return have.code;
    for (const len of [8, 12, 40]) {
      const code = wallet.slice(2, 2 + len);
      const [row] = await q(`INSERT INTO ref_codes (code, wallet) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING code`, [code, wallet]);
      if (row) return row.code;
    }
    throw new Error('Could not make a referral code');
  }
  const refCache = new Map();
  async function refStats(wallet) {
    if (!isAddr(wallet)) return [400, 'Bad wallet'];
    const code = await codeFor(wallet);
    const hit = refCache.get(wallet);
    if (hit && Date.now() - hit.at < 10 * 60e3) return [200, { ref: code, ...hit.v }];
    const refs = await q(`SELECT wallet, created_at FROM referrals WHERE referrer = $1 ORDER BY created_at LIMIT 200`, [wallet]);
    const all = [];
    for (const r of refs) all.push(await fills(r.wallet, new Date(r.created_at).getTime()).catch(() => []));
    const v = { referred: refs.length, share: REF_SHARE, ...refEarnings(all) };
    refCache.set(wallet, { at: Date.now(), v });
    return [200, { ref: code, ...v }];
  }
  // The browser signs with the wallet's one-tap trading key; Hyperliquid confirms that key belongs to the wallet
  async function claimRef(b) {
    const wallet = String(b.wallet || '').toLowerCase(), code = String(b.code || '').toLowerCase().slice(0, 40), ts = Number(b.ts);
    if (!isAddr(wallet) || !/^[0-9a-f]{8,40}$/.test(code)) return [400, 'Bad request'];
    if (!(Math.abs(Date.now() - ts) < 10 * 60e3)) return [400, 'Request expired'];
    const [ref] = await q(`SELECT wallet FROM ref_codes WHERE code = $1`, [code]);
    if (!ref) return [404, 'Unknown referral code'];
    if (ref.wallet === wallet) return [400, 'You can\'t refer yourself'];
    const [already] = await q(`SELECT referrer FROM referrals WHERE wallet = $1`, [wallet]);
    if (already) return [200, { already: true }];
    const { recoverMessageAddress } = await import('viem');
    const signer = (await recoverMessageAddress({ message: refMessage(wallet, code, ts), signature: b.sig }).catch(() => '')).toLowerCase();
    if (!signer) return [403, 'Bad signature'];
    const agents = await hl.agents(wallet).catch(() => []);
    if (!agents.some(a => String(a.address).toLowerCase() === signer)) return [403, 'Trading key not approved for this wallet'];
    await q(`INSERT INTO referrals (wallet, referrer, code) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [wallet, ref.wallet, code]);
    refCache.delete(ref.wallet);
    return [200, { ok: true }];
  }

  // ---- Ape Nation: build your ape ----
  const apeOut = r => r && { style: r.style, color: r.color, emoji: r.emoji, name: r.name,
    ...(r.g_frame || r.g_name || r.g_badge || r.g_bling || r.g_hat || r.g_stash ? { gear: { frame: r.g_frame || null, name: r.g_name || null, badge: r.g_badge || null, bling: r.g_bling || null, hat: r.g_hat || null, stash: r.g_stash || null } } : {}) };
  async function getApe(wallet) {
    const [r] = await q(`SELECT a.*, g.frame AS g_frame, g.name AS g_name, g.badge AS g_badge, g.bling AS g_bling, g.hat AS g_hat, g.stash AS g_stash FROM apes a LEFT JOIN store_gear g ON g.wallet = a.wallet WHERE a.wallet = $1`, [wallet]);
    return [200, { ape: apeOut(r) || null, canMr: adminSet.has(wallet) }];
  }
  async function saveApe(wallet, b) {
    const style = String(b.style || ''), color = String(b.color || '').toUpperCase(), emoji = String(b.emoji || '');
    const name = String(b.name || '').replace(/\s+/g, ' ').trim();
    const mr = style === 'mr';
    const rare = RARE_APES.includes(style);
    if (rare && !(store && await store.owns(wallet, 'ape-' + style))) return [400, 'Unlock that ape in the Gear store first'];
    if (!APE_STYLES.includes(style) && !rare && !(mr && adminSet.has(wallet))) return [400, mr ? 'Mr Ape is taken. Pick your own ape!' : 'Pick an ape'];
    if (!APE_COLORS.includes(color)) return [400, 'Pick a colour'];
    if (!APE_EMOJI.includes(emoji)) return [400, 'Pick an emoji'];
    if (!/^[\p{L}\p{N} ._'-]{2,20}$/u.test(name)) return [400, 'Name must be 2 to 20 letters or numbers'];
    if (RESERVED.test(name) && !adminSet.has(wallet)) return [400, 'That name is reserved. Pick another one.'];
    const [taken] = await q(`SELECT wallet FROM apes WHERE lower(name) = lower($1) AND wallet <> $2
                             UNION SELECT wallet FROM leaders WHERE lower(nickname) = lower($1) AND wallet <> $2 LIMIT 1`, [name, wallet]);
    if (taken) return [400, 'Another ape already has that name'];
    const [first] = await q(`SELECT 1 FROM apes WHERE wallet = $1`, [wallet]);
    if (!first && store) await store.welcome(wallet); // welcome Bananas for a new ape
    await q(`INSERT INTO apes (wallet, style, color, emoji, name) VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (wallet) DO UPDATE SET style = $2, color = $3, emoji = $4, name = $5, updated_at = now()`, [wallet, style, color, emoji, name]);
    apesCache.at = 0;
    return getApe(wallet);
  }
  // Every leaderboard trader's ape, by leader id (the leaderboard, Ape of the Week and profiles show these)
  const apesCache = { at: 0, v: null };
  async function allApes() {
    if (apesCache.v && Date.now() - apesCache.at < 30e3) return [200, apesCache.v];
    const rows = await q(`SELECT l.id, a.*, g.frame AS g_frame, g.name AS g_name, g.badge AS g_badge, g.bling AS g_bling, g.hat AS g_hat, g.stash AS g_stash FROM apes a JOIN leaders l ON l.wallet = a.wallet LEFT JOIN store_gear g ON g.wallet = a.wallet`);
    const v = { leaders: Object.fromEntries(rows.map(r => [r.id, apeOut(r)])) };
    apesCache.at = Date.now(); apesCache.v = v;
    return [200, v];
  }

  // ---- Trade alerts: a phone alert when your trade closes (take-profit, stop-loss, liquidation) or gets close
  // to liquidation. Goes to every wallet that turned on phone alerts, unless they switch trade alerts off.
  const pushWallets = async () => (await q(`SELECT DISTINCT p.wallet FROM push_subs p LEFT JOIN trade_watch w ON w.wallet = p.wallet
                                           WHERE w.off IS NOT TRUE LIMIT 300`)).map(r => r.wallet);
  const usd = n => (n < 0 ? '-$' : '+$') + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const closeTitle = f => {
    const coin = nameOf(f.coin), side = /Short/.test(f.dir) ? 'short' : 'long', pnl = Number(f.closedPnl) || 0;
    if (/Liquidat/.test(f.dir)) return `💀 Your ${coin} ${side} was liquidated`;
    return pnl >= 0 ? `🎯 ${coin} ${side} closed in profit` : `🛑 ${coin} ${side} closed`;
  };
  let watching = false;
  async function checkTrades() {
    if (watching) return;
    watching = true;
    try {
      for (const wallet of await pushWallets()) {
        const [row] = await q(`SELECT * FROM trade_watch WHERE wallet = $1`, [wallet]);
        const since = Number(row?.last_time) || Date.now();
        if (!row) { await q(`INSERT INTO trade_watch (wallet, last_time) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [wallet, since]); continue; }
        const f = (await fills(wallet, since + 1)).filter(x => Number(x.time) > since);
        // one alert per closing order, summing its fills
        const closes = new Map();
        for (const x of f) if (/Close|Liquidat|>/.test(x.dir)) {
          const c = closes.get(x.oid) || { ...x, closedPnl: 0, fee: 0, sz: 0 };
          c.closedPnl += Number(x.closedPnl) || 0; c.fee += (Number(x.fee) || 0) + (Number(x.builderFee) || 0); c.sz += Number(x.sz) || 0; c.px = x.px;
          closes.set(x.oid, c);
        }
        for (const c of closes.values()) {
          await community.alertWallets([wallet], { title: closeTitle(c), body: `${usd(c.closedPnl - c.fee)} after fees, at ${fmt(c.px)}. Tap to share it.`,
            tag: `close-${c.oid}`, url: '/?history=1' }).catch(() => {});
        }
        const until = f.length ? Math.max(...f.map(x => Number(x.time))) : since;
        // close to liquidation? warn at most every 6 hours
        let warned = Number(row.liq_warned_at) || 0;
        if (Date.now() - warned > 6 * 36e5) {
          const st = await hl.info({ type: 'clearinghouseState', user: wallet }, 'background').catch(() => null);
          const mids = st && st.assetPositions?.length ? await hl.mids('background').catch(() => ({})) : {};
          for (const { position: p } of st?.assetPositions || []) {
            const liq = Number(p.liquidationPx), mid = mids[p.coin];
            if (!liq || !mid || Math.abs(mid - liq) / mid > 0.05) continue;
            await community.alertWallets([wallet], { title: `⚠️ ${nameOf(p.coin)} is close to liquidation`,
              body: `Now ${fmt(mid)}, liquidation at ${fmt(liq)}. Add margin, set a stop or close part of it.`, tag: `liq-${p.coin}`, url: `/?m=${encodeURIComponent(p.coin)}` }).catch(() => {});
            warned = Date.now();
            break;
          }
        }
        await q(`UPDATE trade_watch SET last_time = $2, liq_warned_at = $3 WHERE wallet = $1`, [wallet, until, warned]);
      }
    } catch (e) { if (!e.busy) log('trade alert check failed', e.message); }
    finally { watching = false; }
  }
  async function tradeAlerts(wallet, b) {
    if (b && typeof b.on === 'boolean') await q(`INSERT INTO trade_watch (wallet, last_time, off) VALUES ($1, $2, $3)
      ON CONFLICT (wallet) DO UPDATE SET off = $3`, [wallet, Date.now(), !b.on]);
    const [row] = await q(`SELECT off FROM trade_watch WHERE wallet = $1`, [wallet]);
    return [200, { on: !(row && row.off) }];
  }

  // ---- Ad tracking: where visitors come from, and which sources turn into connected, funded, trading wallets ----
  // The browser tags each visitor (a random id) with its first source (?src=, utm tags, Instagram, X…) and
  // reports the wallet when it connects. Funded / traded / fees are read from Hyperliquid for those wallets.
  async function track(b) {
    const vid = String(b.vid || ''), src = String(b.src || '').toLowerCase().slice(0, 40), detail = String(b.detail || '').slice(0, 60);
    if (!/^[a-z0-9]{12,32}$/.test(vid) || !/^[a-z0-9._:-]{1,40}$/.test(src)) return [400, 'Bad request'];
    if (staffVids.has(vid)) return [200, {}];
    if (b.event === 'connect' && teamWallets.has(String(b.wallet || '').toLowerCase())) { await markStaff(vid); return [200, {}]; }
    if (b.event === 'visit') await q(`INSERT INTO attribution (vid, src, detail) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [vid, src, detail || null]);
    else if (b.event === 'connect') {
      const wallet = String(b.wallet || '').toLowerCase();
      if (!isAddr(wallet)) return [400, 'Bad wallet'];
      await q(`INSERT INTO attribution (vid, src, detail, wallet, connected_at) VALUES ($1, $2, $3, $4, now())
               ON CONFLICT (vid) DO UPDATE SET wallet = $4, connected_at = now() WHERE attribution.wallet IS NULL`, [vid, src, detail || null, wallet]);
    } else return [400, 'Bad event'];
    return [200, {}];
  }
  // ---- Who's here: a light heartbeat from open pages (no IPs kept, just the random device id) ----
  const TZ = 'America/Vancouver', TODAY = `(now() AT TIME ZONE '${TZ}')::date`; // Dan's day, not UTC
  const online = new Map(); // vid -> { at, wallet, mode }
  let diagAt = 0, diagCount = 0;
  const wroteToday = new Set();
  async function ping(b) {
    const vid = String(b.vid || ''), mode = ['pro', 'practice'].includes(b.mode) ? b.mode : 'simple';
    const wallet = isAddr(String(b.wallet || '').toLowerCase()) ? String(b.wallet).toLowerCase() : null;
    if (!/^[a-z0-9]{12,32}$/.test(vid)) return [400, 'Bad request'];
    if (wallet && teamWallets.has(wallet)) await markStaff(vid);
    if (staffVids.has(vid)) return [200, {}];
    if (online.size > 50000) online.clear();
    online.set(vid, { at: Date.now(), wallet, mode });
    const day = new Date().toLocaleDateString('en-CA', { timeZone: TZ }), key = day + vid + (wallet || '');
    if (!wroteToday.has(key)) {
      if (wroteToday.size > 100000) wroteToday.clear();
      wroteToday.add(key);
      await q(`INSERT INTO daily_active (day, vid, wallet, mode) VALUES ($1, $2, $3, $4)
               ON CONFLICT (day, vid) DO UPDATE SET wallet = COALESCE(EXCLUDED.wallet, daily_active.wallet), mode = EXCLUDED.mode`, [day, vid, wallet, mode]);
    }
    return [200, {}];
  }

  // ---- Owner dashboard: everything in one place ----
  const statsToken = process.env.ADMIN_STATS_TOKEN || '';
  const tokenOk = req => {
    const t = String(req.headers['x-admin-token'] || '');
    if (!statsToken || t.length !== statsToken.length) return false;
    return require('crypto').timingSafeEqual(Buffer.from(t), Buffer.from(statsToken));
  };
  let dashCache = { at: 0, v: null };
  async function dashboard() {
    if (dashCache.v && Date.now() - dashCache.at < 30000) return [200, dashCache.v];
    const now = Date.now();
    const live = [...online.values()].filter(o => now - o.at < 150000);
    const one = async (sql, args = []) => (await q(sql, args).catch(() => [{}]))[0] || {};
    const n = async (sql, args) => Number((await one(sql, args)).n || 0);
    const series = await q(`WITH d AS (SELECT generate_series(${TODAY} - 29, ${TODAY}, '1 day')::date AS day)
      SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
        (SELECT count(*) FROM daily_active a WHERE a.day = d.day)::int AS active,
        (SELECT count(*) FROM daily_active a WHERE a.day = d.day AND a.wallet IS NOT NULL)::int AS active_wallets,
        (SELECT count(*) FROM daily_active a WHERE a.day = d.day AND a.mode = 'practice')::int AS practice,
        (SELECT count(*) FROM attribution t WHERE (t.landed_at AT TIME ZONE '${TZ}')::date = d.day)::int AS new_visitors,
        (SELECT count(*) FROM attribution t WHERE (t.connected_at AT TIME ZONE '${TZ}')::date = d.day)::int AS connects,
        (SELECT count(*) FROM apes x WHERE (x.updated_at AT TIME ZONE '${TZ}')::date = d.day)::int AS apes,
        (SELECT count(*) FROM posts x WHERE (x.created_at AT TIME ZONE '${TZ}')::date = d.day)::int AS messages
      FROM d ORDER BY d.day`).catch(() => []);
    const sources = await q(`SELECT src, count(*)::int AS visitors, count(wallet)::int AS connected FROM attribution
      GROUP BY src ORDER BY visitors DESC LIMIT 10`).catch(() => []);
    // funded / traded / fees for wallets that connected (cached per wallet for 10 minutes; capped to stay inside Hyperliquid limits)
    const ws = await q(`SELECT wallet, min(connected_at) AS at FROM attribution WHERE wallet IS NOT NULL GROUP BY wallet ORDER BY min(connected_at) DESC LIMIT 40`).catch(() => []);
    let funded = 0, traded = 0, volume = 0;
    for (const w of ws) {
      const r = await walletResult(w.wallet, new Date(w.at).getTime() - 86400e3).catch(() => null);
      if (r) { funded += r.funded ? 1 : 0; traded += r.traded ? 1 : 0; volume += r.volume; }
    }
    const builders = [...new Set([...(adminSet.size ? [...adminSet] : []), ...([String(process.env.FEE_WALLET || '0x60778f359ee9fb73384dca85e3138cf7ee781aac').toLowerCase()])])].filter(isAddr);
    let feesEarned = 0, feesUnclaimed = 0;
    for (const b of builders) {
      const r = await hl.info({ type: 'referral', user: b }, 'background').catch(() => null);
      if (r) { feesEarned += Number(r.builderRewards || 0); feesUnclaimed += Number(r.unclaimedRewards || 0); }
    }
    const v = {
      at: new Date().toISOString(),
      online: { now: live.length, withWallet: live.filter(o => o.wallet).length, pro: live.filter(o => o.mode === 'pro').length, practice: live.filter(o => o.mode === 'practice').length },
      active: {
        today: await n(`SELECT count(*)::int AS n FROM daily_active WHERE day = ${TODAY}`),
        week: await n(`SELECT count(DISTINCT vid)::int AS n FROM daily_active WHERE day > ${TODAY} - 7`),
        month: await n(`SELECT count(DISTINCT vid)::int AS n FROM daily_active WHERE day > ${TODAY} - 30`),
        practiceWeek: await n(`SELECT count(DISTINCT vid)::int AS n FROM daily_active WHERE mode = 'practice' AND day > ${TODAY} - 7`),
        practiceMonth: await n(`SELECT count(DISTINCT vid)::int AS n FROM daily_active WHERE mode = 'practice' AND day > ${TODAY} - 30`),
        walletsWeek: await n(`SELECT count(DISTINCT wallet)::int AS n FROM daily_active WHERE wallet IS NOT NULL AND day > ${TODAY} - 7`),
      },
      funnel: {
        visitors: await n(`SELECT count(*)::int AS n FROM attribution`),
        connected: await n(`SELECT count(DISTINCT wallet)::int AS n FROM attribution WHERE wallet IS NOT NULL`),
        funded, traded, checked: ws.length, volume: Math.round(volume),
      },
      fees: { earned: Math.round(feesEarned * 100) / 100, unclaimed: Math.round(feesUnclaimed * 100) / 100, wallets: builders.length },
      community: {
        apes: await n(`SELECT count(*)::int AS n FROM apes`),
        leaders: await n(`SELECT count(*)::int AS n FROM leaders WHERE active`),
        follows: await n(`SELECT count(*)::int AS n FROM follows WHERE status = 'active'`),
        copies: await n(`SELECT count(*)::int AS n FROM copies`),
        chat: await n(`SELECT count(*)::int AS n FROM posts WHERE kind = 'chat'`),
        comments: await n(`SELECT count(*)::int AS n FROM posts WHERE kind <> 'chat'`),
        reactions: await n(`SELECT count(*)::int AS n FROM reactions`),
        tradesShared: await n(`SELECT count(*)::int AS n FROM trades`),
      },
      engagement: {
        push: await n(`SELECT count(DISTINCT wallet)::int AS n FROM push_subs`),
        priceAlerts: await n(`SELECT count(*)::int AS n FROM price_alerts WHERE fired_at IS NULL`),
        refCodes: await n(`SELECT count(*)::int AS n FROM ref_codes`),
        referrals: await n(`SELECT count(*)::int AS n FROM referrals`),
      },
      store: {
        bananasIssued: await n(`SELECT coalesce(sum(delta), 0)::bigint AS n FROM banana_ledger WHERE delta > 0`),
        bananasSpent: await n(`SELECT coalesce(-sum(delta), 0)::bigint AS n FROM banana_ledger WHERE delta < 0`),
        purchases: await n(`SELECT count(*)::int AS n FROM store_owned`),
        topItems: await q(`SELECT item, count(*)::int AS n FROM store_owned GROUP BY item ORDER BY n DESC LIMIT 5`).catch(() => []),
      },
      series, sources,
    };
    dashCache = { at: Date.now(), v };
    return [200, v];
  }

  const walletCache = new Map();
  async function walletResult(wallet, since) {
    const hit = walletCache.get(wallet);
    if (hit && Date.now() - hit.at < 10 * 60e3) return hit.v;
    const [st, spot, f] = await Promise.all([hl.info({ type: 'clearinghouseState', user: wallet }, 'background').catch(() => null),
      hl.info({ type: 'spotClearinghouseState', user: wallet }, 'background').catch(() => null), fills(wallet, since).catch(() => [])]);
    const money = (Number(st?.marginSummary?.accountValue) || 0) + (Number((spot?.balances || []).find(x => x.coin === 'USDC')?.total) || 0);
    const v = { funded: money > 0.5 || f.length > 0, traded: f.length > 0, fees: f.reduce((a, x) => a + (Number(x.builderFee) || 0), 0),
      volume: f.reduce((a, x) => a + Math.abs(Number(x.px) * Number(x.sz)) || 0, 0) };
    walletCache.set(wallet, { at: Date.now(), v });
    return v;
  }
  async function trackStats(viewer, days = 30) {
    if (!adminSet.has(viewer)) return [403, 'Admins only'];
    const d = Math.min(365, Math.max(1, Number(days) || 30));
    const rows = await q(`SELECT src, count(*)::int AS visitors, count(wallet)::int AS connected FROM attribution
                          WHERE landed_at > now() - ($1 || ' days')::interval GROUP BY src ORDER BY visitors DESC LIMIT 50`, [String(d)]);
    const wallets = await q(`SELECT DISTINCT ON (wallet) src, wallet, landed_at FROM attribution
                             WHERE wallet IS NOT NULL AND landed_at > now() - ($1 || ' days')::interval ORDER BY wallet, landed_at LIMIT 300`, [String(d)]);
    const by = Object.fromEntries(rows.map(r => [r.src, { ...r, funded: 0, traded: 0, fees: 0, volume: 0 }]));
    for (const w of wallets) {
      const r = await walletResult(w.wallet, new Date(w.landed_at).getTime()).catch(e => { if (e.busy) throw e; return null; });
      const s = by[w.src]; if (!r || !s) continue;
      s.funded += r.funded ? 1 : 0; s.traded += r.traded ? 1 : 0; s.fees += r.fees; s.volume += r.volume;
    }
    return [200, { days: d, sources: Object.values(by) }];
  }

  // ---- Ape of the Week ----
  let weekCache = { at: 0, v: null }, computing = null;
  async function standingsFor(start, end) {
    const leaders = await q(`SELECT id, wallet, nickname FROM leaders WHERE active ORDER BY id LIMIT 60`);
    const out = [];
    for (const l of leaders) {
      const f = await fills(l.wallet, start).catch(e => { if (e.busy) throw e; return []; });
      const s = scoreWeek(f, start, end);
      if (s.points > 0) out.push({ leaderId: l.id, nickname: l.nickname, wallet: l.wallet, ...s });
    }
    return out.sort((a, b) => b.points - a.points || b.days - a.days);
  }
  async function computeWeek() {
    const start = weekStart(), prev = start - 7 * DAY;
    const [last] = await q(`SELECT * FROM aotw_winners WHERE week_start = $1`, [prev]);
    let lastWinner = last ? { leaderId: last.leader_id, nickname: last.nickname, points: last.points } : null;
    if (!last) {
      const [top] = await standingsFor(prev, start);
      if (top) {
        await q(`INSERT INTO aotw_winners (week_start, leader_id, nickname, points) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
          [prev, top.leaderId, top.nickname, top.points]);
        lastWinner = { leaderId: top.leaderId, nickname: top.nickname, points: top.points };
      }
    }
    const rows = await standingsFor(start, start + 7 * DAY);
    return { weekStart: start, endsAt: start + 7 * DAY, rules: RULES, prize: prize || null, lastWinner,
      standings: rows.map(({ wallet, ...r }, i) => ({ rank: i + 1, ...r, _w: wallet })) };
  }
  async function week(viewerWallet) {
    if (!weekCache.v || Date.now() - weekCache.at > 10 * 60e3) {
      computing = computing || computeWeek().then(v => { weekCache = { at: Date.now(), v }; return v; }).finally(() => { computing = null; });
      if (!weekCache.v) await computing; else computing.catch(() => {});
    }
    const v = weekCache.v;
    const w = String(viewerWallet || '').toLowerCase();
    const mine = v.standings.find(s => s._w === w) || null;
    const strip = ({ _w, ...r }) => r;
    return [200, { ...v, standings: v.standings.slice(0, 20).map(strip), me: mine ? strip(mine) : null }];
  }

  let timer = null;
  let tradeTimer = null;
  function start() { timer = setInterval(checkAlerts, 20000); tradeTimer = setInterval(checkTrades, 60000); }
  function stop() { clearInterval(timer); clearInterval(tradeTimer); }

  async function route(req, res, url, { send, readJson }) {
    if (!url.pathname.startsWith('/api/growth/')) return false;
    const p = url.pathname.slice('/api/growth/'.length);
    const reply = ([code, msg]) => send(res, code, code === 200 ? (typeof msg === 'object' ? { ok: true, ...msg } : { ok: true }) : { error: msg });
    try {
      const viewer = await community.sessionWallet(req);
      if (req.method === 'GET') {
        if (p === 'week') reply(await week(url.searchParams.get('wallet')));
        else if (p === 'bot') { if (!(viewer && adminSet.has(viewer)) && !tokenOk(req)) send(res, 403, { error: 'Admins only' }); else reply([200, bot ? await bot.summary() : { off: true }]); }
        else if (p === 'dashboard') { if (!(viewer && adminSet.has(viewer)) && !tokenOk(req)) send(res, 403, { error: 'Admins only' }); else reply(await dashboard()); }
        else if (p === 'track-stats') { if (!viewer) send(res, 401, { error: 'Sign in first' }); else reply(await trackStats(viewer, url.searchParams.get('days'))); }
        else if (p === 'ref') reply(await refStats(String(url.searchParams.get('wallet') || '').toLowerCase()));
        else if (p === 'apes') reply(await allApes());
        else if (p === 'ape') { if (!viewer) send(res, 401, { error: 'Sign in first' }); else reply(await getApe(viewer)); }
        else if (p === 'trade-alerts') { if (!viewer) send(res, 401, { error: 'Sign in first' }); else reply(await tradeAlerts(viewer)); }
        else if (p === 'alerts') { if (!viewer) send(res, 401, { error: 'Sign in first' }); else reply(await listAlerts(viewer)); }
        else send(res, 404, { error: 'Not found' });
        return true;
      }
      if (req.method !== 'POST') { send(res, 404, { error: 'Not found' }); return true; }
      const b = await readJson(req);
      if (p === 'ref-claim') reply(await claimRef(b));
      else if (p === 'track') reply(await track(b));
      else if (p === 'ping') reply(await ping(b));
      else if (p === 'diag') { // a phone telling us what went wrong (chart errors etc.), so we can fix what we can't reproduce
        diagCount = Date.now() - diagAt > 60000 ? 0 : diagCount; diagAt = diagAt && diagCount ? diagAt : Date.now();
        if (++diagCount <= 30) console.log('client diag', JSON.stringify(b).slice(0, 600));
        reply([200, {}]);
      }
      else if (!viewer) send(res, 401, { error: 'Sign in first' });
      else if (p === 'alert') reply(await addAlert(viewer, b));
      else if (p === 'trade-alerts') reply(await tradeAlerts(viewer, b));
      else if (p === 'ape') reply(await saveApe(viewer, b));
      else if (p === 'alert-delete') reply(await deleteAlert(viewer, b.id));
      else send(res, 404, { error: 'Not found' });
    } catch (e) {
      if (e.busy) send(res, 503, { error: 'Busy, try again in a minute' });
      else { log('growth error', e.message); send(res, 500, { error: 'Something went wrong' }); }
    }
    return true;
  }

  return { init, start, stop, route, checkAlerts, claimRef, refStats, week, addAlert, listAlerts, deleteAlert, saveApe, getApe, allApes, setStore, setBot, track, trackStats, ping, dashboard, online, checkTrades, tradeAlerts, bustApes: () => { apesCache.at = 0; } };
}

module.exports = { RARE_APES, createGrowth, scoreWeek, refEarnings, weekStart, refMessage, RULES, REF_SHARE, APE_STYLES, APE_COLORS, APE_EMOJI };
