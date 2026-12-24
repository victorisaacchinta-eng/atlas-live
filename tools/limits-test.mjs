import assert from 'node:assert/strict';
import http from 'node:http';
import { createServer } from 'vite';

// Daily limits, short error texts and alerts, against a stand-in model server on this machine.
//   npm run test:limits
//   TEST_DATABASE_URL=postgresql://... npm run test:limits   also counts in Postgres
const TYPED = 'mango elephant pickle';
let modelCalls = 0, refuse = 0;
const alerts = [], log = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (req.url === '/alerts') { alerts.push(body); res.end('ok'); return; }
    res.setHeader('content-type', 'application/json');
    if (req.url.endsWith('/models')) { res.end(JSON.stringify({ data: [] })); return; }
    modelCalls++;
    if (refuse) { res.statusCode = refuse; res.end(JSON.stringify({ error: { code: 'bad_input', message: `you sent ${TYPED}` } })); return; }
    res.end(JSON.stringify({ choices: [{ message: { content: '{"is_alert": false, "claims": []}' } }] }));
  });
});
await new Promise((r) => server.listen(0, r));
const at = `http://localhost:${server.address().port}`;
for (const k of ['log', 'error']) { const real = console[k]; console[k] = (...a) => { log.push(a.join(' ')); if (process.env.SHOW_LOG) real(...a); }; }
const say = (t) => process.stdout.write(`${t}\n`);

Object.assign(process.env, { TOKEN_FACTORY_URL: at, NEBIUS_API_KEY: 'test', ALERT_URL: `${at}/alerts` });
for (const k of ['NVIDIA_API_KEY', 'GEMINI_API_KEY', 'GROQ_API_KEY', 'TAVILY_API_KEY', 'AI_OFF', 'VERCEL_ENV', 'DATABASE_URL']) delete process.env[k];

/** Loads the API fresh with these settings, like a new server instance. */
const open = [];
async function api(env) {
  for (const k of ['LIMITS', 'AI_OFF', 'DATABASE_URL']) { if (env[k]) process.env[k] = env[k]; else delete process.env[k]; }
  const vite = await createServer({ configFile: false, root: process.cwd(), appType: 'custom', logLevel: 'error', optimizeDeps: { noDiscovery: true, include: [], entries: [] }, server: { middlewareMode: true, ws: false } });
  open.push(vite);
  const [verify, errors, limits, ask] = await Promise.all(['verify', '_errors', '_limits', 'ask'].map((f) => vite.ssrLoadModule(`/api/${f}.ts`)));
  return { verify: verify.default, ask: ask.default, ...errors, ...limits };
}
async function call(handler, body, ip) {
  const out = {};
  await handler({ method: 'POST', headers: { 'x-forwarded-for': ip }, body }, { status: (n) => ({ json: (j) => Object.assign(out, { status: n, body: j }) }) });
  return out;
}
const forward = { text: TYPED, alerts: [], feed: { fetchedAt: '2026-11-24T05:35:00Z' } };

