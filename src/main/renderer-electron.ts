import { BrowserWindow, session } from 'electron';
import type { CrawlConfig } from '../types/index';
import { DEFAULT_USER_AGENT, isSameAuthScope, type RenderedPage } from './crawler-local';

// --- JS rendering via hidden Electron BrowserWindow ---
// Reuses Electron's own Chromium — no extra binary needed.

// Electron allows a single onHeadersReceived listener per session, so register
// one global hook lazily and route main-frame response headers by webContentsId.
// This is how the JS-render path learns security headers (HSTS/CSP/etc.) that
// executeJavaScript cannot see.
const renderedHeaders = new Map<number, Record<string, string>>();

// Redirects followed by each rendering window, in order.
const renderedHops = new Map<number, { url: string; statusCode: number; redirectURL: string }[]>();

// Host scope of the Basic-auth credentials attached to each rendering window.
const renderAuthScopes = new Map<number, string>();
let headerHookInstalled = false;

function installHeaderHook(): void {
  if (headerHookInstalled) return;
  headerHookInstalled = true;
  try {
    // Chromium replays extraHeaders across redirects, so strip Basic auth once a
    // rendered navigation leaves the host the credentials were entered for.
    session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
      const scope = typeof details.webContentsId === 'number'
        ? renderAuthScopes.get(details.webContentsId)
        : undefined;
      if (scope && !isSameAuthScope(scope, details.url)) {
        const headers = { ...details.requestHeaders };
        for (const name of Object.keys(headers)) {
          if (name.toLowerCase() === 'authorization') delete headers[name];
        }
        callback({ requestHeaders: headers });
        return;
      }
      callback({});
    });
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      if (details.resourceType === 'mainFrame' && typeof details.webContentsId === 'number') {
        const flat: Record<string, string> = {};
        for (const [k, v] of Object.entries(details.responseHeaders ?? {})) {
          flat[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
        }
        renderedHeaders.set(details.webContentsId, flat);
      }
      callback({});
    });
    session.defaultSession.webRequest.onBeforeRedirect((details) => {
      if (details.resourceType === 'mainFrame' && typeof details.webContentsId === 'number') {
        renderedHops.get(details.webContentsId)?.push({
          url: details.url, statusCode: details.statusCode, redirectURL: details.redirectURL,
        });
      }
    });
  } catch {
    // session unavailable (tests / early startup) — headers stay uncaptured
  }
}

export async function fetchRenderedPage(
  url: string,
  timeout: number,
  config: CrawlConfig
): Promise<RenderedPage> {
  const startTime = Date.now();
  let statusCode = 0;

  // SPA pages need a generous timeout — at least 15 s
  const effectiveTimeout = Math.max(timeout, 15000);

  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 1024,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: true,
      images: true, // keep images enabled — some SPAs depend on them
    },
  });

  // Prevent popups
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  installHeaderHook();
  const wcId = win.webContents.id;
  if (config.authUser) renderAuthScopes.set(wcId, url);
  renderedHops.set(wcId, []);

  const redirectChain = (): RenderedPage['redirectChain'] => {
    const hops = renderedHops.get(wcId) ?? [];
    if (hops.length === 0) return [];
    return [
      ...hops.map(hop => ({ url: hop.url, statusCode: hop.statusCode })),
      { url: hops[hops.length - 1].redirectURL, statusCode: statusCode || 200 },
    ];
  };

  try {
    // Phase 1: wait for the page to finish loading
    await Promise.race([
      new Promise<void>((resolve, reject) => {
        // Capture HTTP status code of the main document navigation
        win.webContents.on('did-navigate', (_e, _navUrl, httpResponseCode) => {
          statusCode = httpResponseCode;
        });

        // Only treat main-frame failures as load errors
        win.webContents.on(
          'did-fail-load',
          (_e: Electron.Event, errorCode: number, errorDescription: string, _validatedURL: string, isMainFrame: boolean) => {
            if (isMainFrame) {
              console.error(`[JS-RENDER] Main frame failed: ${errorCode} ${errorDescription} for ${url}`);
              reject(new Error(`did-fail-load: ${errorCode} ${errorDescription}`));
            }
            // Sub-frame failures are ignored
          }
        );

        // UA + auth + custom headers apply to the rendered navigation too.
        // Cookies persist natively via the session's cookie store, so the
        // JS-render path gets session-cookie support for free.
        const loadOptions: Electron.LoadURLOptions = {
          userAgent: config.userAgent?.trim() || DEFAULT_USER_AGENT,
        };
        const extraHeaderLines: string[] = [];
        for (const h of config.customHeaders ?? []) {
          const name = h.name?.trim();
          if (name && h.value != null) extraHeaderLines.push(`${name}: ${h.value}`);
        }
        if (config.authUser) {
          extraHeaderLines.push(
            'Authorization: Basic ' + Buffer.from(`${config.authUser}:${config.authPass ?? ''}`).toString('base64')
          );
        }
        if (extraHeaderLines.length > 0) loadOptions.extraHeaders = extraHeaderLines.join('\n');

        win.webContents.loadURL(url, loadOptions)
          .then(() => {
            // loadURL resolves when did-finish-load fires → page + JS parsed
            resolve();
          })
          .catch((err: Error) => {
            console.error(`[JS-RENDER] loadURL rejected for ${url}:`, err.message);
            reject(err);
          });
      }),
      new Promise<void>((_, reject) =>
        setTimeout(() => reject(new Error('js-render timeout (phase 1)')), effectiveTimeout)
      ),
    ]);

    // Phase 2: give the SPA time to render — poll until anchors appear or max wait
    const spaWait = Math.min(5000, effectiveTimeout - (Date.now() - startTime));
    const pollInterval = 300;
    let waited = 0;
    while (waited < spaWait) {
      const anchorCount = (await win.webContents.executeJavaScript(
        'document.querySelectorAll("a[href]").length'
      )) as number;
      if (anchorCount > 0) break;
      await new Promise(r => setTimeout(r, pollInterval));
      waited += pollInterval;
    }

    const html = (await win.webContents.executeJavaScript(
      'document.documentElement.outerHTML'
    )) as string;

    return { html, statusCode: statusCode || 200, responseTimeMs: Date.now() - startTime, headers: renderedHeaders.get(wcId) ?? null, redirectChain: redirectChain() };
  } catch (err) {
    // Even on timeout/error, try to grab whatever HTML rendered so far
    console.error(`[JS-RENDER] Error for ${url}:`, (err as Error).message);
    try {
      const partialHtml = (await win.webContents.executeJavaScript(
        'document.documentElement.outerHTML'
      )) as string;
      if (partialHtml && partialHtml.length > 200) {
        return { html: partialHtml, statusCode: statusCode || 200, responseTimeMs: Date.now() - startTime, headers: renderedHeaders.get(wcId) ?? null, redirectChain: redirectChain() };
      }
    } catch { /* window already destroyed or unreachable */ }
    return { html: '', statusCode: 0, responseTimeMs: Date.now() - startTime, headers: null };
  } finally {
    renderedHeaders.delete(wcId);
    renderAuthScopes.delete(wcId);
    renderedHops.delete(wcId);
    if (!win.isDestroyed()) win.destroy();
  }
}
