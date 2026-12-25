# Serpent SEO CLI

Run a technical SEO audit from your terminal or CI. Serpent crawls a site, checks titles, headings, canonicals and links, and lists the URLs affected by each issue. It uses the same local crawler and issue rules as the [Serpent desktop app](https://github.com/danishashko/serpent).

Requires Node.js 22.14 or later. The CLI is free and open source. You can run it without a desktop installation or an API key.

## Start with a small crawl

Run [serpent-seo](https://www.npmjs.com/package/serpent-seo) directly with npx.

```sh
npx serpent-seo crawl https://example.com --max-urls 25
npx serpent-seo audit https://example.com --max-urls 25 --output issues.csv
```

Replace `https://example.com` with a site you manage. The first command lists status codes, URLs and titles. The second writes one row per issue and affected URL. For instance, a missing title on three pages produces three rows.

## Save a report

```sh
npx serpent-seo crawl https://example.com --output pages.csv
npx serpent-seo audit https://example.com --output audit.xlsx
npx serpent-seo audit https://example.com --json > audit.json
```

| Format | Contents |
| --- | --- |
| CSV | Page details for `crawl` or individual findings for `audit` |
| XLSX | Pages, links and images, plus an Issues sheet for `audit` |
| JSON | A single object with `command`, `url`, `pages` and `issues`. Each issue has an ID, title, severity, category, description and `affectedUrls`. The `crawl` command leaves `issues` empty. |

Use `--output report.json` to save JSON alongside the terminal summary. Create the output directory first. An existing output file will be replaced. Treat reports as site data, especially if your URLs contain private information.

## Catch issues in CI

Install the CLI in your project and commit the lockfile to keep runs reproducible.

```sh
npm install --save-dev serpent-seo
npx serpent-seo audit https://example.com --max-urls 100 --no-link-checks --fail-on critical --output audit.json
```

| Exit code | Meaning |
| --- | --- |
| 0 | Crawl completed and any configured threshold passed |
| 1 | Invalid input, blocked seed, no HTTP response, redirect-only audit, or a crawl or export error |
| 2 | The audit found issues at or above the selected severity. The report is still available. |

Use `--fail-on warning` to include warnings and critical issues. Without a threshold, HTTP errors such as 404s appear in the report and do not fail the build.

## Options

| Option | What it does |
| --- | --- |
| `--max-urls N` | Limit the page queue, including the seed. Defaults to 500. |
| `--depth N` | Limit how many links Serpent follows from the seed. Defaults to 10. Both limits require positive whole numbers. |
| `--no-link-checks` | Skip the extra requests for external links, images and sitemaps. Internal links are checked against the pages crawled. |
| `--js-render` | Render pages in installed Chrome or Edge. Set `SERPENT_BROWSER_PATH` to use a specific Chromium executable. |
| `--user-agent TEXT` | Set the page request user agent and select the corresponding robots.txt rules. |
| `--no-robots` | Skip robots.txt rules. Only use on sites where you have permission. |
| `--output FILE` | Save a CSV, JSON or XLSX file. |
| `--json` | Write a single JSON report to standard output. |
| `--fail-on critical` or `--fail-on warning` | Set the CI threshold for `audit`. |
| `--help` or `--version` | Show usage or the installed version. |

The crawler follows links on the seed origin and respects robots.txt by default. If the seed redirects to another address on the same site, such as from `example.com` to `www.example.com`, the crawl continues there. The URL limit counts queued pages. Redirects, browser resources and post-crawl checks can send additional requests. Serpent keeps crawl data in memory until the process ends. Each run is independent of your desktop history.

## Run from source

Build the CLI in a clean checkout of [Serpent](https://github.com/danishashko/serpent).

```sh
npm ci --ignore-scripts
npm run build:cli
node cli/dist/index.cjs --help
```

For a source build, replace `npx serpent-seo` in each example with `node cli/dist/index.cjs`. To install the package locally, run `npm pack ./cli` and install the resulting archive in your project.

## License

MIT. [Source and issues](https://github.com/danishashko/serpent).
