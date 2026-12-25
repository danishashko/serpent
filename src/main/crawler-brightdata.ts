import axios from 'axios';
import * as cheerio from 'cheerio';
import { chromium, Browser, Response } from 'playwright-core';
import { URL } from 'url';
import { createHash } from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { CrawlConfig, PageData, LinkData, ImageData } from '../types/index';
import { CrawlResult, MAX_BODY_TEXT_CHARS } from './crawler-local';
import { simhash64 } from './simhash';
import { extractUncrawlableLinks } from './uncrawlable-links';
import { auditAccessibility, countByImpact } from './accessibility';
import { countTitles, decodeHtml, documentBase, isPageIndexable, pointsElsewhere, readCanonical, readRobotsDirectives, visibleText, type ResponseHeaders } from './page-signals';

// Attribute precedence for resolving an <img>'s real URL. Lazy-load plugins
// (WP Rocket, lazysizes, jQuery Lazy Load) put an inert placeholder in `src`
// and the real URL in one of these — but a legacy/misconfigured setup can
// reverse that, so each candidate is tried in order and skipped if it
// resolves to a data: URI rather than committing to the first one present.
const IMAGE_SRC_ATTRS = ['data-lazy-src', 'data-src', 'data-original', 'src'];

const BD_ENDPOINT = 'https://api.brightdata.com/request';

/**
 * Web Unlocker solves the target's bot check before it answers, and on a
 * protected site that alone can take 40 seconds or more. A shorter limit turns
 * pages Bright Data would have delivered into failed rows.
 */
export const BD_UNLOCKER_MIN_TIMEOUT_MS = 90_000;
const BD_UNLOCKER_ATTEMPTS = 2;

/**
 * One Web Unlocker request, retried once when the request itself fails (timeout,
 * dropped connection) or when Bright Data gives up on the page. It marks the
 * latter with x-brd-error-code and does not bill it on a standard zone.
 */
export async function postUnlockerRequest(apiKey: string, zone: string, url: string, timeoutMs: number) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await axios.post(
        BD_ENDPOINT,
        {
          zone,
          url,
          // The json format re-encodes the page as UTF-8 and destroys text in any
          // other charset. raw passes the original bytes and headers through.
          format: 'raw',
          country: 'us',
        },
        {
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          timeout: timeoutMs,
          responseType: 'arraybuffer',
          validateStatus: () => true,
        }
      );
      if (attempt >= BD_UNLOCKER_ATTEMPTS || !response.headers?.['x-brd-error-code']) return response;
    } catch (err: unknown) {
      if (attempt >= BD_UNLOCKER_ATTEMPTS) throw err;
    }
  }
}

// Cache zone password to avoid hitting BD API on every request
const zonePasswordCache = new Map<string, { password: string; expiresAt: number }>();
const ZONE_PASSWORD_TTL_MS = 5 * 60 * 1000; // 5 minutes

