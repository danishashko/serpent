/** Redirecting start URLs and busy pages, driven through the orchestrator with a fake network. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CrawlConfig } from '../types/index';

vi.mock('axios');

type Reply = { status: number; headers?: Record<string, string>; data?: string };
let routes: Record<string, Reply | (() => Reply)>;
let sent: { url: string; headers: Record<string, string> }[];
let Orchestrator: typeof import('../main/crawler-orchestrator').CrawlOrchestrator;
let db: typeof import('../main/database');
let handle: ReturnType<typeof import('../main/database').initDatabase>;

beforeAll(async () => {
  vi.resetModules();
  const axios = (await import('axios')).default;
  vi.mocked(axios.get).mockImplementation(async (url: string, options?: { headers?: unknown }) => {
    sent.push({ url, headers: (options?.headers ?? {}) as Record<string, string> });
    const route = routes[url];
    const reply = typeof route === 'function' ? route() : route ?? { status: 404 };
    return { data: '', ...reply, headers: { 'content-type': 'text/html', ...reply.headers } } as never;
  });
  db = await import('../main/database');
  ({ CrawlOrchestrator: Orchestrator } = await import('../main/crawler-orchestrator'));
});
afterAll(() => { vi.doUnmock('axios'); vi.resetModules(); });
beforeEach(() => { sent = []; handle = db.initDatabase(':memory:'); });
afterEach(() => { handle.close(); });

const config = (over: Partial<CrawlConfig> = {}): CrawlConfig => ({
  startUrl: 'https://example.com', engine: 'local', mode: 'spider', storageMode: 'database',
  maxUrls: 20, maxDepth: 3, concurrency: 1, timeout: 1000, maxCostUsd: 0, respectRobots: true,
  followRedirects: true, restrictToSubdomain: false, extractTitles: true, extractMeta: true,
  extractHeadings: true, extractImages: true, extractLinks: true, extractCanonicals: true, ...over,
});
const to = (Location: string): Reply => ({ status: 301, headers: { location: Location } });
const html = (data: string): Reply => ({ status: 200, data });

async function crawl(over: Partial<CrawlConfig> = {}) {
  const orchestrator = new Orchestrator();
  const done = new Promise<string>(resolve => orchestrator.once('complete', resolve));
  await orchestrator.startCrawl(config(over));
  const id = await done;
  return db.getPagesByCrawl(id).map(p => [p.statusCode, p.url]);
}

describe('redirecting start URL', () => {
  beforeEach(() => {
    routes = {
      'https://example.com/': to('https://www.example.com/'),
      'https://www.example.com/robots.txt': { status: 200, data: 'User-agent: *\nDisallow: /secret\n' },
      'https://www.example.com/': html('<a href="/a">a</a><a href="/secret">s</a><a href="https://example.com/old">o</a>'),
      'https://www.example.com/a': html('<title>A</title>'),
    };
  });

  it('crawls the site it lands on, under that origin and its robots.txt', async () => {
    expect(await crawl()).toEqual([
      [301, 'https://example.com/'], [200, 'https://www.example.com/'], [200, 'https://www.example.com/a'],
    ]);
  });

  it('does not wander to an unrelated domain', async () => {
    routes['https://example.com/'] = to('https://elsewhere.test/');
    routes['https://elsewhere.test/'] = html('<a href="/x">x</a>');
    expect(await crawl()).toEqual([[301, 'https://example.com/']]);
  });

  it('does not hand basic auth to the host it lands on', async () => {
    await crawl({ authUser: 'user', authPass: 'secret' });
    const auth = (host: string) => sent.filter(r => new URL(r.url).host === host && r.headers.Authorization).length;
    expect(auth('example.com')).toBe(1);
    expect(auth('www.example.com')).toBe(0);
  });

  it('resumes on the origin the crawl had moved to', async () => {
    const id = 'interrupted';
    db.insertCrawl({ id, mode: 'local', startUrl: 'https://example.com', startTime: new Date().toISOString(), endTime: null, status: 'paused', configJson: JSON.stringify(config()), totalUrls: 1, completedUrls: 1, totalSpendUsd: 0, locked: false });
    db.insertPage({ id: 'p', crawlId: id, url: 'https://example.com/', statusCode: 301, crawlDepth: 0, costUsd: 0, createdAt: new Date().toISOString(), h1Count: 0, h2Count: 0, imageCount: 0, linkScore: 0 } as never);
    db.insertRedirects([{ id: 'r', crawlId: id, sourceUrl: 'https://example.com/', targetUrl: 'https://www.example.com/', statusCode: 301, hopNumber: 0, finalUrl: 'https://www.example.com/' }]);
    const orchestrator = new Orchestrator();
    const done = new Promise(resolve => orchestrator.once('complete', resolve));
    expect(await orchestrator.resumeIncompleteCrawl()).toBe(id);
    await done;
    expect(db.getCrawledUrls(id).sort()).toEqual(['https://example.com/', 'https://www.example.com/', 'https://www.example.com/a']);
  });
});

describe('busy pages', () => {
  const busy: Reply = { status: 429, headers: { 'retry-after': '0' } };

  it('retries, then keeps the good answer', async () => {
    let hits = 0;
    routes = { 'https://example.com/': () => (++hits < 3 ? busy : html('<title>Up</title>')) };
    expect(await crawl()).toEqual([[200, 'https://example.com/']]);
    expect(hits).toBe(3);
  });

  it('reports the status when the page stays busy, and stops retrying a site that is always busy', async () => {
    const links = Array.from({ length: 10 }, (_, i) => `<a href="/${i}">x</a>`).join('');
    routes = { 'https://example.com/': html(links) };
    for (let i = 0; i < 10; i++) routes[`https://example.com/${i}`] = busy;
    const pages = await crawl();
    expect(pages.filter(([status]) => status === 429)).toHaveLength(10);
    // Five pages get three attempts each, the other five get one.
    expect(sent.filter(r => /\/\d$/.test(r.url))).toHaveLength(20);
  });

  it('does not wait when the server asks for a long pause', async () => {
    routes = { 'https://example.com/': { status: 503, headers: { 'retry-after': '3600' } } };
    expect(await crawl()).toEqual([[503, 'https://example.com/']]);
    expect(sent.filter(r => r.url === 'https://example.com/')).toHaveLength(1);
  });
});
