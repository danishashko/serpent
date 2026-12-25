import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cli = process.env.SERPENT_TEST_CLI || fileURLToPath(new URL('../dist/index.cjs', import.meta.url));
const execute = promisify(execFile);
const requests = [];
let origin;
let apex;
let busyHits = 0;

const server = createServer(({ url }, res) => {
  requests.push(url);
  if (url === '/robots.txt') return res.end('User-agent: *\nDisallow: /private\n');
  if (url === '/redirect') return res.writeHead(301, { Location: '/leaf' }).end();
  if (url === '/drop') return res.destroy();
  if (url === '/busy') {
    res.setHeader('Content-Type', 'text/html');
    if (busyHits++ === 0) return res.writeHead(503, { 'Retry-After': '0' }).end('busy');
    return res.end('<title>Recovered</title><h1>Recovered</h1><a href="/leaf">Leaf</a>');
  }
  if (url === '/latin') {
    res.setHeader('Content-Type', 'text/html; charset=iso-8859-1');
    return res.end(Buffer.from('<title>Caf\u00e9</title><h1>Caf\u00e9</h1>', 'latin1'));
  }
  if (url === '/blocked-by-header') {
    res.writeHead(200, { 'Content-Type': 'text/html', 'X-Robots-Tag': 'noindex' });
    return res.end('<title>Hidden</title><h1>Hidden</h1>');
  }
  if (url === '/guide.pdf') return res.writeHead(200, { 'Content-Type': 'application/pdf' }).end('%PDF-1.4');
  res.setHeader('Content-Type', 'text/html; charset=UTF-8');
  if (url === '/') return res.end(`
    <title>Home</title><a href="/untitled">Article</a><a href="/guide.pdf">Guide</a>
    <a href="/private">Private</a><img src="/missing.png" alt="">
  `);
  if (url === '/untitled') return res.end('<h1>Article</h1><a href="/leaf">Leaf</a>');
  if (url === '/leaf') return res.end('<title>Leaf page</title><h1>Leaf</h1>');
  res.writeHead(404).end();
});

// Stands in for example.com next to www.example.com: same site, other origin.
const apexServer = createServer((req, res) => {
  if (req.url === '/robots.txt') return res.writeHead(404).end();
  res.writeHead(301, { Location: origin + req.url }).end();
});

