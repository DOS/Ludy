// Runner config for the invariant suite (Decision 7, External-tenant gate T15). On protected-path PRs,
// .github/workflows/protected.yml takes this file, every test/invariant/ directory and the pgTAP gate files
// (supabase/tests/database/_*.test.sql, #1643) from the base branch and runs them against the PR's code, so the
// PR's own vitest.config.ts cannot exclude or weaken them. It takes tools/test-db/ from the base branch too (#9386), the
// globalSetup and setup file below, so the PR cannot change how a test database is made for the suite.
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// The context token key of the test suites (#1822), as in vitest.config.ts.
const TEST_CONTEXT_TOKEN_KEY = Buffer.from('test-only-context-token-key-0123456789').toString('base64');
const env = { LUDY_CONTEXT_TOKEN_KEY: TEST_CONTEXT_TOKEN_KEY };

export default defineConfig({
  test: {
    env,
    root: fileURLToPath(new URL('.', import.meta.url)),
    include: ['apps/*/test/invariant/**/*.test.ts', 'packages/*/test/invariant/**/*.test.ts', 'modules/*/test/invariant/**/*.test.ts'],
    exclude: ['**/node_modules/**'],
    fileParallelism: false,
    testTimeout: 30_000,
    // A suite's beforeAll builds a database from every migration, about 10 s on CI by November 2026; 60 s leaves room.
    hookTimeout: 60_000,
    // As in the `db` project of vitest.config.ts (#9386): one migrated template database per run, cloned for each test
    // database instead of replaying every migration; the files in tools/test-db/direct-migrate.ts and any call that is
    // not a plain fresh migration still migrate for real, and the real migrate() still runs its closing checks on a clone.
    // Absolute paths, so vitest cannot resolve them as a package's subpath ahead of the base files the workflow checked.
    globalSetup: [fileURLToPath(new URL('./tools/test-db/global-setup.ts', import.meta.url))],
    setupFiles: [fileURLToPath(new URL('./tools/test-db/setup.ts', import.meta.url))],
    // An empty suite must fail the gate; the workflow also fails when any invariant test is skipped.
    passWithNoTests: false,
  },
});
