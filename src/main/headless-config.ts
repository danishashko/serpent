import type { CrawlConfig } from '../types/index';
import { parseLimits } from '../types/crawl-options';

export function headlessConfig(url: string, args: string[], userAgent?: string): CrawlConfig {
  const { maxUrls, maxDepth } = parseLimits(args);
  return {
    startUrl: url,
    mode: 'spider',
    engine: 'local',
    storageMode: 'database',
    maxUrls,
    maxDepth,
    concurrency: 5,
    respectRobots: !args.includes('--no-robots'),
    followRedirects: true,
    restrictToSubdomain: false,
    timeout: 15000,
    extractTitles: true,
    extractMeta: true,
    extractHeadings: true,
    extractImages: true,
    extractLinks: true,
    extractCanonicals: true,
    maxCostUsd: 0,
    jsRender: args.includes('--js-render'),
    userAgent,
  };
}
