// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the self-contained canonical catalog resolver in packages/db/test/invariant/fixtures/db-identifiers.ts (#3969, #5640).
import { describe, expect, it } from 'vitest';
import {
  buildDbIdentifiers,
  DB_GUC_NAMES,
  DB_ROLE_NAMES,
  DB_SCHEMA_DOMAINS,
  resolveDbIdentifiers,
} from './fixtures/db-identifiers.ts';

describe('db-identifiers resolution helper (#3969, #5640)', () => {
  it('resolves canonical ludy_* schemas, roles, GUCs, channels, event triggers, and lock namespace', () => {
    const ids = buildDbIdentifiers(
      DB_SCHEMA_DOMAINS.map((d) => `ludy_${d}`),
      DB_ROLE_NAMES.map((r) => `ludy_${r}`),
    );
    for (const domain of DB_SCHEMA_DOMAINS) {
      expect(ids.schema(domain)).toBe(`ludy_${domain}`);
    }
    for (const role of DB_ROLE_NAMES) {
      expect(ids.role(role)).toBe(`ludy_${role}`);
    }
    for (const guc of DB_GUC_NAMES) {
      expect(ids.guc(guc)).toBe(`ludy.${guc}`);
    }
    expect(ids.streamChannel).toBe('ludy_stream');
    expect(ids.ddlWatch).toBe('ludy_ddl_watch');
    expect(ids.lockNamespace).toBe(1280656473);
    expect(ids.table('ludy_finance.journal_entry')).toBe('ludy_finance.journal_entry');
    expect(ids.table('ludy_meetings.member_hook')).toBe('ludy_meetings.member_hook');
  });

  it('never mutates Category B strings, temp fixture names, or non-Ludy table identifiers', () => {
    const ids = buildDbIdentifiers(
      DB_SCHEMA_DOMAINS.map((d) => `ludy_${d}`),
      DB_ROLE_NAMES.map((r) => `ludy_${r}`),
    );
    expect(ids.roleName('ludy_app')).toBe('ludy_app');
    expect(ids.roleName('crove_app')).toBe('ludy_app');
    expect(ids.roleName('crove:s1:abc')).toBe('crove:s1:abc');
    expect(ids.roleName('crove_test_runner_1')).toBe('crove_test_runner_1');
    expect(ids.roleName('ludy_migrate_test')).toBe('ludy_migrate_test');
    expect(ids.roleName('postgres')).toBe('postgres');

    expect(ids.table('crove_t17.t')).toBe('crove_t17.t');
    expect(ids.table('crove_finance.journal_entry')).toBe('crove_finance.journal_entry');
    expect(ids.table('public.users')).toBe('public.users');
    expect(ids.table('unqualified')).toBe('unqualified');
  });

  it('populates presentSchemas and presentRoles (including legacy crove_* roles) in resolveDbIdentifiers', async () => {
    const fakeClient = {
      async query(sql: string) {
        if (sql.includes('pg_namespace')) {
          return { rows: [{ nspname: 'ludy_kernel' }, { nspname: 'ludy_jobs' }] };
        }
        return { rows: [{ rolname: 'ludy_app' }, { rolname: 'crove_app' }] };
      },
    } as never;

    const resolved = await resolveDbIdentifiers(fakeClient);
    expect(resolved.presentSchemas).toEqual(new Set(['ludy_kernel', 'ludy_jobs']));
    expect(resolved.presentRoles).toEqual(new Set(['ludy_app', 'crove_app']));
    expect(resolved.schema('kernel')).toBe('ludy_kernel');
    expect(resolved.role('worker')).toBe('ludy_worker');
  });
});
