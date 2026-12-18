import type { Browser, Response } from 'playwright-core';
import { isHtmlPage, type CrawlConfig } from '../../src/types/index';
import { DEFAULT_USER_AGENT, type RenderedPage } from '../../src/main/crawler-local';

let browser: Browser | undefined;

export async function startBrowser(): Promise<void> {
  if (browser?.isConnected()) return;
  const { chromium } = await import('playwright-core');
  const executablePath = process.env.SERPENT_BROWSER_PATH?.trim();
  const candidates = executablePath ? [{ executablePath }] : [{ channel: 'chrome' }, { channel: 'msedge' }];

  for (const candidate of candidates) {
    try {
      browser = await chromium.launch({ ...candidate, headless: true, chromiumSandbox: true, timeout: 15000 });
      return;
    } catch {
      if (executablePath) throw new Error('Could not start the browser specified by SERPENT_BROWSER_PATH. Check the executable path.');
    }
  }
  throw new Error('Could not start Chrome or Edge. Install either browser or set SERPENT_BROWSER_PATH to a Chromium executable.');
}

export async function closeBrowser(): Promise<void> {
  const active = browser;
  browser = undefined;
  await active?.close();
}

export async function fetchRenderedPage(
  url: string,
  timeout: number,
  config: CrawlConfig
): Promise<RenderedPage> {
  if (!browser?.isConnected()) throw new Error('The browser is disconnected.');
  const started = Date.now();
  const page = await browser.newPage({
    userAgent: config.userAgent?.trim() || DEFAULT_USER_AGENT,
    viewport: { width: 1280, height: 1024 },
    acceptDownloads: false,
  });
  // page.content() has no timeout of its own if a script stalls the tab.
  const deadline = setTimeout(() => { void page.close().catch(() => {}); }, timeout);
  try {
    const documents: Response[] = [];
    page.on('response', response => {
      if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) {
        documents.push(response);
      }
    });

    // Chromium aborts navigation after receiving a 204 or a download.
    const loaded = await page.goto(url, { timeout }).catch(error => {
      if (documents.at(-1)?.request().failure()?.errorText !== 'net::ERR_ABORTED') throw error;
      return null;
    });
    const response = documents[0];
    if (!response) throw new Error('No response from the page.');

    const headers = response.headers();
    const statusCode = response.status();
    const redirectChain = statusCode >= 300 && statusCode < 400 && documents.length > 1
      ? documents.map(hop => ({ url: hop.url(), statusCode: hop.status() }))
      : [];

    let html = '';
    const contentType = headers['content-type'] ?? null;
    if (loaded && !redirectChain.length && isHtmlPage({ statusCode, contentType })) {
      // Give client-side routes time to add links, within the navigation budget.
      const wait = Math.min(5000, (timeout - (Date.now() - started)) / 2);
      if (wait > 0) {
        await page.waitForSelector('a[href]', { state: 'attached', timeout: wait }).catch(() => {});
      }
      html = await page.content();
    }

    return { html, statusCode, headers, redirectChain, responseTimeMs: Date.now() - started };
  } finally {
    clearTimeout(deadline);
    await page.close();
  }
}
