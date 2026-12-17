// SPDX-License-Identifier: AGPL-3.0-only
// The split of the database tests into CI shards (#2769): every db test file runs in exactly one part (the heavy job or one of
// the shards), the shards are about equally long by measured time, a new file with no measured time still lands somewhere, and
// the file patterns are the ones vitest.config.ts uses. A file in no part would be a test CI never runs.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  assignShards,
  dbTestFiles,
  DB_SHARD_COUNT,
  DB_TEST_GLOBS,
  HEAVY_FILES,
  loadTimes,
  mergeTimes,
  parseVitestTimes,
  plan,
  PER_FILE_OVERHEAD_S,
} from '../ci/db-shards.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const COUNT: number = DB_SHARD_COUNT;

type Shard = { files: string[]; seconds: number };

describe('database test shards', () => {
  const all: string[] = dbTestFiles(ROOT);
  const shards: Shard[] = plan(COUNT, ROOT);

  it('finds the same files as the db project of vitest', () => {
    const config = readFileSync(`${ROOT}vitest.config.ts`, 'utf8');
    for (const pattern of DB_TEST_GLOBS as string[]) expect(config, pattern).toContain(`'${pattern}'`);
    expect(all.length).toBeGreaterThan(100);
  });

  it('runs every file in exactly one part: the heavy job or one shard', () => {
    const heavy: string[] = HEAVY_FILES;
    for (const f of heavy) expect(all, `the heavy file ${f} no longer exists; update HEAVY_FILES and ci.yml`).toContain(f);
    const seen = new Map<string, number>();
    for (const f of [...heavy, ...shards.flatMap((s) => s.files)]) seen.set(f, (seen.get(f) ?? 0) + 1);
    expect([...seen.entries()].filter(([, n]) => n !== 1)).toEqual([]);
    expect([...seen.keys()].sort()).toEqual(all);
  });

  it('keeps the shards within 10% of each other by planned time', () => {
    const seconds = shards.map((s) => s.seconds);
    expect(shards.every((s) => s.files.length > 0)).toBe(true);
    expect(Math.max(...seconds) / Math.min(...seconds)).toBeLessThan(1.1);
  });

  it('puts a file with no measured time in a shard, as a median file', () => {
    const times: Record<string, number> = loadTimes(ROOT);
    const files = [...all.filter((f) => !HEAVY_FILES.includes(f)), 'apps/kernel/test/brand-new.db.test.ts'];
    const placed: Shard[] = assignShards(files, times, COUNT);
    expect(placed.flatMap((s) => s.files)).toContain('apps/kernel/test/brand-new.db.test.ts');
    expect(placed.flatMap((s) => s.files)).toHaveLength(files.length);
  });

  it('counts a file with no measured time as the mean of the measured ones, and every file with its import overhead', () => {
    const placed: Shard[] = assignShards(['a', 'b', 'c'], { a: 10, b: 20 }, 1, { fallback: 15, overhead: PER_FILE_OVERHEAD_S });
    expect(placed[0]?.seconds).toBeCloseTo(10 + 20 + 15 + 3 * PER_FILE_OVERHEAD_S, 5);
    // The default stays as the end-to-end shards use it: the median, and no overhead.
    expect(assignShards(['a', 'b', 'c'], { a: 1, b: 5, d: 9 }, 1)[0]?.seconds).toBe(1 + 5 + 5);
  });

  it('charges a shard half the time of a file that runs beside another one (#9386)', () => {
    const share = (f: string): number => (f === 'serial' ? 1 : 0.5);
    expect(assignShards(['serial', 'par'], { serial: 10, par: 10 }, 1, { share })[0]?.seconds).toBe(10 + 5);
    // Two files of 10 s that each run beside another fit beside one serial file of 10 s.
    const placed: Shard[] = assignShards(['serial', 'p1', 'p2'], { serial: 10, p1: 10, p2: 10 }, 2, { share });
    expect(placed.map((s) => s.seconds).sort()).toEqual([10, 10]);
  });

  it('matches the matrix of ci.yml: one entry per shard, named "shard N of <count>", no shard count written elsewhere', () => {
    const yml = readFileSync(`${ROOT}.github/workflows/ci.yml`, 'utf8');
    const db = yml.slice(yml.indexOf('\n  db:\n'), yml.indexOf('\n  shared-mode-invariants:'));
    expect(db.length).toBeGreaterThan(0);
    const names = [...db.matchAll(/- name: shard (\d+) of (\d+)\n\s+shard: '(\d+)'/g)];
    expect(names.map((m) => [Number(m[1]), Number(m[2]), Number(m[3])])).toEqual(Array.from({ length: COUNT }, (_, i) => [i + 1, COUNT, i + 1]));
    expect(db).not.toMatch(/db-shards\.mjs "\$PART_SHARD" \d/);
    expect(db).not.toMatch(/db-shards\.mjs --plan \d/);
  });

  it('reads the per-file times from the vitest output of a job, with or without a log prefix and colours', () => {
    const log = [
      '2026-12-02T03:35:48.3960955Z  ✓  db  apps/kernel/test/meetings.db.test.ts (49 tests) 16845ms',
      'Database tests (shard 1 of 14)\tRun\t2026-12-02T03:36:00.0Z \u001b[32m ✓ \u001b[39m db  packages/db/test/a.db.test.ts (3 tests) 1250ms',
      '2026-12-02T03:59:16.0Z  ✓  db-serial  apps/kernel/test/serial.db.test.ts (2 tests) 4040ms',
      '2026-12-02T03:59:17.0978658Z  ↓  db  packages/db/test/supabase.db.test.ts (3 tests | 3 skipped)',
      '2026-12-02T03:59:18.0Z  ✗  db  packages/db/test/failed.db.test.ts (2 tests | 1 failed) 900ms',
      '2026-12-02T03:59:19.0Z  ✓  unit  packages/db/test/other.test.ts (4 tests) 20ms',
      // `gh run view --log` prefixes each line with its job: only the database shard jobs are the full runs of their files.
      'Database tests (heavy files)\tRun\t2026-12-02T03:36:00.0Z  ✓  db  apps/kernel/test/archive.db.test.ts (4 tests) 150000ms',
      'Shared-mode invariants\tRun\t2026-12-02T03:36:00.0Z  ✓  db  apps/kernel/test/archive.db.test.ts (1 test | 3 skipped) 40ms',
    ].join('\n');
    expect(parseVitestTimes(log)).toEqual({
      'apps/kernel/test/meetings.db.test.ts': 16.8,
      'packages/db/test/a.db.test.ts': 1.3,
      'apps/kernel/test/serial.db.test.ts': 4,
      'apps/kernel/test/archive.db.test.ts': 150,
    });
  });

  it('merges fresh times over old ones, keeps an untimed file that still exists and drops one that is gone', () => {
    const merged: Record<string, number> = mergeTimes({ a: 1, b: 2, gone: 3 }, { a: 5, c: 7 }, ['a', 'b', 'c', 'd']);
    expect(merged).toEqual({ a: 5, b: 2, c: 7 });
    expect(Object.keys(merged)).toEqual(['a', 'b', 'c']);
  });

  it('refuses a shard count that is not a positive whole number', () => {
    expect(() => assignShards(all, {}, 0)).toThrow(/bad shard count/);
    expect(() => assignShards(all, {}, 1.5)).toThrow(/bad shard count/);
  });
});
