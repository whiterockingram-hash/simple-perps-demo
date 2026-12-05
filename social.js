// Simple Perps: leaderboard, one-tap copy data, and auto-follow (copy trading).
//
// How auto-follow works
// - A follower picks a trader and sets limits. Their browser creates a trading key, the follower approves
//   it once in MetaMask (Hyperliquid "agent" key named "copy"), and the key is sent here and stored encrypted.
//   Hyperliquid agent keys can place trades but can never withdraw or transfer funds.
// - Every few seconds the server compares each followed trader's positions with what it has copied and
//   opens, trims or closes the follower's matching trades, always within the follower's limits and the
//   site-wide trade cap.
// - Only trades the leader opens AFTER the follow starts are copied. Existing positions are left alone.
// - Follows last 30 days, then must be renewed in the app (which re-checks location). Paused or expired
//   follows still close and trim copied trades so nobody is left holding a trade the leader exited.
//
// Settings (Render → Environment): DATABASE_URL, COPY_KEY_SECRET (64 hex chars).

const crypto = require('crypto');
const { hlPost, budget } = require('./budget');
const { createCommunity, sessionMessage } = require('./community');
const { createGrowth } = require('./growth');
const { createBot } = require('./bot');
const { createStore } = require('./store');

const COPY_LEVERAGE_MAX = 10;          // never copy at more than 10x, whatever the leader uses
const MIN_ORDER_USD = 10;              // Hyperliquid's minimum order value
const FOLLOW_DAYS = 30;                // monthly renewal (re-checks location)
const TICK_MS = 6000;
const MAX_ERRORS = 5;                  // pause a follow after this many failures in a row
const SIG_MAX_AGE_MS = 10 * 60 * 1000; // signed requests must be fresh

// ---- Pure helpers (unit-tested) ---------------------------------------------------------------
const sideOf = szi => (szi > 0 ? 'long' : 'short');
const roundDown = (x, dec) => { const f = 10 ** dec; return Math.floor(x * f + 1e-9) / f; };

// Hyperliquid prices: at most 5 significant figures and (6 - size decimals) decimal places
function fmtPx(x, szDecimals) {
  const maxDec = Math.max(0, 6 - (szDecimals || 0));
  return String(Number(Number(Number(x).toPrecision(5)).toFixed(maxDec)));
}

// Decide what to do for one follow. No network calls: everything is passed in.
//   follow:   { per_trade_usd, max_total_usd, stop_pct, ignore, status }
//   copies:   open copy records [{ id, coin, side, leader_sz, follower_sz }]
//   leader:   Map coin -> { szi, lev }
//   follower: Map coin -> szi
//   mids:     { coin: price }, meta: { coin: { szDecimals, maxLeverage } }, cap: site-wide max order USD
// Returns { actions, ignore } where actions are open / reduce / close / forget / skip.
function planFollow({ follow, copies, leader, follower, mids, meta, cap, copyable = null }) {
  const ignore = { ...(follow.ignore || {}) };
  const actions = [];
  const canOpen = follow.status === 'active';

  // Ignored positions: once the leader closes or flips them, they're fair game again
  for (const [coin, s] of Object.entries(ignore)) {
    const L = leader.get(coin);
    if (!L || sideOf(L.szi) !== s) delete ignore[coin];
  }

  const covered = new Set();
  let usedUsd = 0;
  for (const c of copies) {
    covered.add(c.coin);
    const L = leader.get(c.coin);
    const F = follower.get(c.coin) || 0;
    const fAbs = F && sideOf(F) === c.side ? Math.abs(F) : 0;
    const szd = meta[c.coin]?.szDecimals ?? 4;
    const isBuy = c.side === 'short'; // closing a short buys

    if (!fAbs) { // follower's trade is already gone: stop-loss hit or closed by hand
      actions.push({ kind: 'forget', copyId: c.id, coin: c.coin });
      if (L && sideOf(L.szi) === c.side) ignore[c.coin] = c.side; // don't jump back in
      continue;
    }
    const held = Math.min(c.follower_sz, fAbs);
    if (!L || sideOf(L.szi) !== c.side) { // leader closed or flipped
      actions.push({ kind: 'close', copyId: c.id, coin: c.coin, isBuy, sz: held });
      continue;
    }
    const ratio = Math.abs(L.szi) / c.leader_sz;
    if (ratio < 0.9) { // leader trimmed by 10% or more: trim the same share
      const keep = roundDown(c.follower_sz * ratio, szd);
      const sz = roundDown(held - keep, szd);
      if (keep * (mids[c.coin] || 0) < MIN_ORDER_USD) {
        actions.push({ kind: 'close', copyId: c.id, coin: c.coin, isBuy, sz: held });
        continue;
      }
      if (sz > 0) actions.push({ kind: 'reduce', copyId: c.id, coin: c.coin, isBuy, sz, leaderSz: Math.abs(L.szi), followerSz: keep });
      usedUsd += keep * (mids[c.coin] || 0);
      continue;
    }
    usedUsd += held * (mids[c.coin] || 0);
  }

  if (canOpen) {
    for (const [coin, L] of leader) {
      if (covered.has(coin) || ignore[coin]) continue;
      const m = meta[coin], mid = mids[coin];
      if (!m || !mid) continue;
      const s = sideOf(L.szi);
      if (copyable && !copyable.has(coin)) { ignore[coin] = s; actions.push({ kind: 'skip', coin, reason: 'Low-volume market, not copied automatically' }); continue; }
      if (follower.get(coin)) { ignore[coin] = s; actions.push({ kind: 'skip', coin, reason: 'You already have your own trade on this market' }); continue; }
      const usd = Math.min(follow.per_trade_usd, cap || Infinity);
      if (usedUsd + usd > follow.max_total_usd + 0.01) { ignore[coin] = s; actions.push({ kind: 'skip', coin, reason: 'Your total limit is used up' }); continue; }
      const sz = roundDown(usd / mid, m.szDecimals);
      if (sz * mid < MIN_ORDER_USD) { ignore[coin] = s; actions.push({ kind: 'skip', coin, reason: 'Trade size is below the $10 minimum' }); continue; }
      const lev = Math.max(1, Math.min(Math.round(L.lev || 1), COPY_LEVERAGE_MAX, m.maxLeverage || COPY_LEVERAGE_MAX));
      const pct = Number(follow.stop_pct) || 0;
      const stopPx = pct ? mid * (s === 'long' ? 1 - pct / 100 : 1 + pct / 100) : 0;
      actions.push({ kind: 'open', coin, side: s, isBuy: s === 'long', sz, lev, leaderSz: Math.abs(L.szi), stopPx });
      usedUsd += sz * mid;
    }
  }
  return { actions, ignore };
}

