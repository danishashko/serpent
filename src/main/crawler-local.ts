import axios, { AxiosResponse } from 'axios';
import * as cheerio from 'cheerio';
import { URL } from 'url';
import { createHash } from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { PageData, LinkData, ImageData, CrawlConfig } from '../types/index';
import { SimpleCookieJar } from './crawl-filters';
import { simhash64 } from './simhash';
import { extractUncrawlableLinks } from './uncrawlable-links';
import { auditAccessibility, countByImpact } from './accessibility';
import { countTitles, decodeHtml, documentBase, isPageIndexable, pointsElsewhere, readCanonical, readRobotsDirectives, visibleText } from './page-signals';

// Approximate pixel widths per character (Arial 13px, common browser default)
const AVG_CHAR_PX = 7.2;

// Cap response bodies so a crawled URL serving a huge file (video, archive,
// gzip bomb) can't buffer gigabytes into the main process.
const MAX_RESPONSE_BYTES = 25 * 1024 * 1024;

// Cap on stored body text. Embedding models truncate well before this anyway.
export const MAX_BODY_TEXT_CHARS = 10000;

// Attribute precedence for resolving an <img>'s real URL. Lazy-load plugins
// (WP Rocket, lazysizes, jQuery Lazy Load) put an inert placeholder in `src`
// and the real URL in one of these — but a legacy/misconfigured setup can
// reverse that, so each candidate is tried in order and skipped if it
// resolves to a data: URI rather than committing to the first one present.
const IMAGE_SRC_ATTRS = ['data-lazy-src', 'data-src', 'data-original', 'src'];

export const DEFAULT_USER_AGENT = 'Serpent/1.0 (SEO Crawler; +https://github.com/danishashko/serpent)';

/**
 * Basic-auth credentials belong to the host they were entered for. A same-host
 * http→https upgrade keeps them; any other host (or an https→http downgrade)
 * drops them, so a redirect off-site can't hand the password to a third party.
 */
export function isSameAuthScope(scopeUrl: string, targetUrl: string): boolean {
  try {
    const scope = new URL(scopeUrl);
    const target = new URL(targetUrl);
    if (scope.host !== target.host) return false;
    if (scope.protocol === target.protocol) return true;
    return scope.protocol === 'http:' && target.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Request headers for a crawl: UA, custom headers, basic auth, cookies.
 * `authScopeUrl` is the URL the credentials were issued for (defaults to `url`);
 * when following redirects, pass the originally requested URL.
 */
export function buildRequestHeaders(
  config: CrawlConfig,
  url: string,
  cookieJar?: SimpleCookieJar,
  authScopeUrl?: string
): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': config.userAgent?.trim() || DEFAULT_USER_AGENT,
    'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
  };
  for (const h of config.customHeaders ?? []) {
    const name = h.name?.trim();
    if (name && h.value != null) headers[name] = h.value;
  }
  if (config.authUser && isSameAuthScope(authScopeUrl ?? url, url)) {
    headers['Authorization'] =
      'Basic ' + Buffer.from(`${config.authUser}:${config.authPass ?? ''}`).toString('base64');
  }
  const cookie = cookieJar?.getCookieHeader(url);
  if (cookie) headers['Cookie'] = cookie;
  return headers;
}

function estimatePixelWidth(text: string): number {
  return Math.round(text.length * AVG_CHAR_PX);
}

export interface CrawlResult {
  page: PageData;
  links: LinkData[];
  images: ImageData[];
  discoveredUrls: string[];
  redirectChain: { url: string; statusCode: number }[];
  hreflang: { hreflang: string; href: string }[];
  contentHash: string | null;
  customExtractions: { name: string; selector: string; value: string | null }[];
  /** Retry-After header, when the server sent one with a 429 or 503. */
  retryAfter?: string | null;
}

export interface RenderedPage {
  html: string;
  statusCode: number;
  responseTimeMs: number;
  headers: Record<string, string> | null;
  redirectChain?: CrawlResult['redirectChain'];
}

