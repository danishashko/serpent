import { app, BrowserWindow, ipcMain, shell, dialog, protocol } from 'electron';
import path from 'path';
import keytar from 'keytar';
import { initDatabase, markRunningCrawlsAsInterrupted, getAllCrawls, getPagesByCrawl, getLinksByCrawl, getImagesByCrawl, getAIAnalysisByPage, upsertAIAnalysis, getConfig, setConfig, getUsageStats, getRedirectsByCrawl, getHreflangByCrawl, getDuplicatesByCrawl, getCustomExtractionsByCrawl, upsertIssueRecommendation, getIssueRecommendationsByCrawl, calculateLinkScores, compareCrawls, upsertGEOScoresBatch, getGEOScoresByCrawl, upsertPerformanceScoresBatch, getPerformanceScoresByCrawl, getInlinksForUrls, getOutlinksForUrls, getImagesForUrls, getInlinksToStatusCode, getPagesByStatusRange, getNonIndexablePages, getImagesMissingAlt, getInternalLinks, getExternalLinks, recomputeLinkHealth } from './database';
import { parseLimits, shouldCheckLinks } from '../types/crawl-options';
import { runPostCrawlChecks } from './link-health';
import { analyzeGEOBatch } from './geo-analyzer';
import { analyzeLlmsTxt } from './llms-txt';
import { analyzePerformanceBatch } from './performance-analyzer';
import { generatePdfReport } from './report-generator';
import { CrawlOrchestrator } from './crawler-orchestrator';
import { DEFAULT_USER_AGENT } from './crawler-local';
import { testBrightDataConnection, testBrightDataBrowserConnection, resolveBrowserAuth } from './crawler-brightdata';
import { testOllamaConnection, listOllamaModels, analyzeContentQuality, analyzeTechnicalSEO, analyzeIssueGroup, testAIProviderConnection, AIProviderConfig } from './ai-analyzer';
import { querySerpBatch, storeSerpResults, getSerpResults } from './serp-client';
import { discoverCompetitors, discoverContentGaps, getDiscoverResults, getContentGaps } from './discover-client';
import { connectGSC, clearGSCTokens, getGSCSites, fetchGSCData, isGSCConnected, setGSCCredentials } from './gsc-client';
import { generateSitemap as buildSitemap } from './sitemap-generator';
import { buildXlsx } from './xlsx-writer';
import { PLUGIN_SCHEME, PLUGIN_CSP, listPlugins, pluginResponse, installExamplePlugins } from './plugins';
import { analyzeSitemap as runSitemapAnalyze } from './sitemap-analyzer';
import { testRobots as runRobotsTest } from './robots-tester';
import { IPC, CrawlConfig, AppSettings, AIProvider, IssueRecommendation, ReportConfig, BulkExportRequest, BulkExportCategory, PerUrlExportRequest, ExportFormat, PageData, LinkData, ImageData, GEOScore, PerformanceScore, RobotsTestRequest, SitemapGenerateOptions, CrawlSchedule, CrawlProgress, PsiStrategy, ScheduleDiffSummary, EmbeddingProvider, EmbeddingTarget, EmbeddingRunConfig, EmbeddingStatus, SemanticAnalysis } from '../types/index';
import { v4 as uuidv4 } from 'uuid';
import { listSchedules, insertSchedule, deleteSchedule, setScheduleEnabled, markScheduleRun, getDueSchedules, upsertPsiScoresBatch, getPsiScoresByCrawl, purgeCrawlsOlderThan, deleteCrawl, setCrawlLocked, getCrawlById, getSchedule, setCrawlSchedule, getPreviousScheduleCrawl, setScheduleLastDiff, upsertEmbeddings, getEmbeddingsByCrawl, getEmbeddingMeta, clearEmbeddings, countPagesWithBodyText } from './database';
import type { StoredEmbedding } from './database';
import { embedAll, embedBatch, encodeVector, decodeVector, textForPage, analyzeSemantics, rankByQuery, mostRepresentative, DEFAULT_SIMILARITY_THRESHOLD, suggestRelevanceThreshold, relevanceStats } from './embeddings';
import type { EmbeddingConfig, EmbeddedPage } from './embeddings';
import { analyzePsiBatch, PSI_MAX_URLS_KEYLESS } from './psi-client';
import { autoUpdater } from 'electron-updater';
import fs from 'fs';
import { startMcpServer } from './mcp-server';

const KEYTAR_SERVICE = 'serpent';
const isDev = !app.isPackaged && process.env.NODE_ENV !== 'production';

// ─── Headless CLI mode ─────────────────────────────────────────────────────────
// `serpent --headless-crawl=<url> [--max-urls=N] [--depth=N] [--output=file.csv]
//          [--js-render] [--no-robots] [--user-agent="UA"]`
// Crawls without opening a window, writes a pages CSV, and exits.
// Use the --flag=value form: Electron's CLI rejects bare value arguments.

function argValue(flag: string): string | null {
  for (const a of process.argv) {
    if (a.startsWith(flag + '=')) return a.slice(flag.length + 1) || null;
  }
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : null;
}
const headlessUrl = argValue('--headless-crawl');
const headlessRequested = process.argv.some(a => a === '--headless-crawl' || a.startsWith('--headless-crawl='));
const checkLinks = shouldCheckLinks(headlessRequested, process.argv);

let mainWindow: BrowserWindow | null = null;
const orchestrator = new CrawlOrchestrator();
let mcpHttpServer: import('http').Server | null = null;

// ─── URL / SSRF Safety Helpers ────────────────────────────────────────────────

/** Matches RFC-1918, loopback, link-local, and cloud-metadata hostnames. */
const INTERNAL_HOST_RE =
  /^(localhost|0\.0\.0\.0|::1|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|192\.168\.\d+\.\d+|169\.254\.\d+\.\d+|metadata\.google\.internal)$/i;

/** Returns true only for public http/https URLs (blocks SSRF to internal networks). */
function isSafeExternalUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    return !INTERNAL_HOST_RE.test(host);
  } catch {
    return false;
  }
}

/** Returns true only for local http/https URLs — Ollama must run on localhost. */
function isSafeLocalUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    return host === 'localhost' || /^127\.\d+\.\d+\.\d+$/.test(host) || host === '::1';
  } catch {
    return false;
  }
}

