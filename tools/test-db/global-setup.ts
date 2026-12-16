// SPDX-License-Identifier: AGPL-3.0-only
// globalSetup of the `db` test project (#9386): builds the migrated template database once per run (template.ts) and hands
// its name to the test workers, whose setup file (setup.ts) clones it instead of migrating every test database from
// scratch. Nothing is built without LUDY_TEST_ADMIN_URL (the database tests skip themselves then), in shared-database mode,
// or with LUDY_DB_TEMPLATE=off; a failed build is reported and the tests migrate for real, as before.
import { fileURLToPath } from 'node:url';
import type { TestProject } from 'vitest/node';
import * as migrateModule from '../../packages/db/src/migrate.ts';
import { buildTemplate, sharedModeRequested, templateName } from './template.ts';

declare module 'vitest' {
  export interface ProvidedContext {
    ludyDbTemplate: string;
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
    const built = await buildTemplate({ rootUrl, name, dir: MIGRATIONS, contextTokenKey, mod: migrateModule, log: (m) => console.log(`[db template] ${m}`) });
    project.provide('ludyDbTemplate', built);
  } catch (error) {
    console.warn(`[db template] not built, every test database migrates for real: ${(error as Error).message}`);
  }
}
