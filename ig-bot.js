// Instagram comment → DM bot for @simpleperps
// Someone comments "APE" on any of our posts → we reply under the comment ("Sent you a DM")
// and send them one private DM with the link. Instagram allows one private reply per comment,
// within 7 days of the comment.
//
// Two ways comments reach us:
//   1. Instagram webhook (instant): POST /api/ig/webhook, set up in the Meta app
//   2. A sweep every 15 minutes over the last 7 days of posts (catches anything the webhook missed,
//      and answers comments that came in before the bot was switched on)
//
// Settings (Render → Environment). The bot stays off until IG_ACCESS_TOKEN is set.
//   IG_ACCESS_TOKEN   long-lived Instagram token for @simpleperps (refreshed automatically)
//   IG_APP_SECRET     Meta app secret, used to check webhook signatures
//   IG_VERIFY_TOKEN   any secret string; the same one goes in the Meta app's webhook settings
//   IG_BOT_ENABLED    set to "off" to pause the bot without removing the token
//   IG_KEYWORD        trigger word (default APE)
//   IG_DM_TEXT / IG_REPLY_TEXT   override the message texts

const crypto = require('crypto');

const GRAPH = 'https://graph.instagram.com/v21.0';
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
    const r = await fetchFn(`${GRAPH}/${path}`, {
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
      await graph('me/messages', { method: 'POST', body: { recipient: { comment_id: c.id }, message: { text: dmText } } });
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
    const media = await graph(`me/media?fields=id,timestamp&limit=50&since=${since}`);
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
    return { checked };
  }

  // Long-lived tokens last 60 days; refresh once a week and keep the new one in the database
  async function refreshToken() {
    if (!token || !q) return;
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

  async function start() {
    if (!token) { log('Instagram bot off (no IG_ACCESS_TOKEN)'); return; }
    if (!q) { log('Instagram bot off (no DATABASE_URL)'); return; }
    await setup();
    try { selfId = String((await graph('me?fields=user_id,username')).user_id || ''); } catch (e) { log('ig bot: ' + e.message); }
    const tick = async () => {
      try { await refreshToken(); } catch (e) { log('ig bot: ' + e.message); }
      try { await sweep(); } catch (e) { stats.lastError = e.message; log('ig bot sweep: ' + e.message); }
    };
    tick();
    setInterval(tick, 15 * 60e3).unref();
    log(`Instagram bot on (keyword ${keyword})`);
  }

  const readRaw = req => new Promise((ok, fail) => {
    let d = ''; req.on('data', c => { d += c; if (d.length > 1e6) req.destroy(); });
    req.on('end', () => ok(d)); req.on('error', fail);
  });

  async function route(req, res, url, { send }) {
    if (url.pathname !== '/api/ig/webhook') return false;
    if (req.method === 'GET') {
      const p = url.searchParams;
      if (p.get('hub.mode') === 'subscribe' && env.IG_VERIFY_TOKEN && p.get('hub.verify_token') === env.IG_VERIFY_TOKEN) {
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

  return { start, route, handle, sweep, setup, stats, isTrigger };
}

module.exports = { createIgBot, verifySignature, commentsFromWebhook, matcher };
