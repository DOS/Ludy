// SPDX-License-Identifier: AGPL-3.0-only
// The invariant suite's shard plan (#9386, tools/test-db/invariant-shards.mjs): every file runs in exactly one of the four
// shards of protected.yml, the plan is the same on every shard, and the times file names only files that exist.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  INVARIANT_TEST_GLOBS,
  invariantTestFiles,
  loadInvariantTimes,
  parseInvariantTimes,
  planInvariantShards,
} from '../test-db/invariant-shards.mjs';
import { serialDbFiles } from '../test-db/serial-files.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

const entriesOf = (files: string[], serial: Set<string>) =>
  files.map((file) => ({ id: `${serial.has(file) ? 'invariant-serial' : 'invariant'}\u0000${file}`, file, serial: serial.has(file) }));

describe('invariant shard plan', () => {
  it('puts every invariant test file in exactly one of the four shards', () => {
    const files = invariantTestFiles(ROOT);
    expect(files.length).toBeGreaterThan(100);
    const entries = entriesOf(files, new Set(serialDbFiles(files, ROOT)));
    const shards = planInvariantShards(entries, loadInvariantTimes(ROOT), 4);
    expect(shards).toHaveLength(4);
    const all = shards.flatMap((s) => s.ids);
    expect(all).toHaveLength(entries.length);
    expect(new Set(all)).toEqual(new Set(entries.map((e) => e.id)));
    for (const s of shards) expect(s.ids.length).toBeGreaterThan(0);
  });

  it('plans the same split whatever order the files come in', () => {
    const files = invariantTestFiles(ROOT);
    const entries = entriesOf(files, new Set(serialDbFiles(files, ROOT)));
    const times = loadInvariantTimes(ROOT);
    const a = planInvariantShards(entries, times, 4).map((s) => s.ids);
    const b = planInvariantShards([...entries].reverse(), times, 4).map((s) => s.ids);
    expect(b).toEqual(a);
  });

  it('balances by time: the longest files land on different shards and a parallel file costs half', () => {
    const entries = [
      { id: 'a', file: 'a', serial: true },
      { id: 'b', file: 'b', serial: true },
      { id: 'c', file: 'c', serial: false },
      { id: 'd', file: 'd', serial: false },
    ];
    const shards = planInvariantShards(entries, { a: 100, b: 100, c: 100, d: 100 }, 2, { overhead: 0, workers: 2 });
    expect(shards.map((s) => s.seconds)).toEqual([150, 150]);
    expect(shards.map((s) => s.ids)).toEqual([['a', 'c'], ['b', 'd']]);
  });

  it('weighs a file with no time as the mean and still runs it', () => {
    const entries = [
      { id: 'x', file: 'x', serial: true },
      { id: 'new', file: 'new', serial: true },
    ];
    const shards = planInvariantShards(entries, { x: 10, y: 30 }, 2, { overhead: 0 });
    expect(shards.flatMap((s) => s.ids).sort()).toEqual(['new', 'x']);
    expect(Math.max(...shards.map((s) => s.seconds))).toBe(20);
  });

  it('refuses a bad shard count and a file listed twice', () => {
    expect(() => planInvariantShards([], {}, 0)).toThrow(/bad shard count/);
    expect(() => planInvariantShards([{ id: 'a', file: 'a', serial: true }, { id: 'a', file: 'a', serial: true }], {}, 2)).toThrow(/twice/);
  });

  it('keeps times only for invariant test files that exist', () => {
    const files = new Set(invariantTestFiles(ROOT));
    const times = loadInvariantTimes(ROOT);
    for (const [file, seconds] of Object.entries(times)) {
      expect(files.has(file), file).toBe(true);
      expect(typeof seconds).toBe('number');
    }
  });

  it('matches the include patterns of vitest.invariant.config.ts', () => {
    const config = readFileSync(new URL('../../vitest.invariant.config.ts', import.meta.url), 'utf8');
    expect(config).toContain('INVARIANT_TEST_GLOBS');
    expect(config).toContain('sequencer: InvariantSequencer');
    expect(INVARIANT_TEST_GLOBS).toEqual([
      'apps/*/test/invariant/**/*.test.ts',
      'packages/*/test/invariant/**/*.test.ts',
      'modules/*/test/invariant/**/*.test.ts',
    ]);
  });

  it('reads per-file times from the invariant jobs of a run log, with or without a project label', () => {
    const log = [
      'Invariant suite (from base, shard 1 of 4)\tRun\t2026-12-17T07:00:14Z  \u001b[32m✓\u001b[39m apps/kernel/test/invariant/rls-matrix.db.test.ts (2983 tests) 68574ms',
      'Invariant suite (from base, shard 2 of 4)\tRun\t2026-12-17T07:00:14Z  ✓ invariant-serial packages/db/test/invariant/migrate.db.test.ts (18 tests) 44.41s',
      'Invariant suite (from base, shard 3 of 4)\tRun\t2026-12-17T07:00:14Z  ✓ |invariant| modules/sign/test/invariant/x.db.test.ts (2 tests) 1500ms',
      'Database tests (shard 1 of 18)\tRun\t2026-12-17T07:00:14Z  ✓ apps/kernel/test/invariant/other.db.test.ts (1 test) 100ms',
    ].join('\n');
    expect(parseInvariantTimes(log)).toEqual({
      'apps/kernel/test/invariant/rls-matrix.db.test.ts': 68.6,
      'packages/db/test/invariant/migrate.db.test.ts': 44.4,
      'modules/sign/test/invariant/x.db.test.ts': 1.5,
    });
  });
});

describe('vitest.invariant.config.ts', () => {
  it('runs the parallel and serial projects and shards every file once through its sequencer', async () => {
    const mod = await import('../../vitest.invariant.config.ts');
    const config = mod.default as { test: { projects: { test: { name: string; include: string[]; exclude: string[] } }[] } };
    const projects = config.test.projects.map((p) => p.test);
    expect(projects.map((p) => p.name)).toEqual(['invariant', 'invariant-serial']);
    const serial = projects[1]!.include;
    expect(serial.length).toBeGreaterThan(0);
    expect(projects[0]!.exclude).toEqual(expect.arrayContaining(serial));

    const files = invariantTestFiles(ROOT);
    const serialSet = new Set(serial);
    const specs = files.map((f) => ({ moduleId: `${ROOT}${f}`, project: { name: serialSet.has(f) ? 'invariant-serial' : 'invariant' } }));
    const seen: string[] = [];
    for (let index = 1; index <= 4; index++) {
      const sequencer = new mod.InvariantSequencer({ config: { root: ROOT.replace(/\/$/, ''), shard: { index, count: 4 } } } as never);
      const mine = (await sequencer.shard(specs as never)) as unknown as typeof specs;
      expect(mine.length).toBeGreaterThan(0);
      for (const s of mine) seen.push(s.moduleId);
    }
    expect(seen.sort()).toEqual(specs.map((s) => s.moduleId).sort());
  });
});
