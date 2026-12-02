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
const APE_STYLES = ['drip', 'suit', 'glitch', 'surfer', 'moonshot', 'chef', 'biker', 'cowboy', 'king', 'dj', 'degen', 'skater'];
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
  let store = null;
  const setStore = s => { store = s; };
  const fills = (user, startTime, kind = 'background') => hl.info({ type: 'userFillsByTime', user, startTime, aggregateByTime: true }, kind);

  async function init() {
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
    ...(r.g_frame || r.g_name || r.g_badge ? { gear: { frame: r.g_frame || null, name: r.g_name || null, badge: r.g_badge || null } } : {}) };
  async function getApe(wallet) {
    const [r] = await q(`SELECT a.*, g.frame AS g_frame, g.name AS g_name, g.badge AS g_badge FROM apes a LEFT JOIN store_gear g ON g.wallet = a.wallet WHERE a.wallet = $1`, [wallet]);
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
    const rows = await q(`SELECT l.id, a.*, g.frame AS g_frame, g.name AS g_name, g.badge AS g_badge FROM apes a JOIN leaders l ON l.wallet = a.wallet LEFT JOIN store_gear g ON g.wallet = a.wallet`);
    const v = { leaders: Object.fromEntries(rows.map(r => [r.id, apeOut(r)])) };
    apesCache.at = Date.now(); apesCache.v = v;
    return [200, v];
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
  function start() { timer = setInterval(checkAlerts, 20000); }
  function stop() { clearInterval(timer); }

  async function route(req, res, url, { send, readJson }) {
    if (!url.pathname.startsWith('/api/growth/')) return false;
    const p = url.pathname.slice('/api/growth/'.length);
    const reply = ([code, msg]) => send(res, code, code === 200 ? (typeof msg === 'object' ? { ok: true, ...msg } : { ok: true }) : { error: msg });
    try {
      const viewer = await community.sessionWallet(req);
      if (req.method === 'GET') {
        if (p === 'week') reply(await week(url.searchParams.get('wallet')));
        else if (p === 'ref') reply(await refStats(String(url.searchParams.get('wallet') || '').toLowerCase()));
        else if (p === 'apes') reply(await allApes());
        else if (p === 'ape') { if (!viewer) send(res, 401, { error: 'Sign in first' }); else reply(await getApe(viewer)); }
        else if (p === 'alerts') { if (!viewer) send(res, 401, { error: 'Sign in first' }); else reply(await listAlerts(viewer)); }
        else send(res, 404, { error: 'Not found' });
        return true;
      }
      if (req.method !== 'POST') { send(res, 404, { error: 'Not found' }); return true; }
      const b = await readJson(req);
      if (p === 'ref-claim') reply(await claimRef(b));
      else if (!viewer) send(res, 401, { error: 'Sign in first' });
      else if (p === 'alert') reply(await addAlert(viewer, b));
      else if (p === 'ape') reply(await saveApe(viewer, b));
      else if (p === 'alert-delete') reply(await deleteAlert(viewer, b.id));
      else send(res, 404, { error: 'Not found' });
    } catch (e) {
      if (e.busy) send(res, 503, { error: 'Busy, try again in a minute' });
      else { log('growth error', e.message); send(res, 500, { error: 'Something went wrong' }); }
    }
    return true;
  }

  return { init, start, stop, route, checkAlerts, claimRef, refStats, week, addAlert, listAlerts, deleteAlert, saveApe, getApe, allApes, setStore, bustApes: () => { apesCache.at = 0; } };
}

module.exports = { RARE_APES, createGrowth, scoreWeek, refEarnings, weekStart, refMessage, RULES, REF_SHARE, APE_STYLES, APE_COLORS, APE_EMOJI };
