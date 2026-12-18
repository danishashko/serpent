import { expect, it } from 'vitest';
import { parseLimits, shouldCheckLinks, validateLimits } from '../types/crawl-options';

it('preserves defaults and both CLI argument forms', () => {
  expect(parseLimits([])).toEqual({ maxUrls: 500, maxDepth: 10 });
  expect(parseLimits(['--max-urls=2', '--depth', '3'])).toEqual({ maxUrls: 2, maxDepth: 3 });
});

it.each(['', '0', '-1', '1.5', 'oops', 'Infinity', '9007199254740992'])(
  'rejects unsafe limits (%s) before queueing', value => {
    expect(() => parseLimits(['--max-urls=' + value])).toThrow();
    expect(() => parseLimits(['--depth=' + value])).toThrow();
    expect(() => validateLimits(Number(value), 5)).toThrow();
  },
);

it('rejects missing and duplicate values', () => {
  expect(() => parseLimits(['--depth'])).toThrow();
  expect(() => parseLimits(['--max-urls=3', '--max-urls=4'])).toThrow();
});

it('skips the network pass only on explicit headless opt-out', () => {
  expect(shouldCheckLinks(true, ['--no-link-checks'])).toBe(false);
  expect(shouldCheckLinks(false, ['--no-link-checks'])).toBe(true);
  expect(shouldCheckLinks(true, [])).toBe(true);
});
