import type { PageData } from '../../types/index';

/** The first page that answered itself. A start URL that redirects is the first row but is not on the crawled site. */
export function landingPage(pages: PageData[]): PageData | undefined {
  return pages.find(p => !(p.statusCode && p.statusCode >= 300 && p.statusCode < 400)) ?? pages[0];
}
