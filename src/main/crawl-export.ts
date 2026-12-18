import type { PageData, LinkData, ImageData } from '../types/index';

export function buildCsvString(rows: Record<string, unknown>[]): string {
  if (rows.length === 0) return '';
  const keys = Object.keys(rows[0]);
  const header = keys.join(',');
  const lines = rows.map(row =>
    keys.map(k => {
      const val = row[k];
      if (val === null || val === undefined) return '';
      const str = String(val);
      // Prevent spreadsheet formula injection (OWASP CSV injection)
      const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
      if (safe.includes(',') || safe.includes('"') || safe.includes('\n')) {
        return `"${safe.replace(/"/g, '""')}"`;
      }
      return safe;
    }).join(',')
  );
  return [header, ...lines].join('\n');
}

export function pageToFullRow(p: PageData): Record<string, unknown> {
  return {
    url: p.url, status_code: p.statusCode ?? '', content_type: p.contentType ?? '',
    title: p.title ?? '', title_length: p.titleLength ?? '', title_px: p.titlePixelWidth ?? '',
    meta_description: p.metaDescription ?? '', meta_length: p.metaDescLength ?? '',
    meta_px: p.metaDescPixelWidth ?? '', h1: p.h1 ?? '', h1_length: p.h1Length ?? '',
    h1_count: p.h1Count ?? '', h2: p.h2 ?? '', h2_length: p.h2Length ?? '', h2_count: p.h2Count ?? '',
    word_count: p.wordCount ?? '', text_ratio: p.textRatio ?? '',
    page_size_bytes: p.pageSizeBytes ?? '', crawl_depth: p.crawlDepth,
    canonical: p.canonicalUrl ?? '', is_canonicalized: p.isCanonicalized ? 'true' : 'false',
    indexable: p.isIndexable ? 'true' : 'false', response_ms: p.responseTimeMs ?? '',
    robots_directives: p.robotsDirectives ?? '', meta_keywords: p.metaKeywords ?? '',
    og_title: p.ogTitle ?? '', og_description: p.ogDescription ?? '',
    og_image: p.ogImage ?? '', og_type: p.ogType ?? '',
    twitter_card: p.twitterCard ?? '', twitter_title: p.twitterTitle ?? '',
    twitter_description: p.twitterDescription ?? '', twitter_image: p.twitterImage ?? '',
    schema_types: p.schemaTypes ?? '', has_structured_data: p.hasStructuredData ? 'true' : 'false',
    has_hsts: p.hasHSTS ? 'true' : 'false', has_csp: p.hasCSP ? 'true' : 'false',
    x_frame_options: p.xFrameOptions ?? '', x_content_type_options: p.xContentTypeOptions ?? '',
    image_count: p.imageCount, link_score: p.linkScore, content_hash: p.contentHash ?? '',
    broken_internal_links: p.brokenOutlinks ?? 0, links_to_redirects: p.redirectOutlinks ?? 0,
    broken_external_links: p.brokenExternalOutlinks ?? 0, broken_images: p.brokenImages ?? 0,
    in_sitemap: p.inSitemap == null ? '' : (p.inSitemap ? 'true' : 'false'),
  };
}

export function linkToRow(l: LinkData): Record<string, unknown> {
  return {
    source_url: l.sourceUrl, target_url: l.targetUrl, anchor_text: l.anchorText ?? '',
    type: l.isInternal ? 'internal' : 'external', rel: l.relAttr ?? '',
    status_code: l.statusCode ?? '',
  };
}

export function imageToRow(img: ImageData): Record<string, unknown> {
  return {
    image_url: img.imageUrl, source_page: img.pageUrl, alt_text: img.altText ?? '',
    format: img.format ?? '', has_width: img.hasWidth ? 'true' : 'false',
    has_height: img.hasHeight ? 'true' : 'false', is_lazy: img.isLazy ? 'true' : 'false',
    status_code: img.statusCode ?? '',
  };
}
