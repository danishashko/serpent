import { parseArgs } from 'node:util';
import { extname } from 'node:path';
import { headlessConfig } from '../../src/main/headless-config';
import { shouldCheckLinks } from '../../src/types/crawl-options';

declare const SERPENT_VERSION: string;

const help = `Serpent SEO ${SERPENT_VERSION}

  serpent-seo crawl <url>    List pages, HTTP status codes and titles
  serpent-seo audit <url>    Find SEO issues and affected URLs

  --max-urls N       Count up to N pages, including the seed (default 500)
  --depth N          Follow up to N levels from the seed (default 10)
  --output FILE      Save a .json, .csv or .xlsx report
  --json             Write a single JSON report to stdout
  --fail-on LEVEL    Exit 2 for critical or warning findings and above (audit only)
  --js-render        Render with installed Chrome or Edge
  --user-agent TEXT  Set the crawler's user agent
  --no-link-checks   Skip external link, image and sitemap requests
  --no-robots        Ignore robots.txt on sites you control
  -h, --help         Show usage
  -v, --version      Print the version

  serpent-seo crawl https://example.com --output pages.csv
  serpent-seo audit https://example.com --json --fail-on critical`;

async function main(args: string[]): Promise<number> {
  const { positionals, values, tokens } = parseArgs({
    args, allowPositionals: true, tokens: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
      'max-urls': { type: 'string' },
      depth: { type: 'string' },
      output: { type: 'string' },
      json: { type: 'boolean' },
      'fail-on': { type: 'string' },
      'js-render': { type: 'boolean' },
      'user-agent': { type: 'string' },
      'no-link-checks': { type: 'boolean' },
      'no-robots': { type: 'boolean' },
    },
  });
  if (values.version) { console.log(SERPENT_VERSION); return 0; }
  if (values.help || !args.length) { console.log(help); return 0; }
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (seen.has(token.name)) throw new Error('Duplicate option --' + token.name);
    seen.add(token.name);
  }
  const [command, seed] = positionals;
  if ((command !== 'audit' && command !== 'crawl') || positionals.length !== 2) {
    throw new Error('Expected crawl <url> or audit <url>. See serpent-seo --help.');
  }
  const url = URL.parse(seed);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Enter an HTTP or HTTPS URL without embedded credentials.');
  }
  const failOn = values['fail-on'];
  if (failOn !== undefined && (command !== 'audit' || !['critical', 'warning'].includes(failOn))) {
    throw new Error('Use --fail-on critical or --fail-on warning with audit.');
  }
  const output = values.output;
  if (output !== undefined && !['.json', '.csv', '.xlsx'].includes(extname(output).toLowerCase())) {
    throw new Error('--output requires a .csv, .xlsx or .json path.');
  }
  const userAgent = values['user-agent'];
  if (userAgent !== undefined && (!userAgent.trim() || /[\r\n]/.test(userAgent))) {
    throw new Error('Provide a nonempty single-line user agent.');
  }
  const config = headlessConfig(url.href, args, userAgent);
  const { run } = await import('./run');
  return run(config, { command, output, json: !!values.json, failOn, checkLinks: shouldCheckLinks(true, args) });
}

main(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(error => {
  console.error('serpent-seo:', error.message);
  process.exitCode = 1;
});