async function getZonePassword(apiKey: string, zone: string): Promise<string | null> {
  const cached = zonePasswordCache.get(zone);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.password;
  }
  try {
    const res = await axios.get(`https://api.brightdata.com/zone?zone=${zone}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      timeout: 10000,
      validateStatus: () => true,
    });
    if (res.status === 200 && res.data?.password?.[0]) {
      const password = res.data.password[0];
      zonePasswordCache.set(zone, { password, expiresAt: Date.now() + ZONE_PASSWORD_TTL_MS });
      return password;
    }
  } catch {
    // ignore
  }
  return null;
}

export async function crawlPageBrightData(
  url: string,
  crawlId: string,
  depth: number,
  config: CrawlConfig,
  baseOrigin: string,
  apiKey: string,
  zone: string = 'web_unlocker1',
  bdCustomerId?: string | null
): Promise<CrawlResult & { bytesDownloaded: number }> {
  const startTime = Date.now();

  let statusCode: number | null = null;
  let contentType: string | null = null;
  let html = '';
  let responseTimeMs: number | null = null;
  let pageSizeBytes = 0;
  let headers: ResponseHeaders = null;
  const redirectChain: { url: string; statusCode: number }[] = [];

  // ── Proxy mode: when customer ID is provided, route through BD proxy
  //    with maxRedirects:0 so we capture the real 301/302 chain.
  // ──────────────────────────────────────────────────────────────────────
  if (bdCustomerId) {
    try {
      const proxyPass = await getZonePassword(apiKey, zone);
      if (!proxyPass) {
        throw new Error('Failed to fetch zone password for proxy mode');
      }
      const proxyUser = `brd-customer-${bdCustomerId}-zone-${zone}`;
      let currentUrl = url;
      const maxHops = config.followRedirects ? 10 : 0;

      for (let hop = 0; hop <= maxHops; hop++) {
        const resp = await axios.get(currentUrl, {
          proxy: {
            protocol: 'http',
            host: 'brd.superproxy.io',
            port: 22225,
            auth: { username: proxyUser, password: proxyPass },
          },
          timeout: config.timeout || 30000,
          maxRedirects: 0,
          headers: {
            'User-Agent': 'Serpent/1.0 (SEO Crawler; +https://github.com/danishashko/serpent)',
            'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.9',
          },
          responseType: 'arraybuffer', // decoded below, once the charset is known
          validateStatus: () => true,
        });

        const code = resp.status;
        const location = resp.headers['location'] as string | undefined;
        const bdRedirectTo = resp.headers['x-unblocker-redirected-to'] as string | undefined;
        const isRedirect = code >= 300 && code < 400 && location;

        if (isRedirect && hop < maxHops) {
          const nextUrl = new URL(location, currentUrl).toString();
          redirectChain.push({ url: currentUrl, statusCode: code });
          currentUrl = nextUrl;
        } else {
          if (redirectChain.length > 0) {
            redirectChain.push({ url: currentUrl, statusCode: code });
          }
          statusCode = code;
          contentType = resp.headers['content-type'] || 'text/html';
          headers = resp.headers as Record<string, unknown>;
          html = decodeHtml(resp.data, contentType);
          pageSizeBytes = (resp.data as Uint8Array).byteLength;

          // BD follows redirects internally — if x-unblocker-redirected-to is present,
          // the original URL was a redirect even though we see 200.
          if (bdRedirectTo && redirectChain.length === 0 && !isSameUrl(bdRedirectTo, url)) {
            redirectChain.push({ url, statusCode: 301 });
            redirectChain.push({ url: bdRedirectTo, statusCode: 200 });
          }
          break;
        }
      }

      responseTimeMs = Date.now() - startTime;
    } catch (err: unknown) {
      responseTimeMs = Date.now() - startTime;
      statusCode = 0;
    }
  } else {
    // ── REST API mode (detects redirects via x-unblocker-redirected-to header) ─
    try {
      const response = await postUnlockerRequest(
        apiKey,
        zone,
        url,
        Math.max(config.timeout || 0, BD_UNLOCKER_MIN_TIMEOUT_MS)
      );

      responseTimeMs = Date.now() - startTime;

      // The page's own status travels in a header. Without it the answer came from
      // Bright Data itself (a wrong zone or key), and its body is not the page.
      const pageStatus = Number(response.headers['x-brd-status-code']);
      if (response.status === 200 && pageStatus) {
        // When Bright Data gives up it answers 502, which is not the site's
        // status. Its message usually names the real one ("response status was
        // rejected: 403 status code"); a page it could not reach has none.
        const gaveUp = response.headers['x-brd-error-code'];
        const realStatus = String(response.headers['x-brd-error'] ?? '').match(/\b([1-5]\d\d) status code/)?.[1];
        statusCode = gaveUp ? Number(realStatus ?? 0) : pageStatus;
        headers = response.headers as Record<string, unknown>;
        contentType = response.headers['content-type'] || 'text/html';
        html = decodeHtml(response.data, contentType);
        pageSizeBytes = (response.data as Uint8Array).byteLength;

        // BD follows redirects internally. If x-unblocker-redirected-to is present,
        // record the redirect chain even though the status is 200.
        const bdRedirectTo = response.headers['x-unblocker-redirected-to'] as string | undefined;
        if (bdRedirectTo && !isSameUrl(bdRedirectTo, url)) {
          redirectChain.push({ url, statusCode: 301 });
          redirectChain.push({ url: bdRedirectTo, statusCode: 200 });
        }
      } else {
        statusCode = response.status === 200 ? 0 : response.status;
        html = '';
        pageSizeBytes = 0;
      }
    } catch (err: unknown) {
      responseTimeMs = Date.now() - startTime;
      statusCode = 0;
    }
  }

  return buildResultFromHtml(html, url, crawlId, depth, config, baseOrigin, {
    statusCode,
    contentType,
    responseTimeMs,
    pageSizeBytes,
    costUsd: calculateBrightDataCost(),
    headers,
    redirectChain,
  });
}

function isSameUrl(a: string, b: string): boolean {
  try { return new URL(a).href === new URL(b).href; } catch { return a === b; }
}

interface ParseMeta {
  statusCode: number | null;
  contentType: string | null;
  responseTimeMs: number | null;
  pageSizeBytes: number;
  costUsd: number;
  headers: ResponseHeaders;
  redirectChain: CrawlResult['redirectChain'];
}

/**
 * Shared HTML → SEO result parser. Used by both the Web Unlocker (raw HTML)
 * and the Browser API (JS-rendered HTML) crawlers so extraction stays identical
 * regardless of how the markup was fetched.
 */
export function buildResultFromHtml(
  html: string,
  url: string,
  crawlId: string,
  depth: number,
  config: CrawlConfig,
  baseOrigin: string,
  meta: ParseMeta
): CrawlResult & { bytesDownloaded: number } {
  const { responseTimeMs, pageSizeBytes, redirectChain } = meta;
  let { statusCode, contentType, headers } = meta;
  const pageId = uuidv4();
  const links: LinkData[] = [];
  const images: ImageData[] = [];
  const discoveredUrls: string[] = [];
  let uncrawlableOutlinks = 0;
  let bodyText: string | null = null;
  let a11yScore: number | null = null;
  let a11yCritical = 0;
  let a11ySerious = 0;
  let a11yViolations: string | null = null;

  let title: string | null = null;
  let titleLength: number | null = null;
  let titlePixelWidth: number | null = null;
  let titleCount: number | null = null;
  let metaDescription: string | null = null;
  let metaDescLength: number | null = null;
  let metaDescPixelWidth: number | null = null;
  let h1: string | null = null;
  let h2: string | null = null;
  let wordCount: number | null = null;
  let canonicalUrl: string | null = null;
  let isCanonicalized = false;
  let robotsMeta: string | null = null;
  let metaKeywords: string | null = null;
  let h1Count = 0;
  let h2Count = 0;
  let h1Length: number | null = null;
  let h2Length: number | null = null;
  let textRatio: number | null = null;
  const hreflangEntries: { hreflang: string; href: string }[] = [];
  let contentHash: string | null = null;
  let simhash: string | null = null;
  const customExtractionResults: { name: string; selector: string; value: string | null }[] = [];
  // OG / Twitter Card
  let ogTitle: string | null = null;
  let ogDescription: string | null = null;
  let ogImage: string | null = null;
  let ogType: string | null = null;
  let twitterCard: string | null = null;
  let twitterTitle: string | null = null;
  let twitterDescription: string | null = null;
  let twitterImage: string | null = null;
  // Structured Data
  let schemaTypes: string | null = null;
  let schemaJson: string | null = null;
  let schemaErrors: string | null = null;
  let hasStructuredData = false;

  // Same rule as the local engine: a redirect has no content of its own. The
  // destination is queued and gets its own row.
  if (redirectChain.length > 0) {
    statusCode = redirectChain[0].statusCode;
    html = '';
    contentType = null;
    headers = null;
    const finalUrl = redirectChain[redirectChain.length - 1].url;
    try {
      if (new URL(finalUrl).origin === baseOrigin) discoveredUrls.push(finalUrl);
    } catch { /* skip invalid URLs */ }
  }

  if (html) {
    const $ = cheerio.load(html);
    const base = documentBase($, url);
    const AVG_CHAR_PX = 7.2;

    // Same static WCAG pass as the local engine, so a page audited through
    // Bright Data is comparable with one audited locally.
    const a11y = auditAccessibility($);
    a11yScore = a11y.score;
    a11yCritical = countByImpact(a11y.violations, 'critical');
    a11ySerious = countByImpact(a11y.violations, 'serious');
    a11yViolations = a11y.violations.length > 0 ? JSON.stringify(a11y.violations) : null;

    if (config.extractTitles) {
      title = $('title').first().text().trim() || null;
      titleCount = countTitles($);
      if (title) {
        titleLength = title.length;
        titlePixelWidth = Math.round(title.length * AVG_CHAR_PX);
      }
    }

    if (config.extractMeta) {
      metaDescription = $('meta[name="description" i]').attr('content')?.trim() || null;
      if (metaDescription) {
        metaDescLength = metaDescription.length;
        metaDescPixelWidth = Math.round(metaDescription.length * AVG_CHAR_PX);
      }
      robotsMeta = readRobotsDirectives($, headers);
      metaKeywords = $('meta[name="keywords" i]').attr('content')?.trim() || null;
    }

    // Open Graph meta tags
    ogTitle = $('meta[property="og:title"]').attr('content')?.trim() || null;
    ogDescription = $('meta[property="og:description"]').attr('content')?.trim() || null;
    ogImage = $('meta[property="og:image"]').attr('content')?.trim() || null;
    ogType = $('meta[property="og:type"]').attr('content')?.trim() || null;

    // Twitter Card meta tags
    twitterCard = $('meta[name="twitter:card" i]').attr('content')?.trim() || null;
    twitterTitle = $('meta[name="twitter:title" i]').attr('content')?.trim() || null;
    twitterDescription = $('meta[name="twitter:description" i]').attr('content')?.trim() || null;
    twitterImage = $('meta[name="twitter:image" i]').attr('content')?.trim() || null;

    if (config.extractHeadings) {
      h1 = $('h1').first().text().trim() || null;
      h2 = $('h2').first().text().trim() || null;
      h1Count = $('h1').length;
      h2Count = $('h2').length;
      h1Length = h1 ? h1.length : null;
      h2Length = h2 ? h2.length : null;
    }

    if (config.extractCanonicals) {
      canonicalUrl = readCanonical($, headers);
      isCanonicalized = pointsElsewhere(canonicalUrl, url, base);
    }

    const normalizedBody = visibleText($);
    wordCount = normalizedBody.split(' ').filter(w => w.length > 0).length;
    textRatio = html.length > 0 ? Math.round((normalizedBody.length / html.length) * 100 * 10) / 10 : null;
    if (config.extractBodyText) {
      bodyText = normalizedBody.slice(0, MAX_BODY_TEXT_CHARS) || null;
    }

    if (config.extractLinks) {
      $('a[href]').each((_i, el) => {
        const href = $(el).attr('href')?.trim();
        if (!href || href.startsWith('mailto:') || href.startsWith('tel:') || href.startsWith('javascript:') || href === '#') return;
        try {
          const resolved = new URL(href, base);
          resolved.hash = '';
          const targetUrl = resolved.toString();
          const isInternal = resolved.origin === baseOrigin;
          if (isInternal) discoveredUrls.push(targetUrl);
          links.push({
            id: uuidv4(),
            crawlId,
            sourceUrl: url,
            targetUrl,
            isInternal,
            anchorText: $(el).text().trim() || null,
            relAttr: $(el).attr('rel') || null,
            crawlability: 'crawlable',
            uncrawlableReason: null,
          });
        } catch {
          // skip
        }
      });

      // Reported only — never added to discoveredUrls.
      const uncrawlable = extractUncrawlableLinks($, crawlId, url, baseOrigin, base);
      links.push(...uncrawlable);
      uncrawlableOutlinks = uncrawlable.filter(l => l.isInternal).length;
    }

    if (config.extractImages) {
      $('img').each((_i, el) => {
        let resolvedSrc: string | null = null;
        for (const attr of IMAGE_SRC_ATTRS) {
          const raw = $(el).attr(attr)?.trim();
          if (!raw) continue;
          try {
            const candidate = new URL(raw, base).toString();
            if (!candidate.startsWith('data:')) { resolvedSrc = candidate; break; }
          } catch {
            // invalid URL in this candidate — try the next one
          }
        }
        if (!resolvedSrc) return; // every candidate was missing, invalid, or a data: URI
        const imgSrc = resolvedSrc;
        const ext = imgSrc.split('.').pop()?.split('?')[0]?.toLowerCase() ?? '';
        images.push({
          id: uuidv4(),
          crawlId,
          pageUrl: url,
          imageUrl: imgSrc,
          altText: $(el).attr('alt') ?? null,
          format: ['jpg','jpeg','png','gif','webp','avif','svg','bmp','ico'].includes(ext) ? ext : null,
          hasWidth: !!$(el).attr('width'),
          hasHeight: !!$(el).attr('height'),
          isLazy: $(el).attr('loading') === 'lazy',
        });
      });
    }

    // Hreflang
    if (config.extractHreflang) {
      $('link[rel="alternate"][hreflang]').each((_i, el) => {
        const lang = $(el).attr('hreflang')?.trim();
        const href = $(el).attr('href')?.trim();
        if (lang && href) {
          try {
            const resolvedHref = new URL(href, base).toString();
            hreflangEntries.push({ hreflang: lang, href: resolvedHref });
          } catch {
            hreflangEntries.push({ hreflang: lang, href: href });
          }
        }
      });
    }

    // Content hash (SHA-256 of normalized body text)
    if (normalizedBody.length > 0) {
      contentHash = createHash('sha256').update(normalizedBody).digest('hex');
      simhash = simhash64(normalizedBody);
    }

    // Structured Data extraction (JSON-LD + Microdata)
    {
      const jsonLdBlocks: unknown[] = [];
      const schemaTypeSet = new Set<string>();
      const errors: string[] = [];

      $('script[type="application/ld+json"]').each((_i, el) => {
        const raw = $(el).html();
        if (!raw) return;
        try {
          const parsed = JSON.parse(raw);
          jsonLdBlocks.push(parsed);
          const extractTypes = (obj: Record<string, unknown>) => {
            if (obj['@type']) {
              const t = obj['@type'];
              if (Array.isArray(t)) t.forEach((v: string) => schemaTypeSet.add(v));
              else schemaTypeSet.add(t as string);
            }
            if (Array.isArray(obj['@graph'])) {
              for (const item of obj['@graph']) {
                if (item && typeof item === 'object') extractTypes(item as Record<string, unknown>);
              }
            }
          };
          if (Array.isArray(parsed)) {
            for (const item of parsed) {
              if (item && typeof item === 'object') extractTypes(item as Record<string, unknown>);
            }
          } else if (parsed && typeof parsed === 'object') {
            extractTypes(parsed as Record<string, unknown>);
          }
        } catch (e) {
          errors.push(`JSON-LD parse error: ${(e as Error).message}`);
        }
      });

      $('[itemscope]').each((_i, el) => {
        const itemtype = $(el).attr('itemtype')?.trim();
        if (itemtype) {
          const typeName = itemtype.split('/').pop();
          if (typeName) schemaTypeSet.add(typeName);
        }
      });

      if (schemaTypeSet.size > 0 || jsonLdBlocks.length > 0) {
        hasStructuredData = true;
        schemaTypes = schemaTypeSet.size > 0 ? Array.from(schemaTypeSet).join(',') : null;
        schemaJson = jsonLdBlocks.length > 0 ? JSON.stringify(jsonLdBlocks) : null;
      }
      if (errors.length > 0) {
        schemaErrors = errors.join('; ');
      }
    }

    // Custom CSS extraction
    if (config.customExtractions && config.customExtractions.length > 0) {
      for (const rule of config.customExtractions) {
        try {
          const matched = $(rule.selector);
          const value = matched.length > 0 ? matched.first().text().trim() || matched.first().attr('content') || null : null;
          customExtractionResults.push({ name: rule.name, selector: rule.selector, value });
        } catch {
          customExtractionResults.push({ name: rule.name, selector: rule.selector, value: null });
        }
      }
    }
  }

  // The header also applies to files without markup, and when meta extraction is off.
  robotsMeta ??= readRobotsDirectives(null, headers);
  const isIndexable = isPageIndexable(statusCode, isCanonicalized, robotsMeta);

  const costUsd = meta.costUsd;

  const page: PageData = {
    id: pageId,
    crawlId,
    url,
    statusCode,
    contentType,
    title,
    titleLength,
    titlePixelWidth,
    titleCount,
    metaDescription,
    metaDescLength,
    metaDescPixelWidth,
    h1,
    h2,
    wordCount,
    canonicalUrl,
    isCanonicalized,
    isIndexable,
    responseTimeMs,
    pageSizeBytes,
    crawlDepth: depth,
    costUsd,
    createdAt: new Date().toISOString(),
    contentHash,
    h1Length,
    h2Length,
    h1Count,
    h2Count,
    robotsDirectives: robotsMeta,
    metaKeywords,
    textRatio,
    ogTitle,
    ogDescription,
    ogImage,
    ogType,
    twitterCard,
    twitterTitle,
    twitterDescription,
    twitterImage,
    schemaTypes,
    schemaJson,
    schemaErrors,
    hasStructuredData,
    hasHSTS: false,
    hasCSP: false,
    xFrameOptions: null,
    xContentTypeOptions: null,
    imageCount: images.length,
    linkScore: 0,
    simhash,
    uncrawlableOutlinks,
    a11yScore,
    a11yCritical,
    a11ySerious,
    a11yViolations,
    bodyText,
  };

  return { page, links, images, discoveredUrls, redirectChain, hreflang: hreflangEntries, contentHash, customExtractions: customExtractionResults, bytesDownloaded: pageSizeBytes };
}

/** Bright Data Web Unlocker pay-as-you-go pricing: $1.50 per 1,000 requests */
export function calculateBrightDataCost(): number {
  return 0.0015; // $0.0015 per request (CPM model)
}

export async function testBrightDataConnection(apiKey: string, zone: string): Promise<boolean> {
  try {
    const response = await axios.post(
      BD_ENDPOINT,
      { zone, url: 'https://lumtest.com/myip.json', format: 'json' },
      {
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        timeout: 15000,
        validateStatus: () => true,
      }
    );
    return response.status === 200;
  } catch {
    return false;
  }
}

const BD_BROWSER_HOST = 'brd.superproxy.io:9222';

export type BrowserAuthResult = { auth: string } | { error: string };

let bdCustomerCache: { apiKey: string; customer: string } | null = null;

async function getCustomerId(apiKey: string): Promise<string | null> {
  if (bdCustomerCache && bdCustomerCache.apiKey === apiKey) return bdCustomerCache.customer;
  try {
    const res = await axios.get('https://api.brightdata.com/status', {
      headers: { Authorization: `Bearer ${apiKey}` },
      timeout: 10000,
      validateStatus: () => true,
    });
    const customer = res.status === 200 ? res.data?.customer : null;
    if (typeof customer === 'string' && customer) {
      bdCustomerCache = { apiKey, customer };
      return customer;
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * The Browser API setting holds either the full login ("USER:PASS") or just a
 * zone name. A zone name is turned into the login with the Bright Data API key,
 * so nobody has to copy a customer ID and a zone password by hand.
 */
export async function resolveBrowserAuth(stored: string, apiKey: string | null): Promise<BrowserAuthResult> {
  const value = stored.trim();
  if (value.includes(':')) return { auth: value };
  if (!/^[A-Za-z0-9_]+$/.test(value)) {
    return { error: 'Enter a Browser API zone name, or the full login as USER:PASS.' };
  }
  if (!apiKey) {
    return { error: 'A Browser API zone name needs your Bright Data API key. Add the key in Settings, or enter the full login as USER:PASS.' };
  }
  const customer = await getCustomerId(apiKey);
  if (!customer) {
    return { error: 'Bright Data did not accept the API key, so the Browser API login could not be built.' };
  }
  const password = await getZonePassword(apiKey, value);
  if (!password) {
    return { error: `Bright Data has no zone named "${value}" on this account.` };
  }
  return { auth: `brd-customer-${customer}-zone-${value}:${password}` };
}

/**
 * Bright Data Browser API (Scraping Browser) cost estimate.
 * Browser API bills per GB of traffic (~$8/GB). We approximate per page from
 * the rendered HTML size, with a small floor so blocked/empty pages still
 * register a non-zero spend.
 */
export function calculateBrightDataBrowserCost(bytesDownloaded: number): number {
  const GB = 1024 * 1024 * 1024;
  const PRICE_PER_GB = 8.0;
  const est = (bytesDownloaded / GB) * PRICE_PER_GB;
  return Math.max(est, 0.002);
}

/**
 * Crawl a single page through Bright Data's Browser API (Scraping Browser).
 * Connects to a remote headful Chromium over CDP, fully renders JS/SPA content,
 * then reuses the shared parser. `auth` is the zone "USER:PASS" string.
 */
export async function crawlPageBrightDataBrowser(
  url: string,
  crawlId: string,
  depth: number,
  config: CrawlConfig,
  baseOrigin: string,
  auth: string
): Promise<CrawlResult & { bytesDownloaded: number }> {
  const startTime = Date.now();
  const endpoint = `wss://${auth}@${BD_BROWSER_HOST}`;

  let statusCode: number | null = null;
  let contentType: string | null = null;
  let html = '';
  let headers: ResponseHeaders = null;
  let redirectChain: CrawlResult['redirectChain'] = [];
  let responseTimeMs: number | null = null;
  let browser: Browser | null = null;

  try {
    browser = await chromium.connectOverCDP(endpoint, { timeout: 60000 });
    const context = browser.contexts()[0] ?? (await browser.newContext());
    const page = await context.newPage();
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 120000 });
    statusCode = response?.status() ?? null;
    if (response) {
      const received = await response.allHeaders();
      headers = received;
      contentType = received['content-type'] ?? 'text/html';
      redirectChain = await redirectHops(response);
    }
    html = await page.content();
    responseTimeMs = Date.now() - startTime;
  } catch {
    responseTimeMs = Date.now() - startTime;
    statusCode = statusCode ?? 0;
  } finally {
    if (browser) {
      try {
        await browser.close();
      } catch {
        /* ignore */
      }
    }
  }

  const pageSizeBytes = Buffer.byteLength(html, 'utf8');
  return buildResultFromHtml(html, url, crawlId, depth, config, baseOrigin, {
    statusCode,
    contentType,
    responseTimeMs,
    pageSizeBytes,
    costUsd: calculateBrightDataBrowserCost(pageSizeBytes),
    headers,
    redirectChain,
  });
}

