// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { checkMaxRss, formatLabel, parseArgs, parseMaxRssKb } from '../ci/tsc-rss.mjs';

describe('tsc-rss memory guard', () => {
  it('parses --max-rss-kb and tsc args', () => {
    expect(parseArgs(['--max-rss-kb=5242880', '--', '--noEmit', '-p', 'tsconfig.test-db.json'])).toEqual({
      maxRssKb: 5242880,
      tscArgs: ['--noEmit', '-p', 'tsconfig.test-db.json'],
    });
    expect(() => parseArgs(['--noEmit', '-p', 'tsconfig.json'])).toThrow();
    expect(() => parseArgs(['--max-rss-kb=0', '--', '--noEmit'])).toThrow();
    expect(() => parseArgs(['--max-rss-kb=5242880', '--'])).toThrow();
  });

  it('extracts Maximum resident set size from /usr/bin/time -v output', () => {
    const sample = [
      '\tCommand being timed: "tsc --noEmit -p tsconfig.test-db.json"',
      '\tUser time (seconds): 16.42',
      '\tMaximum resident set size (kbytes): 2093544',
      '\tExit status: 0',
    ].join('\n');
    expect(parseMaxRssKb(sample)).toBe(2093544);
    expect(parseMaxRssKb('no rss line here')).toBeNull();
  });

  it('formats readable labels for -b and -p invocations', () => {
    expect(formatLabel(['-b', 'tsconfig.dts.json'], '/repo/apps/kernel')).toBe('kernel tsconfig.dts.json');
    expect(formatLabel(['--noEmit', '-p', 'tsconfig.test.json'], '/repo/apps/kernel')).toBe('kernel tsconfig.test.json');
  });

  it('enforces strictly < limitKb and fails closed in CI when unmeasured', () => {
    expect(
      checkMaxRss({ label: 'kernel tsconfig.test-db.json', maxRssKb: 2093544, limitKb: 5242880, requireMeasurement: true }),
    ).toMatchObject({ ok: true });

    expect(
      checkMaxRss({ label: 'kernel tsconfig.test-db.json', maxRssKb: 5242880, limitKb: 5242880, requireMeasurement: true }),
    ).toMatchObject({ ok: false });

    expect(
      checkMaxRss({ label: 'kernel tsconfig.test-db.json', maxRssKb: null, limitKb: 5242880, requireMeasurement: true }),
    ).toMatchObject({ ok: false });

    expect(
      checkMaxRss({ label: 'kernel tsconfig.test-db.json', maxRssKb: null, limitKb: 5242880, requireMeasurement: false }),
    ).toMatchObject({ ok: true });
  });
});
