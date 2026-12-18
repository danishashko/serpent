import { expect, it } from 'vitest';
import { CrawlOrchestrator } from '../main/crawler-orchestrator';
import { getAllCrawls, initDatabase } from '../main/database';

it('rejects a blocked seed instead of waiting for an empty queue to emit idle', async () => {
  const db = initDatabase(':memory:');
  try {
    const crawl = new CrawlOrchestrator();
    await expect(crawl.startCrawl({
      startUrl: 'https://example.test/blocked',
      engine: 'local', mode: 'spider', storageMode: 'database',
      maxUrls: 10, maxDepth: 2, concurrency: 1, timeout: 1000, maxCostUsd: 0,
      respectRobots: true, customRobotsTxt: 'User-agent: *\nDisallow: /blocked\n',
      followRedirects: true, restrictToSubdomain: false, extractTitles: true,
      extractMeta: true, extractHeadings: true, extractImages: true,
      extractLinks: true, extractCanonicals: true,
    })).rejects.toThrow(/No eligible starting URLs/);
    expect(getAllCrawls()).toMatchObject([
      { status: 'error', completedUrls: 0, totalUrls: 0, endTime: expect.any(String) },
    ]);
  } finally {
    db.close();
  }
});
