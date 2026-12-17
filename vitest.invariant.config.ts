// Runner config for the invariant suite (Decision 7, External-tenant gate T15). On protected-path PRs,
// .github/workflows/protected.yml takes this file, every test/invariant/ directory and the pgTAP gate files
// (supabase/tests/database/_*.test.sql, #1643) from the base branch and runs them against the PR's code, so the
// PR's own vitest.config.ts cannot exclude or weaken them. It takes tools/test-db/ from the base branch too (#9386), the
// globalSetup and setup file below, the serial-file list and the shard plan, so the PR cannot change how a test database
// is made for the suite, which files run beside each other, or which shard runs which file.
import { availableParallelism } from 'node:os';
import { relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BaseSequencer, type TestSpecification } from 'vitest/node';
import { defineConfig } from 'vitest/config';
import { CI_INVARIANT_WORKERS, INVARIANT_TEST_GLOBS, invariantTestFiles, loadInvariantTimes, planInvariantShards } from './tools/test-db/invariant-shards.mjs';
import { dbFileParallelism, serialDbFiles } from './tools/test-db/serial-files.mjs';

// The context token key of the test suites (#1822), as in vitest.config.ts.
const TEST_CONTEXT_TOKEN_KEY = Buffer.from('test-only-context-token-key-0123456789').toString('base64');
const env = { LUDY_CONTEXT_TOKEN_KEY: TEST_CONTEXT_TOKEN_KEY };
const ROOT = fileURLToPath(new URL('.', import.meta.url));

// As the `db` and `db-serial` projects of vitest.config.ts (#9386): the `invariant` project runs two files at once on CI,
// each in a database of its own, and the files that touch what the whole cluster shares (serial-files.mjs says which and
// why, the files that migrate for real among them) run in `invariant-serial`, one at a time, after it. The same files
// already run that way in the `db` project of the `ci` workflow. LUDY_DB_FILE_PARALLEL=off or shared-database mode runs
// every file one at a time.
const SERIAL = serialDbFiles(invariantTestFiles(ROOT), ROOT);
const PARALLEL = dbFileParallelism();
const isCi = process.env['CI'] === 'true' || process.env['CI'] === '1';
const maxWorkers = isCi ? Math.min(CI_INVARIANT_WORKERS, Math.max(1, availableParallelism() - 1)) : undefined;

// `--shard=i/n` (protected.yml) by measured time rather than vitest's hash of the file name (invariant-shards.mjs). Every
// shard plans over the same full list, so each file runs in exactly one shard.
export class InvariantSequencer extends BaseSequencer {
  override async shard(specs: TestSpecification[]): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard;
    if (!shard) return specs;
    const root = this.ctx.config.root;
    const fileOf = (s: TestSpecification) => relative(root, s.moduleId).split(sep).join('/');
    const idOf = (s: TestSpecification) => `${s.project.name}\u0000${fileOf(s)}`;
    const entries = specs.map((s) => ({ id: idOf(s), file: fileOf(s), serial: s.project.name === 'invariant-serial' || !PARALLEL }));
    // A constant worker count, never this runner's CPUs: every shard job must compute the same plan, or a file could fall
    // into no shard on a mixed runner pool. The weights only need to agree, not be exact.
    const plan = planInvariantShards(entries, loadInvariantTimes(ROOT), shard.count, { workers: CI_INVARIANT_WORKERS });
    const mine = new Set(plan[shard.index - 1]?.ids ?? []);
    return specs.filter((s) => mine.has(idOf(s)));
  }
}

const invariantProject = (name: string, extra: { include: string[]; exclude: string[]; parallel: boolean; groupOrder: number }) => ({
  test: {
    name,
    env,
    root: ROOT,
    include: extra.include,
    exclude: ['**/node_modules/**', ...extra.exclude],
    fileParallelism: extra.parallel,
    sequence: { groupOrder: extra.groupOrder },
    provide: { ludyDbParallel: extra.parallel },
    testTimeout: 30_000,
    // A suite's beforeAll clones the template (or builds a database from every migration, about 10 s on CI by November
    // 2026), and may wait for the other file's turn at the cluster lock; 60 s leaves room.
    hookTimeout: 60_000,
    // One migrated template database per run, cloned for each test database instead of replaying every migration; the
    // files in tools/test-db/direct-migrate.ts and any call that is not a plain fresh migration still migrate for real, and
    // the real migrate() still runs its closing checks on a clone. Absolute paths, so vitest cannot resolve them as a
    // package's subpath ahead of the base files the workflow checked.
    globalSetup: [fileURLToPath(new URL('./tools/test-db/global-setup.ts', import.meta.url))],
    setupFiles: [fileURLToPath(new URL('./tools/test-db/setup.ts', import.meta.url))],
  },
});

export default defineConfig({
  test: {
    root: ROOT,
    ...(maxWorkers !== undefined ? { maxWorkers } : {}),
    sequence: { sequencer: InvariantSequencer },
    // An empty suite must fail the gate; the workflow also fails when any invariant test is skipped.
    passWithNoTests: false,
    projects: [
      invariantProject('invariant', { include: [...INVARIANT_TEST_GLOBS], exclude: SERIAL, parallel: PARALLEL, groupOrder: 1 }),
      // An empty include list would mean vitest's default patterns, so no serial project without serial files.
      ...(SERIAL.length > 0 ? [invariantProject('invariant-serial', { include: SERIAL, exclude: [], parallel: false, groupOrder: 2 })] : []),
    ],
  },
});
