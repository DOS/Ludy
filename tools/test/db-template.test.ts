// SPDX-License-Identifier: AGPL-3.0-only
// The template database of the `db` test project (#9386): which test files migrate for real, when shared-database mode
// turns the template off, and that the `db` project loads the globalSetup and setup file at all.
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DIRECT_MIGRATE_FILES, migratesDirectly, sharedModeRequested } from '../test-db/direct-migrate.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

describe('db template', () => {
  it('lists only files that exist', () => {
    for (const f of DIRECT_MIGRATE_FILES) expect(existsSync(`${ROOT}${f}`), f).toBe(true);
  });

  it('migrates the listed files, packages/db tests and an unknown file for real', () => {
    expect(migratesDirectly(`${ROOT}apps/kernel/test/invariant/legacy-role-contraction.db.test.ts`)).toBe(true);
    expect(migratesDirectly(`${ROOT}packages/db/test/invariant/migrate.db.test.ts`)).toBe(true);
    expect(migratesDirectly(undefined)).toBe(true);
    expect(migratesDirectly(`${ROOT}apps/kernel/test/ai-step.db.test.ts`)).toBe(false);
  });

  it('turns off in shared-database mode', () => {
    expect(sharedModeRequested({})).toBe(false);
    expect(sharedModeRequested({ LUDY_SHARED_DATABASE: 'false' })).toBe(false);
    expect(sharedModeRequested({ LUDY_SHARED_DATABASE: 'true' })).toBe(true);
  });

  it('is wired into the db and db-serial projects only', () => {
    const config = readFileSync(`${ROOT}vitest.config.ts`, 'utf8');
    expect(config).toContain("const DB_GLOBAL_SETUP = ['tools/test-db/global-setup.ts'];");
    expect(config).toContain("const DB_SETUP_FILES = ['tools/test-db/setup.ts'];");
    expect(config.match(/tools\/test-db\/setup\.ts/g)).toHaveLength(1);
    expect(config).toContain("dbProject('db', {");
    expect(config).toContain("dbProject('db-serial', {");
  });
});
