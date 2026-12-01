// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the self-contained canonical catalog resolver and role-audit helpers in
// apps/kernel/test/invariant/fixtures/db-identifiers.ts (#3969, #5640).
import { describe, expect, it } from 'vitest';
import {
  auditRoleFunctionExecute,
  auditRoleTablePrivileges,
  buildDbIdentifiers,
  DB_GUC_NAMES,
  DB_ROLE_NAMES,
  DB_SCHEMA_DOMAINS,
  rawQuery,
  resolveDbIdentifiers,
  rewriteConnectionString,
  wrapClient,
  wrapPool,
} from './fixtures/db-identifiers.ts';

const CANONICAL_IDS = buildDbIdentifiers(
  DB_SCHEMA_DOMAINS.map((s) => `ludy_${s}`),
  DB_ROLE_NAMES.map((r) => `ludy_${r}`),
);

function makeFakeClient(recorder: Array<{ text: string; values?: unknown[] }>, responseRows: Array<Record<string, unknown>>) {
  return {
    async query(arg0: string | { text: string; values?: unknown[] }, arg1?: unknown[]) {
      const vals = typeof arg0 === 'string' ? arg1 : (arg0.values ?? arg1);
      recorder.push({
        text: typeof arg0 === 'string' ? arg0 : arg0.text,
        ...(vals !== undefined ? { values: vals } : {}),
      });
      return { rows: responseRows };
    },
  } as never;
}

