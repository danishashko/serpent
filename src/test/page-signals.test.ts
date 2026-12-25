import { describe, expect, it } from 'vitest';
import * as cheerio from 'cheerio';
import {
  countTitles, decodeHtml, documentBase, isPageIndexable, pointsElsewhere,
  readCanonical, readRobotsDirectives, visibleText,
} from '../main/page-signals';
import { buildResultFromHtml, redirectHops } from '../main/crawler-brightdata';
import { retryDelayMs } from '../main/crawler-orchestrator';
import { isSameSite } from '../main/crawl-filters';
import { buildExecutiveSummary } from '../main/report-generator';
import { computeIssues } from '../renderer/lib/issues-detector';
import { hasRobotsDirective, type CrawlConfig, type PageData } from '../types/index';

const PAGE = 'https://example.com/dir/page';
const load = (html: string) => cheerio.load(html);

describe('robots directives', () => {
  it.each([
    ['noindex', true],
    ['NOINDEX, nofollow', true],
    ['none', true],
    ['noindex nofollow', true],
    ['max-image-preview:large noindex', true],
    ['index, follow, max-image-preview:none', false],
    ['max-image-preview: none', false],
    ['index', false],
    [null, false],
  ])('%s blocks indexing: %s', (value, expected) => {
    expect(hasRobotsDirective(value, 'noindex')).toBe(expected);
  });

  it('reads meta names in any case, and the googlebot tag', () => {
    expect(readRobotsDirectives(load('<meta name="ROBOTS" content="NOINDEX">'), null)).toBe('noindex');
    expect(readRobotsDirectives(load('<meta name="googlebot" content="noindex">'), null)).toBe('noindex');
  });

  it.each([
    ['noindex', true],
    ['googlebot: noindex, nofollow', true],
    ['max-snippet: 20, noindex', true],
    ['otherbot: noindex, nofollow', false],
    ['max-image-preview: none', false],
    ['unavailable_after: 25 Jun 2030 15:00:00 PST', false],
  ])('X-Robots-Tag "%s" blocks indexing: %s', (header, expected) => {
    const rules = readRobotsDirectives(null, { 'x-robots-tag': header });
    expect(hasRobotsDirective(rules, 'noindex')).toBe(expected);
  });

  it('merges the tag and the header without repeating a rule', () => {
    const $ = load('<meta name="robots" content="index, nofollow">');
    expect(readRobotsDirectives($, { 'x-robots-tag': 'nofollow, noarchive' })).toBe('index, nofollow, noarchive');
    expect(readRobotsDirectives(load(''), {})).toBeNull();
  });
});

describe('decodeHtml', () => {
  const latin = Buffer.from('<title>Café</title>', 'latin1');
  it('follows the header, then the meta tag, then guesses', () => {
    expect(decodeHtml(latin, 'text/html; charset=ISO-8859-1')).toContain('Café');
    expect(decodeHtml(Buffer.concat([Buffer.from('<meta charset="iso-8859-1">'), latin]), 'text/html')).toContain('Café');
    expect(decodeHtml(latin, 'text/html')).toContain('Café');
    expect(decodeHtml(Buffer.from('<title>Café</title>'), 'text/html')).toContain('Café');
  });
  it('decodes Hebrew and Japanese legacy encodings', () => {
    expect(decodeHtml(Buffer.from([0xf9, 0xec, 0xe5, 0xed]), 'text/html; charset=windows-1255')).toBe('שלום');
    expect(decodeHtml(Buffer.from([0x93, 0xfa, 0x96, 0x7b]), 'text/html; charset=Shift_JIS')).toBe('日本');
  });
  it('survives an unknown charset, a false UTF-16 claim, a string and an empty body', () => {
    expect(decodeHtml(Buffer.from('ok'), 'text/html; charset=nonsense')).toBe('ok');
    expect(decodeHtml(Buffer.from('<meta charset="utf-16">ok'), 'text/html')).toContain('ok');
    expect(decodeHtml('already text', null)).toBe('already text');
    expect(decodeHtml(Buffer.alloc(0), 'text/html')).toBe('');
  });
});

describe('base URL and canonical', () => {
  it('resolves against <base href>, ignoring unusable values', () => {
    expect(documentBase(load('<base href="/other/">'), PAGE)).toBe('https://example.com/other/');
    expect(documentBase(load('<base target="_blank">'), PAGE)).toBe(PAGE);
    expect(documentBase(load('<base href="data:text/html,x">'), PAGE)).toBe(PAGE);
  });
  it('reads a Link header with or without quotes, and not another relation', () => {
    expect(readCanonical(load(''), { link: '<https://example.com/a>; rel=canonical' })).toBe('https://example.com/a');
    expect(readCanonical(load(''), { link: '</style.css>; rel=preload, <https://example.com/b>; rel="canonical"' })).toBe('https://example.com/b');
    expect(readCanonical(load('<link rel="canonical" href="/c">'), { link: '</style.css>; rel=preload' })).toBe('/c');
  });
  it('compares canonicals after resolving them', () => {
    expect(pointsElsewhere('/dir/page/', PAGE, PAGE)).toBe(false);
    expect(pointsElsewhere('/dir/else', PAGE, PAGE)).toBe(true);
    expect(isPageIndexable(200, false, 'index')).toBe(true);
    expect(isPageIndexable(200, true, null)).toBe(false);
    expect(isPageIndexable(301, false, null)).toBe(false);
  });
});

