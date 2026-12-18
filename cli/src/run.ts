import { writeFileSync } from 'node:fs';
import { extname } from 'node:path';
import { once } from 'node:events';
import { CrawlOrchestrator } from '../../src/main/crawler-orchestrator';
import {
  initDatabase, closeDatabase, getPagesByCrawl, getLinksByCrawl, getImagesByCrawl,
  calculateLinkScores, recomputeLinkHealth,
} from '../../src/main/database';
import { runPostCrawlChecks } from '../../src/main/link-health';
import { computeIssues } from '../../src/renderer/lib/issues-detector';
import { buildCsvString, pageToFullRow, linkToRow, imageToRow } from '../../src/main/crawl-export';
import { buildXlsx } from '../../src/main/xlsx-writer';
import type { CrawlConfig, IssueInstance, PageData } from '../../src/types/index';
import { startBrowser, closeBrowser } from './renderer';

interface Options {
  command: 'crawl' | 'audit';
  json: boolean;
  checkLinks: boolean;
  output?: string;
  failOn?: string;
}

function issueRows(issues: IssueInstance[]) {
  return issues.flatMap(issue => issue.affectedUrls.map(url => ({
    severity: issue.severity, issue: issue.title, id: issue.id, url, description: issue.description,
  })));
}

function printReport(pages: PageData[], issues: IssueInstance[], options: Options) {
  const failed = pages.filter(page => !page.statusCode || page.statusCode >= 400).length;
  console.log(`Serpent  /  ${pages.length} pages  /  ${failed} failed  /  ${pages.filter(p => p.isIndexable).length} indexable`);
  const clean = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
  if (options.command === 'audit') {
    if (!issues.length) console.log('No issues detected.');
    for (const issue of issues) {
      console.log(`\n${issue.severity.toUpperCase()}  ${issue.title} (${issue.affectedUrls.length})`);
      for (const url of issue.affectedUrls) console.log('  ' + clean(url));
    }
  } else {
    for (const page of pages) console.log(`${page.statusCode || '---'}  ${clean(page.url)}  ${clean(page.title || '')}`);
  }
  if (options.output) console.log('Saved ' + clean(options.output));
}

export async function run(config: CrawlConfig, options: Options): Promise<number> {
  initDatabase(':memory:');
  try {
    if (config.jsRender) await startBrowser();
    const crawler = new CrawlOrchestrator();
    let failure: Error | undefined;
    crawler.on('url-error', ({ error }) => { failure ??= error; });
    const complete = once(crawler, 'complete');
    const id = await crawler.startCrawl(config);
    await complete;
    if (failure) throw failure;
    calculateLinkScores(id);
    if (options.checkLinks) await runPostCrawlChecks(id);
    else recomputeLinkHealth(id);

    const pages = getPagesByCrawl(id);
    if (!pages.length || !pages.some(page => page.statusCode)) {
      throw new Error('No HTTP response. Check the URL and network connection.');
    }
    const audit = options.command === 'audit';
    if (audit && pages.every(p => p.statusCode && p.statusCode >= 300 && p.statusCode < 400)) {
      throw new Error('Only redirects were crawled. Audit the final URL or increase the crawl limits.');
    }
    const issues = audit ? computeIssues(pages) : [];
    const report = { command: options.command, url: config.startUrl, pages, issues };
    const { output } = options;
    if (output) {
      const ext = extname(output).toLowerCase();
      if (ext === '.json') writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
      if (ext === '.csv') writeFileSync(output, buildCsvString(audit ? issueRows(issues) : pages.map(pageToFullRow)));
      if (ext === '.xlsx') writeFileSync(output, buildXlsx([
        ...(audit ? [{ name: 'Issues', rows: issueRows(issues) }] : []),
        { name: 'Pages', rows: pages.map(pageToFullRow) },
        { name: 'Links', rows: getLinksByCrawl(id).map(linkToRow) },
        { name: 'Images', rows: getImagesByCrawl(id).map(imageToRow) },
      ]));
    }
    if (options.json) console.log(JSON.stringify(report));
    else printReport(pages, issues, options);

    const exceeded = options.failOn && issues.some(issue =>
      issue.severity === 'critical' || (options.failOn === 'warning' && issue.severity === 'warning'));
    return exceeded ? 2 : 0;
  } finally {
    closeDatabase();
    await closeBrowser();
  }
}