try {
  // A share per person, a total for everyone, and a refused try does not use up the total.
  let a = await api({ LIMITS: 'ai=2/3' });
  assert.equal((await call(a.verify, {}, '10.0.0.1')).status, 400); // empty input is not counted
  assert.deepEqual([(await call(a.verify, forward, '10.0.0.1')).status, (await call(a.verify, forward, '10.0.0.1')).status], [200, 200]);
  const over = await call(a.verify, forward, '10.0.0.1');
  assert.equal(over.status, 429);
  assert.match(over.body.error, /Alerts, guidance and crew messages still work/);
  assert.ok(over.body.error.length <= 140, 'the desk shows 140 characters');
  assert.equal((await call(a.verify, forward, '10.0.0.2')).status, 200);
  assert.equal((await call(a.verify, forward, '10.0.0.3')).status, 429);
  assert.equal(modelCalls, 3);
  assert.deepEqual(alerts, ["Nayan (local): today's total for ai is used up"]);
  say('ok  share per person, total for everyone, friendly text');

  assert.equal(a.person({ headers: { 'x-forwarded-for': '2001:db8:1:2::9' } }), a.person({ headers: { 'x-forwarded-for': '2001:0db8:1:2:aaaa:bbbb:cccc:1' } }));
  assert.notEqual(a.person({ headers: { 'x-forwarded-for': '2001:db8:1:3::9' } }), a.person({ headers: { 'x-forwarded-for': '2001:db8:1:2::9' } }));
  say('ok  one IPv6 home is one person');

  a = await api({ AI_OFF: '1' });
  const off = await call(a.verify, forward, '10.0.0.1');
  assert.equal(off.status, 429);
  assert.match(off.body.error, /switched off/);
  assert.equal(modelCalls, 3);
  say('ok  the switch turns the AI routes off');

  // Provider text and typed text stay out of the answer, the log and the alerts.
  a = await api({});
  refuse = 400;
  const refused = await call(a.ask, { question: TYPED, machine: 'Earth', mode: 'earth', history: 'not a list' }, '10.0.0.4');
  refuse = 0;
  assert.deepEqual(refused, { status: 503, body: { error: 'The AI models did not answer. Try again in a minute.' } });
  alerts.length = 0;
  const res = { status: (n) => ({ json: (j) => Object.assign(refused, { status: n, body: j }) }) };
  for (let i = 0; i < 2; i++) await a.send(res, new TypeError(`cannot read ${TYPED}`));
  assert.deepEqual(refused, { status: 500, body: { error: 'Something went wrong on our side. Try again in a minute.' } });
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /^Nayan \(local\): TypeError at /);
  await a.send(res, Object.assign(new Error('Invalid JSON'), { statusCode: 400 }));
  assert.equal(refused.status, 400);
  assert.ok(log.some((l) => l.includes('400 bad_input')), 'the provider code is in the log');
  assert.ok(![...log, ...alerts].some((l) => /mango|elephant|pickle/.test(l)), 'nothing typed is logged or sent');
  say('ok  short errors, one alert an hour, nothing typed in log or alert');

  // A database that is away must not stop the desk.
  a = await api({ LIMITS: 'ai=1/9', DATABASE_URL: 'postgresql://nobody@127.0.0.1:1/none' });
  assert.deepEqual([(await call(a.verify, forward, '10.0.0.5')).status, (await call(a.verify, forward, '10.0.0.5')).status], [200, 429]);
  say('ok  counts on its own while the database is away');

  if (process.env.TEST_DATABASE_URL) {
    const env = { LIMITS: 'ai=10/15', DATABASE_URL: `${process.env.TEST_DATABASE_URL}?channel_binding=prefer` };
    const { default: postgres } = await import('postgres');
    const sql = postgres(process.env.TEST_DATABASE_URL, { onnotice() {} });
    await sql`drop table if exists usage_counts`;
    const one = await api(env), two = await api(env);
    await one.use('ai', 'first'); // creates the table
    const tries = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => (i % 2 ? one : two).use('ai', 'first')));
    assert.equal(tries.filter((t) => t.status === 'fulfilled').length, 9, 'two instances share one count, also at the same moment');
    const more = await Promise.allSettled(Array.from({ length: 10 }, () => two.use('ai', 'second')));
    assert.equal(more.filter((t) => t.status === 'fulfilled').length, 5, 'the total holds');
    await call(one.verify, forward, '203.0.113.77');
    const rows = await sql`select name, n from usage_counts`;
    assert.ok(!rows.some((r) => r.name.includes('203.0.113')), 'no address is stored');
    await sql.end();
    say('ok  one count for all instances in Postgres');
  }
} finally {
  await Promise.all(open.map((v) => v.close()));
  server.close();
}
process.exit(0);