// ---- Encryption for stored copy keys (AES-256-GCM) -------------------------------------------
function makeVault(secretHex) {
  if (!/^[0-9a-f]{64}$/i.test(secretHex || '')) return null;
  const key = Buffer.from(secretHex, 'hex');
  return {
    seal(text) {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', key, iv);
      const enc = Buffer.concat([c.update(text, 'utf8'), c.final()]);
      return [iv, c.getAuthTag(), enc].map(b => b.toString('base64')).join('.');
    },
    open(sealed) {
      const [iv, tag, enc] = sealed.split('.').map(s => Buffer.from(s, 'base64'));
      const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
      d.setAuthTag(tag);
      return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
    },
  };
}

// ---- Signed messages (prove a wallet asked for something) --------------------------------------
const messages = {
  join: (wallet, nickname, ts) => `Simple Perps leaderboard\nShow my open trades as: ${nickname}\nWallet: ${wallet}\nTime: ${ts}`,
  leave: (wallet, ts) => `Simple Perps leaderboard\nRemove my trades\nWallet: ${wallet}\nTime: ${ts}`,
  stop: (wallet, id, closeTrades, ts) => `Simple Perps\nStop following #${id}${closeTrades ? ' and close copied trades' : ''}\nWallet: ${wallet}\nTime: ${ts}`,
  renew: (wallet, id, ts) => `Simple Perps\nRenew following #${id} for ${FOLLOW_DAYS} days\nWallet: ${wallet}\nTime: ${ts}`,
};

const isAddr = a => /^0x[0-9a-fA-F]{40}$/.test(a || '');
const NICK_RE = /^[A-Za-z0-9 _.-]{2,20}$/;

