// SPDX-License-Identifier: AGPL-3.0-only
// Setup file of the `db` test project (#9386): wraps `migrate()` of @ludy/db/migrate so that a test's fresh, empty database
// taking the repository's migrations becomes a clone of the template global-setup.ts built (template.ts says exactly when).
// The files that migrate for real are listed in direct-migrate.ts.
import { fileURLToPath } from 'node:url';
import { expect, inject, vi } from 'vitest';

vi.mock('../../packages/db/src/migrate.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../packages/db/src/migrate.ts')>();
  const { wrapMigrate } = await import('./template.ts');
  const { migratesDirectly } = await import('./direct-migrate.ts');
  const template = inject('ludyDbTemplate');
  return {
    ...real,
    migrate: wrapMigrate(real, {
      dir: fileURLToPath(new URL('../../supabase/migrations', import.meta.url)),
      template: template === '' ? undefined : template,
      rootUrl: process.env['LUDY_TEST_ADMIN_URL']?.trim() || undefined,
      contextTokenKey: process.env['LUDY_CONTEXT_TOKEN_KEY'],
      log: (m) => console.info(`[db template] ${m}`),
      optedOut: () => migratesDirectly(expect.getState().testPath),
    }),
  };
});