before(async () => {
  apexServer.listen(0, '127.0.0.1');
  await once(apexServer, 'listening');
  apex = `http://127.0.0.1:${apexServer.address().port}`;
  await access(cli);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(() => { requests.length = 0; busyHits = 0; });
after(() => { server.close(); apexServer.close(); });

async function run(expectedCode, ...args) {
  const result = await execute(process.execPath, [cli, ...args], {
    timeout: 15000, windowsHide: true, env: { ...process.env, NO_PROXY: '127.0.0.1' },
  }).catch(error => {
    if (typeof error.code !== 'number') throw error;
    return error;
  });
  assert.equal(result.code ?? 0, expectedCode, result.stderr || result.message);
  return result.stdout;
}

test('crawl returns one JSON report with pages up to the requested depth', async () => {
  const { pages } = JSON.parse(await run(0, 'crawl', origin + '/', '--depth', '1', '--no-link-checks', '--json'));
  assert.deepEqual(pages.map(p => [p.url, p.statusCode]).sort(), [
    [origin + '/', 200], [origin + '/guide.pdf', 200], [origin + '/untitled', 200],
  ]);
});

test('max URLs counts the seed', async () => {
  const { pages } = JSON.parse(await run(0, 'crawl', origin + '/', '--max-urls', '1', '--no-link-checks', '--json'));
  assert.deepEqual(pages.map(p => p.url), [origin + '/']);
});

test('audit reports a missing title only on the untitled HTML page', async () => {
  const { pages, issues } = JSON.parse(await run(0, 'audit', origin + '/', '--no-link-checks', '--json'));
  assert.ok(pages.some(p => p.url === origin + '/guide.pdf' && p.statusCode === 200));
  const issue = issues.find(i => i.id === 'missing_title');
  assert.equal(issue.title, 'Missing Title');
  assert.equal(issue.severity, 'critical');
  assert.deepEqual(issue.affectedUrls, [origin + '/untitled']);
});

test('audit returns its report with exit code 2 when a critical issue is found', async () => {
  const json = await run(2, 'audit', origin + '/untitled', '--fail-on', 'critical', '--json', '--no-link-checks');
  assert.ok(JSON.parse(json).issues.some(i => i.id === 'missing_title'));
});

test('audit cannot pass a CI check when the crawl only contains redirects', async () => {
  await run(1, 'audit', origin + '/redirect', '--max-urls=1', '--fail-on', 'critical', '--no-link-checks');
  const report = JSON.parse(await run(0, 'crawl', origin + '/redirect', '--max-urls=1', '--json', '--no-link-checks'));
  assert.equal(report.pages[0].statusCode, 301);
});

test('a start URL that redirects to another origin of the site crawls that origin', async () => {
  const { pages } = JSON.parse(await run(0, 'crawl', apex + '/', '--no-link-checks', '--json'));
  assert.deepEqual(pages.map(p => [p.url, p.statusCode, p.crawlDepth]).sort(), [
    [apex + '/', 301, 0], [origin + '/', 200, 0], [origin + '/guide.pdf', 200, 1],
    [origin + '/leaf', 200, 2], [origin + '/untitled', 200, 1],
  ].sort());
  assert.ok(requests.includes('/robots.txt') && !requests.includes('/private'), 'uses the robots.txt of the landing origin');
});

test('a page that answers 503 once is crawled on the retry', async () => {
  const { pages } = JSON.parse(await run(0, 'crawl', origin + '/busy', '--no-link-checks', '--json'));
  assert.equal(pages.find(p => p.url === origin + '/busy').title, 'Recovered');
  assert.ok(pages.some(p => p.url === origin + '/leaf'));
});

test('reads the declared charset and the X-Robots-Tag header', async () => {
  const latin = JSON.parse(await run(0, 'crawl', origin + '/latin', '--no-link-checks', '--json'));
  assert.equal(latin.pages[0].title, 'Caf\u00e9');
  const blocked = JSON.parse(await run(0, 'audit', origin + '/blocked-by-header', '--no-link-checks', '--json'));
  assert.equal(Boolean(blocked.pages[0].isIndexable), false);
  assert.ok(blocked.issues.some(i => i.id === 'noindex'));
});

test('audit succeeds below the critical threshold', async () => {
  await run(0, 'audit', origin + '/leaf', '--fail-on', 'critical', '--no-link-checks');
});

test('audit checks image links by default', async () => {
  await run(0, 'audit', origin + '/', '--max-urls', '1');
  assert.ok(requests.includes('/missing.png'));
});

test('--no-link-checks skips image requests', async () => {
  await run(0, 'audit', origin + '/', '--max-urls', '1', '--no-link-checks');
  assert.ok(!requests.includes('/missing.png'));
});

for (const [flag, value] of [['--max-urls', '0'], ['--depth', '1.5']]) {
  test(`rejects ${flag} ${value} before any request`, async () => {
    await run(1, 'crawl', origin + '/', flag, value);
    assert.deepEqual(requests, []);
  });
}

test('robots.txt blocks a disallowed seed before it is fetched', async () => {
  await run(1, 'crawl', origin + '/private');
  assert.deepEqual(requests, ['/robots.txt']);
});

test('crawl fails when the server drops the connection', async () => {
  await run(1, 'crawl', origin + '/drop', '--no-link-checks');
  assert.ok(requests.includes('/drop'));
});

async function outputPath(t, extension) {
  const dir = await mkdtemp(join(tmpdir(), 'serpent-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'crawl report.' + extension);
}

for (const extension of ['csv', 'xlsx', 'json']) {
  test(`crawl exports a ${extension} report`, async t => {
    const file = await outputPath(t, extension);
    await run(0, 'crawl', origin + '/leaf', '--no-link-checks', '--output', file);
    const data = await readFile(file);
    if (extension === 'csv') assert.ok(data.toString().includes(origin + '/leaf'));
    if (extension === 'xlsx') assert.ok(data.includes('xl/worksheets/sheet1.xml'));
    if (extension === 'json') assert.equal(JSON.parse(data).pages[0].url, origin + '/leaf');
  });
}

test('crawl fails when the output path is a directory', async t => {
  const file = await outputPath(t, 'csv');
  await mkdir(file);
  await run(1, 'crawl', origin + '/leaf', '--no-link-checks', '--output', file);
});