export async function crawlPageLocal(
  url: string,
  crawlId: string,
  depth: number,
  config: CrawlConfig,
  baseOrigin: string,
  cookieJar?: SimpleCookieJar
): Promise<CrawlResult> {
  const startTime = Date.now();
  let statusCode: number | null = null;
  let contentType: string | null = null;
  let html = '';
  let responseTimeMs: number | null = null;
  let pageSizeBytes: number | null = null;

  let response: AxiosResponse | null = null;
  let responseHeaders: Record<string, unknown> | null = null;
  const redirectChain: { url: string; statusCode: number }[] = [];

  if (config.jsRender) {
    try {
      const { fetchRenderedPage } = await import('./renderer-electron');
      const rendered = await fetchRenderedPage(url, config.timeout || 10000, config);
      html = rendered.html;
      statusCode = rendered.statusCode;
      responseTimeMs = rendered.responseTimeMs;
      responseHeaders = rendered.headers;
      contentType = rendered.headers?.['content-type'] || (html ? 'text/html' : null);
      if (rendered.redirectChain) redirectChain.push(...rendered.redirectChain);
      pageSizeBytes = Buffer.byteLength(html, 'utf8');
    } catch {
      responseTimeMs = Date.now() - startTime;
      statusCode = 0;
    }
  } else {
    // --- Standard HTTP fetch via axios, with manual redirect following ---
    try {
      let currentUrl = url;
      const maxHops = config.followRedirects ? 10 : 0;

      for (let hop = 0; hop <= maxHops; hop++) {
        const resp = await axios.get(currentUrl, {
          timeout: config.timeout || 10000,
          maxRedirects: 0,
          maxContentLength: MAX_RESPONSE_BYTES,
          maxBodyLength: MAX_RESPONSE_BYTES,
          headers: buildRequestHeaders(config, currentUrl, cookieJar, url),
          responseType: 'arraybuffer', // decoded below, once the charset is known
          validateStatus: () => true, // Don't throw on 4xx/5xx
        });
        response = resp;
        cookieJar?.storeFromResponse(currentUrl, resp.headers['set-cookie']);

        const code = resp.status;
        const isRedirect = code >= 300 && code < 400 && resp.headers['location'];

        if (isRedirect && hop < maxHops) {
          const location = resp.headers['location'] as string;
          const nextUrl = new URL(location, currentUrl).toString();
          redirectChain.push({ url: currentUrl, statusCode: code });
          currentUrl = nextUrl;
        } else {
          // Final response (or non-redirect)
          if (redirectChain.length > 0) {
            // Record the last hop arriving at final URL
            redirectChain.push({ url: currentUrl, statusCode: code });
          }
          break;
        }
      }

      responseTimeMs = Date.now() - startTime;
      statusCode = response!.status;
      responseHeaders = response!.headers as Record<string, unknown>;
      contentType = response!.headers['content-type'] || null;
      const body = response!.data as Uint8Array | string;
      pageSizeBytes = typeof body === 'string' ? Buffer.byteLength(body, 'utf8') : body.byteLength;
      if (contentType?.toLowerCase().includes('text/html')) html = decodeHtml(body, contentType);
    } catch (err: unknown) {
      responseTimeMs = Date.now() - startTime;
      const axErr = err as { response?: AxiosResponse; code?: string };
      if (axErr.response) {
        statusCode = axErr.response.status;
        contentType = axErr.response.headers['content-type'] || null;
      } else {
        statusCode = 0; // Network error / timeout
      }
    }
  }

  const pageId = uuidv4();
  const links: LinkData[] = [];
  const images: ImageData[] = [];
  const discoveredUrls: string[] = [];
  let uncrawlableOutlinks = 0;
  let storedBodyText: string | null = null;
  let a11yScore: number | null = null;
  let a11yCritical = 0;
  let a11ySerious = 0;
  let a11yViolations: string | null = null;

  // If the URL was redirected, record the redirect status code and skip content
  // parsing — the final destination's HTML belongs to a different URL.
  // The final URL will be enqueued for its own crawl via discoveredUrls.
  if (redirectChain.length > 0) {
    statusCode = redirectChain[0].statusCode;
    html = '';
    contentType = null;
    responseHeaders = null; // these belong to the destination, not to this URL
    pageSizeBytes = 0;
    // Queue the final redirect destination for its own crawl if it's internal
    const finalUrl = redirectChain[redirectChain.length - 1].url;
    try {
      const finalParsed = new URL(finalUrl);
      if (finalParsed.origin === baseOrigin) {
        discoveredUrls.push(finalUrl);
      }
    } catch { /* skip invalid URLs */ }
  }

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

  // Security headers from the HTTP client or renderer
  const hasHSTS = !!responseHeaders?.['strict-transport-security'];
  const hasCSP = !!responseHeaders?.['content-security-policy'];
  const xFrameOptions: string | null = (responseHeaders?.['x-frame-options'] as string) ?? null;
  const xContentTypeOptions: string | null = (responseHeaders?.['x-content-type-options'] as string) ?? null;

  const isHTML = contentType?.toLowerCase().includes('text/html');

  if (html && isHTML) {
    const $ = cheerio.load(html);
    const base = documentBase($, url);
    const bodyText = visibleText($);

    // Static WCAG rules over the same parsed document. Not gated on a config
    // flag: it needs no extra request and no render pass, so the cost is one
    // pass over a tree that is already in memory.
    const a11y = auditAccessibility($);
    a11yScore = a11y.score;
    a11yCritical = countByImpact(a11y.violations, 'critical');
    a11ySerious = countByImpact(a11y.violations, 'serious');
    a11yViolations = a11y.violations.length > 0 ? JSON.stringify(a11y.violations) : null;

    // Title
    if (config.extractTitles) {
      title = $('title').first().text().trim() || null;
      titleCount = countTitles($);
      if (title) {
        titleLength = title.length;
        titlePixelWidth = estimatePixelWidth(title);
      }
    }

    // Meta description
    if (config.extractMeta) {
      metaDescription = $('meta[name="description" i]').attr('content')?.trim() || null;
      if (metaDescription) {
        metaDescLength = metaDescription.length;
        metaDescPixelWidth = estimatePixelWidth(metaDescription);
      }
      robotsMeta = readRobotsDirectives($, responseHeaders);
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

    // Headings
    if (config.extractHeadings) {
      h1 = $('h1').first().text().trim() || null;
      h2 = $('h2').first().text().trim() || null;
      h1Count = $('h1').length;
      h2Count = $('h2').length;
      h1Length = h1 ? h1.length : null;
      h2Length = h2 ? h2.length : null;
    }

    // Canonical
    if (config.extractCanonicals) {
      canonicalUrl = readCanonical($, responseHeaders);
      isCanonicalized = pointsElsewhere(canonicalUrl, url, base);
    }

    // Word count + text ratio
    wordCount = bodyText.split(' ').filter(w => w.length > 0).length;
    textRatio = html.length > 0 ? Math.round((bodyText.length / html.length) * 100 * 10) / 10 : null;

    // Body text is only kept when asked for — it is the single biggest thing we
    // could add to the database, and most crawls never need it.
    if (config.extractBodyText) {
      storedBodyText = bodyText.slice(0, MAX_BODY_TEXT_CHARS) || null;
    }

    // Links
    if (config.extractLinks) {
      $('a[href]').each((_i, el) => {
        const href = $(el).attr('href')?.trim();
        if (!href || href.startsWith('mailto:') || href.startsWith('tel:') || href.startsWith('javascript:') || href === '#') return;

        try {
          const resolved = new URL(href, base);
          // Strip hash
          resolved.hash = '';
          const targetUrl = resolved.toString();
          const isInternal = resolved.origin === baseOrigin;

          if (config.restrictToSubdomain) {
            // Only follow same-hostname links
            if (isInternal) discoveredUrls.push(targetUrl);
          } else {
            if (isInternal) discoveredUrls.push(targetUrl);
          }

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
          // Invalid URL — skip
        }
      });

      // Links that exist in the HTML but don't follow Google's crawlable-link
      // guidance. Reported only — never added to discoveredUrls.
      const uncrawlable = extractUncrawlableLinks($, crawlId, url, baseOrigin, base);
      links.push(...uncrawlable);
      uncrawlableOutlinks = uncrawlable.filter(l => l.isInternal).length;
    }

    // Images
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
        const ext = imgSrc.split('.').pop()?.split('?')[0]?.toLowerCase() ?? null;
        const format = ['jpg', 'jpeg', 'png', 'gif', 'svg', 'webp', 'avif', 'ico', 'bmp', 'tiff'].includes(ext ?? '') ? ext : null;
        images.push({
          id: uuidv4(),
          crawlId,
          pageUrl: url,
          imageUrl: resolvedSrc,
          altText: $(el).attr('alt') ?? null,
          format,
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

    // Content hash (SHA-256 of normalized body text for duplicate detection)
    if (bodyText.length > 0) {
      contentHash = createHash('sha256').update(bodyText).digest('hex');
      simhash = simhash64(bodyText);
    }

    // Structured Data extraction (JSON-LD + Microdata)
    {
      const jsonLdBlocks: unknown[] = [];
      const schemaTypeSet = new Set<string>();
      const errors: string[] = [];

      // JSON-LD
      $('script[type="application/ld+json"]').each((_i, el) => {
        const raw = $(el).html();
        if (!raw) return;
        try {
          const parsed = JSON.parse(raw);
          jsonLdBlocks.push(parsed);
          // Extract @type (can be string or array)
          const extractTypes = (obj: Record<string, unknown>) => {
            if (obj['@type']) {
              const t = obj['@type'];
              if (Array.isArray(t)) t.forEach((v: string) => schemaTypeSet.add(v));
              else schemaTypeSet.add(t as string);
            }
            // Check @graph array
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

      // Microdata
      $('[itemscope]').each((_i, el) => {
        const itemtype = $(el).attr('itemtype')?.trim();
        if (itemtype) {
          // itemtype is usually a full URL like "https://schema.org/Article"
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
  robotsMeta ??= readRobotsDirectives(null, responseHeaders);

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
    isIndexable: isPageIndexable(statusCode, isCanonicalized, robotsMeta),
    responseTimeMs,
    pageSizeBytes,
    crawlDepth: depth,
    costUsd: 0, // Local is free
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
    hasHSTS,
    hasCSP,
    xFrameOptions,
    xContentTypeOptions,
    imageCount: images.length,
    linkScore: 0,
    simhash,
    uncrawlableOutlinks,
    a11yScore,
    a11yCritical,
    a11ySerious,
    a11yViolations,
    bodyText: storedBodyText,
  };

  return { page, links, images, discoveredUrls, redirectChain, hreflang: hreflangEntries, contentHash, customExtractions: customExtractionResults, retryAfter: responseHeaders?.['retry-after'] as string | undefined };
}

export function detectJsHeavySite(html: string): boolean {
  if (!html || html.length > 5000) return false;
  const scriptTagCount = (html.match(/<script/gi) || []).length;
  const bodyContent = html.replace(/<[^>]+>/g, '').trim().length;
  return scriptTagCount > 3 && bodyContent < 200;
}
