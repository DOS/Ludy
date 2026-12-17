import { defineConfig } from 'vitest/config';
import { resolveCiMaxWorkers } from './tools/ci/unit-workers.mjs';
import { dbTestFiles } from './tools/ci/db-shards.mjs';
import { dbFileParallelism, serialDbFiles } from './tools/test-db/serial-files.mjs';

// The context token key of the test suites (#1822): public, refused by the kernel's config on a public URL. The
// migration runner installs it in every test database and runtimes sign their user contexts with it.
const TEST_CONTEXT_TOKEN_KEY = Buffer.from('test-only-context-token-key-0123456789').toString('base64');
const env = { LUDY_CONTEXT_TOKEN_KEY: TEST_CONTEXT_TOKEN_KEY };

// Database test files a CI part leaves to another part (#1041): comma-separated globs from the repository root.
const DB_EXCLUDE = (process.env.LUDY_DB_TEST_EXCLUDE ?? '').split(',').filter(Boolean);
const maxWorkers = resolveCiMaxWorkers();

// The database tests (#9386). The `db` project runs files at once (up to maxWorkers, 2 on CI), each in a database of its
// own; the files that touch what the whole cluster shares (serial-files.mjs says which and why) run in `db-serial`, one at
// a time, after `db` has finished (sequence.groupOrder). Run both: `vitest run --project db --project db-serial`.
const DB_INCLUDE = ['packages/*/test/**/*.db.test.ts', 'modules/*/test/**/*.db.test.ts', 'apps/kernel/test/**/*.db.test.ts'];
const DB_SERIAL = serialDbFiles(dbTestFiles());
const DB_GLOBAL_SETUP = ['tools/test-db/global-setup.ts'];
const DB_SETUP_FILES = ['tools/test-db/setup.ts'];
const DB_PARALLEL = dbFileParallelism();
const dbProject = (name: string, extra: { include: string[]; exclude: string[]; parallel: boolean; groupOrder: number }) => ({
  test: {
    name,
    env,
    include: extra.include,
    exclude: ['**/node_modules/**', ...DB_EXCLUDE, ...extra.exclude],
    fileParallelism: extra.parallel,
    sequence: { groupOrder: extra.groupOrder },
    provide: { ludyDbParallel: extra.parallel },
    testTimeout: 30_000,
    // A suite's beforeAll clones the template (or builds a database from every migration, about 10 s on CI by November
    // 2026), and may wait for the other file's turn at the cluster lock; 60 s leaves room.
    hookTimeout: 60_000,
    // One migrated template database per run, cloned for each test database instead of replaying every migration
    // (#9386); the files in tools/test-db/direct-migrate.ts and any call that is not a plain fresh migration still
    // migrate for real.
    globalSetup: DB_GLOBAL_SETUP,
    setupFiles: DB_SETUP_FILES,
  },
});

export default defineConfig({
  test: {
    ...(maxWorkers !== undefined ? { maxWorkers } : {}),
    projects: [
      {
        test: {
          name: 'unit',
          env,
          include: ['packages/*/test/**/*.test.ts', 'modules/*/test/**/*.test.ts', 'apps/kernel/test/**/*.test.ts', 'apps/desktop/test/**/*.test.ts', 'apps/extension/test/**/*.test.ts', 'apps/mobile/test/**/*.test.ts', 'apps/extract/test/**/*.test.ts', 'apps/media/test/**/*.test.ts', 'apps/bot/test/**/*.test.ts', 'apps/app/test/**/*.test.{ts,tsx}', 'apps/web/test/**/*.test.ts', 'tools/test/**/*.test.ts'],
          exclude: ['**/*.db.test.ts', 'packages/agent/test/**/*.ai.test.ts', '**/node_modules/**'],
        },
      },
      {
        // Live AI suites (conformance, extraction evals): `pnpm ai:conformance` / `pnpm ai:eval`. They call the
        // endpoint in AI_BASE_URL / AI_MODEL and skip themselves when it is not set.
        test: {
          name: 'ai',
          env,
          include: ['packages/agent/test/**/*.ai.test.ts'],
          exclude: ['**/node_modules/**'],
          testTimeout: 300_000,
        },
      },
      dbProject('db', { include: DB_INCLUDE, exclude: DB_SERIAL, parallel: DB_PARALLEL, groupOrder: 1 }),
      dbProject('db-serial', { include: DB_SERIAL, exclude: [], parallel: false, groupOrder: 2 }),
    ],
  },
});
