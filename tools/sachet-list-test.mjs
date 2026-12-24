// Reads SACHET's list the way the site does, from saved real answers and from broken ones.
// Run: npm run test:sachet
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'vite';

const vite = await createServer({
  configFile: false, root: process.cwd(), appType: 'custom', logLevel: 'error',
  optimizeDeps: { noDiscovery: true, include: [], entries: [] }, server: { middlewareMode: true },
});
const realFetch = globalThis.fetch;

try {
  const { readList, fetchSachet } = await vite.ssrLoadModule('/api/_sachet.ts');
  const page = readFileSync('data/cap/sachet_list_2026-12-24.html', 'utf8');
  const rss = readFileSync('data/cap/rss_india_2026-11-24T1105IST.xml', 'utf8');

  // Both real answers hold 100 alerts, each with a title, a link and a time.
  for (const [name, text] of [['web page of 24 Dec 2026', page], ['RSS of 24 Nov 2026', rss]]) {
    const items = readList(text);
    assert.equal(items.length, 100, name);
    assert.equal(new Set(items.map((x) => x.link)).size, 100, `${name}: every link once`);
    assert.ok(items.every((x) => x.title && Number.isFinite(Date.parse(x.pub))), `${name}: titles and times`);
  }
  assert.deepEqual(readList(page)[0], {
    title: 'Very High Forest Fire Risk is likely to occur over forest area near you, in next 7 days.',
    link: 'https://sachet.ndma.gov.in/cap_public_website/FetchXMLFile?identifier=1798111349521026',
    pub: 'Thu, 24 Dec 2026 11:51:49 GMT',
  });

  // Anything else is an error, never an empty list.
  for (const [name, text] of [
    ['empty answer', ''], ['maintenance page', '<html><body><h1>Service unavailable</h1></body></html>'],
    ['list without alerts', '<rss><channel><title>All India</title></channel></rss>'],
    ['the same links in another layout', page.replaceAll('<dd>', '<li>')],
    ['half of the list in another layout', page.slice(0, page.length / 2) + page.slice(page.length / 2).replaceAll('<dd>', '<li>')],
  ]) assert.throws(() => readList(text), /form Nayan does not know/, name);

  // The whole reading, with a stand-in for SACHET.
  let next = 1;
  const HOUR = 3600e3, link = (id) => `https://sachet.ndma.gov.in/cap_public_website/FetchXMLFile?identifier=${id}`;
  const cap = (id, area = '<geocode><valueName>LGD District Code</valueName><value>536</value></geocode>') => `<alert><identifier>IN-${id}_1</identifier><sender>IMD</sender><sent>${new Date().toISOString()}</sent><status>Actual</status><msgType>Alert</msgType><scope>Public</scope><info><language>en-IN</language><event>Rain</event><severity>Severe</severity><expires>${new Date(Date.now() + 6 * HOUR).toISOString()}</expires><headline>Rain ${id}</headline><area><areaDesc>Somewhere</areaDesc>${area}</area></info></alert>`;
  /** `docs`: what SACHET answers for each listed alert. `age`: hours since the newest one. */
  const read = async (docs, age = 1) => {
    const answers = new Map(docs.map((d) => { const id = String(next++); return [link(id), d(id)]; }));
    const list = [...answers.keys()].map((u) => `<dd>\n<a href="${u}">Rain</a>\n</dd><dt><br><span class="comments">${new Date(Date.now() - age * HOUR).toUTCString()}</span></dt>`).join('');
    globalThis.fetch = async (url) => {
      const body = String(url).endsWith('rss_india.xml') ? list : answers.get(String(url));
      return body ? new Response(body) : new Response('', { status: 500 });
    };
    return fetchSachet();
  };
  const good = (id) => cap(id), down = () => '', notCap = () => '<html>Sign in</html>', nowhere = (id) => cap(id, '');

  let r = await read([good, good, good]);
  assert.equal(r.listed, 3);
  assert.ok(r.alerts.length, 'alerts are read');
  assert.equal(r.partial, false, 'a complete, fresh list may say "none"');
  for (const [name, docs, age] of [
    ['one alert does not load', [good, good, down], 1], ['one alert is another kind of page', [good, good, notCap], 1],
    ['one alert has no known place', [good, good, nowhere], 1], ['nothing from the last 24 hours', [good, good, good], 25],
  ]) assert.equal((await read(docs, age)).partial, true, `may not say "none": ${name}`);
  await assert.rejects(() => read([good, down, down]), /could not be read/, 'most alerts do not load');
  console.log('SACHET list checks passed: both real formats, unknown and empty answers, missing and old alerts.');
} finally {
  globalThis.fetch = realFetch;
  await vite.close();
}