describe('apps/kernel invariant db-identifiers helper (#3969, #5640)', () => {
  it('resolves canonical ludy_* schemas, roles, GUCs, channels, event triggers, and lock namespace', () => {
    for (const domain of DB_SCHEMA_DOMAINS) {
      expect(CANONICAL_IDS.schema(domain)).toBe(`ludy_${domain}`);
    }
    for (const role of DB_ROLE_NAMES) {
      expect(CANONICAL_IDS.role(role)).toBe(`ludy_${role}`);
    }
    for (const guc of DB_GUC_NAMES) {
      expect(CANONICAL_IDS.guc(guc)).toBe(`ludy.${guc}`);
    }
    expect(CANONICAL_IDS.streamChannel).toBe('ludy_stream');
    expect(CANONICAL_IDS.ddlWatch).toBe('ludy_ddl_watch');
    expect(CANONICAL_IDS.lockNamespace).toBe(1280656473);
    expect(CANONICAL_IDS.table('ludy_ads.token_hold')).toBe('ludy_ads.token_hold');
    expect(CANONICAL_IDS.table('ludy_kernel.tenant')).toBe('ludy_kernel.tenant');
  });

  it('normalizes known role names for audit/connection helpers while leaving non-Ludy, Category B, and transitional crove_* tables untouched', () => {
    expect(CANONICAL_IDS.roleName('ludy_app')).toBe('ludy_app');
    expect(CANONICAL_IDS.roleName('crove_app')).toBe('ludy_app');
    expect(CANONICAL_IDS.roleName('crove_auth_reader_select')).toBe('ludy_auth_reader_select');
    expect(CANONICAL_IDS.roleName('crove_test_123')).toBe('crove_test_123');
    expect(CANONICAL_IDS.roleName('ludy_migrate_test')).toBe('ludy_migrate_test');
    expect(CANONICAL_IDS.roleName('crove:s1:secret')).toBe('crove:s1:secret');
    expect(CANONICAL_IDS.roleName('postgres')).toBe('postgres');

    expect(CANONICAL_IDS.table('crove_kernel.party')).toBe('crove_kernel.party');
    expect(CANONICAL_IDS.table('crove_t17.t')).toBe('crove_t17.t');
    expect(CANONICAL_IDS.table('public.users')).toBe('public.users');
    expect(CANONICAL_IDS.table('unqualified')).toBe('unqualified');

    expect(rewriteConnectionString('postgresql://crove_app:pw@localhost:5432/db', CANONICAL_IDS)).toBe(
      'postgresql://ludy_app:pw@localhost:5432/db',
    );
    expect(rewriteConnectionString('postgresql://ludy_worker:pw@localhost:5432/db', CANONICAL_IDS)).toBe(
      'postgresql://ludy_worker:pw@localhost:5432/db',
    );
    expect(rewriteConnectionString('postgresql://postgres:pw@localhost:5432/db', CANONICAL_IDS)).toBe(
      'postgresql://postgres:pw@localhost:5432/db',
    );
    expect(rewriteConnectionString('not a valid url', CANONICAL_IDS)).toBe('not a valid url');
  });

  it('queries present schemas and both canonical and legacy roles in resolveDbIdentifiers', async () => {
    const queries: string[] = [];
    const fakeClient = {
      async query(sql: string) {
        queries.push(sql);
        if (sql.includes('pg_namespace')) {
          return { rows: [{ nspname: 'ludy_kernel' }, { nspname: 'ludy_finance' }] };
        }
        return { rows: [{ rolname: 'ludy_app' }, { rolname: 'crove_app' }, { rolname: 'crove_worker' }] };
      },
    } as never;

    const resolved = await resolveDbIdentifiers(fakeClient);
    expect(queries).toHaveLength(2);
    expect(resolved.presentSchemas).toEqual(new Set(['ludy_kernel', 'ludy_finance']));
    expect(resolved.presentRoles).toEqual(new Set(['ludy_app', 'crove_app', 'crove_worker']));
  });

  it('passes SQL, parameters, and catalog rows through wrapClient, wrapPool, and rawQuery verbatim', async () => {
    const recorded: Array<{ text: string; values?: unknown[] }> = [];
    const dt = new Date('2026-11-30T00:00:00.000Z');
    const buf = Buffer.from([1, 2, 3]);
    const row = {
      nspname: 'ludy_kernel',
      roles: ['ludy_app', 'crove_worker'],
      catB: 'crove:s1:abc',
      createdAt: dt,
      raw: buf,
    };
    const wrapped = wrapClient(makeFakeClient(recorded, [row]), CANONICAL_IDS) as unknown as {
      query: (sql: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
    };

    const res = await wrapped.query(
      'SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname = $1',
      ['ludy_kernel'],
    );
    expect(recorded[0]).toEqual({
      text: 'SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname = $1',
      values: ['ludy_kernel'],
    });
    expect(res.rows[0]).toEqual(row);

    const rawRes = await rawQuery(wrapped as never, 'SELECT $1::text AS tok', ['crove.ctx.v1']);
    expect(recorded[1]).toEqual({
      text: 'SELECT $1::text AS tok',
      values: ['crove.ctx.v1'],
    });
    expect(rawRes.rows[0]).toEqual(row);

    const fakePool = { query: async () => ({ rows: [row] }), connect: async () => wrapped } as never;
    expect(wrapPool(fakePool, CANONICAL_IDS)).toBe(fakePool);
  });

  it('retains defensive crove_* and ludy_* role auditing in auditRoleFunctionExecute and auditRoleTablePrivileges', async () => {
    const fnRecorded: Array<{ text: string; values?: unknown[] }> = [];
    const fnClient = makeFakeClient(fnRecorded, [
      { rolname: 'crove_app', ok: false, expected: false },
      { rolname: 'ludy_app', ok: true, expected: true },
      { rolname: 'crove_worker', ok: false, expected: false },
      { rolname: 'ludy_worker', ok: false, expected: false },
    ]);

    const legacyAllowedAudit = await auditRoleFunctionExecute(
      fnClient,
      CANONICAL_IDS,
      'ludy_kernel.enter_mcp_member_context(uuid, uuid)',
      ['crove_app'],
    );
    expect(legacyAllowedAudit.activeAllowed).toEqual(['ludy_app']);
    expect(fnRecorded[0]?.text).toContain("r.rolname LIKE 'crove\\_%' OR r.rolname LIKE 'ludy\\_%'");
    expect(fnRecorded[0]?.text).toContain("r.rolname NOT LIKE 'crove\\_test%'");
    expect(fnRecorded[0]?.text).toContain("r.rolname NOT LIKE 'ludy\\_test%'");
    expect(fnRecorded[0]?.values).toEqual([
      'ludy_kernel.enter_mcp_member_context(uuid, uuid)',
      ['ludy_app'],
      ['crove_app'],
    ]);
    expect(legacyAllowedAudit.rows.map((r) => r.rolname)).toEqual(['crove_app', 'ludy_app', 'crove_worker', 'ludy_worker']);

    const canonicalAllowedAudit = await auditRoleFunctionExecute(
      fnClient,
      CANONICAL_IDS,
      'ludy_kernel.enter_mcp_member_context(uuid, uuid)',
      ['ludy_app'],
      'non_system',
    );
    expect(canonicalAllowedAudit.activeAllowed).toEqual(['ludy_app']);
    expect(fnRecorded[1]?.text).toContain("r.rolname !~ '^pg_'");
    expect(fnRecorded[1]?.values).toEqual([
      'ludy_kernel.enter_mcp_member_context(uuid, uuid)',
      ['ludy_app'],
      ['ludy_app'],
    ]);

    const tblRecorded: Array<{ text: string; values?: unknown[] }> = [];
    const tblClient = makeFakeClient(tblRecorded, [
      { rolname: 'crove_worker', privilege: 'INSERT', ok: false },
      { rolname: 'ludy_worker', privilege: 'INSERT', ok: false },
    ]);
    const brandAudit = await auditRoleTablePrivileges(
      tblClient,
      CANONICAL_IDS,
      'ludy_kernel.mcp_member_table',
      ['INSERT', 'UPDATE'],
    );
    expect(tblRecorded[0]?.text).toContain("r.rolname LIKE 'crove\\_%' OR r.rolname LIKE 'ludy\\_%'");
    expect(tblRecorded[0]?.values).toEqual(['ludy_kernel.mcp_member_table', ['INSERT', 'UPDATE']]);
    expect(brandAudit).toEqual([
      { rolname: 'crove_worker', privilege: 'INSERT', ok: false },
      { rolname: 'ludy_worker', privilege: 'INSERT', ok: false },
    ]);

    const nonSysAudit = await auditRoleTablePrivileges(
      tblClient,
      CANONICAL_IDS,
      'ludy_kernel.mcp_member_table',
      ['SELECT'],
      'non_system',
    );
    expect(tblRecorded[1]?.text).toContain("r.rolname !~ '^pg_'");
    expect(nonSysAudit).toHaveLength(2);
  });
});