describe('visible text and titles', () => {
  it('skips scripts and separates blocks but not inline tags', () => {
    const $ = load('<body><ul><li>one</li><li>two</li></ul><p>un<b>brok</b>en</p>three<br>four<script>var hidden=1</script><style>.x{}</style><noscript><img></noscript></body>');
    expect(visibleText($)).toBe('one two unbroken three four');
  });
  it('handles very deep markup', () => {
    // Deep enough to overflow a recursive walk. htmlparser2, because the default parser is slow at this depth.
    const html = `<body>${'<div>'.repeat(12000)}deep</body>`;
    expect(visibleText(cheerio.load(html, { xml: { xmlMode: false } }))).toBe('deep');
  }, 30_000);
  it('does not count an svg title', () => {
    expect(countTitles(load('<title>Page</title><svg><title>Icon</title></svg>'))).toBe(1);
    expect(countTitles(load('<head><title>A</title><title>B</title></head>'))).toBe(2);
  });
});

describe('retry and same-site rules', () => {
  it('honours a short Retry-After, backs off without one, and gives up on a long one', () => {
    const now = Date.parse('2026-12-25T10:00:00Z');
    expect(retryDelayMs('2', 0)).toBe(2000);
    expect(retryDelayMs(undefined, 0)).toBe(1000);
    expect(retryDelayMs('garbage', 1)).toBe(2000);
    expect(retryDelayMs('3600', 0)).toBeNull();
    expect(retryDelayMs('Fri, 25 Dec 2026 10:00:05 GMT', 0, now)).toBe(5000);
    expect(retryDelayMs('Fri, 25 Dec 2026 09:00:00 GMT', 0, now)).toBe(0);
  });
  it.each([
    ['http://example.com', 'https://www.example.com/', true],
    ['https://www.example.com', 'https://shop.example.com/', true],
    ['https://example.com', 'https://notexample.com/', false],
    ['https://example.com', 'https://example.org/', false],
  ])('%s and %s are one site: %s', (a, b, expected) => {
    expect(isSameSite(a, b)).toBe(expected);
  });
});

describe('Bright Data engine', () => {
  const config = { extractTitles: true, extractMeta: true, extractHeadings: true, extractImages: true, extractLinks: true, extractCanonicals: true } as CrawlConfig;
  const meta = { statusCode: 200, contentType: 'text/html', responseTimeMs: 1, pageSizeBytes: 1, costUsd: 0, headers: null, redirectChain: [] };
  const parse = (html: string, over = {}) => buildResultFromHtml(html, PAGE, 'c', 0, config, 'https://example.com', { ...meta, ...over });

  it('applies the shared rules', () => {
    expect(parse('<meta name="robots" content="max-image-preview:none">').page.isIndexable).toBe(true);
    expect(parse('<title>x</title>', { headers: { 'x-robots-tag': 'noindex' } }).page.isIndexable).toBe(false);
    expect(parse('<link rel="canonical" href="/dir/page">').page.isCanonicalized).toBe(false);
    expect(parse('<base href="/other/"><a href="x">x</a>').discoveredUrls).toEqual(['https://example.com/other/x']);
  });

  it('records a redirect without the content of its destination, and queues the destination', () => {
    const result = parse('<title>Destination</title>', {
      redirectChain: [{ url: PAGE, statusCode: 301 }, { url: 'https://example.com/new', statusCode: 200 }],
    });
    expect(result.page).toMatchObject({ statusCode: 301, title: null, isIndexable: false });
    expect(result.discoveredUrls).toEqual(['https://example.com/new']);
  });

  it('rebuilds the chain a remote browser followed', async () => {
    const hop = (url: string, status: number, from: unknown = null) => ({ url: () => url, redirectedFrom: () => from, response: async () => ({ status: () => status }) });
    const last = hop('https://c/', 200, hop('https://b/', 302, hop('https://a/', 301)));
    const response = { request: () => last, url: () => 'https://c/', status: () => 200 };
    expect(await redirectHops(response as never)).toEqual([
      { url: 'https://a/', statusCode: 301 }, { url: 'https://b/', statusCode: 302 }, { url: 'https://c/', statusCode: 200 },
    ]);
    const direct = { request: () => hop('https://c/', 200), url: () => 'https://c/', status: () => 200 };
    expect(await redirectHops(direct as never)).toEqual([]);
  });
});

describe('reporting', () => {
  it('flags several title tags', () => {
    const page = { url: PAGE, statusCode: 200, contentType: 'text/html', title: 'A', titleCount: 2 } as PageData;
    expect(computeIssues([page]).some(i => i.id === 'multiple_titles')).toBe(true);
    expect(computeIssues([{ ...page, titleCount: 1 }]).some(i => i.id === 'multiple_titles')).toBe(false);
  });

  it('says an analysis was not run instead of scoring it zero', () => {
    const data = { config: {}, pages: [], links: [], images: [], geoScores: [], perfScores: [] };
    const empty = buildExecutiveSummary(data as never);
    expect(empty.match(/Not run/g)).toHaveLength(2);
    expect(empty).not.toContain('0/100');
    const scored = buildExecutiveSummary({ ...data, geoScores: [{ overallScore: 0 }], perfScores: [{ overallScore: 81 }] } as never);
    expect(scored).toContain('0/100');
    expect(scored).toContain('81/100');
  });
});
