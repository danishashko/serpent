# Serpent · Free, open-source SEO crawler

Find broken links, follow redirects and see which pages search engines can index. Serpent runs on Windows, macOS and Linux. Start a local crawl without an account or API key.

[**Download Serpent**](https://github.com/danishashko/serpent/releases/latest) · [Build from source](#run-from-source) · [npm CLI](https://www.npmjs.com/package/serpent-seo) · [MCP server](#mcp-server) · [MIT license](LICENSE)

![Serpent in dark mode showing 18 sample pages sorted by status, with two 404s and one redirect](docs/crawl-overview.png)

*Serpent 1.5.0 in dark mode. The sample crawl of `alder.example` shows two missing pages and one redirect.*

## From a 404 to a fix

The sample crawl found two missing pages, `/products/linen` and `/stockists`. Here's how to check your own site.

1. In **Crawl setup**, paste your starting address into **Seed URL**. Keep **Local** selected, set a URL limit and click **Start Crawl**.
2. Select **4xx / 5xx Errors** to see failed requests. Check the status of each URL. A 404 means the page was missing when Serpent requested it.
3. Open **Links** and filter by the missing URL to find the pages linking to it. Update those links or restore the page.
4. After you fix the links, run the crawl again and choose **Compare** to see what changed.

[View crawl setup in light mode](docs/crawl-setup.png) · [See the filtered export menu](docs/crawl-export.png)

## What you can do locally

| Task | Where to look |
| --- | --- |
| Review a site migration | Open **Redirects** for redirect chains, then **Sitemap** to check which pages the sitemap includes. |
| Audit titles and descriptions | Choose **Issues** for affected URLs. In **Pages**, choose **All columns** for lengths and pixel widths. |
| Explore the site structure | Choose **All reports** to open **Map**, **Phrases** or **Duplicates**. |
| Share a fix list | Filter **Pages** and choose **Export** for CSV, JSON or XLSX. Use **Bulk export** for multiple reports. |
| Automate a crawl | Use the [standalone CLI](#run-serpent-from-a-terminal) for a file or the [MCP server](#mcp-server) to query saved crawls. |

Serpent stores crawl history in SQLite on your computer. Local crawls request pages and resources from websites. Optional services such as Bright Data, hosted AI providers and Google Search Console send requests to those providers and may incur charges. See the [privacy policy](PRIVACY_POLICY.md).

## Features

<details open>
<summary><b>Crawling</b></summary>

- **Local crawl engine** (axios) with configurable concurrency, depth, URL limits, and **per-request rate limiting**
- **Bright Data integration** to bypass bot protection on difficult sites
- **JavaScript rendering** via Electron's built-in Chromium — no headless browser needed
- **robots.txt** parsing and enforcement — the rule group follows the crawl User-Agent, so crawling as Googlebot obeys Googlebot's rules
- **Scoping modes** — full domain, single subdomain, start-folder only, or an exact **URL list** (paste, clipboard, sitemap, or file — across multiple domains)
- **Include / exclude URL patterns** (regex) and **URL parameter stripping** (`utm_*`, `fbclid`, …) to keep crawls focused and deduplicated
- **Configurable User-Agent** (Googlebot, Bingbot, Chrome presets or custom), **custom HTTP headers**, **HTTP Basic auth** (scoped to the host you entered it for — never forwarded across an off-host redirect), and **session cookies** for authenticated crawls
- **Scheduled crawls** — recurring local crawls that run while the app is open, with optional **auto-compare** that diffs each run against the previous one
- **Crawl retention** — optionally auto-delete crawls after 30/60/90 days, with a per-crawl lock to keep the ones that matter
- **Headless CLI mode** — `serpent --headless-crawl=<url> --output=pages.csv` crawls and exports without opening a window (`--no-link-checks` skips the external link, image and sitemap pass). Name the output `.xlsx` to get one workbook with Pages, Links and Images sheets
- **Pause / Resume / Stop** with persistent crawl state and cost continuity
- **Crawl comparison** — diff any two crawls to see new, removed, and changed pages
</details>

<details>
<summary><b>SEO Extraction</b></summary>

- Title tags & meta descriptions (with pixel-width estimation)
- H1/H2 headings, canonical URLs, and indexability analysis (noindex, canonical, status codes)
- Internal & external link mapping with anchor text and `rel` attributes
- Image inventory — alt text, dimensions, format, and lazy-load detection
- Word count, page size, and text-to-HTML ratio
- **Redirect chain detection** — every hop with status codes
- **Broken link detection**: every page that links to a dead internal URL, a dead external URL (404, 410 or a host that no longer resolves) or a redirecting internal URL, with the offending link named. Sites that only block bots (403, 429) are not reported as broken
- **Broken image detection**: image files that return 404 or 410
- **XML sitemap audit**: finds the sitemap from `robots.txt`, then flags non-indexable URLs listed in it and indexable pages missing from it
- **Phrase analysis (n-grams)**: the most used 1 to 4 word phrases across page titles, H1s, H2s, meta descriptions, internal anchor text and body text, with how many pages use each one
- **Duplicate content detection** — exact (SHA-256) and **near-duplicate** (64-bit simhash, ~90%+ similarity)
- **Uncrawlable link detection** — `<div href>`, `javascript:` hrefs, and onclick-only anchors that search engines can't reliably follow
- **HTML over 2MB** — Googlebot only reads the first 2MB of a document
- **Soft-404 detection** — 200-status pages whose content reads like an error page
- **Hreflang validation** — extracts and validates `hreflang`/`x-default`
- **Custom extraction** — pull any data with your own CSS selectors
- **Structured data / JSON-LD** — Schema.org type extraction + validation
- **Open Graph & Twitter Cards** — full social-tag extraction
- **Security headers** — HSTS, CSP, X-Frame-Options, X-Content-Type-Options
</details>

<details>
<summary><b>Semantic Analysis (embeddings)</b></summary>

Hashing catches pages that share wording. Embeddings catch pages that share *meaning* — the ones that actually cannibalise each other.

- **Semantically similar pages** — cosine similarity across the crawl with an adjustable threshold, so you can find two posts covering the same subject in completely different words
- **Low-relevance content** — pages measured against the site's centroid; the outliers are what's off-topic for this site
- **Semantic search** — query the crawl by meaning instead of keyword presence
- **Most representative page** — the page closest to the site's overall subject matter
- Vectors come from **Gemini, OpenAI, or local Ollama**, are L2-normalised, and are stored as 768-dim Float32 blobs (~3 KB/page)
- Works on full page text (enable **Store page text** before crawling) or on titles + meta descriptions for any existing crawl
</details>

<details>
<summary><b>AI Analysis (BYOK)</b></summary>

- **Multi-LLM support** — OpenAI · Anthropic · Google Gemini · OpenRouter · Ollama (local)
- Per-page SEO analysis with actionable recommendations
- **AI issue recommendations** — grouped, plain-English explanations + fix suggestions
- **Auto-generated fixes** — optimized titles & meta descriptions for problem pages
- Usage tracking with cost estimation
</details>

<details>
<summary><b>GEO / AEO — AI Search Readiness</b></summary>

Traditional crawlers score a page for Google's index. This scores it for the answer engines that read your page and quote it back to a user.

Every crawled page gets a **0-100 GEO score** across four axes:

- **Entity clarity** — is it obvious what and who this page is about, and are the entities named consistently?
- **Answer readiness** — does the page answer a question directly, in a passage that can be lifted and cited?
- **Citation signals** — the attribution surface: authorship, dates, sourcing, outbound evidence
- **Structured data completeness** — how much of the page's meaning is machine-readable rather than inferred

Plus **`llms.txt` validation** against the [llmstxt.org](https://llmstxt.org) proposal: whether the file exists, whether it is structurally valid (H1, blockquote summary, H2 link sections), whether `llms-full.txt` is published alongside it, and **which of its links your crawl never reached** — a link in `llms.txt` that a crawler cannot follow is one an LLM cannot fetch either.

</details>

<details>
<summary><b>Accessibility (WCAG)</b></summary>

A static WCAG 2.2 pass runs on every crawled page, using the same parsed document as the SEO extractors — no second request, no render pass, no separate tool.

14 rules across four impact levels, using axe-core's rule ids and vocabulary so results line up with the tooling you already run:

| Impact | Rules |
|---|---|
| Critical | `image-alt` · `input-label` · `button-name` · `meta-viewport` |
| Serious | `link-name` · `html-has-lang` · `html-lang-valid` · `document-title` · `frame-title` · `tabindex-positive` · `th-has-data-cells` |
| Moderate | `heading-order` |
| Minor | `empty-heading` · `duplicate-id` |

Each page gets a 0-100 score weighted by impact and by the number of failing elements, surfaced as an **A11y** column in the Pages tab and rolled into the Issues tab under an **Accessibility** category.

> **Known limitation:** rules that need computed style or layout — **colour contrast above all** — cannot be evaluated from static markup and are not implemented. A page scoring 100 here has passed the static rules only; run a browser-based checker for contrast.

</details>

<details>
<summary><b>Performance Scoring</b></summary>

- **0-100 performance score** per page across TTFB, page size, image optimization, and content efficiency
- Complements the PageSpeed Insights integration — the score works on every page in the crawl, without burning PSI quota

</details>

<details>
<summary><b>Competitor Discovery & Content Gaps</b></summary>

- **Competitor discovery** via the Bright Data Discover API — find who else ranks in your space
- **Content gap analysis** — topics competitors cover that your crawl has no page for

</details>

<details>
<summary><b>PDF Reports</b></summary>

Generate a client-ready PDF from any crawl, with selectable sections: executive summary, technical issues, content quality, performance, GEO readiness, internal links, structured data, security, and images.

</details>

<details>
<summary><b>Issue Intelligence</b></summary>

- **Severity scoring** — Critical / Warning / Info / Opportunity
- **Prioritized issue list** — sorted by impact, color-coded by severity
- **Image optimization analysis** — missing dimensions, unoptimized formats, missing lazy-load
- **Internal link equity score** — PageRank-style algorithm to surface your most important pages
- **Core Web Vitals via PageSpeed Insights** — real Lighthouse lab metrics (LCP, CLS, TBT, FCP) plus CrUX field data (LCP, INP, CLS, FAST/AVERAGE/SLOW rating) per URL; keyless or with a free API key
</details>

<details>
<summary><b>Google Search Console & SERP</b></summary>

- **GSC OAuth 2.0** — import clicks, impressions, CTR, and average position per page
- **Orphan page detection** — find indexed pages your crawl never discovered
- **SERP analysis** — Google SERP scraping and competitor comparison via Bright Data
</details>

<details>
<summary><b>Visualization & Reporting</b></summary>

- **Site treemap** — visual map sized by link equity, color-coded by issue severity
- **Crawl comparison** — side-by-side diff of new / removed / changed pages
- **Cost monitor** — real-time Bright Data spend, daily history chart, and hard-stop limits
- **SQLite** local storage (zero cloud dependency)
- **CSV, JSON & XLSX export** with sortable, filterable tables across every results tab. A bulk XLSX export is one workbook with a sheet per report
</details>

<details>
<summary><b>Plugin tabs</b></summary>

- **One `.js` file is one tab.** Put it in the plugins folder, press Reload, and it gets the crawl's pages, links and images
- **Sandboxed**: a plugin has no network access and cannot read your API keys, settings or files. It can draw in its tab and ask for a CSV or XLSX export, which you confirm in a save dialog
- **Small UI kit** for sortable tables, stat tiles and export buttons, themed for light and dark
- **Two example plugins** ship with the app: a per-folder breakdown and a generic anchor text audit
- Full guide: [docs/PLUGINS.md](docs/PLUGINS.md)
</details>

---

## Quick Start

[Download the latest release](https://github.com/danishashko/serpent/releases/latest) for Windows (`.exe`), macOS (`.dmg` for Apple Silicon or Intel) or Linux (`.AppImage`). Follow the verification instructions on the release page before opening the file.

On Linux, make the AppImage executable with `chmod +x` and install `libsecret` for OS keychain support.

### Run from source

Use Git, npm and Node.js 22.14.0 to match the tested development environment.

```bash
git clone https://github.com/danishashko/serpent.git
cd serpent
npm install
npm run dev          # launch in development
```

### Build a distributable

```bash
npm run dist         # → ./release  (NSIS .exe / DMG / AppImage for your OS)
```

See [From a 404 to a fix](#from-a-404-to-a-fix) for a first crawl.

### Run Serpent from a terminal

#### Standalone SEO crawler CLI

The [Serpent SEO CLI](cli/README.md) requires Node.js 22.14 or later. It uses the same crawler and issue checks as the desktop app. Each run stores data in memory and leaves your desktop history alone.

```sh
npx serpent-seo crawl https://example.com --max-urls 25 --output pages.csv
npx serpent-seo audit https://example.com --fail-on critical --output audit.json
```

For a local build, run `npm run build:cli` after installing the repository dependencies. Replace `npx serpent-seo` with `node cli/dist/index.cjs`.

Use `--json` for machine-readable output. The audit exits with code 2 when it reaches the selected severity. Use `--js-render` with an installed Chrome or Edge browser for JavaScript pages.

#### Bundled desktop command

Use the path to your installed executable in place of `serpent` if it is outside your `PATH`. From a source checkout, run `npm run build` and replace `serpent` with `npx electron .`.

```sh
serpent --headless-crawl=https://example.com --max-urls=100 --depth=3 --output=pages.csv --no-link-checks
```

The CLI defaults to the local engine, 500 URLs and a maximum depth of 10. Both limits take positive whole numbers. The flag `--no-link-checks` skips external link, image and sitemap requests after the crawl. Internal link counts still come from the crawl database. Use `--output=pages.xlsx` for a workbook with pages, links and images.

The desktop app and its bundled command share a profile. For concurrent use, pass a separate `--user-data-dir` to the CLI. The CLI exits with code 1 if the profile is in use, a limit is invalid, no starting URL is eligible or the export fails. Create the output directory before running the command.

## Configuration

### AI providers (Bring Your Own Key)

Open **Settings** and paste a key for any provider. Keys are stored in your **OS keychain** via `keytar` — never in plain text, never sent anywhere but the provider.

| Provider | What you need | Local? |
|----------|---------------|:------:|
| OpenAI | API key from [platform.openai.com](https://platform.openai.com) | ❌ |
| Anthropic | API key from [console.anthropic.com](https://console.anthropic.com) | ❌ |
| Google Gemini | API key from [ai.google.dev](https://ai.google.dev) | ❌ |
| OpenRouter | API key from [openrouter.ai](https://openrouter.ai) | ❌ |
| Ollama | Install [Ollama](https://ollama.ai) and pull a model | ✅ |

### Bright Data (optional — for bot-protected sites)

1. Create a [Bright Data](https://brightdata.com) account.
2. Set up a **Web Unlocker** zone.
3. Enter your API key and zone name in **Settings**.

---

## How It Works

```mermaid
flowchart LR
    A[URL / List / Sitemap] --> B{Crawl Engine}
    B -->|free| C[Local · axios + Chromium JS]
    B -->|protected| D[Bright Data]
    C --> E[Data Extraction]
    D --> E
    E --> F[(SQLite)]
    F --> G[Issue Intelligence<br/>severity · link equity · GSC merge]
    F --> H[AI Analysis<br/>recommendations · auto-fixes]
    G --> I[Treemap · Compare · Export]
    H --> I
```

The crawler stores pages, links and images together. You can revisit a crawl, compare it with an earlier one, or open **All reports** to score pages for AI search in **GEO**. AI recommendations are optional. Configure a provider in **Settings** if you want suggested edits.

## Which crawl engine should I use?

| Engine | When to use it | Requirements |
| --- | --- | --- |
| Local | Start here for a standard crawl. Enable JS rendering for pages that build their content in the browser. | Runs on your computer without an API key. |
| Web Unlocker | Check pages through Bright Data when the local engine cannot fetch them reliably. | Bright Data account and zone. Requests can incur charges. |
| JS Browser | Render a JavaScript application using a remote browser. | Bright Data Browser API access. Usage can incur charges. |

For a paid crawl, try a few URLs first and review the results before increasing the URL and cost limits.

## Plugins

A plugin is one JavaScript file. This one is complete:

```js
// ==SerpentPlugin==
// @name         Longest titles
// @description  The 50 longest page titles in the crawl
// ==/SerpentPlugin==

serpent.register({
  render({ root, ui, pages }) {
    const rows = pages
      .filter(p => p.title)
      .map(p => ({ url: p.url, title: p.title, length: p.title.length }))
      .sort((a, b) => b.length - a.length)
      .slice(0, 50);
    root.append(ui.exportButton('Export CSV', rows, 'longest-titles'));
    root.append(ui.table(rows));
  },
});
```

Select **All reports** and **Plugins**, click **Open plugins folder**, save the file there and press **Reload**. **Add example plugins** installs two working ones to start from.

Plugins run in a sandboxed frame: no network, no Node.js, no access to API keys or other crawls. The API, the data fields and the limits are in **[docs/PLUGINS.md](docs/PLUGINS.md)**.

---

## MCP server

Serpent runs a built-in **Model Context Protocol** server at **`http://127.0.0.1:7777/mcp`** while the app is open. AI assistants like Claude Desktop can drive crawls and query results directly — no manual export.

### Available tools

| Tool | Description |
|------|-------------|
| `start_crawl` | Start a crawl by URL. Returns a `crawl_id`. |
| `stop_crawl` | Stop the currently running crawl. |
| `get_crawl_status` | Get live progress of the active crawl and of the link checks that follow it. |
| `list_crawls` | List all past crawls in the database. |
| `get_results` | Get page-level SEO data for a crawl (paginated). |
| `get_issues` | Get SEO issues grouped by severity, including broken links, broken images and XML sitemap mismatches. |
| `export_csv` | Export full crawl data as CSV text. |
| `get_links` | Get the internal link graph as source→target pairs with anchor text, for orphan pages and link equity. |
| `get_images` | Audit crawled images: missing alt text, format, lazy-loading status, HTTP status. |
| `get_settings` | Check which crawl engines and features are configured. |
| `set_settings` | Save Bright Data credentials so the `brightdata` engine becomes available. |

### Connect from Claude Desktop

Add this to `claude_desktop_config.json` (while Serpent is running) and restart Claude:

```json
{
  "mcpServers": {
    "serpent": {
      "type": "http",
      "url": "http://127.0.0.1:7777/mcp"
    }
  }
}
```

Config location — macOS: `~/Library/Application Support/Claude/claude_desktop_config.json` · Windows: `%APPDATA%\Claude\claude_desktop_config.json`

### Try it

```bash
# Start Serpent, then explore tools interactively:
npx @modelcontextprotocol/inspector http://127.0.0.1:7777/mcp
```

> 💬 *"Use Serpent to crawl https://example.com with max 50 URLs, then show me all critical SEO issues."*
> Claude chains `start_crawl` → `get_crawl_status` → `get_issues` automatically.

> 🔒 The MCP server only accepts connections from `127.0.0.1` and is never exposed to the network.

---

## Tech Stack

| Layer | Tools |
|-------|-------|
| Runtime | **Electron 35** (cross-platform desktop) |
| UI | **React 19** · **Vite 6** · **Recharts** |
| Language | **TypeScript 5.8** (main + renderer) |
| Data | **better-sqlite3** (embedded) |
| Crawl | **axios** · **cheerio** · **p-queue** |
| Security | **keytar** (OS keychain) · **zod** (validation) |
| Agents | **@modelcontextprotocol/sdk** |
| Testing | **Vitest** (unit) · **Playwright** (e2e) |

---

## Project Structure

```
serpent/
├── src/
│   ├── main/                        # Electron main process
│   │   ├── index.ts                 # Window creation, IPC handlers
│   │   ├── database.ts              # SQLite schema, queries, link scoring, comparison
│   │   ├── crawler-local.ts         # Local HTTP crawler + JS rendering
│   │   ├── crawler-brightdata.ts    # Bright Data crawler
│   │   ├── crawler-orchestrator.ts  # Crawl queue, scoping & rate limiting
│   │   ├── ai-analyzer.ts           # Multi-LLM analysis + issue recommendations
│   │   ├── embeddings.ts            # Vector embeddings + semantic similarity
│   │   ├── uncrawlable-links.ts     # Google crawlable-link guidance checks
│   │   ├── link-health.ts           # Post-crawl broken link, image and sitemap checks
│   │   ├── plugins.ts               # Plugin tabs: listing, sandbox page, runtime
│   │   ├── xlsx-writer.ts           # Dependency-free XLSX export
│   │   ├── gsc-client.ts            # Google Search Console OAuth + analytics
│   │   ├── serp-client.ts           # SERP ranking via Bright Data
│   │   ├── cost-tracker.ts          # Bright Data spend monitoring
│   │   └── mcp-server.ts            # MCP HTTP server (port 7777)
│   ├── preload/index.ts             # IPC bridge (contextBridge)
│   ├── renderer/                    # React app (CrawlConfig, ResultsTabs, SiteMap, …)
│   ├── test/                        # Vitest unit suites
│   └── types/index.ts               # Shared TypeScript types
├── resources/plugins/               # Example plugins shipped with the app
├── e2e/                             # Playwright end-to-end tests
├── package.json
└── docs/                            # README assets, PLUGINS.md
```

---

## Testing

```bash
npm test             # unit tests (Vitest)
npm run test:e2e     # end-to-end tests (Playwright, runs inside Electron)
```

Unit tests run under Node.js. The app and end-to-end tests run under Electron. Both use `better-sqlite3`, which requires a different native binary for each runtime. Follow the [native module setup](AGENTS.md#read-this-before-you-run-the-test-suite) before switching runtimes.

## Contributing

Contributions are welcome! Please open an issue first to discuss substantial changes.

1. Fork the repo
2. Create a feature branch — `git checkout -b feat/amazing-feature`
3. Commit — `git commit -m 'feat: add amazing feature'`
4. Push — `git push origin feat/amazing-feature`
5. Open a Pull Request

---

## License & Privacy

- **License:** [MIT](LICENSE) © 2026 [Daniel Shashko](https://organikpi.com)
- **Privacy** · [Read what stays on your device and what goes to external services](PRIVACY_POLICY.md).

---

## Code signing policy

Check the release notes for the signing status and checksums of each installer.

**Team roles**

| Role | Members |
|------|---------|
| Authors (commit without additional review) | [@danishashko](https://github.com/danishashko) |
| Reviewers (review all external pull requests) | [@danishashko](https://github.com/danishashko) |
| Approvers (approve each signing request) | [@danishashko](https://github.com/danishashko) |

Serpent is currently a single-maintainer project, so all three roles are held by the
same person. Every pull request from an outside contributor is reviewed before merge,
and every release is approved for signing individually.

**Privacy:** see the [Privacy Policy](PRIVACY_POLICY.md). Serpent will not transfer any
information to other networked systems unless specifically requested by the user or the
person installing or operating it. Optional integrations that do reach the network
(Bright Data, Google Search Console, and the OpenAI / Anthropic / Google / OpenRouter AI
providers) are off by default, require you to supply your own API key, and are listed
with their destinations in the Privacy Policy.

---

## Author

**Daniel Shashko** — GTM Strategy × AI Automations

[![Website](https://img.shields.io/badge/Website-organikpi.com-2ed573?style=flat-square)](https://organikpi.com)
[![GitHub](https://img.shields.io/badge/GitHub-@danishashko-4c85ff?style=flat-square&logo=github)](https://github.com/danishashko)

<div align="center"><sub>If Serpent saves you a pricey crawler license, consider giving it a ⭐.</sub></div>
