// Issue detector catalog. Pure functions over PageData[] — no I/O, no DB.
// Both the renderer (IssuesTab) and the main process (IPC.ISSUES_GET) call
// `computeIssues()` on the same data; the catalog is the single source of truth
// for SEO issue definitions, severity, category and detection logic.
//
// Categories follow common SEO crawler taxonomy where reasonable:
//   page_titles, meta_description, headings, canonicals, directives,
//   response_codes, urls, images, links, security, social, structured_data,
//   content, accessibility, sitemaps.
//
// Each detector returns `true` if the page IS affected by the issue.
// `computeIssues()` builds an IssueInstance per issue id with the list of
// affected URLs.

import type {
  ImageData,
  IssueCategory,
  IssueDefinition,
  IssueInstance,
  IssueSeverity,
  LinkData,
  PageData,
} from '../../types/index';
import { hasRobotsDirective, isGoneStatus, isHtmlPage } from '../../types/index';
import { hammingDistanceHex, NEAR_DUPLICATE_MAX_DISTANCE } from '../../main/simhash';

// Configurable thresholds (mirror SF defaults).
export const TITLE_MAX_LEN = 60;
export const TITLE_MIN_LEN = 30;
export const TITLE_MAX_PIXELS = 561;
export const META_MAX_LEN = 155;
export const META_MIN_LEN = 70;
export const META_MAX_PIXELS = 985;
export const H1_MAX_LEN = 70;
export const URL_MAX_LEN = 115;
export const LOW_WORD_COUNT = 200;
export const A11Y_MIN_SCORE = 70;
// Googlebot reads only the first 2 MB of an HTML document and drops the rest.
// (Google previously documented 15 MB; the figure was corrected to 2 MB.)
export const HTML_MAX_BYTES = 2 * 1024 * 1024;

interface Detector extends IssueDefinition {
  detect: (p: PageData, ctx: DetectContext) => boolean;
  /** Bypasses the HTML-only category gate. Set this on a detector whose
   *  category is HTML-only but whose signal is NOT derived from the page's
   *  own parsed HTML (e.g. a graph-wide metric) — otherwise it would be
   *  silently blinded for every non-HTML resource. */
  anyContentType?: true;
}

export interface DetectContext {
  duplicateTitleUrls: Set<string>;
  duplicateMetaUrls: Set<string>;
  duplicateH1Urls: Set<string>;
  duplicateContentUrls: Set<string>;
  nearDuplicateUrls: Set<string>;
}

