// SPDX-License-Identifier: AGPL-3.0-only
// Setup file of the `db` and `db-serial` test projects (#9386): wraps `migrate()` of @ludy/db/migrate so that a test's fresh,
// empty database taking the repository's migrations becomes a clone of the template global-setup.ts built (template.ts says
// exactly when). The files that migrate for real are listed in direct-migrate.ts. Since the `db` project runs two files at
// once, migrate() and the role-password setters also run under the cluster lock (cluster.ts).
import { fileURLToPath } from 'node:url';
import { expect, inject, vi } from 'vitest';

vi.mock('../../packages/db/src/migrate.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../packages/db/src/migrate.ts')>();
  const { wrapMigrate } = await import('./template.ts');
  const { migratesDirectly } = await import('./direct-migrate.ts');
  const { lockedPasswordSetter, testRootUrl, underClusterLock } = await import('./cluster.ts');
  const template = inject('ludyDbTemplate');
  return {
    ...real,
    migrate: underClusterLock(
      wrapMigrate(real, {
        dir: fileURLToPath(new URL('../../supabase/migrations', import.meta.url)),
        template: template === '' ? undefined : template,
        rootUrl: testRootUrl(),
        contextTokenKey: process.env['LUDY_CONTEXT_TOKEN_KEY'],
        log: (m) => console.info(`[db template] ${m}`),
        optedOut: () => migratesDirectly(expect.getState().testPath),
      }),
    ),
    setRolePasswords: lockedPasswordSetter(real.setRolePasswords, (args) => args[1]),
  };
});

// The invariant suites' fixtures that set role passwords with a plain ALTER ROLE (serial-files.mjs, PASSWORD_HELPERS).
vi.mock('../../apps/kernel/test/invariant/fixtures/db-identifiers.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../apps/kernel/test/invariant/fixtures/db-identifiers.ts')>();
  const { lockedPasswordSetter } = await import('./cluster.ts');
  return {
    ...real,
    setActiveRolePasswords: lockedPasswordSetter(real.setActiveRolePasswords, (args) => args[1], (args) => args[2].roleName),
  };
});

vi.mock('../../modules/sign/test/invariant/fixtures/db-identifiers.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../modules/sign/test/invariant/fixtures/db-identifiers.ts')>();
  const { lockedPasswordSetter } = await import('./cluster.ts');
  return {
    ...real,
    setActiveRolePasswords: lockedPasswordSetter(real.setActiveRolePasswords, (args) => args[1], (args) => args[2].roleName),
  };
});