/** The redirects a browser followed to reach this response, ending with the landing page. Empty when there were none. */
export async function redirectHops(response: Response): Promise<CrawlResult['redirectChain']> {
  const hops: CrawlResult['redirectChain'] = [];
  for (let req = response.request().redirectedFrom(); req; req = req.redirectedFrom()) {
    hops.unshift({ url: req.url(), statusCode: (await req.response())?.status() ?? 302 });
  }
  if (hops.length > 0) hops.push({ url: response.url(), statusCode: response.status() });
  return hops;
}

/** Validate Browser API credentials by opening a remote session and loading a page. */
export async function testBrightDataBrowserConnection(auth: string): Promise<boolean> {
  if (!auth || !auth.includes(':')) return false;
  const endpoint = `wss://${auth}@${BD_BROWSER_HOST}`;
  let browser: Browser | null = null;
  try {
    browser = await chromium.connectOverCDP(endpoint, { timeout: 30000 });
    const context = browser.contexts()[0] ?? (await browser.newContext());
    const page = await context.newPage();
    await page.goto('https://example.com', { waitUntil: 'domcontentloaded', timeout: 60000 });
    return true;
  } catch {
    return false;
  } finally {
    if (browser) {
      try {
        await browser.close();
      } catch {
        /* ignore */
      }
    }
  }
}