// ─── Window ───────────────────────────────────────────────────────────────────

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#101517',
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#101517',
      symbolColor: '#7ce0b6',
      height: 32,
    },
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
    icon: path.join(__dirname, '../../resources/icon.png'),
    show: false,
  });

  // Fallback: if ready-to-show hasn't fired in 8 s, force-show the window
  const showTimeout = setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      console.warn('[MAIN] ready-to-show timeout — force-showing window');
      mainWindow.show();
    }
  }, 8000);

  mainWindow.once('ready-to-show', () => {
    clearTimeout(showTimeout);
    console.log('[MAIN] ready-to-show fired — showing window');
    mainWindow?.show();
  });

  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url, isMain) => {
    console.error(`[MAIN] did-fail-load: ${code} ${desc} url=${url} isMain=${isMain}`);
  });

  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    console.error('[MAIN] render-process-gone:', details);
  });

  if (isDev) {
    mainWindow.loadURL('http://localhost:5173').catch((err: Error) => {
      console.error('[MAIN] loadURL failed:', err.message);
    });
    mainWindow.webContents.openDevTools();
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  // The only sub-frames are plugin tabs. A plugin must not be able to send the
  // crawl somewhere by navigating its own frame; the window's CSP (frame-src)
  // already refuses that, and this stops the request before it is made.
  mainWindow.webContents.on('will-frame-navigate', event => {
    if (!event.isMainFrame && !event.url.startsWith(`${PLUGIN_SCHEME}://`)) event.preventDefault();
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // Only open http/https external links — prevents arbitrary-protocol RCE.
    try {
      const u = new URL(url);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        shell.openExternal(url);
      }
    } catch { /* ignore malformed URLs */ }
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// ─── Plugin tabs ───────────────────────────────────────────────────────────────

// Must run before the app is ready. "standard" gives plugin pages normal URL
// parsing; "secure" lets the app window embed them from file:// or localhost.
protocol.registerSchemesAsPrivileged([{ scheme: PLUGIN_SCHEME, privileges: { standard: true, secure: true } }]);

function pluginsDir(): string {
  return path.join(app.getPath('userData'), 'plugins');
}

/** Serve plugin pages. Every response carries the no-network CSP; see plugins.ts for the trust model. */
function registerPluginProtocol(): void {
  protocol.handle(PLUGIN_SCHEME, request => {
    const r = pluginResponse(pluginsDir(), request.url);
    return new Response(r.body, {
      status: r.status,
      headers: {
        'content-type': r.contentType,
        'content-security-policy': PLUGIN_CSP,
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
      },
    });
  });
}

ipcMain.handle(IPC.PLUGINS_LIST, () => listPlugins(pluginsDir()));

ipcMain.handle(IPC.PLUGINS_OPEN_FOLDER, async () => {
  const dir = pluginsDir();
  fs.mkdirSync(dir, { recursive: true });
  const error = await shell.openPath(dir);
  return { success: !error, path: dir, error: error || undefined };
});

ipcMain.handle(IPC.PLUGINS_INSTALL_EXAMPLES, () => {
  try {
    const copied = installExamplePlugins(path.join(__dirname, '../../resources/plugins'), pluginsDir());
    return { success: true, copied };
  } catch (err) {
    return { success: false, copied: [], error: String(err) };
  }
});

// ─── App Lifecycle ─────────────────────────────────────────────────────────────

// Single-instance lock: a second copy of the app would share the same SQLite
// file and MCP port — duplicate page rows and EADDRINUSE. Focus the existing
// window instead. (Scoped to the userData path, so isolated test instances
// with distinct --user-data-dir still launch.)
// Both entry points share this profile. A second process must never mark
// an in-flight crawl as interrupted during its startup recovery sweep.
if (!app.requestSingleInstanceLock()) {
  if (headlessRequested) console.error('[SERPENT] Profile in use. Close Serpent or use a separate --user-data-dir.');
  app.exit(headlessRequested ? 1 : 0);
}
if (!headlessRequested) {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

app.whenReady().then(() => {
  if (headlessRequested) {
    try {
      if (!headlessUrl || !['http:', 'https:'].includes(new URL(headlessUrl).protocol)) {
        throw new Error('Use --headless-crawl=https://example.com');
      }
      parseLimits(process.argv);
    } catch (err) {
      console.error('[SERPENT]', (err as Error).message);
      app.exit(1);
      return;
    }
  }
  console.log('[MAIN] app ready — initializing DB');
  try {
    initDatabase();
  } catch (err) {
    // Without this, a DB init failure is an unhandled rejection and the app
    // sits with no window and no error — surface it and exit instead.
    console.error('[MAIN] database init failed:', err);
    if (headlessUrl) {
      app.exit(1);
    } else {
      dialog.showErrorBox('Serpent failed to start', `Could not initialize the local database:\n\n${(err as Error).message}`);
      app.quit();
    }
    return;
  }
  // Clear stale state from previous sessions that crashed mid-crawl.
  const interrupted = markRunningCrawlsAsInterrupted();
  if (interrupted > 0) {
    console.log(`[MAIN] marked ${interrupted} stale running crawl(s) as interrupted`);
  }

  // Headless CLI: no window, no MCP server, no scheduler — crawl, export, exit.
  if (headlessUrl) {
    runHeadlessCrawl(headlessUrl).catch(err => {
      console.error('[SERPENT] headless crawl failed:', err);
      app.exit(1);
    });
    return;
  }

  console.log('[MAIN] DB initialized — creating window');
  registerPluginProtocol();
  createWindow();
  console.log('[MAIN] window created');
  mcpHttpServer = startMcpServer(orchestrator);

  // Scheduled crawls: check every 30 s while the app is open.
  setInterval(checkSchedules, 30_000);

  // Retention: apply once at startup, then daily for long-running sessions.
  applyCrawlRetention();
  setInterval(applyCrawlRetention, 24 * 60 * 60 * 1000);

  // Auto-update (silent check + IPC events, only in production)
  if (!isDev) {
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;

    autoUpdater.on('update-available', (info) => {
      mainWindow?.webContents.send('update:available', { version: info.version });
    });

    autoUpdater.on('update-downloaded', (info) => {
      mainWindow?.webContents.send('update:downloaded', { version: info.version });
    });

    autoUpdater.checkForUpdatesAndNotify().catch(() => {});
  }

  ipcMain.handle('update:install', () => {
    autoUpdater.quitAndInstall();
  });

  // The frameless title bar overlay draws its own window controls, so it does
  // not inherit the renderer's theme — repaint it when the renderer switches.
  ipcMain.handle('theme:set-titlebar', (_event, opts: { bg: string; symbol: string }) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.setBackgroundColor(opts.bg);
    if (process.platform === 'win32') {
      mainWindow.setTitleBarOverlay({ color: opts.bg, symbolColor: opts.symbol, height: 32 });
    }
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// Gracefully close the MCP HTTP server before the process exits so the port
// (7777) is released before electronmon restarts the process in dev mode.
app.on('before-quit', (event) => {
  if (mcpHttpServer) {
    event.preventDefault();
    const srv = mcpHttpServer;
    mcpHttpServer = null;
    // closeAllConnections() available in Node 18.2+ — forces immediate release
    if (typeof (srv as any).closeAllConnections === 'function') {
      (srv as any).closeAllConnections();
    }
    srv.close(() => app.quit());
  }
});

// ─── Crawl IPC Handlers ────────────────────────────────────────────────────────

// Forward orchestrator progress events to renderer
orchestrator.on('progress', (progress) => {
  mainWindow?.webContents.send(IPC.CRAWL_PROGRESS, progress);
});

orchestrator.on('error', (err: Error) => {
  mainWindow?.webContents.send(IPC.CRAWL_ERROR, err.message);
});

// In-flight post-crawl passes, so the headless CLI can wait for the one it started.
const postCrawlRuns = new Map<string, Promise<unknown>>();

orchestrator.on('complete', (crawlId: string) => {
  calculateLinkScores(crawlId);
  // Internal link health needs no network, so it is ready before the renderer
  // loads the finished crawl.
  try { recomputeLinkHealth(crawlId); } catch (err) { console.error('[LINK-HEALTH] internal pass failed:', err); }
  mainWindow?.webContents.send(IPC.CRAWL_COMPLETE, crawlId);

  runAutoCompare(crawlId);
  if (!checkLinks) return;

  // External links, images and the sitemap audit run in the background
  // (non-blocking); the renderer refreshes as each stage lands.
  const run = runPostCrawlChecks(crawlId, {
    onStage: (stage) => mainWindow?.webContents.send('crawl:links-updated', crawlId, stage),
  })
    .catch(err => console.error('[LINK-HEALTH] post-crawl checks failed:', err))
    .finally(() => postCrawlRuns.delete(crawlId));
  postCrawlRuns.set(crawlId, run);
});

orchestrator.on('cost-limit-warning', (data: { currentSpend: number; limit: number }) => {
  mainWindow?.webContents.send('crawl:cost-limit', data);
});

ipcMain.handle(IPC.CRAWL_START, async (_event, config: CrawlConfig) => {
  try {
    // Basic URL validation — must be http/https
    let urlValid = false;
    try { urlValid = ['http:', 'https:'].includes(new URL(config.startUrl).protocol); } catch { /* invalid */ }
    if (!urlValid) {
      return { success: false, error: 'Invalid start URL. Must be an http/https address.' };
    }

    // ── (Open-source: no free tier gate) ──────────────────────────────────────

    let apiKey: string | null = null;
    let bdZone: string | null = null;
    let bdCustomerId: string | null = null;
    let bdBrowserAuth: string | null = null;

    if (config.engine === 'brightdata') {
      // BrightData proxies requests via external servers — block internal IPs to prevent SSRF
      if (!isSafeExternalUrl(config.startUrl)) {
        return { success: false, error: 'Invalid start URL. Must be a public http/https address.' };
      }
      apiKey = await keytar.getPassword(KEYTAR_SERVICE, 'bd_api_key');
      bdZone = await keytar.getPassword(KEYTAR_SERVICE, 'bd_zone');
      bdCustomerId = await keytar.getPassword(KEYTAR_SERVICE, 'bd_customer_id');
      if (!apiKey) {
        return { success: false, error: 'Bright Data API key not configured. Go to Settings.' };
      }
    } else if (config.engine === 'brightdata-browser') {
      // Browser API also proxies via external servers — block internal IPs to prevent SSRF
      if (!isSafeExternalUrl(config.startUrl)) {
        return { success: false, error: 'Invalid start URL. Must be a public http/https address.' };
      }
      const storedBrowserAuth = await keytar.getPassword(KEYTAR_SERVICE, 'bd_browser_auth');
      if (!storedBrowserAuth) {
        return { success: false, error: 'Bright Data Browser API credentials not configured. Go to Settings.' };
      }
      const resolved = await resolveBrowserAuth(storedBrowserAuth, await keytar.getPassword(KEYTAR_SERVICE, 'bd_api_key'));
      if ('error' in resolved) return { success: false, error: resolved.error };
      bdBrowserAuth = resolved.auth;
    }

    const crawlId = await orchestrator.startCrawl(config, apiKey || undefined, bdZone || undefined, bdBrowserAuth || undefined, bdCustomerId || undefined);
    return { success: true, crawlId };
  } catch (err) {
    return { success: false, error: String(err) };
  }
});

// ─── Headless CLI crawl ────────────────────────────────────────────────────────

async function runHeadlessCrawl(url: string): Promise<void> {
  const { maxUrls, maxDepth } = parseLimits(process.argv);
  const output = argValue('--output') ?? path.join(process.cwd(), 'serpent-crawl.csv');
  const config: CrawlConfig = {
    startUrl: url,
    mode: 'spider',
    engine: 'local',
    storageMode: 'database',
    maxUrls,
    maxDepth,
    concurrency: 5,
    respectRobots: !process.argv.includes('--no-robots'),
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
    jsRender: process.argv.includes('--js-render'),
    userAgent: argValue('--user-agent') ?? undefined,
  };

  orchestrator.on('progress', (p: CrawlProgress) => {
    if (p.completed > 0 && p.completed % 10 === 0) {
      console.log(`[SERPENT] crawled ${p.completed}/${p.total}`);
    }
  });
  const exportResults = async (crawlId: string) => {
    // The app-level 'complete' handler (registered first) has already started
    // the post-crawl link checks. Wait for them so the CSV carries the broken
    // link / image / sitemap columns, unless told not to.
    if (checkLinks) {
      console.log('[SERPENT] crawl finished — checking external links, images and sitemap (--no-link-checks to skip)');
      await postCrawlRuns.get(crawlId);
    }
    const pages = getPagesByCrawl(crawlId);
    if (output.toLowerCase().endsWith('.xlsx')) {
      // A workbook can carry what a CSV cannot: the links and images next to the pages.
      fs.writeFileSync(output, buildXlsx([
        { name: 'Pages', rows: pages.map(pageToFullRow) },
        { name: 'Links', rows: getLinksByCrawl(crawlId).map(linkToRow) },
        { name: 'Images', rows: getImagesByCrawl(crawlId).map(imageToRow) },
      ]));
    } else {
      fs.writeFileSync(output, buildCsvString(pages.map(pageToFullRow)), 'utf8');
    }
    console.log(`[SERPENT] done — ${pages.length} pages exported to ${output} (crawl ${crawlId})`);
    setTimeout(() => app.exit(0), 100);
  };
  orchestrator.once('complete', (crawlId: string) => {
    exportResults(crawlId).catch(err => {
      console.error('[SERPENT] export failed:', (err as Error).message);
      app.exit(1);
    });
  });

  console.log(`[SERPENT] headless crawl of ${url} (max ${maxUrls} URLs, depth ${maxDepth})`);
  await orchestrator.startCrawl(config);
}

// ─── Semantic embeddings ───────────────────────────────────────────────────────

/** Resolve the API key / URL for an embedding provider from stored settings. */
async function embeddingCredentials(provider: EmbeddingProvider): Promise<{ apiKey?: string; ollamaUrl?: string }> {
  switch (provider) {
    case 'gemini':
      return { apiKey: (await keytar.getPassword(KEYTAR_SERVICE, 'gemini_api_key')) ?? undefined };
    case 'openai':
      return { apiKey: (await keytar.getPassword(KEYTAR_SERVICE, 'openai_api_key')) ?? undefined };
    case 'ollama':
      return { ollamaUrl: getConfig('ollama_url') || 'http://localhost:11434' };
  }
}

ipcMain.handle(IPC.EMBEDDINGS_STATUS, (_event, crawlId: string) => {
  const meta = getEmbeddingMeta(crawlId);
  const pages = getPagesByCrawl(crawlId);
  const status: EmbeddingStatus = {
    crawlId,
    embedded: meta?.count ?? 0,
    totalPages: pages.filter(p => p.statusCode === 200).length,
    provider: (meta?.provider as EmbeddingProvider) ?? null,
    model: meta?.model ?? null,
    target: (meta?.target as EmbeddingTarget) ?? null,
    hasBodyText: countPagesWithBodyText(crawlId) > 0,
  };
  return status;
});

ipcMain.handle(IPC.EMBEDDINGS_CLEAR, (_event, crawlId: string) => {
  clearEmbeddings(crawlId);
  return { success: true };
});

ipcMain.handle(IPC.EMBEDDINGS_GENERATE, async (_event, req: EmbeddingRunConfig) => {
  try {
    const creds = await embeddingCredentials(req.provider);
    if (req.provider !== 'ollama' && !creds.apiKey) {
      return { success: false, error: `No ${req.provider} API key saved. Add one in Settings.` };
    }

    // Only 200s are worth embedding; error pages would skew the site centroid.
    const pages = getPagesByCrawl(req.crawlId).filter(p => p.statusCode === 200);
    if (pages.length === 0) return { success: false, error: 'No successful pages in this crawl.' };

    const config: EmbeddingConfig = { provider: req.provider, model: req.model, ...creds };
    const texts = pages.map(p => textForPage(p, req.target));

    const vectors = await embedAll(texts, config, (done, total) => {
      mainWindow?.webContents.send(IPC.EMBEDDINGS_PROGRESS, { crawlId: req.crawlId, done, total });
    });

    const rows: StoredEmbedding[] = [];
    vectors.forEach((vec, i) => {
      if (!vec || vec.length === 0) return;
      rows.push({
        url: pages[i].url,
        provider: req.provider,
        model: req.model,
        target: req.target,
        vector: encodeVector(vec),
      });
    });

    if (rows.length === 0) return { success: false, error: 'Provider returned no embeddings.' };
    upsertEmbeddings(req.crawlId, rows);
    return { success: true, embedded: rows.length, skipped: pages.length - rows.length };
  } catch (err) {
    // Surface the provider's own message — "400 API key not valid" is far more
    // actionable than a bare "Request failed with status code 400".
    const res = (err as { response?: { status?: number; data?: unknown } }).response;
    const detail = res
      ? `${res.status ?? ''} ${JSON.stringify(res.data ?? {}).slice(0, 300)}`.trim()
      : String(err);
    console.error('[EMBEDDINGS]', detail);
    return { success: false, error: detail };
  }
});

ipcMain.handle(IPC.SEMANTIC_ANALYZE, (_event, payload: { crawlId: string; similarityThreshold?: number; relevanceThreshold?: number }) => {
  const stored = getEmbeddingsByCrawl(payload.crawlId);
  const embedded: EmbeddedPage[] = stored.map(s => ({ url: s.url, vector: decodeVector(s.vector) }));
  const similarityThreshold = payload.similarityThreshold ?? DEFAULT_SIMILARITY_THRESHOLD;
  const results = analyzeSemantics(embedded, similarityThreshold);

  // "Off-topic" is relative to this site, so when the caller hasn't pinned a
  // threshold we derive one from the crawl's own spread rather than using a
  // constant that means different things on different models and sites.
  const relScores = results.map(r => r.relevanceScore);
  const analysis: SemanticAnalysis = {
    results: results.map(r => ({ ...r, crawlId: payload.crawlId })),
    representativeUrl: mostRepresentative(embedded)?.url ?? null,
    similarityThreshold,
    relevanceThreshold: payload.relevanceThreshold ?? suggestRelevanceThreshold(relScores),
    relevanceStats: relevanceStats(relScores),
    similarityStats: relevanceStats(results.map(r => r.closestScore).filter(s => s > 0)),
  };
  return analysis;
});

ipcMain.handle(IPC.SEMANTIC_SEARCH, async (_event, payload: { crawlId: string; query: string }) => {
  try {
    const meta = getEmbeddingMeta(payload.crawlId);
    if (!meta) return { success: false, error: 'No embeddings for this crawl yet.' };

    const provider = meta.provider as EmbeddingProvider;
    const creds = await embeddingCredentials(provider);
    // The query has to be embedded by the same model, or the vectors aren't comparable.
    const [queryVector] = await embedBatch([payload.query], { provider, model: meta.model, ...creds });
    if (!queryVector) return { success: false, error: 'Could not embed the query.' };

    const stored = getEmbeddingsByCrawl(payload.crawlId);
    const embedded: EmbeddedPage[] = stored.map(s => ({ url: s.url, vector: decodeVector(s.vector) }));
    return { success: true, results: rankByQuery(queryVector, embedded) };
  } catch (err) {
    return { success: false, error: String(err) };
  }
});

// ─── Crawl retention ───────────────────────────────────────────────────────────

/**
 * Apply the retention policy. Locked crawls and crawls that are still running or
 * paused are never touched. Off (0 days) by default — nothing is deleted unless
 * the user opts in.
 */
function applyCrawlRetention(): void {
  try {
    const days = Number(getConfig('crawl_retention_days') ?? 0) || 0;
    if (days <= 0) return;
    const deleted = purgeCrawlsOlderThan(days, Date.now());
    if (deleted.length > 0) {
      console.log(`[RETENTION] deleted ${deleted.length} crawl(s) older than ${days} days`);
      mainWindow?.webContents.send('retention:purged', { count: deleted.length, days });
    }
  } catch (err) {
    console.error('[RETENTION]', err);
  }
}

ipcMain.handle(IPC.CRAWL_DELETE, (_event, crawlId: string) => {
  try {
    deleteCrawl(crawlId);
    return { success: true };
  } catch (err) {
    return { success: false, error: String(err) };
  }
});

ipcMain.handle(IPC.CRAWL_SET_LOCKED, (_event, payload: { crawlId: string; locked: boolean }) => {
  try {
    setCrawlLocked(payload.crawlId, payload.locked);
    return { success: true };
  } catch (err) {
    return { success: false, error: String(err) };
  }
});

// ─── Scheduled crawls ──────────────────────────────────────────────────────────

/**
 * After a scheduled crawl finishes, diff it against the previous run of the same
 * schedule and stash the summary on the schedule row. No-op for manual crawls,
 * for schedules without auto-compare, and for the first run (nothing to diff).
 */
function runAutoCompare(crawlId: string): void {
  try {
    const crawl = getCrawlById(crawlId);
    if (!crawl?.scheduleId) return;
    const schedule = getSchedule(crawl.scheduleId);
    if (!schedule?.autoCompare) return;

    const previous = getPreviousScheduleCrawl(schedule.id, crawlId);
    if (!previous) {
      console.log(`[AUTO-COMPARE] "${schedule.name}": first run, nothing to compare against`);
      return;
    }

    const diffs = compareCrawls(previous.id, crawlId);
    const summary: ScheduleDiffSummary = {
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      previousCrawlId: previous.id,
      currentCrawlId: crawlId,
      added: diffs.filter(d => d.status === 'added').length,
      removed: diffs.filter(d => d.status === 'removed').length,
      changed: diffs.filter(d => d.status === 'changed').length,
      comparedAt: new Date().toISOString(),
    };
    setScheduleLastDiff(schedule.id, JSON.stringify(summary));
    console.log(`[AUTO-COMPARE] "${schedule.name}": +${summary.added} -${summary.removed} ~${summary.changed}`);
    mainWindow?.webContents.send('schedule:compared', summary);
  } catch (err) {
    console.error('[AUTO-COMPARE]', err);
  }
}

function checkSchedules(): void {
  try {
    const status = orchestrator.getStatus();
    if (status === 'running' || status === 'paused') return;
    const due = getDueSchedules(new Date().toISOString());
    if (due.length === 0) return;
    const s = due[0];
    const config: CrawlConfig = JSON.parse(s.configJson);
    const now = new Date();
    const next = new Date(now.getTime() + s.intervalHours * 3_600_000);
    // Mark before starting so a start failure can't retrigger every 30 s.
    markScheduleRun(s.id, now.toISOString(), next.toISOString());
    orchestrator.startCrawl(config)
      .then(crawlId => {
        // Tag the crawl so auto-compare can find the previous run of this schedule.
        setCrawlSchedule(crawlId, s.id);
        console.log(`[SCHEDULER] started scheduled crawl "${s.name}" → ${crawlId}`);
        mainWindow?.webContents.send('schedule:triggered', { scheduleId: s.id, name: s.name, crawlId });
      })
      .catch(err => console.error('[SCHEDULER] failed to start scheduled crawl:', err));
  } catch (err) {
    console.error('[SCHEDULER]', err);
  }
}

ipcMain.handle(IPC.SCHEDULE_LIST, () => listSchedules());

ipcMain.handle(IPC.SCHEDULE_ADD, (_event, payload: { name: string; startUrl: string; intervalHours: number; autoCompare?: boolean; config?: Partial<CrawlConfig> }) => {
  try {
    const { name, startUrl, intervalHours } = payload;
    try {
      if (!['http:', 'https:'].includes(new URL(startUrl).protocol)) throw new Error('bad protocol');
    } catch {
      return { success: false, error: 'Invalid URL. Must be an http/https address.' };
    }
    if (!(intervalHours > 0)) {
      return { success: false, error: 'Interval must be greater than zero.' };
    }
    const config: CrawlConfig = {
      startUrl,
      mode: 'spider',
      engine: 'local',
      storageMode: 'database',
      maxUrls: 500,
      maxDepth: 10,
      concurrency: 5,
      respectRobots: true,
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
      ...payload.config,
    };
    const now = new Date();
    const schedule: CrawlSchedule = {
      id: uuidv4(),
      name: name?.trim() || startUrl,
      startUrl,
      intervalHours,
      enabled: true,
      lastRun: null,
      nextRun: new Date(now.getTime() + intervalHours * 3_600_000).toISOString(),
      configJson: JSON.stringify(config),
      createdAt: now.toISOString(),
      autoCompare: !!payload.autoCompare,
      lastDiffJson: null,
    };
    insertSchedule(schedule);
    return { success: true, schedule };
  } catch (err) {
    return { success: false, error: String(err) };
  }
});

ipcMain.handle(IPC.SCHEDULE_DELETE, (_event, id: string) => {
  deleteSchedule(id);
  return { success: true };
});

ipcMain.handle(IPC.SCHEDULE_TOGGLE, (_event, id: string, enabled: boolean) => {
  setScheduleEnabled(id, enabled);
  return { success: true };
});

ipcMain.handle(IPC.CRAWL_PAUSE, () => {
  orchestrator.pause();
  return { success: true };
});

ipcMain.handle(IPC.CRAWL_RESUME, () => {
  orchestrator.resume();
  return { success: true };
});

ipcMain.handle(IPC.CRAWL_STOP, () => {
  orchestrator.stop();
  return { success: true };
});

ipcMain.handle(IPC.CRAWL_GET_INCOMPLETE, () => {
  const incomplete = orchestrator.getIncompleteCrawl();
  if (!incomplete) return null;
  return {
    id: incomplete.id,
    startUrl: incomplete.startUrl,
    completedUrls: incomplete.completedUrls,
    totalUrls: incomplete.totalUrls,
    status: incomplete.status,
  };
});

ipcMain.handle(IPC.CRAWL_RESUME_INCOMPLETE, async () => {
  try {
    let apiKey: string | null = null;
    let bdZone: string | null = null;
    let bdCustomerId: string | null = null;
    let bdBrowserAuth: string | null = null;

    const incomplete = orchestrator.getIncompleteCrawl();
    if (!incomplete) return { success: false, error: 'No incomplete crawl found' };

    const config: CrawlConfig = JSON.parse(incomplete.configJson);
    if (config.engine === 'brightdata') {
      apiKey = await keytar.getPassword(KEYTAR_SERVICE, 'bd_api_key');
      bdZone = await keytar.getPassword(KEYTAR_SERVICE, 'bd_zone');
      bdCustomerId = await keytar.getPassword(KEYTAR_SERVICE, 'bd_customer_id');
    } else if (config.engine === 'brightdata-browser') {
      const storedBrowserAuth = await keytar.getPassword(KEYTAR_SERVICE, 'bd_browser_auth');
      if (storedBrowserAuth) {
        const resolved = await resolveBrowserAuth(storedBrowserAuth, await keytar.getPassword(KEYTAR_SERVICE, 'bd_api_key'));
        if ('error' in resolved) return { success: false, error: resolved.error };
        bdBrowserAuth = resolved.auth;
      }
    }

    const crawlId = await orchestrator.resumeIncompleteCrawl(apiKey || undefined, bdZone || undefined, bdBrowserAuth || undefined, bdCustomerId || undefined);
    return { success: true, crawlId };
  } catch (err) {
    return { success: false, error: String(err) };
  }
});

// ─── Data IPC Handlers ─────────────────────────────────────────────────────────

ipcMain.handle(IPC.DATA_GET_CRAWLS, () => {
  return getAllCrawls();
});

ipcMain.handle(IPC.DATA_GET_PAGES, (_event, crawlId: string) => {
  return getPagesByCrawl(crawlId);
});

ipcMain.handle(IPC.DATA_GET_LINKS, (_event, crawlId: string) => {
  return getLinksByCrawl(crawlId);
});

ipcMain.handle(IPC.DATA_GET_IMAGES, (_event, crawlId: string) => {
  return getImagesByCrawl(crawlId);
});

ipcMain.handle(IPC.DATA_GET_REDIRECTS, (_event, crawlId: string) => {
  return getRedirectsByCrawl(crawlId);
});

ipcMain.handle(IPC.DATA_GET_HREFLANG, (_event, crawlId: string) => {
  return getHreflangByCrawl(crawlId);
});

ipcMain.handle(IPC.DATA_GET_DUPLICATES, (_event, crawlId: string) => {
  return getDuplicatesByCrawl(crawlId);
});

ipcMain.handle(IPC.DATA_GET_CUSTOM_EXTRACTS, (_event, crawlId: string) => {
  return getCustomExtractionsByCrawl(crawlId);
});

ipcMain.handle(IPC.DATA_EXPORT_CSV, async (_event, data: { rows: Record<string, unknown>[]; filename: string }) => {
  try {
    const { filePath } = await dialog.showSaveDialog({
      defaultPath: data.filename,
      filters: [{ name: 'CSV', extensions: ['csv'] }],
    });
    if (!filePath) return { success: false, cancelled: true };

    fs.writeFileSync(filePath, buildCsvString(data.rows), 'utf8');
    return { success: true, filePath };
  } catch (err) {
    return { success: false, error: String(err) };
  }
});

ipcMain.handle(IPC.DATA_EXPORT_JSON, async (_event, data: { rows: Record<string, unknown>[]; filename: string }) => {
  try {
    const { filePath } = await dialog.showSaveDialog({
      defaultPath: data.filename,
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (!filePath) return { success: false, cancelled: true };

    fs.writeFileSync(filePath, JSON.stringify(data.rows, null, 2), 'utf8');
    return { success: true, filePath };
  } catch (err) {
    return { success: false, error: String(err) };
  }
});

ipcMain.handle(IPC.DATA_EXPORT_XLSX, async (_event, data: { rows: Record<string, unknown>[]; filename: string; sheetName?: string }) => {
  try {
    const { filePath } = await dialog.showSaveDialog({
      defaultPath: data.filename,
      filters: [{ name: 'Excel workbook', extensions: ['xlsx'] }],
    });
    if (!filePath) return { success: false, cancelled: true };

    fs.writeFileSync(filePath, buildXlsx([{ name: data.sheetName || 'Serpent', rows: data.rows }]));
    return { success: true, filePath };
  } catch (err) {
    return { success: false, error: String(err) };
  }
});

// ─── Settings IPC Handlers ─────────────────────────────────────────────────────

ipcMain.handle(IPC.SETTINGS_GET, async () => {
  const apiKey = await keytar.getPassword(KEYTAR_SERVICE, 'bd_api_key');
  const bdZone = await keytar.getPassword(KEYTAR_SERVICE, 'bd_zone');
  const bdSerpZone = await keytar.getPassword(KEYTAR_SERVICE, 'bd_serp_zone');
  const bdCustomerId = await keytar.getPassword(KEYTAR_SERVICE, 'bd_customer_id');
  const bdBrowserAuth = await keytar.getPassword(KEYTAR_SERVICE, 'bd_browser_auth');
  const openaiApiKey = await keytar.getPassword(KEYTAR_SERVICE, 'openai_api_key');
  const anthropicApiKey = await keytar.getPassword(KEYTAR_SERVICE, 'anthropic_api_key');
  const geminiApiKey = await keytar.getPassword(KEYTAR_SERVICE, 'gemini_api_key');
  const openrouterApiKey = await keytar.getPassword(KEYTAR_SERVICE, 'openrouter_api_key');
  const psiApiKey = await keytar.getPassword(KEYTAR_SERVICE, 'psi_api_key');

  const settings: AppSettings = {
    brightDataApiKey: apiKey || null,
    brightDataZone: bdZone || 'web_unlocker1',
    brightDataSerpZone: bdSerpZone || null,
    brightDataCustomerId: bdCustomerId || null,
    brightDataBrowserAuth: bdBrowserAuth || null,
    maxCostPerCrawl: parseFloat(getConfig('max_cost_per_crawl') || '10'),
    maxCostPerDay: parseFloat(getConfig('max_cost_per_day') || '50'),
    aiProvider: (getConfig('ai_provider') as AIProvider) || 'ollama',
    ollamaUrl: getConfig('ollama_url') || 'http://localhost:11434',
    ollamaModel: getConfig('ollama_model') || 'llama3',
    openaiApiKey: openaiApiKey || null,
    openaiModel: getConfig('openai_model') || 'gpt-4o-mini',
    anthropicApiKey: anthropicApiKey || null,
    anthropicModel: getConfig('anthropic_model') || 'claude-sonnet-4-20250514',
    geminiApiKey: geminiApiKey || null,
    geminiModel: getConfig('gemini_model') || 'gemini-2.0-flash',
    openrouterApiKey: openrouterApiKey || null,
    openrouterModel: getConfig('openrouter_model') || 'deepseek/deepseek-v4-flash',
    defaultEngine: (getConfig('default_engine') as AppSettings['defaultEngine']) || 'local',
    defaultStorageMode: (getConfig('default_storage_mode') as AppSettings['defaultStorageMode']) || 'database',
    psiApiKey: psiApiKey || null,
    crawlRetentionDays: Number(getConfig('crawl_retention_days') ?? 0) || 0,
  };

  return settings;
});

ipcMain.handle(IPC.SETTINGS_SAVE, async (_event, settings: Partial<AppSettings>) => {
  try {
    if (settings.brightDataApiKey !== undefined) {
      if (settings.brightDataApiKey) {
        await keytar.setPassword(KEYTAR_SERVICE, 'bd_api_key', settings.brightDataApiKey);
      } else {
        await keytar.deletePassword(KEYTAR_SERVICE, 'bd_api_key');
      }
    }
    if (settings.brightDataZone !== undefined) {
      await keytar.setPassword(KEYTAR_SERVICE, 'bd_zone', settings.brightDataZone || 'web_unlocker1');
    }
    if (settings.brightDataSerpZone !== undefined) {
      if (settings.brightDataSerpZone) {
        await keytar.setPassword(KEYTAR_SERVICE, 'bd_serp_zone', settings.brightDataSerpZone);
      } else {
        await keytar.deletePassword(KEYTAR_SERVICE, 'bd_serp_zone').catch(() => {});
      }
    }
    if (settings.brightDataCustomerId !== undefined) {
      if (settings.brightDataCustomerId) {
        await keytar.setPassword(KEYTAR_SERVICE, 'bd_customer_id', settings.brightDataCustomerId);
      } else {
        await keytar.deletePassword(KEYTAR_SERVICE, 'bd_customer_id').catch(() => {});
      }
    }
    if (settings.brightDataBrowserAuth !== undefined) {
      if (settings.brightDataBrowserAuth) {
        await keytar.setPassword(KEYTAR_SERVICE, 'bd_browser_auth', settings.brightDataBrowserAuth);
      } else {
        await keytar.deletePassword(KEYTAR_SERVICE, 'bd_browser_auth').catch(() => {});
      }
    }
    if (settings.maxCostPerCrawl !== undefined) setConfig('max_cost_per_crawl', String(settings.maxCostPerCrawl));
    if (settings.maxCostPerDay !== undefined) setConfig('max_cost_per_day', String(settings.maxCostPerDay));
    if (settings.ollamaUrl !== undefined) setConfig('ollama_url', settings.ollamaUrl);
    if (settings.ollamaModel !== undefined) setConfig('ollama_model', settings.ollamaModel);
    if (settings.aiProvider !== undefined) setConfig('ai_provider', settings.aiProvider);
    if (settings.openaiApiKey !== undefined) {
      if (settings.openaiApiKey) {
        await keytar.setPassword(KEYTAR_SERVICE, 'openai_api_key', settings.openaiApiKey);
      } else {
        await keytar.deletePassword(KEYTAR_SERVICE, 'openai_api_key').catch(() => {});
      }
    }
    if (settings.openaiModel !== undefined) setConfig('openai_model', settings.openaiModel);
    if (settings.anthropicApiKey !== undefined) {
      if (settings.anthropicApiKey) {
        await keytar.setPassword(KEYTAR_SERVICE, 'anthropic_api_key', settings.anthropicApiKey);
      } else {
        await keytar.deletePassword(KEYTAR_SERVICE, 'anthropic_api_key').catch(() => {});
      }
    }
    if (settings.anthropicModel !== undefined) setConfig('anthropic_model', settings.anthropicModel);
    if (settings.geminiApiKey !== undefined) {
      if (settings.geminiApiKey) {
        await keytar.setPassword(KEYTAR_SERVICE, 'gemini_api_key', settings.geminiApiKey);
      } else {
        await keytar.deletePassword(KEYTAR_SERVICE, 'gemini_api_key').catch(() => {});
      }
    }
    if (settings.geminiModel !== undefined) setConfig('gemini_model', settings.geminiModel);
    if (settings.openrouterApiKey !== undefined) {
      if (settings.openrouterApiKey) {
        await keytar.setPassword(KEYTAR_SERVICE, 'openrouter_api_key', settings.openrouterApiKey);
      } else {
        await keytar.deletePassword(KEYTAR_SERVICE, 'openrouter_api_key').catch(() => {});
      }
    }
    if (settings.openrouterModel !== undefined) setConfig('openrouter_model', settings.openrouterModel);
    if (settings.psiApiKey !== undefined) {
      if (settings.psiApiKey) {
        await keytar.setPassword(KEYTAR_SERVICE, 'psi_api_key', settings.psiApiKey);
      } else {
        await keytar.deletePassword(KEYTAR_SERVICE, 'psi_api_key').catch(() => {});
      }
    }
    if (settings.defaultEngine !== undefined) setConfig('default_engine', settings.defaultEngine);
    if (settings.defaultStorageMode !== undefined) setConfig('default_storage_mode', settings.defaultStorageMode);
    if (settings.crawlRetentionDays !== undefined) {
      setConfig('crawl_retention_days', String(settings.crawlRetentionDays));
      // Apply immediately so the user sees the effect of the setting they just saved.
      applyCrawlRetention();
    }

    return { success: true };
  } catch (err) {
    return { success: false, error: String(err) };
  }
});

ipcMain.handle(IPC.SETTINGS_TEST_BD, async (_event, apiKey: string, zone: string) => {
  const ok = await testBrightDataConnection(apiKey, zone);
  return { success: ok };
});

ipcMain.handle(IPC.SETTINGS_TEST_BD_BROWSER, async (_event, auth: string) => {
  const resolved = await resolveBrowserAuth(auth ?? '', await keytar.getPassword(KEYTAR_SERVICE, 'bd_api_key'));
  if ('error' in resolved) return { success: false, error: resolved.error };
  const ok = await testBrightDataBrowserConnection(resolved.auth);
  return { success: ok };
});

ipcMain.handle(IPC.SETTINGS_TEST_OLLAMA, async (_event, url: string) => {
  if (!isSafeLocalUrl(url)) {
    return { success: false, models: [], error: 'Ollama URL must be a local address (http://localhost:...).' };
  }
  const ok = await testOllamaConnection(url);
  const models = ok ? await listOllamaModels(url) : [];
  return { success: ok, models };
});

ipcMain.handle(IPC.SETTINGS_TEST_AI_PROVIDER, async (_event, provider: AIProvider, config: { ollamaUrl?: string; apiKey?: string }) => {
  return testAIProviderConnection(provider, config);
});

// ─── AI IPC Handlers ──────────────────────────────────────────────────────────

async function buildAIProviderConfig(): Promise<{ config: AIProviderConfig } | { error: string }> {
  const provider = (getConfig('ai_provider') as AIProvider) || 'ollama';
  switch (provider) {
    case 'openai': {
      const key = await keytar.getPassword(KEYTAR_SERVICE, 'openai_api_key');
      if (!key) return { error: 'OpenAI API key not configured. Go to Settings.' };
      return { config: { provider: 'openai', model: getConfig('openai_model') || 'gpt-4o-mini', apiKey: key } };
    }
    case 'anthropic': {
      const key = await keytar.getPassword(KEYTAR_SERVICE, 'anthropic_api_key');
      if (!key) return { error: 'Anthropic API key not configured. Go to Settings.' };
      return { config: { provider: 'anthropic', model: getConfig('anthropic_model') || 'claude-sonnet-4-20250514', apiKey: key } };
    }
    case 'gemini': {
      const key = await keytar.getPassword(KEYTAR_SERVICE, 'gemini_api_key');
      if (!key) return { error: 'Gemini API key not configured. Go to Settings.' };
      return { config: { provider: 'gemini', model: getConfig('gemini_model') || 'gemini-2.0-flash', apiKey: key } };
    }
    case 'openrouter': {
      const key = await keytar.getPassword(KEYTAR_SERVICE, 'openrouter_api_key');
      if (!key) return { error: 'OpenRouter API key not configured. Go to Settings.' };
      return { config: { provider: 'openrouter', model: getConfig('openrouter_model') || 'openai/gpt-4o-mini', apiKey: key } };
    }
    default:
      return { config: { provider: 'ollama', model: getConfig('ollama_model') || 'llama3', ollamaUrl: getConfig('ollama_url') || 'http://localhost:11434' } };
  }
}

ipcMain.handle(IPC.AI_ANALYZE, async (_event, crawlId: string) => {
  try {
    const result = await buildAIProviderConfig();
    if ('error' in result) return { success: false, error: result.error };
    const providerConfig = result.config;

    const pages = getPagesByCrawl(crawlId);
    let analyzed = 0;

    for (const page of pages) {
      const analysisInput = {
        url: page.url,
        title: page.title,
        metaDescription: page.metaDescription,
        h1: page.h1,
        wordCount: page.wordCount,
        statusCode: page.statusCode,
        canonicalUrl: page.canonicalUrl,
        isIndexable: page.isIndexable,
      };

      const [contentResult, technicalResult] = await Promise.all([
        analyzeContentQuality(analysisInput, providerConfig),
        analyzeTechnicalSEO(analysisInput, providerConfig),
      ]);

      const now = new Date().toISOString();

      upsertAIAnalysis({
        pageId: page.id,
        analysisType: 'content',
        score: contentResult.score,
        insightsJson: JSON.stringify(contentResult),
        createdAt: now,
      });

      upsertAIAnalysis({
        pageId: page.id,
        analysisType: 'technical',
        score: technicalResult.score,
        insightsJson: JSON.stringify(technicalResult),
        createdAt: now,
      });

      analyzed++;
      mainWindow?.webContents.send(IPC.AI_ANALYZE_PROGRESS, {
        total: pages.length,
        completed: analyzed,
        currentUrl: page.url,
      });
    }

    return { success: true, total: analyzed };
  } catch (err) {
    return { success: false, error: String(err) };
  }
});

ipcMain.handle(IPC.AI_ANALYZE_PAGE, async (_event, pageId: string, pageData: { url: string; title: string | null; metaDescription: string | null; h1: string | null; wordCount: number | null; statusCode: number | null; canonicalUrl: string | null; isIndexable: boolean | null }) => {
  try {
    const result = await buildAIProviderConfig();
    if ('error' in result) return { success: false, error: result.error };
    const providerConfig = result.config;

    const analysisInput = {
      url: pageData.url,
      title: pageData.title,
      metaDescription: pageData.metaDescription,
      h1: pageData.h1,
      wordCount: pageData.wordCount,
      statusCode: pageData.statusCode,
      canonicalUrl: pageData.canonicalUrl,
      isIndexable: pageData.isIndexable ?? true,
    };

    const [contentResult, technicalResult] = await Promise.all([
      analyzeContentQuality(analysisInput, providerConfig),
      analyzeTechnicalSEO(analysisInput, providerConfig),
    ]);

    const now = new Date().toISOString();

    upsertAIAnalysis({
      pageId,
      analysisType: 'content',
      score: contentResult.score,
      insightsJson: JSON.stringify(contentResult),
      createdAt: now,
    });

    upsertAIAnalysis({
      pageId,
      analysisType: 'technical',
      score: technicalResult.score,
      insightsJson: JSON.stringify(technicalResult),
      createdAt: now,
    });

    return { success: true };
  } catch (err) {
    return { success: false, error: String(err) };
  }
});

ipcMain.handle(IPC.AI_GET_RESULTS, (_event, pageId: string) => {
  return getAIAnalysisByPage(pageId);
});

ipcMain.handle(IPC.AI_ANALYZE_ISSUES, async (_event, data: { crawlId: string; issueType: string; severity: string; affectedPages: { url: string; title?: string | null; statusCode?: number | null }[] }) => {
  try {
    const result = await buildAIProviderConfig();
    if ('error' in result) return { success: false, error: result.error };

    const analysis = await analyzeIssueGroup(data.issueType, data.affectedPages, result.config);
    const now = new Date().toISOString();

    const rec: IssueRecommendation = {
      crawlId: data.crawlId,
      issueType: data.issueType,
      severity: data.severity as IssueRecommendation['severity'],
      explanation: analysis.explanation,
      fixSuggestions: analysis.fixSuggestions,
      affectedCount: data.affectedPages.length,
      createdAt: now,
    };
    upsertIssueRecommendation(rec);
    return { success: true, recommendation: rec };
  } catch (err) {
    return { success: false, error: String(err) };
  }
});

ipcMain.handle(IPC.AI_GET_ISSUE_RECS, (_event, crawlId: string) => {
  return getIssueRecommendationsByCrawl(crawlId);
});

// ─── SERP IPC Handlers ─────────────────────────────────────────────────────────

ipcMain.handle(IPC.SERP_QUERY, async (_event, data: { crawlId: string; keywords: string[]; location?: string; device?: 'desktop' | 'mobile' }) => {
  try {
    const apiKey = await keytar.getPassword(KEYTAR_SERVICE, 'bd_api_key');
    // Deliberately not bd_zone: the crawl zone is a Web Unlocker zone, which
    // this endpoint accepts and then answers without any organic results.
    const serpZone = await keytar.getPassword(KEYTAR_SERVICE, 'bd_serp_zone');
    if (!apiKey) return { success: false, error: 'Bright Data API key not configured' };
    if (!serpZone) {
      return { success: false, error: 'No Bright Data SERP zone configured. Add a SERP API zone in Settings — a Web Unlocker zone cannot serve SERP queries.' };
    }
    if (!data.keywords?.length) return { success: false, error: 'No keywords provided' };

    const results = await querySerpBatch(data.keywords, apiKey, serpZone, data.location, data.device);
    const succeeded = results.filter(r => !r.error);
    storeSerpResults(data.crawlId, succeeded);

    const totalCost = succeeded.reduce((sum, r) => sum + (r.costUsd || 0), 0);
    const firstError = results.find(r => r.error)?.error;

    // Nothing was stored, so reporting success would claim rows that do not exist.
    if (succeeded.length === 0) {
      return { success: false, error: firstError || 'All SERP queries failed', total: 0, totalCost: 0 };
    }
    return {
      success: true,
      total: succeeded.length,
      totalCost,
      ...(firstError ? { error: `${results.length - succeeded.length} of ${results.length} queries failed — ${firstError}` } : {}),
    };
  } catch (err) {
    return { success: false, error: String(err) };
  }
});

ipcMain.handle(IPC.SERP_GET_RESULTS, (_event, crawlId: string) => {
  return getSerpResults(crawlId);
});

// ─── Usage / Cost IPC ──────────────────────────────────────────────────────────

ipcMain.handle(IPC.USAGE_GET_STATS, () => {
  return getUsageStats();
});

// ─── Crawl Comparison IPC ──────────────────────────────────────────────────────

ipcMain.handle(IPC.DATA_COMPARE_CRAWLS, (_e, crawlIdA: string, crawlIdB: string) => {
  return compareCrawls(crawlIdA, crawlIdB);
});

// ─── GSC IPC Handlers ──────────────────────────────────────────────────────────

ipcMain.handle(IPC.GSC_CONNECT, async () => {
  const id = getConfig('gsc_client_id');
  const secret = getConfig('gsc_client_secret');
  if (!id || !secret) throw new Error('Set gsc_client_id and gsc_client_secret in Settings first');
  setGSCCredentials(id, secret);
  return connectGSC();
});

ipcMain.handle(IPC.GSC_DISCONNECT, async () => {
  await clearGSCTokens();
  return true;
});

ipcMain.handle(IPC.GSC_GET_SITES, async () => {
  return getGSCSites();
});

ipcMain.handle(IPC.GSC_FETCH_DATA, async (_e, siteUrl: string) => {
  return fetchGSCData(siteUrl);
});

ipcMain.handle(IPC.GSC_GET_STATUS, async () => {
  return isGSCConnected();
});

// ─── GEO/AEO IPC Handlers ──────────────────────────────────────────────────────

ipcMain.handle(IPC.GEO_ANALYZE, async (_event, crawlId: string) => {
  try {
    const pages = getPagesByCrawl(crawlId).filter(p => p.statusCode === 200);
    const links = getLinksByCrawl(crawlId);
    const images = getImagesByCrawl(crawlId);
    const scores = analyzeGEOBatch(pages, links, images);
    upsertGEOScoresBatch(scores);
    return { success: true, total: scores.length };
  } catch (err) {
    return { success: false, error: String(err) };
  }
});

ipcMain.handle(IPC.GEO_GET_SCORES, (_event, crawlId: string) => {
  return getGEOScoresByCrawl(crawlId);
});

// ─── Performance IPC Handlers ───────────────────────────────────────────────────

ipcMain.handle(IPC.PERF_ANALYZE, async (_event, crawlId: string) => {
  try {
    const pages = getPagesByCrawl(crawlId);
    const images = getImagesByCrawl(crawlId);
    const scores = analyzePerformanceBatch(pages, images);
    upsertPerformanceScoresBatch(scores);
    return { success: true, total: scores.length };
  } catch (err) {
    return { success: false, error: String(err) };
  }
});

ipcMain.handle(IPC.PERF_GET_SCORES, (_event, crawlId: string) => {
  return getPerformanceScoresByCrawl(crawlId);
});

// ─── PageSpeed Insights / CWV IPC Handlers ─────────────────────────────────────

ipcMain.handle(IPC.PSI_ANALYZE, async (_event, payload: { crawlId: string; strategy?: PsiStrategy }) => {
  try {
    const strategy: PsiStrategy = payload.strategy === 'desktop' ? 'desktop' : 'mobile';
    const apiKey = await keytar.getPassword(KEYTAR_SERVICE, 'psi_api_key');
    const pages = getPagesByCrawl(payload.crawlId)
      .filter(p => p.statusCode !== null && p.statusCode >= 200 && p.statusCode < 300);
    if (pages.length === 0) {
      return { success: false, error: 'No 2xx pages in this crawl to analyze.' };
    }
    const result = await analyzePsiBatch(pages, strategy, apiKey, (done, total, url) => {
      mainWindow?.webContents.send('psi:progress', { done, total, url });
    });
    if (result.scores.length > 0) upsertPsiScoresBatch(result.scores);
    if (result.scores.length === 0 && result.skippedUnreachable === pages.length) {
      return { success: false, error: 'PSI can only test public URLs — every page in this crawl is on a local/private host.' };
    }
    if (result.scores.length === 0 && result.errors.length > 0) {
      return { success: false, error: `PSI failed for all URLs (first: ${result.errors[0].error}). Keyless quota is tiny — add a free API key in Settings.` };
    }
    return {
      success: true,
      total: result.scores.length,
      errors: result.errors.length,
      skippedUnreachable: result.skippedUnreachable,
      capped: !apiKey && pages.length > PSI_MAX_URLS_KEYLESS ? PSI_MAX_URLS_KEYLESS : undefined,
    };
  } catch (err) {
    return { success: false, error: String(err) };
  }
});

ipcMain.handle(IPC.PSI_GET_SCORES, (_event, crawlId: string) => {
  return getPsiScoresByCrawl(crawlId);
});

// ─── Report IPC Handlers ────────────────────────────────────────────────────────

ipcMain.handle(IPC.REPORT_GENERATE_PDF, async (_event, data: { config: ReportConfig; crawlId: string }) => {
  try {
    const pages = getPagesByCrawl(data.crawlId);
    const links = getLinksByCrawl(data.crawlId);
    const images = getImagesByCrawl(data.crawlId);
    const geoScores = getGEOScoresByCrawl(data.crawlId);
    const perfScores = getPerformanceScoresByCrawl(data.crawlId);
    return generatePdfReport({ config: data.config, pages, links, images, geoScores, perfScores });
  } catch (err) {
    return { success: false, error: String(err) };
  }
});

// ─── Bulk / Flexible Export IPC Handlers ────────────────────────────────────────

function buildCsvString(rows: Record<string, unknown>[]): string {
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

function pageToFullRow(p: PageData): Record<string, unknown> {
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

function linkToRow(l: LinkData): Record<string, unknown> {
  return {
    source_url: l.sourceUrl, target_url: l.targetUrl, anchor_text: l.anchorText ?? '',
    type: l.isInternal ? 'internal' : 'external', rel: l.relAttr ?? '',
    status_code: l.statusCode ?? '',
  };
}

function imageToRow(img: ImageData): Record<string, unknown> {
  return {
    image_url: img.imageUrl, source_page: img.pageUrl, alt_text: img.altText ?? '',
    format: img.format ?? '', has_width: img.hasWidth ? 'true' : 'false',
    has_height: img.hasHeight ? 'true' : 'false', is_lazy: img.isLazy ? 'true' : 'false',
    status_code: img.statusCode ?? '',
  };
}

function geoToRow(g: GEOScore): Record<string, unknown> {
  return {
    url: g.url, overall_score: g.overallScore, entity_clarity: g.entityClarity,
    answer_readiness: g.answerReadiness, citation_signals: g.citationSignals,
    structured_data_completeness: g.structuredDataCompleteness,
    issues: g.issues.map(i => i.message).join(' | '),
  };
}

function perfToRow(p: PerformanceScore): Record<string, unknown> {
  return {
    url: p.url, overall_score: p.overallScore, ttfb_score: p.ttfbScore,
    page_size_score: p.pageSizeScore, image_opt_score: p.imageOptScore,
    content_efficiency: p.contentEfficiency, ttfb_ms: p.ttfbMs,
    total_bytes: p.totalBytes, image_bytes: p.imageBytes,
    issues: p.issues.map(i => i.message).join(' | '),
  };
}

function getCategoryData(crawlId: string, category: BulkExportCategory): { rows: Record<string, unknown>[]; label: string } {
  switch (category) {
    case 'all_inlinks': {
      const links = getLinksByCrawl(crawlId);
      return { rows: links.map(linkToRow), label: 'all-inlinks' };
    }
    case 'all_outlinks': {
      const links = getLinksByCrawl(crawlId);
      return { rows: links.map(linkToRow), label: 'all-outlinks' };
    }
    case 'internal_links': {
      const links = getInternalLinks(crawlId);
      return { rows: links.map(linkToRow), label: 'internal-links' };
    }
    case 'external_links': {
      const links = getExternalLinks(crawlId);
      return { rows: links.map(linkToRow), label: 'external-links' };
    }
    case 'inlinks_to_3xx': {
      const links = getInlinksToStatusCode(crawlId, 300, 400);
      return { rows: links.map(linkToRow), label: 'inlinks-to-3xx' };
    }
    case 'inlinks_to_4xx': {
      const links = getInlinksToStatusCode(crawlId, 400, 500);
      return { rows: links.map(linkToRow), label: 'inlinks-to-4xx' };
    }
    case 'inlinks_to_5xx': {
      const links = getInlinksToStatusCode(crawlId, 500, 600);
      return { rows: links.map(linkToRow), label: 'inlinks-to-5xx' };
    }
    case 'all_pages_full': {
      const pages = getPagesByCrawl(crawlId);
      return { rows: pages.map(pageToFullRow), label: 'all-pages-full' };
    }
    case 'pages_2xx': {
      const pages = getPagesByStatusRange(crawlId, 200, 300);
      return { rows: pages.map(pageToFullRow), label: 'pages-2xx' };
    }
    case 'pages_3xx': {
      const pages = getPagesByStatusRange(crawlId, 300, 400);
      return { rows: pages.map(pageToFullRow), label: 'pages-3xx' };
    }
    case 'pages_4xx': {
      const pages = getPagesByStatusRange(crawlId, 400, 500);
      return { rows: pages.map(pageToFullRow), label: 'pages-4xx' };
    }
    case 'pages_5xx': {
      const pages = getPagesByStatusRange(crawlId, 500, 600);
      return { rows: pages.map(pageToFullRow), label: 'pages-5xx' };
    }
    case 'non_indexable_pages': {
      const pages = getNonIndexablePages(crawlId);
      return { rows: pages.map(pageToFullRow), label: 'non-indexable' };
    }
    case 'all_images': {
      const images = getImagesByCrawl(crawlId);
      return { rows: images.map(imageToRow), label: 'all-images' };
    }
    case 'images_missing_alt': {
      const images = getImagesMissingAlt(crawlId);
      return { rows: images.map(imageToRow), label: 'images-missing-alt' };
    }
    case 'geo_scores': {
      const scores = getGEOScoresByCrawl(crawlId);
      return { rows: scores.map(geoToRow), label: 'geo-scores' };
    }
    case 'perf_scores': {
      const scores = getPerformanceScoresByCrawl(crawlId);
      return { rows: scores.map(perfToRow), label: 'perf-scores' };
    }
    case 'redirects': {
      const redirects = getRedirectsByCrawl(crawlId);
      return {
        rows: redirects.map(r => ({
          source_url: r.sourceUrl, target_url: r.targetUrl, status_code: r.statusCode,
          hop_number: r.hopNumber, final_url: r.finalUrl,
        })),
        label: 'redirects',
      };
    }
    case 'hreflang': {
      const hreflang = getHreflangByCrawl(crawlId);
      return {
        rows: hreflang.map(h => ({ page_url: h.pageUrl, hreflang: h.hreflang, href: h.href })),
        label: 'hreflang',
      };
    }
    case 'duplicates': {
      const dupes = getDuplicatesByCrawl(crawlId);
      return {
        rows: dupes.map(d => ({ content_hash: d.contentHash, urls: d.urls.join(' | '), count: d.urls.length })),
        label: 'duplicates',
      };
    }
    case 'custom_extractions': {
      const extracts = getCustomExtractionsByCrawl(crawlId);
      return {
        rows: extracts.map(e => ({ page_url: e.pageUrl, rule_name: e.ruleName, selector: e.selector, value: e.value ?? '' })),
        label: 'custom-extractions',
      };
    }
    default:
      return { rows: [], label: 'unknown' };
  }
}

const EXPORT_FILTER_NAMES: Record<ExportFormat, string> = { csv: 'CSV', json: 'JSON', xlsx: 'Excel workbook' };

function writeExportFile(filePath: string, rows: Record<string, unknown>[], format: ExportFormat, sheetName = 'Serpent'): void {
  if (format === 'csv') {
    fs.writeFileSync(filePath, buildCsvString(rows), 'utf8');
  } else if (format === 'xlsx') {
    fs.writeFileSync(filePath, buildXlsx([{ name: sheetName, rows }]));
  } else {
    fs.writeFileSync(filePath, JSON.stringify(rows, null, 2), 'utf8');
  }
}

ipcMain.handle(IPC.EXPORT_BULK, async (_event, req: BulkExportRequest) => {
  try {
    const { crawlId, categories, format } = req;
    const ext: ExportFormat = format === 'csv' || format === 'xlsx' ? format : 'json';

    if (categories.length === 1) {
      // Single category: save as single file
      const { rows, label } = getCategoryData(crawlId, categories[0]);
      if (rows.length === 0) return { success: false, error: 'No data for this export' };
      const { filePath } = await dialog.showSaveDialog({
        defaultPath: `serpent-${label}.${ext}`,
        filters: [{ name: EXPORT_FILTER_NAMES[ext], extensions: [ext] }],
      });
      if (!filePath) return { success: false, cancelled: true };
      writeExportFile(filePath, rows, format, label);
      return { success: true, filePath, totalRows: rows.length };
    }

    if (format === 'xlsx') {
      // Multiple categories in XLSX: one workbook, one sheet per category.
      const sheets = categories
        .map(cat => getCategoryData(crawlId, cat))
        .filter(d => d.rows.length > 0)
        .map(d => ({ name: d.label, rows: d.rows }));
      if (sheets.length === 0) return { success: false, error: 'No data for this export' };
      const { filePath } = await dialog.showSaveDialog({
        defaultPath: 'serpent-export.xlsx',
        filters: [{ name: EXPORT_FILTER_NAMES.xlsx, extensions: ['xlsx'] }],
      });
      if (!filePath) return { success: false, cancelled: true };
      fs.writeFileSync(filePath, buildXlsx(sheets));
      return { success: true, filePath, totalRows: sheets.reduce((n, s) => n + s.rows.length, 0) };
    }

    // Multiple categories: pick a folder, save as separate files
    const { filePaths } = await dialog.showOpenDialog({
      properties: ['openDirectory'],
      title: 'Select folder for bulk export',
    });
    if (!filePaths || filePaths.length === 0) return { success: false, cancelled: true };

    const dir = filePaths[0];
    let totalFiles = 0;
    let totalRows = 0;
    for (const cat of categories) {
      const { rows, label } = getCategoryData(crawlId, cat);
      if (rows.length === 0) continue;
      const outPath = path.join(dir, `serpent-${label}.${ext}`);
      writeExportFile(outPath, rows, format);
      totalFiles++;
      totalRows += rows.length;
    }
    return { success: true, filePath: dir, totalFiles, totalRows };
  } catch (err) {
    return { success: false, error: String(err) };
  }
});

ipcMain.handle(IPC.EXPORT_PER_URL, async (_event, req: PerUrlExportRequest) => {
  try {
    const { crawlId, urls, type, format } = req;
    const ext: ExportFormat = format === 'csv' || format === 'xlsx' ? format : 'json';

    let rows: Record<string, unknown>[] = [];
    let label = '';
    if (type === 'inlinks') {
      const links = getInlinksForUrls(crawlId, urls);
      rows = links.map(linkToRow);
      label = 'inlinks';
    } else if (type === 'outlinks') {
      const links = getOutlinksForUrls(crawlId, urls);
      rows = links.map(linkToRow);
      label = 'outlinks';
    } else if (type === 'images') {
      const images = getImagesForUrls(crawlId, urls);
      rows = images.map(imageToRow);
      label = 'images';
    }

    if (rows.length === 0) return { success: false, error: 'No data for selected URLs' };

    const { filePath } = await dialog.showSaveDialog({
      defaultPath: `serpent-${label}-${urls.length}-pages.${ext}`,
      filters: [{ name: EXPORT_FILTER_NAMES[ext], extensions: [ext] }],
    });
    if (!filePath) return { success: false, cancelled: true };
    writeExportFile(filePath, rows, format, label);
    return { success: true, filePath, totalRows: rows.length };
  } catch (err) {
    return { success: false, error: String(err) };
  }
});

// ─── Discover (Competitor Discovery + Content Gap) ────────────────────────────

ipcMain.handle(IPC.DISCOVER_COMPETITORS, async (_event, data: { crawlId: string; domain: string; keywords: string[]; country?: string }) => {
  try {
    const apiKey = await keytar.getPassword(KEYTAR_SERVICE, 'bd_api_key');
    if (!apiKey) return { success: false, error: 'Bright Data API key not configured' };
    const results = await discoverCompetitors(data.crawlId, data.domain, data.keywords, apiKey, data.country);
    return { success: true, results, total: Array.isArray(results) ? results.length : 0 };
  } catch (err) {
    return { success: false, error: String(err) };
  }
});

ipcMain.handle(IPC.DISCOVER_CONTENT_GAPS, async (_event, data: { crawlId: string; domain: string; topics: string[]; country?: string }) => {
  try {
    const apiKey = await keytar.getPassword(KEYTAR_SERVICE, 'bd_api_key');
    if (!apiKey) return { success: false, error: 'Bright Data API key not configured' };
    const pages = getPagesByCrawl(data.crawlId);
    const crawledUrls = pages.map(p => p.url);
    const crawledTitles = pages.map(p => p.title || '');
    const gaps = await discoverContentGaps(data.crawlId, data.domain, data.topics, crawledUrls, crawledTitles, apiKey, data.country);
    return { success: true, gaps, total: Array.isArray(gaps) ? gaps.length : 0 };
  } catch (err) {
    return { success: false, error: String(err) };
  }
});

ipcMain.handle(IPC.DISCOVER_GET_RESULTS, async (_event, data: { crawlId: string; searchType?: string }) => {
  try {
    return getDiscoverResults(data.crawlId, data.searchType);
  } catch (err) {
    return [];
  }
});

ipcMain.handle(IPC.DISCOVER_GET_GAPS, async (_event, crawlId: string) => {
  try {
    return getContentGaps(crawlId);
  } catch (err) {
    return [];
  }
});

// ─── Robots.txt tester ───────────────────────────────────────────────────────

ipcMain.handle(IPC.ROBOTS_TEST, async (_event, req: RobotsTestRequest) => {
  try {
    return runRobotsTest(req);
  } catch (err) {
    return {
      allowed: true,
      matchedRule: `Error: ${(err as Error).message}`,
      ruleType: 'none' as const,
      appliedAgent: '*',
    };
  }
});

// ─── Sitemap: generate ────────────────────────────────────────────────────────

ipcMain.handle(IPC.SITEMAP_GENERATE, async (_event, opts: SitemapGenerateOptions) => {
  try {
    const pages = getPagesByCrawl(opts.crawlId);
    const bundle = buildSitemap(pages, opts);

    // Ask user where to write. Default filename is the index when present,
    // else the single sitemap file.
    const defaultName = bundle.index ? bundle.index.filename : bundle.files[0]?.filename ?? 'sitemap.xml';
    const result = await dialog.showSaveDialog({
      title: 'Save Sitemap',
      defaultPath: defaultName,
      filters: [{ name: 'XML Sitemap', extensions: ['xml'] }],
    });
    if (result.canceled || !result.filePath) {
      return {
        ok: false,
        canceled: true,
        totalUrls: bundle.totalUrls,
        files: bundle.files.map((f) => ({ filename: f.filename, urlCount: f.urlCount })),
      };
    }

    const dir = path.dirname(result.filePath);
    // Always write child sitemap files alongside, using their default names.
    const written: string[] = [];
    for (const f of bundle.files) {
      const target = path.join(dir, f.filename);
      fs.writeFileSync(target, f.xml, 'utf8');
      written.push(target);
    }
    if (bundle.index) {
      // Honour user-supplied filename for the top-level index.
      fs.writeFileSync(result.filePath, bundle.index.xml, 'utf8');
      written.push(result.filePath);
    } else {
      // Single-file: rename if user picked a different filename.
      if (path.basename(result.filePath) !== bundle.files[0].filename) {
        fs.writeFileSync(result.filePath, bundle.files[0].xml, 'utf8');
        written.push(result.filePath);
      }
    }
    return {
      ok: true,
      canceled: false,
      totalUrls: bundle.totalUrls,
      files: bundle.files.map((f) => ({ filename: f.filename, urlCount: f.urlCount })),
      written,
    };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
});

// ─── Sitemap: analyze ─────────────────────────────────────────────────────────

ipcMain.handle(IPC.LLMS_TXT_ANALYZE, async (_event, payload: { crawlId: string; siteUrl: string }) => {
  if (!isSafeExternalUrl(payload.siteUrl)) {
    return { error: 'Blocked: internal URL' };
  }
  try {
    // Pages are optional — an empty crawl still yields structural validation,
    // it just cannot report link coverage.
    const pages = payload.crawlId ? getPagesByCrawl(payload.crawlId) : [];
    return await analyzeLlmsTxt(payload.siteUrl, pages);
  } catch (err) {
    return { error: (err as Error).message };
  }
});

ipcMain.handle(IPC.SITEMAP_ANALYZE, async (_event, payload: { crawlId: string; sitemapUrl: string }) => {
  try {
    const pages = getPagesByCrawl(payload.crawlId);
    return await runSitemapAnalyze(payload.sitemapUrl, pages);
  } catch (err) {
    return {
      sitemapUrl: payload.sitemapUrl,
      fetchedSitemaps: [],
      urlsInSitemap: [],
      notInSitemap: [],
      orphanFromSitemap: [],
      nonIndexableInSitemap: [],
      duplicateInSitemap: [],
      errors: [(err as Error).message],
    };
  }
});

ipcMain.handle(IPC.SITEMAP_FETCH_URLS, async (_event, sitemapUrl: string) => {
  if (!isSafeExternalUrl(sitemapUrl)) return { urls: [], error: 'Blocked: internal URL' };
  try {
    const xml = await new Promise<string>((resolve, reject) => {
      const mod = sitemapUrl.startsWith('https') ? require('https') : require('http');
      mod.get(sitemapUrl, { headers: { 'User-Agent': DEFAULT_USER_AGENT } }, (res: import('http').IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        res.on('error', reject);
      }).on('error', reject);
    });
    const urls: string[] = [];
    const locRe = /<loc>(.*?)<\/loc>/gi;
    let m: RegExpExecArray | null;
    while ((m = locRe.exec(xml)) !== null) urls.push(m[1].trim());
    return { urls };
  } catch (err) {
    return { urls: [], error: String(err) };
  }
});
