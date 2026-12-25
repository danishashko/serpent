// Rules for reading a fetched page that both crawl engines share: character
// decoding, robots directives, canonical, base URL and visible text. Anything
// added here applies to the local and the Bright Data engine alike.

import { TextDecoder } from 'util';
import type { CheerioAPI } from 'cheerio';
import type { AnyNode } from 'domhandler';
import { hasRobotsDirective } from '../types/index';

export type ResponseHeaders = Record<string, unknown> | null | undefined;

function headerText(headers: ResponseHeaders, name: string): string {
  const value = headers?.[name];
  if (value == null) return '';
  return Array.isArray(value) ? value.join(', ') : String(value);
}

// ─── Character decoding ───────────────────────────────────────────────────────

function decoderFor(label: string | undefined): TextDecoder | null {
  if (!label) return null;
  try { return new TextDecoder(label); } catch { return null; }
}

/**
 * Decode an HTML body the way a browser does: byte order mark, then the
 * Content-Type charset, then a <meta charset> near the top. With nothing
 * declared, valid UTF-8 is read as UTF-8 and anything else as windows-1252.
 */
export function decodeHtml(body: unknown, contentType: string | null): string {
  if (typeof body === 'string') return body;
  if (!(body instanceof Uint8Array)) return '';

  if (body[0] === 0xfe && body[1] === 0xff) return new TextDecoder('utf-16be').decode(body);
  if (body[0] === 0xff && body[1] === 0xfe) return new TextDecoder('utf-16le').decode(body);
  if (body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) return new TextDecoder('utf-8').decode(body);

  const fromHeader = decoderFor(contentType?.match(/charset\s*=\s*["']?\s*([\w.:-]+)/i)?.[1]);
  if (fromHeader) return fromHeader.decode(body);

  const head = Buffer.from(body.subarray(0, 4096)).toString('latin1');
  const fromMeta = decoderFor(head.match(/<meta[^>]+charset\s*=\s*["']?\s*([\w.:-]+)/i)?.[1]);
  // The tag was readable as ASCII, so a UTF-16 claim inside it cannot be true.
  if (fromMeta && !fromMeta.encoding.startsWith('utf-16')) return fromMeta.decode(body);

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    return new TextDecoder('windows-1252').decode(body);
  }
}

// ─── Robots directives ────────────────────────────────────────────────────────

// "name: value" rules. Every other "name:" prefix in X-Robots-Tag is a crawler.
const VALUED_DIRECTIVE = /^(max-snippet|max-image-preview|max-video-preview|unavailable_after)$/;

/** X-Robots-Tag rules addressed to every crawler or to Googlebot. */
function headerDirectives(headers: ResponseHeaders): string[] {
  const out: string[] = [];
  let agent = '';
  for (const raw of headerText(headers, 'x-robots-tag').toLowerCase().split(',')) {
    let rule = raw.trim();
    const prefix = rule.match(/^([\w-]+)\s*:\s*(.*)$/);
    if (prefix && !VALUED_DIRECTIVE.test(prefix[1])) {
      agent = prefix[1];
      rule = prefix[2].trim();
    }
    if (rule && (agent === '' || agent === 'googlebot')) out.push(rule);
  }
  return out;
}

/**
 * Every robots rule that applies to the page: <meta name="robots">,
 * <meta name="googlebot"> and the X-Robots-Tag header. Pass `$` as null when
 * there is no HTML to read (a PDF can still carry the header).
 */
export function readRobotsDirectives($: CheerioAPI | null, headers: ResponseHeaders): string | null {
  const parts: string[] = [];
  if ($) {
    $('meta[name="robots" i], meta[name="googlebot" i]').each((_i, el) => {
      const content = $(el).attr('content')?.trim().toLowerCase();
      if (content) parts.push(content);
    });
  }
  const seen = new Set(parts.join(',').split(',').map(rule => rule.trim()));
  for (const rule of headerDirectives(headers)) {
    if (seen.has(rule)) continue;
    seen.add(rule);
    parts.push(rule);
  }
  return parts.length > 0 ? parts.join(', ') : null;
}

// ─── Base URL and canonical ───────────────────────────────────────────────────

/** The URL relative links resolve against: the first <base href>, else the page. */
export function documentBase($: CheerioAPI, pageUrl: string): string {
  const href = $('base[href]').first().attr('href')?.trim();
  if (!href) return pageUrl;
  try {
    const base = new URL(href, pageUrl);
    return base.protocol === 'http:' || base.protocol === 'https:' ? base.toString() : pageUrl;
  } catch {
    return pageUrl;
  }
}

/** Canonical as written, from the HTTP Link header or the <link> tag. */
export function readCanonical($: CheerioAPI, headers: ResponseHeaders): string | null {
  const fromHeader = headerText(headers, 'link').match(/<([^>]+)>[^<]*;\s*rel\s*=\s*"?canonical\b/i);
  return fromHeader?.[1] ?? ($('link[rel="canonical"]').attr('href')?.trim() || null);
}

function normalizeUrlForComparison(url: string): string {
  try {
    const parsed = new URL(url);
    let path = parsed.pathname;
    // Strip trailing slash (except root "/")
    if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${path}${parsed.search}`;
  } catch {
    return url.toLowerCase().replace(/\/+$/, '');
  }
}

/** Whether the canonical names a different page. Relative canonicals resolve against `base`. */
export function pointsElsewhere(canonical: string | null, pageUrl: string, base: string): boolean {
  if (!canonical) return false;
  let resolved = canonical;
  try { resolved = new URL(canonical, base).toString(); } catch { /* keep raw */ }
  return normalizeUrlForComparison(resolved) !== normalizeUrlForComparison(pageUrl);
}

export function isPageIndexable(statusCode: number | null, isCanonicalized: boolean, robots: string | null): boolean {
  if (!statusCode || statusCode < 200 || statusCode >= 300) return false;
  return !isCanonicalized && !hasRobotsDirective(robots, 'noindex');
}

// ─── Titles and visible text ──────────────────────────────────────────────────

/** <title> tags that name the document. An <svg> may legitimately hold its own. */
export function countTitles($: CheerioAPI): number {
  return $('title').filter((_i, el) => $(el).parents('svg').length === 0).length;
}

const HIDDEN_TAGS = new Set(['script', 'style', 'noscript', 'template']);
// Tags that do not separate words. Everything else puts a gap around its text,
// so <li>one</li><li>two</li> is two words, as a reader sees it.
const INLINE_TAGS = new Set([
  'a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'data', 'del', 'dfn', 'em', 'font', 'i', 'ins', 'kbd',
  'mark', 'q', 's', 'samp', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'var', 'wbr',
]);

/** Body text a visitor can read, whitespace collapsed. Walks with its own stack so deep markup cannot overflow. */
export function visibleText($: CheerioAPI): string {
  const parts: string[] = [];
  const stack: (AnyNode | string)[] = $('body').toArray();
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (typeof node === 'string') {
      parts.push(node);
    } else if (node.type === 'text') {
      parts.push(node.data);
    } else if ('children' in node) {
      const tag = 'name' in node ? node.name.toLowerCase() : '';
      if (HIDDEN_TAGS.has(tag)) continue;
      const gap = INLINE_TAGS.has(tag) ? '' : ' ';
      parts.push(gap);
      stack.push(gap);
      for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
    }
  }
  return parts.join('').replace(/\s+/g, ' ').trim();
}