// ---- The service ---------------------------------------------------------------------------------
function createSocial(opts) {
  const { network, hlApi, cap, markets, copyable, builder, builderFee, checkLocation, isBlockedPlace, log = console.log } = opts;
  const dbUrl = opts.databaseUrl || process.env.DATABASE_URL || '';
  const vault = makeVault(opts.secret ?? process.env.COPY_KEY_SECRET);
  const hl = opts.hl || makeHl({ network, hlApi, markets });
  const enabled = !!dbUrl;
  const copyEnabled = enabled && !!vault;

  let pool = null;
  if (enabled) {
    const { Pool } = require('pg');
    const ssl = /\.render\.com/.test(dbUrl) ? { rejectUnauthorized: false } : false;
    pool = new Pool({ connectionString: dbUrl, ssl, max: 5 });
    pool.on('error', e => log('db error', e.message));
  }
  const q = (text, params) => pool.query(text, params).then(r => r.rows);
  // Phone alerts need VAPID keys (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY); otherwise alerts stay off
  let push = opts.push ?? null;
  const vapidPublic = process.env.VAPID_PUBLIC_KEY || '';
  if (!push && vapidPublic && process.env.VAPID_PRIVATE_KEY) {
    push = require('web-push');
    push.setVapidDetails('https://simpleperps.com', vapidPublic, process.env.VAPID_PRIVATE_KEY);
  }
  const builderNow = () => (typeof builder === 'function' ? builder() : builder);
  const admins = (opts.admins ?? (process.env.ADMIN_WALLETS || builderNow() || '').split(',')).map(x => x.trim()).filter(Boolean);
  const community = enabled ? createCommunity({ q, hl, log, push, admins }) : null;
  const growth = enabled ? createGrowth({ q, hl, community, log, admins }) : null;
  const store = enabled ? createStore({ q, hl, community, admins, log, refStats: w => growth.refStats(w), onGear: () => growth.bustApes() }) : null;
  if (growth) growth.setStore(store);
  const bot = enabled && process.env.PAPER_BOT !== '0' ? createBot({ q, hl, log }) : null;
  if (growth) growth.setBot(bot);

  async function init() {
    if (!enabled) return;
    await q(`
      CREATE TABLE IF NOT EXISTS leaders (
        id SERIAL PRIMARY KEY, wallet TEXT UNIQUE NOT NULL, nickname TEXT NOT NULL,
        active BOOLEAN NOT NULL DEFAULT TRUE, joined_at TIMESTAMPTZ NOT NULL DEFAULT now());
      CREATE TABLE IF NOT EXISTS copy_keys (
        follower TEXT PRIMARY KEY, agent_address TEXT NOT NULL, key_enc TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
      CREATE TABLE IF NOT EXISTS follows (
        id SERIAL PRIMARY KEY, follower TEXT NOT NULL, leader_id INT NOT NULL REFERENCES leaders(id),
        per_trade_usd DOUBLE PRECISION NOT NULL, max_total_usd DOUBLE PRECISION NOT NULL,
        stop_pct DOUBLE PRECISION, builder_ok BOOLEAN NOT NULL DEFAULT FALSE,
        residence TEXT NOT NULL, country TEXT, status TEXT NOT NULL DEFAULT 'active', status_reason TEXT,
        ignore JSONB NOT NULL DEFAULT '{}', errors INT NOT NULL DEFAULT 0, last_error TEXT,
        expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
      CREATE INDEX IF NOT EXISTS follows_follower ON follows(follower);
      CREATE TABLE IF NOT EXISTS copies (
        id SERIAL PRIMARY KEY, follow_id INT NOT NULL REFERENCES follows(id), coin TEXT NOT NULL,
        side TEXT NOT NULL, leader_sz DOUBLE PRECISION NOT NULL, follower_sz DOUBLE PRECISION NOT NULL,
        entry_px DOUBLE PRECISION, status TEXT NOT NULL DEFAULT 'open',
        opened_at TIMESTAMPTZ NOT NULL DEFAULT now(), closed_at TIMESTAMPTZ);
      CREATE INDEX IF NOT EXISTS copies_open ON copies(follow_id) WHERE status = 'open';
      CREATE TABLE IF NOT EXISTS trails (
        wallet TEXT NOT NULL, coin TEXT NOT NULL, side TEXT NOT NULL, dist_pct DOUBLE PRECISION NOT NULL,
        best_px DOUBLE PRECISION NOT NULL, stop_px DOUBLE PRECISION, active BOOLEAN NOT NULL DEFAULT TRUE,
        status_reason TEXT, last_error TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (wallet, coin));
    `);
    await community.init();
    await growth.init();
    await store.init();
  }

  // ---- signature check (EIP-191 personal_sign) ----
  async function verifySigned(wallet, message, signature, ts) {
    if (!isAddr(wallet) || !signature) return 'Missing signature';
    if (!(Math.abs(Date.now() - Number(ts)) < SIG_MAX_AGE_MS)) return 'Request expired, please try again';
    const { verifyMessage } = await import('viem');
    const ok = await verifyMessage({ address: wallet, message, signature }).catch(() => false);
    return ok ? '' : 'Signature does not match this wallet';
  }

  // A request is authorised by a fresh wallet signature, or by a signed-in session for that wallet
  async function authorise(req, wallet, message, b) {
    const sw = await community.sessionWallet(req);
    if (sw && sw === wallet) return '';
    return verifySigned(wallet, message, b.sig, b.ts);
  }

  async function locationOk(req, residence) {
    const loc = await checkLocation(req);
    if (!loc.allowed) return { error: loc.reason, loc };
    const [dc, dr] = String(residence || '').split('-');
    if (!residence) return { error: 'Confirm where you live first', loc };
    if (isBlockedPlace(dc, dr)) return { error: 'Not available where you live', loc };
    return { error: '', loc };
  }

  // ---- 30-day trader stats (for trader cards) ----
  const FOLLOW_CAP = Number(opts.followCap ?? process.env.FOLLOW_CAP ?? 100);
  const stats30 = new Map(); // leader id -> { at, roi, pnl, winRate, trades, spark }
  async function traderStats(wallet) {
    const now = Date.now(), start = Math.floor(now - 30 * 86400e3);
    const [fills, st, spot] = await Promise.all([
      hl.info({ type: 'userFillsByTime', user: wallet, startTime: start, aggregateByTime: true }, 'background'),
      hl.info({ type: 'clearinghouseState', user: wallet }, 'background'),
      hl.info({ type: 'spotClearinghouseState', user: wallet }, 'background').catch(() => null)]);
    const day = 86400e3, days = new Array(30).fill(0);
    let pnl = 0, wins = 0, closes = 0;
    for (const f of fills || []) {
      const net = Number(f.closedPnl || 0) - Number(f.fee || 0);
      pnl += net;
      const i = Math.min(29, Math.max(0, Math.floor((Number(f.time) - start) / day)));
      days[i] += net;
      if (Number(f.closedPnl || 0) !== 0) { closes++; if (net > 0) wins++; }
    }
    let run = 0; const spark = days.map(d => Math.round((run += d) * 100) / 100);
    const usdc = Number((spot?.balances || []).find(b => b.coin === 'USDC')?.total || 0);
    const value = Number(st?.marginSummary?.accountValue || 0) + usdc;
    const base = value - pnl;
    return { at: now, pnl: Math.round(pnl * 100) / 100, roi: base >= 20 ? Math.round(pnl / base * 1000) / 10 : null,
      winRate: closes ? Math.round(wins / closes * 100) : null, trades: closes, spark };
  }
  let statsIdx = 0;
  async function refreshStats() { // one trader per tick, oldest first, so we stay well inside Hyperliquid's limits
    const leaders = await q(`SELECT id, wallet FROM leaders WHERE active ORDER BY id`);
    if (!leaders.length) return;
    const due = leaders.filter(L => !stats30.has(L.id) || Date.now() - stats30.get(L.id).at > 15 * 60e3);
    const L = due[0] || leaders[statsIdx++ % leaders.length];
    if (stats30.has(L.id) && Date.now() - stats30.get(L.id).at < 15 * 60e3) return;
    try { stats30.set(L.id, await traderStats(L.wallet)); } catch (e) { if (!e.busy) log('stats failed', L.id, e.message); }
  }

  // ---- leaderboard ----
  let boardCache = { at: 0, data: null };
  const lastGood = new Map(); // leader id -> { trades, trader } from the last successful read
  async function leaderboard() {
    if (boardCache.data && Date.now() - boardCache.at < 25000) return boardCache.data;
    const leaders = await q(`SELECT l.id, l.wallet, l.nickname,
        (SELECT count(*) FROM follows f WHERE f.leader_id = l.id AND f.status = 'active')::int AS followers
      FROM leaders l WHERE l.active ORDER BY l.id`);
    const mids = await hl.mids('background');
    const meta = hl.meta();
    const trades = [], traders = [], snapshot = [];
    for (const L of leaders) {
      try {
        // positions first (cheap), then stop/take-profit orders only where they have positions (expensive)
        const st = await hl.state(L.wallet, 'background');
        const trig = st.positions.length ? await hl.triggers(L.wallet, 'background', [...new Set(st.positions.map(p => dexOfCoin(p.coin)))]) : [];
        let pnl = 0, margin = 0;
        const snap = { leaderId: L.id, nickname: L.nickname, positions: [] };
        for (const p of st.positions) {
          const t = trig.filter(o => o.coin === p.coin);
          const tp = t.find(o => o.kind === 'tp'), sl = t.find(o => o.kind === 'sl');
          pnl += p.unrealizedPnl; margin += p.marginUsed;
          const row = { leaderId: L.id, nickname: L.nickname, followers: L.followers, coin: p.coin, side: sideOf(p.szi),
            lev: p.lev, sizeUsd: Math.abs(p.szi) * (mids[p.coin] || p.entryPx), entryPx: p.entryPx, markPx: mids[p.coin] || null,
            pnl: p.unrealizedPnl, roe: p.roe * 100, tp: tp ? tp.px : null, sl: sl ? sl.px : null };
          trades.push(row);
          snap.positions.push({ coin: row.coin, side: row.side, lev: row.lev, maxLev: meta[row.coin]?.maxLeverage || 20,
            entryPx: row.entryPx, markPx: row.markPx, roe: row.roe, pnl: row.pnl, sizeUsd: row.sizeUsd });
        }
        snapshot.push(snap);
        const trader = { id: L.id, nickname: L.nickname, followers: L.followers, openTrades: st.positions.length,
          pnl, roe: margin ? pnl / margin * 100 : 0, stats: stats30.get(L.id) || null };
        traders.push(trader);
        lastGood.set(L.id, { trades: trades.filter(t => t.leaderId === L.id), trader });
      } catch (e) {
        // couldn't read this trader right now (often: Hyperliquid allowance kept for trades). Show the last known
        // view and leave their trade history alone until the next good read.
        const g = lastGood.get(L.id);
        if (g) { trades.push(...g.trades); traders.push({ ...g.trader, stats: stats30.get(L.id) || g.trader.stats }); }
        if (!e.busy) log('leaderboard read failed', L.id, e.message);
      }
    }
    // Trade history (for flairs, profiles, hall of fame and alerts)
    const tracked = await community.track(snapshot).catch(e => { log('track failed', e.message); return new Map(); });
    for (const t of trades) {
      const r = tracked.get(`${t.leaderId}|${t.coin}`);
      if (r) { t.tradeId = r.id; t.openedAt = r.opened_at; t.row = { ...r, maxLev: meta[t.coin]?.maxLeverage || 20 }; }
    }
    trades.sort((a, b) => b.roe - a.roe);
    traders.sort((a, b) => b.roe - a.roe);
    boardCache = { at: Date.now(), data: { trades: trades.slice(0, 50), traders, copyEnabled, followCap: FOLLOW_CAP } };
    return boardCache.data;
  }

  async function joinBoard(req, b) {
    const wallet = String(b.wallet || '').toLowerCase(), nickname = String(b.nickname || '').trim();
    if (!NICK_RE.test(nickname)) return [400, 'Nickname: 2–20 letters, numbers, spaces, _ . -'];
    const err = await authorise(req, wallet, messages.join(wallet, nickname, b.ts), b);
    if (err) return [403, err];
    const { error } = await locationOk(req, b.residence);
    if (error) return [403, error];
    const taken = await q(`SELECT 1 FROM leaders WHERE lower(nickname) = lower($1) AND wallet <> $2`, [nickname, wallet]);
    if (taken.length) return [409, 'That nickname is taken'];
    await q(`INSERT INTO leaders (wallet, nickname) VALUES ($1, $2)
             ON CONFLICT (wallet) DO UPDATE SET nickname = EXCLUDED.nickname, active = TRUE`, [wallet, nickname]);
    boardCache.at = 0;
    return [200, 'ok'];
  }

  async function leaveBoard(req, b) {
    const wallet = String(b.wallet || '').toLowerCase();
    const err = await authorise(req, wallet, messages.leave(wallet, b.ts), b);
    if (err) return [403, err];
    const [L] = await q(`UPDATE leaders SET active = FALSE WHERE wallet = $1 RETURNING id`, [wallet]);
    if (L) await community.closeAllFor(L.id);
    if (L) await q(`UPDATE follows SET status = 'paused', status_reason = 'Trader left the leaderboard', updated_at = now()
                    WHERE leader_id = $1 AND status = 'active'`, [L.id]);
    boardCache.at = 0;
    return [200, 'ok'];
  }

  // A nickname lets someone comment without sharing their trades on the board
  async function setNickname(wallet, nickname) {
    nickname = String(nickname || '').trim();
    if (!NICK_RE.test(nickname)) return [400, 'Nickname: 2–20 letters, numbers, spaces, _ . -'];
    const taken = await q(`SELECT 1 FROM leaders WHERE lower(nickname) = lower($1) AND wallet <> $2`, [nickname, wallet]);
    if (taken.length) return [409, 'That nickname is taken'];
    await q(`INSERT INTO leaders (wallet, nickname, active) VALUES ($1, $2, FALSE)
             ON CONFLICT (wallet) DO UPDATE SET nickname = EXCLUDED.nickname`, [wallet, nickname]);
    boardCache.at = 0;
    return [200, { nickname }];
  }

  // ---- follows ----
  async function startFollow(req, b) {
    if (!copyEnabled) return [503, 'Auto-follow is not switched on yet'];
    const follower = String(b.follower || '').toLowerCase();
    const leaderId = Number(b.leaderId), per = Number(b.perTradeUsd), total = Number(b.maxTotalUsd);
    const stop = b.stopPct === null || b.stopPct === '' || b.stopPct === undefined ? null : Number(b.stopPct);
    if (!isAddr(follower)) return [400, 'Connect your wallet first'];
    if (!(per >= MIN_ORDER_USD)) return [400, `Amount per trade must be at least $${MIN_ORDER_USD}`];
    if (cap && per > cap) return [400, `Amount per trade can be at most $${cap} for now`];
    if (!(total >= per) || total > 100000) return [400, 'Total limit must be at least the amount per trade'];
    if (stop !== null && !(stop >= 1 && stop <= 50)) return [400, 'Stop-loss must be between 1% and 50%'];
    if (!/^0x[0-9a-fA-F]{64}$/.test(b.agentKey || '')) return [400, 'Missing trading key'];

    const [leader] = await q(`SELECT id, wallet, nickname FROM leaders WHERE id = $1 AND active`, [leaderId]);
    if (!leader) return [404, 'That trader is no longer on the leaderboard'];
    if (leader.wallet === follower) return [400, "You can't follow yourself"];
    const [{ n }] = await q(`SELECT count(*)::int AS n FROM follows WHERE leader_id = $1 AND status = 'active' AND follower <> $2`, [leader.id, follower]);
    if (FOLLOW_CAP && n >= FOLLOW_CAP) return [409, `All ${FOLLOW_CAP} copy spots for this trader are taken`];

    const { error, loc } = await locationOk(req, b.residence);
    if (error) return [403, error];

    // The key must be one this wallet approved on Hyperliquid. That proves the follower owns the wallet.
    const { privateKeyToAccount } = await import('viem/accounts');
    const agentAddress = privateKeyToAccount(b.agentKey).address.toLowerCase();
    let approved = false;
    for (let i = 0; i < 5 && !approved; i++) {
      const agents = await hl.agents(follower).catch(() => []);
      approved = agents.some(a => String(a.address).toLowerCase() === agentAddress);
      if (!approved) await new Promise(r => setTimeout(r, 1500));
    }
    if (!approved) return [403, 'Hyperliquid has not confirmed the trading key yet. Try again in a moment.'];

    const builderOk = await hl.builderOk(follower, builderNow(), builderFee).catch(() => false);

    await q(`INSERT INTO copy_keys (follower, agent_address, key_enc) VALUES ($1, $2, $3)
             ON CONFLICT (follower) DO UPDATE SET agent_address = EXCLUDED.agent_address, key_enc = EXCLUDED.key_enc, updated_at = now()`,
      [follower, agentAddress, vault.seal(b.agentKey)]);
    clients.delete(follower);
    const expires = new Date(Date.now() + FOLLOW_DAYS * 86400e3);
    const [existing] = await q(`SELECT id, ignore FROM follows WHERE follower = $1 AND leader_id = $2 AND status <> 'stopped'`, [follower, leader.id]);
    const ignore = await freshIgnore(existing?.id, leader.wallet, existing?.ignore);
    if (existing) {
      await q(`UPDATE follows SET per_trade_usd = $2, max_total_usd = $3, stop_pct = $4, builder_ok = $5, residence = $6,
               country = $7, status = 'active', status_reason = NULL, errors = 0, last_error = NULL, expires_at = $8,
               ignore = $9, updated_at = now() WHERE id = $1`,
        [existing.id, per, total, stop, builderOk, b.residence, loc.country, expires, JSON.stringify(ignore)]);
    } else {
      await q(`INSERT INTO follows (follower, leader_id, per_trade_usd, max_total_usd, stop_pct, builder_ok, residence, country, ignore, expires_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [follower, leader.id, per, total, stop, builderOk, b.residence, loc.country, JSON.stringify(ignore), expires]);
    }
    log(`follow started: ${follower.slice(0, 8)} → leader #${leader.id}`);
    return [200, { token: await community.createSession(follower) }];
  }

  // Only trades the leader opens from now on get copied
  async function freshIgnore(followId, leaderWallet, current = {}) {
    const lstate = await hl.state(leaderWallet);
    const open = followId ? await q(`SELECT coin FROM copies WHERE follow_id = $1 AND status = 'open'`, [followId]) : [];
    const covered = new Set(open.map(c => c.coin));
    const ignore = { ...current };
    for (const p of lstate.positions) if (!covered.has(p.coin)) ignore[p.coin] = sideOf(p.szi);
    return ignore;
  }

  async function ownFollow(wallet, id) {
    const [f] = await q(`SELECT * FROM follows WHERE id = $1 AND follower = $2`, [Number(id), wallet]);
    return f;
  }

  async function stopFollow(req, b) {
    const wallet = String(b.wallet || '').toLowerCase(), closeTrades = !!b.closeTrades;
    const err = await authorise(req, wallet, messages.stop(wallet, b.followId, closeTrades, b.ts), b);
    if (err) return [403, err];
    const f = await ownFollow(wallet, b.followId);
    if (!f) return [404, 'Follow not found'];
    if (closeTrades) {
      const copies = await q(`SELECT * FROM copies WHERE follow_id = $1 AND status = 'open'`, [f.id]);
      const fstate = await hl.state(wallet);
      const fmap = new Map(fstate.positions.map(p => [p.coin, p.szi]));
      for (const c of copies) {
        const F = fmap.get(c.coin) || 0;
        const held = F && sideOf(F) === c.side ? Math.min(c.follower_sz, Math.abs(F)) : 0;
        if (held) await execute(f, { kind: 'close', copyId: c.id, coin: c.coin, isBuy: c.side === 'short', sz: held }).catch(e => log('stop close failed', e.message));
        else await q(`UPDATE copies SET status = 'closed', closed_at = now() WHERE id = $1`, [c.id]);
      }
    }
    await q(`UPDATE follows SET status = 'stopped', status_reason = 'Stopped by you', updated_at = now() WHERE id = $1`, [f.id]);
    return [200, 'ok'];
  }

  async function renewFollow(req, b) {
    const wallet = String(b.wallet || '').toLowerCase();
    const err = await authorise(req, wallet, messages.renew(wallet, b.followId, b.ts), b);
    if (err) return [403, err];
    const f = await ownFollow(wallet, b.followId);
    if (!f || f.status === 'stopped') return [404, 'Follow not found'];
    const { error } = await locationOk(req, b.residence || f.residence);
    if (error) return [403, error];
    const [L] = await q(`SELECT active, wallet FROM leaders WHERE id = $1`, [f.leader_id]);
    if (!L?.active) return [409, 'That trader left the leaderboard'];
    const ignore = await freshIgnore(f.id, L.wallet, f.ignore); // skip anything opened while paused
    await q(`UPDATE follows SET status = 'active', status_reason = NULL, errors = 0, expires_at = $2, ignore = $3, updated_at = now() WHERE id = $1`,
      [f.id, new Date(Date.now() + FOLLOW_DAYS * 86400e3), JSON.stringify(ignore)]);
    return [200, 'ok'];
  }

  async function me(wallet, viewer) {
    wallet = String(wallet || '').toLowerCase();
    if (!isAddr(wallet)) return { leader: null, follows: [] };
    const [leader] = await q(`SELECT id, nickname, active FROM leaders WHERE wallet = $1`, [wallet]);
    if (viewer !== wallet) { // not signed in as this wallet: only what the leaderboard already shows, plus a count
      const [{ n }] = await q(`SELECT count(*)::int AS n FROM follows WHERE follower = $1 AND status <> 'stopped'`, [wallet]);
      return { leader: leader?.active ? { id: leader.id, nickname: leader.nickname } : null, follows: [], followCount: n,
        signedIn: false, copyEnabled, alerts: !!push };
    }
    const follows = await q(`SELECT f.id, f.leader_id, l.nickname, f.per_trade_usd, f.max_total_usd, f.stop_pct, f.status,
        f.status_reason, f.last_error, f.expires_at,
        (SELECT json_agg(json_build_object('coin', c.coin, 'side', c.side, 'size', c.follower_sz, 'entryPx', c.entry_px))
           FROM copies c WHERE c.follow_id = f.id AND c.status = 'open') AS copies
      FROM follows f JOIN leaders l ON l.id = f.leader_id WHERE f.follower = $1 AND f.status <> 'stopped' ORDER BY f.id`, [wallet]);
    return { leader: leader?.active ? { id: leader.id, nickname: leader.nickname } : null,
      nickname: leader?.nickname || null, follows, signedIn: true, copyEnabled, alerts: !!push };
  }

  // ---- the copy engine ----
  const clients = new Map(); // follower -> ExchangeClient
  async function clientFor(follower) {
    if (clients.has(follower)) return clients.get(follower);
    const [k] = await q(`SELECT key_enc FROM copy_keys WHERE follower = $1`, [follower]);
    if (!k) throw new Error('No trading key on file');
    const c = await hl.client(vault.open(k.key_enc));
    clients.set(follower, c);
    return c;
  }

  async function execute(follow, a) {
    const mids = await hl.mids();
    const m = hl.meta()[a.coin];
    if (!m) throw new Error('Unknown market ' + a.coin);
    const client = await clientFor(follow.follower);
    if (!budget.take(1, 'trade')) throw Object.assign(new Error('Hyperliquid is busy'), { busy: true });
    const mid = mids[a.coin];
    if (a.kind === 'open') {
      if (cap && a.sz * mid > cap * 1.02) throw new Error('Above the trade cap');
      try { await client.updateLeverage({ asset: m.asset, isCross: true, leverage: a.lev }); }
      catch { await client.updateLeverage({ asset: m.asset, isCross: false, leverage: a.lev }); } // isolated-only markets
      const orders = [{ a: m.asset, b: a.isBuy, p: fmtPx(mid * (a.isBuy ? 1.01 : 0.99), m.szDecimals), s: String(a.sz), r: false, t: { limit: { tif: 'Ioc' } } }];
      if (a.stopPx) orders.push({ a: m.asset, b: !a.isBuy, p: fmtPx(a.stopPx * (a.isBuy ? 0.9 : 1.1), m.szDecimals), s: String(a.sz), r: true,
        t: { trigger: { isMarket: true, triggerPx: fmtPx(a.stopPx, m.szDecimals), tpsl: 'sl' } } });
      const req = { orders, grouping: orders.length > 1 ? 'normalTpsl' : 'na' };
      if (follow.builder_ok) req.builder = { b: builderNow(), f: builderFee };
      const r = await client.order(req).catch(e => { // the fee wallet changed since they approved: trade without the fee rather than fail
        if (!req.builder || !/builder/i.test(e.message)) throw e; delete req.builder; return client.order(req); });
      const filled = r?.response?.data?.statuses?.[0]?.filled;
      if (!filled) throw new Error('Order did not fill');
      await q(`INSERT INTO copies (follow_id, coin, side, leader_sz, follower_sz, entry_px) VALUES ($1,$2,$3,$4,$5,$6)`,
        [follow.id, a.coin, a.side, a.leaderSz, Number(filled.totalSz), Number(filled.avgPx)]);
      log(`copy opened #${follow.id} ${a.side} ${filled.totalSz} ${a.coin}`);
    } else if (a.kind === 'close' || a.kind === 'reduce') {
      const req = { orders: [{ a: m.asset, b: a.isBuy, p: fmtPx(mid * (a.isBuy ? 1.01 : 0.99), m.szDecimals), s: String(a.sz), r: true, t: { limit: { tif: 'Ioc' } } }], grouping: 'na' };
      if (follow.builder_ok) req.builder = { b: builderNow(), f: builderFee };
      await client.order(req).catch(e => { if (!req.builder || !/builder/i.test(e.message)) throw e; delete req.builder; return client.order(req); });
      if (a.kind === 'close') {
        await q(`UPDATE copies SET status = 'closed', closed_at = now() WHERE id = $1`, [a.copyId]);
        const trig = (await hl.triggers(follow.follower, 'copy', [dexOfCoin(a.coin)])).filter(o => o.coin === a.coin);
        if (trig.length) await client.cancel({ cancels: trig.map(o => ({ a: m.asset, o: o.oid })) }).catch(() => {});
        log(`copy closed #${follow.id} ${a.coin}`);
      } else {
        await q(`UPDATE copies SET leader_sz = $2, follower_sz = $3 WHERE id = $1`, [a.copyId, a.leaderSz, a.followerSz]);
        log(`copy trimmed #${follow.id} ${a.coin}`);
      }
    } else if (a.kind === 'forget') {
      await q(`UPDATE copies SET status = 'closed', closed_at = now() WHERE id = $1`, [a.copyId]);
    }
  }

  let ticking = false, timer = null, trailTimer = null, boardTimer = null, statsTimer = null;
  async function tick() {
    if (ticking || !copyEnabled) return;
    ticking = true;
    try {
      await q(`UPDATE follows SET status = 'paused', status_reason = 'Renew to keep copying (monthly check)', updated_at = now()
               WHERE status = 'active' AND expires_at < now()`);
      const follows = await q(`SELECT f.*, l.wallet AS leader_wallet FROM follows f JOIN leaders l ON l.id = f.leader_id
                               WHERE f.status IN ('active', 'paused')`);
      if (!follows.length) return;
      const copiesAll = await q(`SELECT * FROM copies WHERE status = 'open' AND follow_id = ANY($1)`, [follows.map(f => f.id)]);
      const mids = await hl.mids('copy');
      const meta = hl.meta();
      const canCopy = copyable ? copyable() : null;
      const leaderStates = new Map();
      for (const f of follows) {
        const copies = copiesAll.filter(c => c.follow_id === f.id);
        if (f.status === 'paused' && !copies.length) continue; // nothing to look after
        try {
          if (!leaderStates.has(f.leader_wallet)) leaderStates.set(f.leader_wallet, await hl.state(f.leader_wallet, 'copy'));
          const ls = leaderStates.get(f.leader_wallet);
          // the follower only needs reading where the leader trades or where we hold copies
          const fs = await hl.state(f.follower, 'copy', [...new Set([...ls.positions.map(p => p.coin), ...copies.map(c => c.coin)].map(dexOfCoin))]);
          const leader = new Map(ls.positions.map(p => [p.coin, { szi: p.szi, lev: p.lev }]));
          const follower = new Map(fs.positions.map(p => [p.coin, p.szi]));
          const { actions, ignore } = planFollow({ follow: f, copies, leader, follower, mids, meta, cap, copyable: canCopy });
          let lastError = null;
          for (const a of actions) {
            if (a.kind === 'skip') { lastError = `Skipped ${a.coin}: ${a.reason}`; continue; }
            try { await execute(f, a); }
            catch (e) {
              lastError = `${a.kind} ${a.coin}: ${e.message}`.slice(0, 300);
              if (a.kind === 'open') ignore[a.coin] = a.side; // don't retry an entry over and over
              throw Object.assign(e, { handledIgnore: ignore, lastError });
            }
          }
          await q(`UPDATE follows SET ignore = $2, errors = 0, last_error = COALESCE($3, last_error), updated_at = now() WHERE id = $1`,
            [f.id, JSON.stringify(ignore), lastError]);
        } catch (e) {
          if (e.busy) continue; // waiting for Hyperliquid allowance isn't the follow's fault: try next round
          const errors = f.errors + 1;
          log(`follow #${f.id} error: ${e.lastError || e.message}`);
          await q(`UPDATE follows SET errors = $2, last_error = $3, ignore = COALESCE($4, ignore),
                   status = CASE WHEN $2 >= $5 AND status = 'active' THEN 'paused' ELSE status END,
                   status_reason = CASE WHEN $2 >= $5 AND status = 'active' THEN 'Paused after repeated errors' ELSE status_reason END,
                   updated_at = now() WHERE id = $1`,
            [f.id, errors, (e.lastError || e.message).slice(0, 300), e.handledIgnore ? JSON.stringify(e.handledIgnore) : null, MAX_ERRORS]).catch(() => {});
        }
      }
    } catch (e) { log('copy tick failed', e.message); }
    finally { ticking = false; }
  }

  async function start() {
    if (!enabled) { log('Leaderboard and auto-follow off (no DATABASE_URL)'); return; }
    await init();
    await hl.ready();
    if (copyEnabled) { timer = setInterval(tick, TICK_MS); trailTimer = setInterval(() => trailTick().catch(e => log('trail tick failed', e.message)), TRAIL_MS); }
    growth.start();
    if (bot) bot.start().catch(e => log('paper bot failed to start', e.message));
    boardTimer = setInterval(() => leaderboard().catch(e => log('board refresh failed', e.message)), 30000);
    statsTimer = setInterval(() => refreshStats().catch(e => log('stats refresh failed', e.message)), 20000);
    setTimeout(() => refreshStats().catch(() => {}), 3000).unref();
    log(`Leaderboard on${copyEnabled ? ', auto-follow on' : ', auto-follow off (no COPY_KEY_SECRET)'}`);
  }

  // ---- trailing stops ----
  // The server follows the price and moves the user's stop-loss up behind it (down for shorts). It never moves
  // a stop backwards. It uses the same Hyperliquid trading key as auto-follow, which can trade but never withdraw.
  const TRAIL_MS = 2000, trailSeen = new Map(); // wallet|coin -> last time we touched Hyperliquid for it
  async function saveKey(wallet, agentKey) {
    const { privateKeyToAccount } = await import('viem/accounts');
    const agentAddress = privateKeyToAccount(agentKey).address.toLowerCase();
    let approved = false;
    for (let i = 0; i < 5 && !approved; i++) {
      const agents = await hl.agents(wallet).catch(() => []);
      approved = agents.some(a => String(a.address).toLowerCase() === agentAddress);
      if (!approved) await new Promise(r => setTimeout(r, 1500));
    }
    if (!approved) return 'Hyperliquid has not confirmed the trading key yet. Try again in a moment.';
    await q(`INSERT INTO copy_keys (follower, agent_address, key_enc) VALUES ($1, $2, $3)
             ON CONFLICT (follower) DO UPDATE SET agent_address = EXCLUDED.agent_address, key_enc = EXCLUDED.key_enc, updated_at = now()`,
      [wallet, agentAddress, vault.seal(agentKey)]);
    clients.delete(wallet);
    return '';
  }
  async function positionOf(wallet, coin) {
    const st = await hl.state(wallet, 'trade', [dexOfCoin(coin)]);
    return st.positions.find(p => p.coin === coin) || null;
  }
  async function startTrail(wallet, b) {
    if (!copyEnabled) return [503, 'Trailing stops are not switched on yet'];
    const coin = String(b.coin || ''), dist = Number(b.distPct);
    if (!hl.meta()[coin]) return [400, 'Unknown market'];
    if (!(dist >= 0.3 && dist <= 50)) return [400, 'Trail distance must be between 0.3% and 50%'];
    if (b.agentKey) {
      if (!/^0x[0-9a-fA-F]{64}$/.test(b.agentKey)) return [400, 'Bad trading key'];
      const err = await saveKey(wallet, b.agentKey); if (err) return [403, err];
    }
    const [k] = await q(`SELECT 1 FROM copy_keys WHERE follower = $1`, [wallet]);
    if (!k) return [409, 'needKey'];
    const pos = await positionOf(wallet, coin);
    if (!pos) return [400, 'No open trade on this market'];
    const mid = (await hl.mids('trade'))[coin] || pos.entryPx;
    const side = pos.szi > 0 ? 'long' : 'short';
    await q(`INSERT INTO trails (wallet, coin, side, dist_pct, best_px, stop_px, active) VALUES ($1,$2,$3,$4,$5,NULL,TRUE)
             ON CONFLICT (wallet, coin) DO UPDATE SET side = $3, dist_pct = $4, best_px = $5, stop_px = NULL, active = TRUE,
             status_reason = NULL, last_error = NULL, updated_at = now()`, [wallet, coin, side, dist, mid]);
    trailSeen.delete(wallet + '|' + coin);
    trailTick().catch(e => log('trail tick failed', e.message));
    return [200, { coin, side, distPct: dist }];
  }
  async function stopTrail(wallet, coin, reason = 'stopped by you') {
    await q(`UPDATE trails SET active = FALSE, status_reason = $3, updated_at = now() WHERE wallet = $1 AND coin = $2`, [wallet, coin, reason]);
    return [200, {}];
  }
  async function listTrails(wallet) {
    return q(`SELECT coin, side, dist_pct, best_px, stop_px, active, status_reason, last_error FROM trails
              WHERE wallet = $1 AND (active OR updated_at > now() - interval '1 day') ORDER BY updated_at DESC`, [wallet]);
  }
  let trailBusy = false;
  async function trailTick() {
    if (trailBusy) return; trailBusy = true;
    try {
      const rows = await q(`SELECT * FROM trails WHERE active`);
      if (!rows.length) return;
      const mids = await hl.mids('trade');
      for (const t of rows) {
        const mid = mids[t.coin]; if (!mid) continue;
        const long = t.side === 'long', d = t.dist_pct / 100;
        const best = long ? Math.max(t.best_px, mid) : Math.min(t.best_px, mid);
        const target = long ? best * (1 - d) : best * (1 + d);
        const better = t.stop_px == null || (long ? target > t.stop_px * 1.0005 : target < t.stop_px * 0.9995);
        const key = t.wallet + '|' + t.coin, seen = trailSeen.get(key) || 0;
        if (best !== t.best_px) await q(`UPDATE trails SET best_px = $3 WHERE wallet = $1 AND coin = $2`, [t.wallet, t.coin, best]);
        // touch Hyperliquid when the stop should move (at most every 10 s), or once a minute to check the trade is still open
        if (!(better && Date.now() - seen > 3000) && Date.now() - seen < 60000) continue;
        if (!budget.take(1, 'trade')) break;
        trailSeen.set(key, Date.now());
        try {
          const pos = await positionOf(t.wallet, t.coin);
          if (!pos || (pos.szi > 0) !== long) { await stopTrail(t.wallet, t.coin, 'trade closed'); continue; }
          const m = hl.meta()[t.coin];
          const old = (await hl.triggers(t.wallet, 'trade', [dexOfCoin(t.coin)])).filter(o => o.coin === t.coin && o.kind === 'sl');
          if (!better && old.length) continue; // nothing to move; but if every stop was removed, put the trailing stop back
          const oldBest = old.length ? (long ? Math.max(...old.map(o => o.px)) : Math.min(...old.map(o => o.px))) : null;
          if (oldBest != null && (long ? oldBest >= target : oldBest <= target)) { // their own stop is already tighter: leave it
            await q(`UPDATE trails SET stop_px = $3, updated_at = now() WHERE wallet = $1 AND coin = $2`, [t.wallet, t.coin, oldBest]); continue; }
          if (long ? target >= mid : target <= mid) continue;
          const client = await clientFor(t.wallet), size = Math.abs(pos.szi);
          await client.order({ orders: [{ a: m.asset, b: !long, p: fmtPx(target * (long ? 0.9 : 1.1), m.szDecimals), s: String(size), r: true,
            t: { trigger: { isMarket: true, triggerPx: fmtPx(target, m.szDecimals), tpsl: 'sl' } } }], grouping: 'positionTpsl' });
          if (old.length) await client.cancel({ cancels: old.map(o => ({ a: m.asset, o: o.oid })) }).catch(() => {}); // new stop first, so the trade is never unprotected
          await q(`UPDATE trails SET stop_px = $3, last_error = NULL, updated_at = now() WHERE wallet = $1 AND coin = $2`, [t.wallet, t.coin, Number(fmtPx(target, m.szDecimals))]);
          log(`trail moved ${t.wallet.slice(0, 6)} ${t.coin} stop to ${fmtPx(target, m.szDecimals)}`);
        } catch (e) {
          if (e.busy) break;
          await q(`UPDATE trails SET last_error = $3, updated_at = now() WHERE wallet = $1 AND coin = $2`, [t.wallet, t.coin, String(e.message).slice(0, 200)]);
          if (/agent|key|not.*authori/i.test(e.message)) { clients.delete(t.wallet); await stopTrail(t.wallet, t.coin, 'trading key no longer valid'); }
        }
      }
    } finally { trailBusy = false; }
  }

  // ---- HTTP routes ----
  async function route(req, res, url, { send, readJson }) {
    if (url.pathname.startsWith('/api/store/')) {
      if (!enabled) { send(res, 503, { error: 'Coming soon' }); return true; }
      return store.route(req, res, url, { send, readJson });
    }
    if (url.pathname.startsWith('/api/growth/')) {
      if (!enabled) { send(res, 503, { error: 'Coming soon' }); return true; }
      return growth.route(req, res, url, { send, readJson });
    }
    if (!url.pathname.startsWith('/api/social/')) return false;
    if (!enabled) { send(res, 503, { error: 'Leaderboard is coming soon' }); return true; }
    const p = url.pathname.slice('/api/social/'.length);
    const reply = ([code, msg]) => send(res, code, code === 200 ? (typeof msg === 'object' ? { ok: true, ...msg } : { ok: true }) : { error: msg });
    const viewer = await community.sessionWallet(req);
    const needViewer = () => { if (!viewer) { send(res, 401, { error: 'Sign in first' }); return false; } return true; };
    if (req.method === 'GET') {
      if (p === 'leaderboard') send(res, 200, await community.decorate(await leaderboard(), viewer));
      else if (p === 'me') send(res, 200, await me(url.searchParams.get('wallet'), viewer));
      else if (p === 'profile') reply(await community.profile(url.searchParams.get('id'), viewer));
      else if (p === 'posts') reply(await community.listPosts(url.searchParams.get('tradeId'), viewer));
      else if (p === 'chat') reply(await community.listChat(viewer, url.searchParams.get('since')));
      else if (p === 'trails') { if (needViewer()) send(res, 200, { trails: await listTrails(viewer), copyEnabled }); }
      else if (p === 'push-key') send(res, 200, { key: push ? (opts.vapidPublic || vapidPublic) : null });
      else send(res, 404, { error: 'Not found' });
      return true;
    }
    if (req.method !== 'POST') { send(res, 404, { error: 'Not found' }); return true; }
    const b = await readJson(req);
    if (p === 'session') {
      const wallet = String(b.wallet || '').toLowerCase();
      const err = await verifySigned(wallet, sessionMessage(wallet, b.ts), b.sig, b.ts);
      if (err) return send(res, 403, { error: err }), true;
      send(res, 200, { token: await community.createSession(wallet), nickname: (await q(`SELECT nickname FROM leaders WHERE wallet = $1`, [wallet]))[0]?.nickname || null });
    }
    else if (p === 'logout') { await community.endSession(req); send(res, 200, { ok: true }); }
    else if (p === 'join') reply(await joinBoard(req, b));
    else if (p === 'leave') reply(await leaveBoard(req, b));
    else if (p === 'follow') reply(await startFollow(req, b));
    else if (p === 'stop') reply(await stopFollow(req, b));
    else if (p === 'renew') reply(await renewFollow(req, b));
    else if (p === 'nickname') { if (needViewer()) reply(await setNickname(viewer, b.nickname)); }
    else if (p === 'react') { if (needViewer()) reply(await community.react(viewer, b.tradeId, b.kind)); }
    else if (p === 'post') { if (needViewer()) reply(await community.addPost(viewer, b)); }
    else if (p === 'chat') { if (needViewer()) reply(await community.addChat(viewer, b.body)); }
    else if (p === 'post-delete') { if (needViewer()) reply(await community.deletePost(viewer, b.postId)); }
    else if (p === 'report') { if (needViewer()) reply(await community.reportPost(viewer, b.postId)); }
    else if (p === 'push-sub') { if (needViewer()) reply(await community.savePush(viewer, b.subscription)); }
    else if (p === 'trail-start') { if (needViewer()) reply(await startTrail(viewer, b)); }
    else if (p === 'trail-stop') { if (needViewer()) reply(await stopTrail(viewer, String(b.coin || ''))); }
    else if (p === 'watch') { if (needViewer()) reply(await community.watch(viewer, b.leaderId, !!b.on)); }
    else send(res, 404, { error: 'Not found' });
    return true;
  }

  return { start, route, tick, trailTick, startTrail, init, query: q, end: () => { clearInterval(timer); clearInterval(trailTimer); clearInterval(boardTimer); clearInterval(statsTimer); growth && growth.stop(); bot && bot.stop(); return pool && pool.end(); }, leaderboard, community, growth, store, traderStats, refreshStats, stats30 };
}

// ---- Hyperliquid access for the server ------------------------------------------------------------
const dexOfCoin = coin => (String(coin).includes(':') ? String(coin).split(':')[0] : '');

function makeHl({ network, hlApi, markets }) {
  const info = (body, kind = 'copy') => hlPost(`${hlApi}/info`, body, kind, { timeoutMs: 10000 })
    .then(r => { if (!r.ok) throw new Error('Hyperliquid ' + r.status); return r.json(); });
  const only = (dexes, list) => (dexes ? list.filter(d => dexes.includes(d)) : list);
  // markets can be a fixed list or a function returning the live list (it grows and shrinks over time)
  const ids = () => (typeof markets === 'function' ? markets() : markets);
  const providers = () => [...new Set(['', ...ids().map(id => (id.includes(':') ? id.split(':')[0] : ''))])];
  let wantedKey = '', wantedSet = new Set();
  const wanted = { has: id => { const l = ids(), k = l.length + '|' + l[0] + '|' + l[l.length - 1]; if (k !== wantedKey) { wantedKey = k; wantedSet = new Set(l); } return wantedSet.has(id); } };
  let meta = {}, metaAt = 0;

  async function loadMeta() {
    const dexList = await info({ type: 'perpDexs' }, 'background');
    const next = {};
    for (const dex of providers()) {
      const di = dex === '' ? 0 : dexList.findIndex(d => d && d.name === dex);
      if (di < 0) continue;
      const m = await info({ type: 'meta', ...(dex ? { dex } : {}) }, 'background');
      m.universe.forEach((u, i) => {
        if (wanted.has(u.name) && !u.isDelisted)
          next[u.name] = { asset: dex ? 100000 + di * 10000 + i : i, szDecimals: u.szDecimals, maxLeverage: u.maxLeverage, dex };
      });
    }
    meta = next; metaAt = Date.now();
  }

  let midsCache = { at: 0, v: {} };
  return {
    async ready() { await loadMeta(); },
    meta() { if (Date.now() - metaAt > 600000) loadMeta().catch(() => {}); return meta; },
    async mids(kind = 'copy') {
      if (Date.now() - midsCache.at < 3000) return midsCache.v;
      const all = {};
      for (const dex of providers()) Object.assign(all, await info({ type: 'allMids', ...(dex ? { dex } : {}) }, kind));
      midsCache = { at: Date.now(), v: Object.fromEntries(Object.entries(all).map(([k, v]) => [k, Number(v)])) };
      return midsCache.v;
    },
    async state(user, kind = 'copy', dexes = null) {
      const positions = [];
      for (const dex of only(dexes, providers())) {
        const s = await info({ type: 'clearinghouseState', user, ...(dex ? { dex } : {}) }, kind);
        for (const { position: p } of s.assetPositions) {
          if (!wanted.has(p.coin) || !Number(p.szi)) continue;
          positions.push({ coin: p.coin, szi: Number(p.szi), entryPx: Number(p.entryPx), lev: Number(p.leverage?.value) || 1,
            unrealizedPnl: Number(p.unrealizedPnl), roe: Number(p.returnOnEquity) || 0, marginUsed: Number(p.marginUsed) || 0 });
        }
      }
      return { positions };
    },
    async triggers(user, kind = 'copy', dexes = null) {
      const out = [];
      for (const dex of only(dexes, providers())) {
        const orders = await info({ type: 'frontendOpenOrders', user, ...(dex ? { dex } : {}) }, kind).catch(e => { if (e.busy) throw e; return []; });
        for (const o of orders) if (o.isTrigger && wanted.has(o.coin))
          out.push({ coin: o.coin, oid: o.oid, px: Number(o.triggerPx), kind: /take/i.test(o.orderType) ? 'tp' : 'sl' });
      }
      return out;
    },
    info,
    agents: user => info({ type: 'extraAgents', user }, 'trade'),
    async builderOk(user, builder, fee) { return Number(await info({ type: 'maxBuilderFee', user, builder }, 'trade')) >= fee; },
    async client(privateKey) {
      const hl = await import('@nktkas/hyperliquid');
      const { privateKeyToAccount } = await import('viem/accounts');
      return new hl.ExchangeClient({ wallet: privateKeyToAccount(privateKey), transport: new hl.HttpTransport({ isTestnet: network !== 'mainnet' }) });
    },
  };
}

module.exports = { createSocial, planFollow, makeVault, messages, fmtPx, roundDown };
