// Tests for the Instagram comment → DM bot
//   node test-ig.js   (database part runs when TEST_DATABASE_URL is set)
const assert = require('assert');
const crypto = require('crypto');
const { createIgBot, verifySignature, commentsFromWebhook, matcher } = require('./ig-bot');

let failed = 0;
const t = async (name, fn) => { try { await fn(); console.log('ok  ', name); } catch (e) { failed++; console.log('FAIL', name, '\n    ', e.message); } };

(async () => {
  await t('keyword matching', () => {
    const m = matcher('APE');
    for (const s of ['APE', 'ape', 'Ape!', 'ape 🦍', 'APE APE', 'me: ape', '🦍APE']) assert.ok(m.test(s), s);
    for (const s of ['grape', 'apex', 'shapes', 'paper', '', 'a p e']) assert.ok(!m.test(s), s);
  });

  await t('webhook signature check', () => {
    const body = '{"x":1}', secret = 's3cret';
    const sig = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
    assert.ok(verifySignature(body, sig, secret));
    assert.ok(!verifySignature(body + ' ', sig, secret));
    assert.ok(!verifySignature(body, sig, 'other'));
    assert.ok(!verifySignature(body, undefined, secret));
    assert.ok(!verifySignature(body, sig, ''));
  });

  await t('reads comments out of a webhook payload', () => {
    const list = commentsFromWebhook({ object: 'instagram', entry: [{ id: '1', changes: [
      { field: 'comments', value: { id: '99', text: 'APE', from: { id: '5', username: 'bob' }, media: { id: '7' } } },
      { field: 'mentions', value: { id: '100' } }] }] });
    assert.strictEqual(list.length, 1);
    assert.deepStrictEqual([list[0].id, list[0].text, list[0].fromId, list[0].username, list[0].mediaId], ['99', 'APE', '5', 'bob', '7']);
  });

  await t('bot stays off without a token', async () => {
    const bot = createIgBot({ env: {}, q: async () => [], log: () => {} });
    assert.strictEqual(await bot.handle({ id: '1', text: 'APE' }), 'skip');
  });

  const dbUrl = process.env.TEST_DATABASE_URL;
  if (!dbUrl) { console.log('skip  database tests (no TEST_DATABASE_URL)'); return done(); }
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: dbUrl });
  const q = (x, p) => pool.query(x, p).then(r => r.rows);
  await q('DROP TABLE IF EXISTS ig_replies; DROP TABLE IF EXISTS ig_state');

  const calls = [];
  let failDm = false;
  const fakeFetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    const ok = j => ({ ok: true, status: 200, json: async () => j });
    if (url.includes('/me?')) return ok({ user_id: '111', username: 'simpleperps' });
    if (url.includes('refresh_access_token')) return ok({ access_token: 'NEW' });
    if (url.includes('/me/media')) return ok({ data: [{ id: 'm1' }] });
    if (url.includes('/m1/comments')) return ok({ data: [
      { id: 'c1', text: 'APE 🦍', timestamp: new Date().toISOString(), from: { id: '5' }, username: 'bob' },
      { id: 'c2', text: 'nice', timestamp: new Date().toISOString(), from: { id: '6' }, username: 'amy' },
      { id: 'c3', text: 'ape', timestamp: new Date(Date.now() - 8 * 86400e3).toISOString(), from: { id: '7' }, username: 'old' },
      { id: 'c4', text: 'Sent you a DM 🦍 ape', timestamp: new Date().toISOString(), from: { id: '111' }, username: 'simpleperps' },
    ] });
    if (url.endsWith('/me/messages') && failDm) return { ok: false, status: 400, json: async () => ({ error: { message: 'window closed' } }) };
    if (url.endsWith('/me/messages')) return ok({ message_id: 'x' });
    if (url.endsWith('/replies')) return ok({ id: 'r' });
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const env = { IG_ACCESS_TOKEN: 'TOK', IG_APP_SECRET: 'sec', IG_VERIFY_TOKEN: 'vt' };
  const bot = createIgBot({ env, q, fetch: fakeFetch, log: () => {} });
  await bot.setup();

  await t('sweep DMs a fresh APE comment once, skips others', async () => {
    // learn our own id the way start() does
    await bot.start();
    await new Promise(r => setTimeout(r, 200));
    const dms = calls.filter(c => c.url.endsWith('/me/messages'));
    assert.strictEqual(dms.length, 1, 'one DM');
    assert.deepStrictEqual(dms[0].body.recipient, { comment_id: 'c1' });
    assert.ok(dms[0].body.message.text.includes('simpleperps.com'));
    assert.strictEqual(calls.filter(c => c.url.endsWith('/c1/replies')).length, 1, 'public reply');
    const rows = await q('SELECT * FROM ig_replies');
    assert.strictEqual(rows.length, 1);
    assert.ok(rows[0].dm_ok && rows[0].reply_ok);
  });

  await t('running again (sweep + webhook for the same comment) sends nothing new', async () => {
    const before = calls.length;
    await bot.sweep();
    assert.strictEqual(await bot.handle({ id: 'c1', text: 'APE', fromId: '5', username: 'bob' }), 'dup');
    assert.strictEqual(calls.filter((c, i) => i >= before && c.method === 'POST').length, 0);
  });

  await t('token gets refreshed and stored', async () => {
    const [row] = await q(`SELECT v FROM ig_state WHERE k='token'`);
    assert.strictEqual(row.v, 'NEW');
  });

  await t('a failed DM is retried hourly, then never again once sent', async () => {
    failDm = true;
    assert.strictEqual(await bot.handle({ id: 'c9', text: 'ape', fromId: '8', username: 'zed' }), 'error');
    const [row] = await q(`SELECT * FROM ig_replies WHERE comment_id='c9'`);
    assert.ok(!row.dm_ok && /window closed/.test(row.error));
    assert.ok(!calls.some(c => c.url.endsWith('/c9/replies')), 'no "sent you a DM" when the DM failed');
    assert.strictEqual(await bot.handle({ id: 'c9', text: 'ape', fromId: '8', username: 'zed' }), 'dup', 'not again within the hour');
    failDm = false;
    await q(`UPDATE ig_replies SET tried_at = now() - interval '2 hours' WHERE comment_id='c9'`);
    assert.strictEqual(await bot.handle({ id: 'c9', text: 'ape', fromId: '8', username: 'zed' }), 'sent', 'retried later');
    assert.strictEqual(calls.filter(c => c.url.endsWith('/c9/replies')).length, 1);
    await q(`UPDATE ig_replies SET tried_at = now() - interval '2 hours' WHERE comment_id='c9'`);
    assert.strictEqual(await bot.handle({ id: 'c9', text: 'ape', fromId: '8', username: 'zed' }), 'dup', 'never twice once sent');
  });

  await t('webhook route: verify handshake and signed events', async () => {
    const mkRes = () => { const r = { code: 0, body: '' }; r.writeHead = c => { r.code = c; }; r.end = b => { r.body = b || ''; }; return r; };
    const send = (res, code, body) => { res.writeHead(code); res.end(JSON.stringify(body)); };
    const { Readable } = require('stream');
    const mkReq = (method, body = '', headers = {}) => Object.assign(Readable.from(body ? [body] : []), { method, headers });

    let res = mkRes();
    await bot.route(mkReq('GET'), res, new URL('http://x/api/ig/webhook?hub.mode=subscribe&hub.verify_token=vt&hub.challenge=42'), { send });
    assert.deepStrictEqual([res.code, res.body], [200, '42']);
    res = mkRes();
    await bot.route(mkReq('GET'), res, new URL('http://x/api/ig/webhook?hub.mode=subscribe&hub.verify_token=no&hub.challenge=42'), { send });
    assert.strictEqual(res.code, 403);

    const payload = JSON.stringify({ object: 'instagram', entry: [{ changes: [{ field: 'comments', value: { id: 'w1', text: 'APE', from: { id: '9', username: 'web' }, media: { id: 'm1' } } }] }] });
    res = mkRes();
    await bot.route(mkReq('POST', payload, { 'x-hub-signature-256': 'sha256=bad' }), res, new URL('http://x/api/ig/webhook'), { send });
    assert.strictEqual(res.code, 403);
    const sig = 'sha256=' + crypto.createHmac('sha256', 'sec').update(payload).digest('hex');
    res = mkRes();
    await bot.route(mkReq('POST', payload, { 'x-hub-signature-256': sig }), res, new URL('http://x/api/ig/webhook'), { send });
    assert.strictEqual(res.code, 200);
    await new Promise(r => setTimeout(r, 200));
    assert.ok(calls.some(c => c.url.endsWith('/me/messages') && c.body.recipient.comment_id === 'w1'));
  });

  await t('connect flow: code -> stored token, Facebook-style token uses graph.facebook.com', async () => {
    const calls2 = [];
    const f2 = async (url, init = {}) => {
      calls2.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
      const ok = j => ({ ok: true, status: 200, json: async () => j });
      if (url.includes('/oauth/access_token')) return ok({ access_token: 'EAAfake' });
      if (url.includes('17841464987250407?fields')) return ok({ id: '17841464987250407', username: 'simpleperps' });
      if (url.includes('/media')) return ok({ data: [] });
      return ok({ id: 'x' });
    };
    await q(`DELETE FROM ig_state`);
    const env2 = { IG_APP_SECRET: 'sec', IG_VERIFY_TOKEN: 'vt' };
    const b2 = createIgBot({ env: env2, q, fetch: f2, log: () => {} });
    await b2.start();
    const mkRes = () => { const r = { code: 0, body: '', headers: {} }; r.writeHead = (c, h) => { r.code = c; r.headers = h || {}; }; r.end = b => { r.body = b || ''; }; return r; };
    const send = (res, code, body) => { res.writeHead(code); res.end(JSON.stringify(body)); };
    let res = mkRes();
    await b2.route({ method: 'GET', headers: {} }, res, new URL('http://x/api/ig/connect?key=nope'), { send });
    assert.strictEqual(res.code, 403);
    res = mkRes();
    await b2.route({ method: 'GET', headers: {} }, res, new URL('http://x/api/ig/connect?key=vt'), { send });
    assert.strictEqual(res.code, 302);
    assert.ok(res.headers.Location.startsWith('https://www.facebook.com/dialog/oauth?client_id=2138537743427538'));
    res = mkRes();
    await b2.route({ method: 'GET', headers: {} }, res, new URL('http://x/api/ig/callback?code=abc&state=bad'), { send });
    assert.strictEqual(res.code, 403);
    res = mkRes();
    await b2.route({ method: 'GET', headers: {} }, res, new URL('http://x/api/ig/callback?code=abc&state=vt'), { send });
    assert.strictEqual(res.code, 200, res.body);
    assert.ok(!res.body.includes('EAAfake'), 'token never shown on the page');
    const [row] = await q(`SELECT v FROM ig_state WHERE k='token'`);
    assert.strictEqual(row.v, 'EAAfake');
    assert.strictEqual(await b2.handle({ id: 'fb1', text: 'APE', fromId: '5', username: 'bob' }), 'sent');
    const dm = calls2.find(c => c.url.endsWith('/messages'));
    assert.strictEqual(dm.url, 'https://graph.facebook.com/v21.0/17841464987250407/messages');
    // a fresh bot picks the stored token up from the database
    const b3 = createIgBot({ env: env2, q, fetch: f2, log: () => {} });
    await b3.setup();
    res = mkRes();
    await b3.route({ method: 'GET', headers: {} }, res, new URL('http://x/api/ig/status'), { send });
    assert.strictEqual(JSON.parse(res.body).on, true);
  });

  await pool.end();
  done();
})();

function done() { if (failed) { console.log(`\n${failed} failed`); process.exit(1); } console.log('\nall ig tests passed'); process.exit(0); }
