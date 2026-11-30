// Instagram comment → DM bot for @simpleperps
// Someone comments "APE" on any of our posts → we reply under the comment ("Sent you a DM")
// and send them one private DM with the link. Instagram allows one private reply per comment,
// within 7 days of the comment.
//
// Two ways comments reach us:
//   1. Instagram webhook (instant): POST /api/ig/webhook, set up in the Meta app
//   2. A sweep every 5 minutes over the last 7 days of posts (catches anything the webhook missed,
//      and answers comments that came in before the bot was switched on)
//
// Settings (Render → Environment). The bot stays off until IG_ACCESS_TOKEN is set.
//   IG_ACCESS_TOKEN   optional: a token for @simpleperps. Normally not needed: open
//                     /api/ig/connect?key=<IG_VERIFY_TOKEN>, log in as @simpleperps, and the site
//                     stores the token in the database itself (nobody has to copy it)
//   IG_APP_SECRET     Meta app secret, used to check webhook signatures
//   IG_VERIFY_TOKEN   secret key for the /api/ig/connect link
//   IG_HOOK_VERIFY    the word typed into the Meta app's webhook "Verify token" box (falls back to IG_VERIFY_TOKEN)
//   IG_BOT_ENABLED    set to "off" to pause the bot without removing the token
//   IG_KEYWORD        trigger word (default APE)
//   IG_APP_ID, IG_USER_ID, IG_CONFIG_ID   Meta app id, @simpleperps id, login configuration id
//   IG_DM_TEXT / IG_REPLY_TEXT   override the message texts

const crypto = require('crypto');

const IG_GRAPH = 'https://graph.instagram.com/v21.0';
const FB_GRAPH = 'https://graph.facebook.com/v21.0';
const APP_ID_DEFAULT = '2138537743427538';      // Simple Perps Bot (Meta app)
const IG_USER_ID_DEFAULT = '17841464987250407'; // @simpleperps
const DAY = 86400e3;

const DEFAULT_DM = `🦍 Welcome, ape! Here's your link: https://simpleperps.com

Long or short Tesla, SpaceX, BTC and more from your phone. Start small and set a stop-loss.

Not available in the US or Ontario. Not financial advice.`;
const DEFAULT_REPLY = 'Sent you a DM 🦍📩';

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const matcher = word => new RegExp(`(^|[^a-z0-9])${escapeRe(word)}($|[^a-z0-9])`, 'i');