// Soft-404 heuristic: a 200 page whose title/H1 reads like an error page.
// Thin-content requirement keeps articles ABOUT 404s from matching.
const NOT_FOUND_RE = /(page|file|document|content)?\s*not\s*found|\berror\s*404\b|\b404\b\s*(error|page)?|(doesn'?t|does not|no longer) exist|no longer available|nothing (was )?found here/i;
export const SOFT_404_MAX_WORDS = 300;

export function looksLikeSoft404(p: PageData): boolean {
  if (p.statusCode !== 200) return false;
  // Belt-and-suspenders: a non-HTML 200 self-gates already (null title/h1
  // never matches NOT_FOUND_RE), but this is a `critical` — make the guard
  // explicit rather than relying on that coincidence.
  if (!isHtmlPage(p)) return false;
  const textMatch = NOT_FOUND_RE.test(p.title ?? '') || NOT_FOUND_RE.test(p.h1 ?? '');
  return textMatch && (p.wordCount ?? 0) < SOFT_404_MAX_WORDS;
}

// ─── Catalog ──────────────────────────────────────────────────────────────────

export const DETECTORS: Detector[] = [
  // ── Response codes
  d('client_error_4xx', 'response_codes', 'critical', 'Client Error (4xx)',
    'Page returned a 4xx HTTP status — broken or unauthorised.',
    (p) => p.statusCode != null && p.statusCode >= 400 && p.statusCode < 500),
  d('server_error_5xx', 'response_codes', 'critical', 'Server Error (5xx)',
    'Page returned a 5xx HTTP status — server-side failure.',
    (p) => p.statusCode != null && p.statusCode >= 500),
  d('redirect_3xx', 'response_codes', 'info', 'Redirect (3xx)',
    'Page returned a 3xx redirect.',
    (p) => p.statusCode != null && p.statusCode >= 300 && p.statusCode < 400),
  d('soft_404', 'response_codes', 'critical', 'Soft 404',
    'Page returns HTTP 200 but its title/H1 reads like a "not found" error — search engines may index an error page.',
    (p) => looksLikeSoft404(p)),

  // ── Page titles
  d('missing_title', 'page_titles', 'critical', 'Missing Title',
    'Page has no <title> tag — major ranking signal.',
    (p) => p.statusCode === 200 && (!p.title || p.title.trim() === '')),
  d('duplicate_title', 'page_titles', 'warning', 'Duplicate Title',
    'Title is reused on another indexable URL.',
    (p, ctx) => p.statusCode === 200 && ctx.duplicateTitleUrls.has(p.url)),
  d('title_too_long', 'page_titles', 'warning', 'Title Over 60 Characters',
    `Titles longer than ${TITLE_MAX_LEN} chars are typically truncated in SERPs.`,
    (p) => p.statusCode === 200 && (p.titleLength ?? 0) > TITLE_MAX_LEN),
  d('title_too_short', 'page_titles', 'opportunity', 'Title Below 30 Characters',
    'Short titles waste available SERP real estate.',
    (p) => p.statusCode === 200 && p.title != null && p.title.trim() !== '' && (p.titleLength ?? 0) < TITLE_MIN_LEN),
  d('title_pixel_overflow', 'page_titles', 'warning', 'Title Pixel Width Over 561px',
    'Title likely truncated by Google due to pixel width.',
    (p) => p.statusCode === 200 && (p.titlePixelWidth ?? 0) > TITLE_MAX_PIXELS),
  d('multiple_titles', 'page_titles', 'warning', 'Multiple Title Tags',
    'Page has more than one <title> — only the first is honoured by Google.',
    (p) => p.statusCode === 200 && (p.titleCount ?? 0) > 1),

  // ── Meta description
  d('missing_meta_description', 'meta_description', 'warning', 'Missing Meta Description',
    'Page has no <meta name="description"> — Google will autogenerate one.',
    (p) => p.statusCode === 200 && (!p.metaDescription || p.metaDescription.trim() === '')),
  d('duplicate_meta_description', 'meta_description', 'warning', 'Duplicate Meta Description',
    'Meta description is reused on another indexable URL.',
    (p, ctx) => p.statusCode === 200 && ctx.duplicateMetaUrls.has(p.url)),
  d('meta_description_too_long', 'meta_description', 'opportunity', 'Meta Description Over 155 Characters',
    `Descriptions longer than ${META_MAX_LEN} chars are usually truncated.`,
    (p) => p.statusCode === 200 && (p.metaDescLength ?? 0) > META_MAX_LEN),
  d('meta_description_too_short', 'meta_description', 'opportunity', 'Meta Description Below 70 Characters',
    'Short meta descriptions miss SERP real estate.',
    (p) => p.statusCode === 200 && p.metaDescription != null && p.metaDescription.trim() !== '' && (p.metaDescLength ?? 0) < META_MIN_LEN),
  d('meta_description_pixel_overflow', 'meta_description', 'opportunity', 'Meta Description Pixel Width Over 985px',
    'Description likely truncated by Google due to pixel width.',
    (p) => p.statusCode === 200 && (p.metaDescPixelWidth ?? 0) > META_MAX_PIXELS),

  // ── Headings
  d('missing_h1', 'headings', 'warning', 'Missing H1',
    'Indexable page has no H1 heading.',
    (p) => p.statusCode === 200 && p.isIndexable && (!p.h1 || p.h1.trim() === '')),
  d('multiple_h1', 'headings', 'opportunity', 'Multiple H1 Tags',
    'Page has more than one <h1> — pick a single primary heading.',
    (p) => p.statusCode === 200 && (p.h1Count ?? 0) > 1),
  d('duplicate_h1', 'headings', 'opportunity', 'Duplicate H1',
    'H1 reused on another indexable URL.',
    (p, ctx) => p.statusCode === 200 && ctx.duplicateH1Urls.has(p.url)),
  d('h1_too_long', 'headings', 'info', 'H1 Over 70 Characters',
    'Long H1s are harder to scan.',
    (p) => p.statusCode === 200 && (p.h1Length ?? 0) > H1_MAX_LEN),
  d('missing_h2', 'headings', 'info', 'Missing H2',
    'Page has no H2 — content structure may be flat.',
    (p) => p.statusCode === 200 && (p.h2Count ?? 0) === 0),

  // ── Canonicals
  d('canonicalised', 'canonicals', 'info', 'Canonicalised',
    'Page declares a canonical pointing to a different URL.',
    (p) => p.statusCode === 200 && p.isCanonicalized),
  d('missing_canonical', 'canonicals', 'opportunity', 'Missing Canonical',
    'Indexable page has no rel="canonical" — risk of duplicate content.',
    (p) => p.statusCode === 200 && p.isIndexable && !p.canonicalUrl),

  // ── Directives
  d('noindex', 'directives', 'info', 'Noindex',
    'Page declares noindex in a robots meta tag or the X-Robots-Tag header (intentional or accidental).',
    (p) => hasRobotsDirective(p.robotsDirectives, 'noindex'),
    true),
  d('nofollow', 'directives', 'info', 'Nofollow',
    'Page declares nofollow in a robots meta tag or the X-Robots-Tag header.',
    (p) => hasRobotsDirective(p.robotsDirectives, 'nofollow'),
    true),

  // ── URLs
  d('url_too_long', 'urls', 'opportunity', 'URL Over 115 Characters',
    `URLs longer than ${URL_MAX_LEN} chars are harder to share and may be truncated.`,
    (p) => p.url.length > URL_MAX_LEN),
  d('url_uppercase', 'urls', 'opportunity', 'URL With Uppercase Characters',
    'URLs with mixed case can cause duplicate-content issues on case-sensitive servers.',
    (p) => /[A-Z]/.test(safePath(p.url))),
  d('url_underscores', 'urls', 'info', 'URL With Underscores',
    'Hyphens are preferred over underscores as word separators.',
    (p) => /_/.test(safePath(p.url))),

  // ── Content
  d('low_word_count', 'content', 'opportunity', 'Low Word Count (<200)',
    `Pages with fewer than ${LOW_WORD_COUNT} words may be considered thin content.`,
    (p) => p.statusCode === 200 && p.isIndexable && (p.wordCount ?? 0) > 0 && (p.wordCount ?? 0) < LOW_WORD_COUNT),
  d('duplicate_content', 'content', 'warning', 'Exact Duplicate Content',
    'Content body exactly matches another indexable URL by hash.',
    (p, ctx) => p.statusCode === 200 && ctx.duplicateContentUrls.has(p.url)),
  d('near_duplicate_content', 'content', 'warning', 'Near-Duplicate Content (~90%+ similar)',
    `Content body is highly similar to another indexable URL (simhash distance ≤ ${NEAR_DUPLICATE_MAX_DISTANCE} of 64 bits).`,
    (p, ctx) => p.statusCode === 200 && ctx.nearDuplicateUrls.has(p.url)),
  d('html_over_2mb', 'content', 'warning', 'HTML Document Over 2MB',
    'Googlebot only reads the first 2MB of an HTML document — anything past that is never indexed.',
    (p) => p.statusCode === 200 && (p.pageSizeBytes ?? 0) > HTML_MAX_BYTES),

  // ── Security
  d('missing_hsts', 'security', 'warning', 'Missing HSTS Header',
    'Page is served without Strict-Transport-Security.',
    (p) => p.statusCode === 200 && p.url.startsWith('https://') && !p.hasHSTS),
  d('missing_csp', 'security', 'opportunity', 'Missing CSP Header',
    'Page is served without Content-Security-Policy.',
    (p) => p.statusCode === 200 && !p.hasCSP),
  d('missing_x_frame', 'security', 'opportunity', 'Missing X-Frame-Options',
    'Page lacks clickjacking protection.',
    (p) => p.statusCode === 200 && !p.xFrameOptions),

  // ── Social (Open Graph / Twitter Card)
  d('missing_og_title', 'social', 'opportunity', 'Missing Open Graph Title',
    'No og:title — share previews may be poor on Facebook/LinkedIn.',
    (p) => p.statusCode === 200 && p.isIndexable && !p.ogTitle),
  d('missing_og_image', 'social', 'opportunity', 'Missing Open Graph Image',
    'No og:image — share previews lack a visual.',
    (p) => p.statusCode === 200 && p.isIndexable && !p.ogImage),
  d('missing_twitter_card', 'social', 'info', 'Missing Twitter Card',
    'No twitter:card meta — Twitter falls back to OG.',
    (p) => p.statusCode === 200 && p.isIndexable && !p.twitterCard),

  // ── Structured Data
  d('missing_structured_data', 'structured_data', 'opportunity', 'Missing Structured Data',
    'Page has no JSON-LD / microdata schema.',
    (p) => p.statusCode === 200 && p.isIndexable && !p.hasStructuredData),
  d('schema_errors', 'structured_data', 'warning', 'Structured Data Errors',
    'JSON-LD parsing or validation errors detected on this page.',
    (p) => !!p.schemaErrors && p.schemaErrors.trim() !== ''),

  // ── Links / Images (page-level proxies; per-row detail lives in the Images/Links tabs)
  // linkScore is computed site-wide over the inbound link graph
  // (calculateLinkScores in database.ts) from who links TO this page — it is
  // not derived from this page's own parsed HTML. An orphaned/under-linked
  // PDF is still a real finding, so this must not be blinded by the
  // content-type gate the way the page-content checks in this category are.
  d('low_link_score', 'links', 'info', 'Low Internal Link Score',
    'Page receives few internal inlinks (linkScore < 10).',
    (p) => p.statusCode === 200 && p.isIndexable && (p.linkScore ?? 0) < 10,
    true),
  d('uncrawlable_outlinks', 'links', 'warning', 'Pages With Uncrawlable Internal Outlinks',
    'Page links internally with markup search engines cannot reliably follow — an href on a non-anchor element, a javascript: href, or an onclick handler with no href.',
    (p) => (p.uncrawlableOutlinks ?? 0) > 0),
  // Link health. These counters are written by the post-crawl pass
  // (link-health.ts), not by the page parse, so they read 0 until that pass
  // has run — a crawl still being checked simply shows fewer issues for a
  // moment, never false ones.
  d('broken_internal_links', 'links', 'warning', 'Pages Linking To Broken Internal URLs',
    'Page links to an internal URL that returned a 4xx/5xx error or could not be fetched. Visitors and crawlers hit a dead end; fix or remove the link.',
    (p) => (p.brokenOutlinks ?? 0) > 0),
  d('links_to_redirects', 'links', 'opportunity', 'Pages Linking To Redirecting Internal URLs',
    'Page links to an internal URL that redirects. Each hop costs crawl budget and load time; link straight to the final URL.',
    (p) => (p.redirectOutlinks ?? 0) > 0),
  d('broken_external_links', 'links', 'warning', 'Pages Linking To Broken External URLs',
    'Page links out to a URL that is gone: it returned 404 or 410, or its host no longer resolves. Sites that merely block bots (403, 429) are not counted.',
    (p) => (p.brokenExternalOutlinks ?? 0) > 0),
  d('high_image_count', 'images', 'info', 'High Image Count (>50)',
    'Page contains an unusually high number of images — review weight & alt text.',
    (p) => p.statusCode === 200 && (p.imageCount ?? 0) > 50),
  d('broken_images', 'images', 'warning', 'Pages With Broken Images',
    'Page embeds an image whose file returned 404 or 410, so visitors see a broken-image placeholder.',
    (p) => (p.brokenImages ?? 0) > 0),

  // ── Sitemaps
  // `inSitemap` is null until the sitemap audit has run and found a sitemap,
  // so neither check can fire on a site without one or on an unaudited crawl.
  // It arrives from SQLite as 0/1, hence the truthiness tests rather than
  // comparisons against true/false.
  d('non_indexable_in_sitemap', 'sitemaps', 'warning', 'Non-Indexable URL In XML Sitemap',
    'URL is listed in the XML sitemap but cannot be indexed: it redirects, errors, is noindex or is canonicalised elsewhere. A sitemap should list only the URLs you want indexed.',
    (p) => p.inSitemap != null && !!p.inSitemap && (p.statusCode !== 200 || !p.isIndexable)),
  d('not_in_sitemap', 'sitemaps', 'opportunity', 'Indexable Page Missing From XML Sitemap',
    'Page is indexable and reachable by links but is not listed in the XML sitemap, so search engines get no explicit signal to crawl it.',
    (p) => p.inSitemap != null && !p.inSitemap && p.statusCode === 200 && p.isIndexable && isHtmlPage(p)),

  // ── Accessibility
  // Rolled up from the per-page static WCAG audit. `a11yScore === null` means
  // the page predates the audit or was not HTML, which is not a pass.
  d('a11y_critical', 'accessibility', 'critical', 'Critical Accessibility Violations',
    'Page has elements that fail a critical WCAG rule — missing image alt, an unlabelled form control, a nameless button, or a viewport that blocks zoom.',
    (p) => (p.a11yCritical ?? 0) > 0),
  d('a11y_serious', 'accessibility', 'warning', 'Serious Accessibility Violations',
    'Page has elements that fail a serious WCAG rule — a link with no discernible text, a missing or invalid html lang, an untitled iframe, or a positive tabindex.',
    (p) => (p.a11ySerious ?? 0) > 0),
  d('a11y_low_score', 'accessibility', 'warning', 'Accessibility Score Below 70',
    `Page scores under ${A11Y_MIN_SCORE}/100 across the static WCAG rules. Note that colour contrast is not evaluated, so the real score can only be lower.`,
    (p) => p.a11yScore != null && p.a11yScore < A11Y_MIN_SCORE),
];

// ─── Link-health targets ──────────────────────────────────────────────────────

export interface IssueTarget {
  url: string;
  status: number | null;
}

/** Issue ids whose affected page is only half the finding — the other half is which target is broken. */
export const TARGETED_ISSUE_IDS: ReadonlySet<string> = new Set([
  'broken_internal_links',
  'links_to_redirects',
  'broken_external_links',
  'broken_images',
]);

/**
 * For a link-health issue, the offending targets per affected page: the
 * broken or redirecting URLs it links to, or its broken image files. The
 * rules mirror recomputeLinkHealth() in database.ts, which decides WHETHER a
 * page is affected; this only names what it found there. Returns an empty map
 * for any other issue id.
 */
export function issueTargets(issueId: string, links: LinkData[], images: ImageData[] = []): Map<string, IssueTarget[]> {
  const out = new Map<string, IssueTarget[]>();
  if (!TARGETED_ISSUE_IDS.has(issueId)) return out;
  const seen = new Set<string>();
  const add = (page: string, url: string, status: number | null): void => {
    const key = page + '\n' + url;
    if (seen.has(key)) return;
    seen.add(key);
    const list = out.get(page);
    if (list) list.push({ url, status }); else out.set(page, [{ url, status }]);
  };

  if (issueId === 'broken_images') {
    for (const i of images) {
      if (i.statusCode === 404 || i.statusCode === 410) add(i.pageUrl, i.imageUrl, i.statusCode);
    }
    return out;
  }

  for (const l of links) {
    const s = l.statusCode ?? null;
    if (s == null) continue;
    if (l.isInternal) {
      if (issueId === 'broken_internal_links' && (s === 0 || s >= 400)) add(l.sourceUrl, l.targetUrl, s);
      else if (issueId === 'links_to_redirects' && s >= 300 && s < 400) add(l.sourceUrl, l.targetUrl, s);
    } else if (issueId === 'broken_external_links' && isGoneStatus(s)) {
      add(l.sourceUrl, l.targetUrl, s);
    }
  }
  return out;
}

// ─── Public computeIssues() ───────────────────────────────────────────────────

// Non-HTML resources (a PDF, an image) returning HTTP 200 have no <title>,
// <h1>, meta description, OG tags, structured data, or body text — running
// these categories' checks against them produces false positives ("Missing
// Title" on a PDF). response_codes / urls / security apply to any resource
// regardless of content type, so they stay ungated.
const HTML_ONLY_CATEGORIES: ReadonlySet<IssueCategory> = new Set<IssueCategory>([
  'page_titles',
  'meta_description',
  'headings',
  'canonicals',
  'directives',
  'content',
  'social',
  'structured_data',
  'links',
  'images',
  'accessibility',
]);

export function computeIssues(pages: PageData[]): IssueInstance[] {
  const ctx = buildContext(pages);
  const out: IssueInstance[] = [];
  for (const det of DETECTORS) {
    const affected: string[] = [];
    for (const p of pages) {
      if (HTML_ONLY_CATEGORIES.has(det.category) && !det.anyContentType && !isHtmlPage(p)) continue;
      try {
        if (det.detect(p, ctx)) affected.push(p.url);
      } catch {
        // Defensive: never let a single detector crash the whole computation.
      }
    }
    if (affected.length === 0) continue;
    out.push({
      id: det.id,
      category: det.category,
      severity: det.severity,
      title: det.title,
      description: det.description,
      affectedUrls: affected,
    });
  }
  return out;
}

export function getCategories(): IssueCategory[] {
  return [
    'response_codes',
    'page_titles',
    'meta_description',
    'headings',
    'canonicals',
    'directives',
    'urls',
    'content',
    'security',
    'social',
    'structured_data',
    'links',
    'images',
    'sitemaps',
    'accessibility',
  ];
}

export function categoryLabel(c: IssueCategory): string {
  switch (c) {
    case 'page_titles': return 'Page Titles';
    case 'meta_description': return 'Meta Description';
    case 'headings': return 'Headings';
    case 'canonicals': return 'Canonicals';
    case 'directives': return 'Directives';
    case 'response_codes': return 'Response Codes';
    case 'urls': return 'URLs';
    case 'images': return 'Images';
    case 'links': return 'Links';
    case 'security': return 'Security';
    case 'social': return 'Social';
    case 'structured_data': return 'Structured Data';
    case 'content': return 'Content';
    case 'accessibility': return 'Accessibility';
    case 'sitemaps': return 'Sitemaps';
  }
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

function d(
  id: string,
  category: IssueCategory,
  severity: IssueSeverity,
  title: string,
  description: string,
  detect: Detector['detect'],
  anyContentType?: true,
): Detector {
  return { id, category, severity, title, description, detect, anyContentType };
}

function safePath(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

function buildContext(pages: PageData[]): DetectContext {
  const titleMap = new Map<string, string[]>();
  const metaMap = new Map<string, string[]>();
  const h1Map = new Map<string, string[]>();
  const hashMap = new Map<string, string[]>();
  for (const p of pages) {
    if (p.statusCode !== 200 || !p.isIndexable || !isHtmlPage(p)) continue;
    if (p.title) push(titleMap, p.title.trim().toLowerCase(), p.url);
    if (p.metaDescription) push(metaMap, p.metaDescription.trim().toLowerCase(), p.url);
    if (p.h1) push(h1Map, p.h1.trim().toLowerCase(), p.url);
    if (p.contentHash) push(hashMap, p.contentHash, p.url);
  }
  const duplicateContentUrls = collectDuplicates(hashMap);
  return {
    duplicateTitleUrls: collectDuplicates(titleMap),
    duplicateMetaUrls: collectDuplicates(metaMap),
    duplicateH1Urls: collectDuplicates(h1Map),
    duplicateContentUrls,
    nearDuplicateUrls: collectNearDuplicates(pages, duplicateContentUrls),
  };
}

// Pairwise simhash comparison over indexable 200 pages. Exact duplicates are
// excluded (already flagged by duplicate_content). Capped so pathological
// crawls can't freeze the UI — 3000² / 2 comparisons is still < 1 s.
const NEAR_DUP_PAGE_CAP = 3000;

function collectNearDuplicates(pages: PageData[], exactDupes: Set<string>): Set<string> {
  const eligible = pages
    .filter(p => p.statusCode === 200 && p.isIndexable && p.simhash && !exactDupes.has(p.url))
    .slice(0, NEAR_DUP_PAGE_CAP);
  const out = new Set<string>();
  for (let i = 0; i < eligible.length; i++) {
    for (let j = i + 1; j < eligible.length; j++) {
      if (hammingDistanceHex(eligible[i].simhash!, eligible[j].simhash!) <= NEAR_DUPLICATE_MAX_DISTANCE) {
        out.add(eligible[i].url);
        out.add(eligible[j].url);
      }
    }
  }
  return out;
}

function push(m: Map<string, string[]>, k: string, v: string): void {
  const arr = m.get(k);
  if (arr) arr.push(v); else m.set(k, [v]);
}

function collectDuplicates(m: Map<string, string[]>): Set<string> {
  const out = new Set<string>();
  for (const arr of m.values()) {
    if (arr.length > 1) for (const u of arr) out.add(u);
  }
  return out;
}
