// The queue treats non-positive numbers and NaN as unlimited. Reject them
// before any entry point can write a crawl or issue a network request.
export function validateLimits(maxUrls: number, maxDepth: number): void {
  if (!Number.isSafeInteger(maxUrls) || maxUrls < 1) {
    throw new Error('Max URLs must be a positive whole number.');
  }
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 1) {
    throw new Error('Max depth must be a positive whole number.');
  }
}

export function parseLimits(args: string[]): { maxUrls: number; maxDepth: number } {
  function integer(flag: string, fallback: number): number {
    const matches = args.filter(a => a === flag || a.startsWith(flag + '='));
    if (!matches.length) return fallback;
    const value = matches[0] === flag
      ? args[args.indexOf(flag) + 1]
      : matches[0].slice(flag.length + 1);
    if (matches.length !== 1 || !value || !/^\d+$/.test(value)) {
      throw new Error(`Use ${flag}=<positive integer> exactly once.`);
    }
    return Number(value);
  }
  const maxUrls = integer('--max-urls', 500);
  const maxDepth = integer('--depth', 10);
  validateLimits(maxUrls, maxDepth);
  return { maxUrls, maxDepth };
}

export function shouldCheckLinks(headless: boolean, args: string[]): boolean {
  return !headless || !args.includes('--no-link-checks');
}