function verifySignature(rawBody, header, secret) {
  if (!secret || !header) return false;
  const want = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(want), b = Buffer.from(String(header));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Pull comment events out of a webhook payload
function commentsFromWebhook(body) {
  const out = [];
  for (const entry of body?.entry || []) {
    for (const ch of entry.changes || []) {
      if (ch.field !== 'comments' || !ch.value?.id) continue;
      const v = ch.value;
      out.push({ id: String(v.id), text: v.text || '', fromId: String(v.from?.id || ''),
        username: v.from?.username || '', mediaId: String(v.media?.id || ''), at: Date.now() });
    }
  }
  return out;
}

function createIgBot(opts = {}) {
  const env = opts.env || process.env;
  const log = opts.log || console.log;
  const fetchFn = opts.fetch || fetch;
  const keyword = env.IG_KEYWORD || 'APE';
  const isTrigger = text => matcher(keyword).test(String(text || ''));
  const dmText = env.IG_DM_TEXT || DEFAULT_DM;
  const replyText = env.IG_REPLY_TEXT || DEFAULT_REPLY;
  let token = env.IG_ACCESS_TOKEN || '';
  const on = () => !!token && env.IG_BOT_ENABLED !== 'off';
  const appId = env.IG_APP_ID || APP_ID_DEFAULT;
  const igUserId = env.IG_USER_ID || IG_USER_ID_DEFAULT;
  // Facebook-issued tokens (newer Meta apps, "Unified login") start with EAA and use graph.facebook.com
  const isFb = () => token.startsWith('EAA');
  const acct = () => isFb() ? igUserId : 'me';
  const callbackUrl = env.IG_CALLBACK_URL || 'https://simpleperps.com/api/ig/callback';

  let q = opts.q || null;
  if (!q && env.DATABASE_URL) {
    const { Pool } = require('pg');
    const ssl = /\.render\.com/.test(env.DATABASE_URL) ? { rejectUnauthorized: false } : false;
    const pool = new Pool({ connectionString: env.DATABASE_URL, ssl, max: 2 });
    pool.on('error', e => log('ig db error', e.message));
    q = (t, p) => pool.query(t, p).then(r => r.rows);
  }

  let selfId = '';
  const stats = { handled: 0, failed: 0, lastError: '' };

  async function graph(path, { method = 'GET', body } = {}) {
    const r = await fetchFn(`${isFb() ? FB_GRAPH : IG_GRAPH}/${path}`, {
      method, signal: AbortSignal.timeout(15000),
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) throw new Error(j.error?.message || `HTTP ${r.status}`);
    return j;
  }

  async function setup() {
    if (!q) return;
    await q(`CREATE TABLE IF NOT EXISTS ig_replies (
      comment_id TEXT PRIMARY KEY, username TEXT, media_id TEXT, text TEXT,
      dm_ok BOOLEAN DEFAULT FALSE, reply_ok BOOLEAN DEFAULT FALSE, error TEXT,
      created_at TIMESTAMPTZ DEFAULT now())`);
    await q(`ALTER TABLE ig_replies ADD COLUMN IF NOT EXISTS attempts INT DEFAULT 1`);
    await q(`ALTER TABLE ig_replies ADD COLUMN IF NOT EXISTS tried_at TIMESTAMPTZ DEFAULT now()`);
    await q(`CREATE TABLE IF NOT EXISTS ig_state (k TEXT PRIMARY KEY, v TEXT, updated_at TIMESTAMPTZ DEFAULT now())`);
    // a refreshed token in the database is newer than the one in Render's settings
    const [row] = await q(`SELECT v, updated_at FROM ig_state WHERE k='token'`);
    if (row?.v) token = row.v;
  }

  // Handle one comment. Returns 'skip' | 'dup' | 'sent' | 'error'.
  async function handle(c) {
    if (!on() || !q) return 'skip';
    if (!isTrigger(c.text)) return 'skip';
    if (selfId && c.fromId === selfId) return 'skip';          // our own replies
    if (c.at && Date.now() - c.at > 7 * DAY) return 'skip';     // Instagram's window has passed
    // claim it first so the webhook and the sweep can't both send.
    // A failed DM (say, before Meta approved the app) is retried at most hourly, up to 24 times.
    const claimed = await q(`INSERT INTO ig_replies (comment_id, username, media_id, text) VALUES ($1,$2,$3,$4)
      ON CONFLICT (comment_id) DO UPDATE SET attempts = ig_replies.attempts + 1, tried_at = now()
        WHERE ig_replies.dm_ok = FALSE AND ig_replies.attempts < 24 AND ig_replies.tried_at < now() - interval '55 minutes'
      RETURNING reply_ok`, [c.id, c.username, c.mediaId, c.text.slice(0, 500)]);
    if (!claimed.length) return 'dup';
    const alreadyReplied = claimed[0].reply_ok;
    let dmOk = false, replyOk = false, err = '';
    try {
      await graph(`${acct()}/messages`, { method: 'POST', body: { recipient: { comment_id: c.id }, message: { text: dmText } } });
      dmOk = true;
    } catch (e) { err = 'dm: ' + e.message; }
    // only say "Sent you a DM" once the DM actually went out
    if (alreadyReplied) replyOk = true;
    else if (dmOk) {
      try {
        await graph(`${c.id}/replies`, { method: 'POST', body: { message: replyText } });
        replyOk = true;
      } catch (e) { err += (err ? '; ' : '') + 'reply: ' + e.message; }
    }
    await q(`UPDATE ig_replies SET dm_ok=$2, reply_ok=$3, error=$4 WHERE comment_id=$1`, [c.id, dmOk, replyOk, err || null]);
    if (err) { stats.failed++; stats.lastError = err; log(`ig bot: @${c.username} ${err}`); }
    else { stats.handled++; log(`ig bot: DM sent to @${c.username}`); }
    return dmOk ? 'sent' : 'error';
  }

  // Look over the last 7 days of posts for trigger comments we haven't answered
  async function sweep() {
    if (!on() || !q) return { checked: 0 };
    const since = Math.floor((Date.now() - 7 * DAY) / 1000);
    const media = await graph(`${acct()}/media?fields=id,timestamp&limit=50&since=${since}`);
    let checked = 0;
    for (const m of media.data || []) {
      let after = '';
      for (let page = 0; page < 10; page++) {
        const r = await graph(`${m.id}/comments?fields=id,text,timestamp,from,username&limit=50${after ? '&after=' + after : ''}`);
        for (const c of r.data || []) {
          checked++;
          await handle({ id: c.id, text: c.text, fromId: String(c.from?.id || ''), username: c.username || c.from?.username || '',
            mediaId: m.id, at: Date.parse(c.timestamp) || Date.now() });
        }
        after = r.paging?.cursors?.after;
        if (!after || !r.paging?.next) break;
      }
    }
    log(`ig bot: checked ${checked} comments on ${(media.data || []).length} posts`);
    return { checked };
  }

  // Long-lived tokens last 60 days; refresh once a week and keep the new one in the database
  async function refreshToken() {
    if (!token || !q || isFb()) return; // Facebook system-user tokens don't expire
    const [row] = await q(`SELECT updated_at FROM ig_state WHERE k='token'`);
    if (row && Date.now() - new Date(row.updated_at).getTime() < 7 * DAY) return;
    const r = await fetchFn(`https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(token)}`,
      { signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({}));
    if (!j.access_token) throw new Error(j.error?.message || 'token refresh failed');
    token = j.access_token;
    await q(`INSERT INTO ig_state (k, v) VALUES ('token', $1) ON CONFLICT (k) DO UPDATE SET v=$1, updated_at=now()`, [token]);
    log('ig bot: token refreshed');
  }

  async function whoAmI() {
    try {
      const me = isFb() ? await graph(`${igUserId}?fields=id,username`) : await graph('me?fields=user_id,username');
      selfId = String(me.user_id || me.id || ''); stats.username = me.username || '';
    } catch (e) { log('ig bot: ' + e.message); }
  }

  let ticking = false;
  async function start() {
    if (!q) { log('Instagram bot off (no DATABASE_URL)'); return; }
    await setup();
    if (ticking) return;
    ticking = true;
    if (token) await whoAmI();
    const tick = async () => {
      if (!on()) return;
      try { await refreshToken(); } catch (e) { log('ig bot: ' + e.message); }
      try { await sweep(); } catch (e) { stats.lastError = e.message; log('ig bot sweep: ' + e.message); }
    };
    tick();
    setInterval(tick, 5 * 60e3).unref();
    log(token ? `Instagram bot on (keyword ${keyword})` : 'Instagram bot waiting for @simpleperps to connect');
    startTick = tick;
  }
  let startTick = null;

  // Swap the login code Meta sends back for a token, and keep it in the database
  async function connect(code) {
    const u = `${FB_GRAPH}/oauth/access_token?client_id=${appId}&client_secret=${encodeURIComponent(env.IG_APP_SECRET || '')}`
      + `&redirect_uri=${encodeURIComponent(callbackUrl)}&code=${encodeURIComponent(code)}`;
    const r = await fetchFn(u, { signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({}));
    if (!j.access_token) throw new Error(j.error?.message || 'Meta did not return a token');
    token = j.access_token;
    await q(`INSERT INTO ig_state (k, v) VALUES ('token', $1) ON CONFLICT (k) DO UPDATE SET v=$1, updated_at=now()`, [token]);
    await whoAmI();
    log(`ig bot: connected as @${stats.username || '?'}`);
    if (startTick) startTick();
  }

  const escHtml = t => String(t ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const page = (res, code, title, text) => {
    title = escHtml(title); text = escHtml(text);
    res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>${title}</title>`
      + `<body style="background:#0E0B15;color:#F7F4FF;font:18px system-ui;padding:40px 16px;max-width:560px;margin:auto">`
      + `<h1 style="font-size:28px">${title}</h1><p>${text}</p></body>`);
  };
  const keyOk = k => !!env.IG_VERIFY_TOKEN && typeof k === 'string' && k.length === env.IG_VERIFY_TOKEN.length
    && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(env.IG_VERIFY_TOKEN));

  const readRaw = req => new Promise((ok, fail) => {
    let d = ''; req.on('data', c => { d += c; if (d.length > 1e6) req.destroy(); });
    req.on('end', () => ok(d)); req.on('error', fail);
  });

  async function route(req, res, url, { send }) {
    // Step 1 of connecting: /api/ig/connect?key=<IG_VERIFY_TOKEN> sends you to Meta's login
    if (url.pathname === '/api/ig/connect') {
      if (!keyOk(url.searchParams.get('key'))) { page(res, 403, 'Not allowed', 'This link needs the right key.'); return true; }
      const loginUrl = `https://www.facebook.com/dialog/oauth?client_id=${appId}`
        + `&config_id=${env.IG_CONFIG_ID || '1217715290924084'}&response_type=code&override_default_response_type=true`
        + `&redirect_uri=${encodeURIComponent(callbackUrl)}&state=${encodeURIComponent(env.IG_VERIFY_TOKEN)}`;
      res.writeHead(302, { Location: loginUrl }); res.end(); return true;
    }
    // Step 2: Meta sends the browser back here with a code
    if (url.pathname === '/api/ig/callback') {
      const p = url.searchParams;
      if (!keyOk(p.get('state'))) { page(res, 403, 'Not allowed', 'Start from the connect link.'); return true; }
      if (!p.get('code')) { page(res, 400, 'Not connected', p.get('error_description') || 'Meta did not send a login code.'); return true; }
      if (!q) { page(res, 500, 'Not connected', 'The database is off.'); return true; }
      try {
        await connect(p.get('code'));
        page(res, 200, 'Connected ✓', `The comment bot is now running for @${stats.username || 'simpleperps'}. You can close this page.`);
      } catch (e) { page(res, 500, 'Not connected', String(e.message).replace(/[<>&]/g, '')); }
      return true;
    }
    // Run a check right now (handy for testing): /api/ig/sweep?key=<IG_VERIFY_TOKEN>
    if (url.pathname === '/api/ig/sweep') {
      if (!keyOk(url.searchParams.get('key'))) { send(res, 403, { status: 'err' }); return true; }
      try { const r = await sweep(); send(res, 200, { status: 'ok', ...r, sent: stats.handled, failed: stats.failed, lastError: stats.lastError || null }); }
      catch (e) { send(res, 200, { status: 'err', error: e.message }); }
      return true;
    }
    if (url.pathname === '/api/ig/status') {
      send(res, 200, { on: on(), account: stats.username || null, sent: stats.handled, failed: stats.failed });
      return true;
    }
    if (url.pathname !== '/api/ig/webhook') return false;
    if (req.method === 'GET') {
      const p = url.searchParams;
      const hookWord = env.IG_HOOK_VERIFY || env.IG_VERIFY_TOKEN;
      if (p.get('hub.mode') === 'subscribe' && hookWord && p.get('hub.verify_token') === hookWord) {
        res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end(p.get('hub.challenge') || '');
      } else send(res, 403, { status: 'err' });
      return true;
    }
    if (req.method !== 'POST') { send(res, 405, { status: 'err' }); return true; }
    const raw = await readRaw(req);
    if (!verifySignature(raw, req.headers['x-hub-signature-256'], env.IG_APP_SECRET)) { send(res, 403, { status: 'err' }); return true; }
    send(res, 200, { status: 'ok' }); // answer Meta right away, then do the work
    let body; try { body = JSON.parse(raw); } catch { return true; }
    for (const c of commentsFromWebhook(body)) handle(c).catch(e => log('ig bot: ' + e.message));
    return true;
  }

  return { start, route, handle, sweep, setup, stats, isTrigger, connect };
}

module.exports = { createIgBot, verifySignature, commentsFromWebhook, matcher };
