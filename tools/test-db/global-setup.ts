// SPDX-License-Identifier: AGPL-3.0-only
// globalSetup of the `db` test project (#9386): names the migrated template database of this run (template.ts, a hash of
// what a fresh migration builds) and hands the name to the test workers, whose setup file (setup.ts) builds it on the first
// clone and clones it instead of migrating every test database from scratch. No template without LUDY_TEST_ADMIN_URL (the
// database tests skip themselves then), in shared-database mode, or with LUDY_DB_TEMPLATE=off.
import { fileURLToPath } from 'node:url';
import type { TestProject } from 'vitest/node';
import * as migrateModule from '../../packages/db/src/migrate.ts';
import { sharedModeRequested, templateName } from './template.ts';

declare module 'vitest' {
  export interface ProvidedContext {
    ludyDbTemplate: string;
    // True in the `db` project when it runs files at once (vitest.config.ts, serial-files.mjs).
    ludyDbParallel: boolean;
  }
}

const MIGRATIONS = fileURLToPath(new URL('../../supabase/migrations', import.meta.url));
const VARIANTS = fileURLToPath(new URL('../../supabase/shared-variants', import.meta.url));
const RUNNER = fileURLToPath(new URL('../../packages/db/src/migrate.ts', import.meta.url));

export default async function setup(project: TestProject): Promise<void> {
  project.provide('ludyDbTemplate', '');
  const rootUrl = process.env['LUDY_TEST_ADMIN_URL']?.trim();
  if (!rootUrl || process.env['LUDY_DB_TEMPLATE'] === 'off' || sharedModeRequested()) return;
  const env = (project.config.env ?? {}) as Record<string, string | undefined>;
  const contextTokenKey = env['LUDY_CONTEXT_TOKEN_KEY'] ?? process.env['LUDY_CONTEXT_TOKEN_KEY'];
  try {
    const name = await templateName({ dir: MIGRATIONS, variantsDir: VARIANTS, runnerFile: RUNNER, contextTokenKey, readMigrations: migrateModule.readMigrations });
    project.provide('ludyDbTemplate', name);
  } catch (error) {
    console.warn(`[db template] off, every test database migrates for real: ${(error as Error).message}`);
  }
}
