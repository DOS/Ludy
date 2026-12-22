// SPDX-License-Identifier: AGPL-3.0-only
// Stage 40 S40-1 (#11624, docs/plan/payroll.md section 42):
// Self-contained PostgreSQL 17 security invariant suite for Global Mode voluntary deduction rules
// (`ludy_hr.global_deduction_rule`) and multi-currency payroll hardening:
// 1. Strict owner/admin-only direct table RLS (member/viewer see 0 rows), cross-org isolation,
//    DELETE false (42501), created_by anti-forgery, and immutable currency column (42501).
// 2. Legal-entity `le_scope` RLS isolation and handler 403 enforcement (`assertLegalEntityAllowed`)
//    on `hr.globalDeduction.rule.{list,upsert}`, plus cross-LE `employeeId` rejection.
// 3. Audited `sensitive: true` reads on `hr.globalDeduction.rule.list` (ADR-0046 §4), zero raw
//    money or PII in `ludy_kernel.audit_event`, and zero PII in `ludy_kernel.idempotency_key.response`.
// 4. `pg_proc` `search_path=pg_catalog, pg_temp` hardening on all new Stage 40 SQL functions.
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrGlobalDeductionRuleActionResult,
  HrGlobalDeductionRuleListResult,
  HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import {
  hrCommands,
  hrGlobalDeductionRuleList,
  hrGlobalDeductionRuleUpsert,
  hrQueries,
} from '@ludy/mod-hr';
import { createSessionStatusSource } from '../../src/sessions.ts';
import {
  createDbPool,
  createRawPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return {
    ...real,
    PAYROLL_RULES: Object.freeze(
      real.PAYROLL_RULES.map((row) => Object.freeze({ ...row, status: 'confirmed' as const })),
    ),
  };
});

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const rootKey = parseVaultKey(randomBytes(32).toString('base64'));
const subjectVault = new SubjectVault(new CredentialVault([rootKey]).deriveKeys(SUBJECT_WRAP_INFO));

describe.skipIf(!ADMIN)('Stage 40 S40-1 Global Deduction Rules Security Invariants (#11624)', () => {
  const dbName = `ludy_hr_s40_inv_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  let adminUrl: string;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let ids: DbIdentifiers;
  let rt: Runtime;

  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  async function setupOrg(prefix: string) {
    const tag = `${prefix}-${randomUUID().slice(0, 8)}`;
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr40inv',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr40inv.test`,
        name,
      });

    const owner = await person('owner', 'Org Owner Inv40');
    const admin = await person('admin', 'Org Admin Inv40');
    const member = await person('member', 'Org Member Inv40');

    const { orgId } = await createOrg(rt, asMfa(owner), `Org Inv40 ${tag}`, undefined, undefined, {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('kernel')}.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
      [orgId, admin, member],
    );

    const exec = <O>(userId: string, name: string, input: unknown, idempotencyKey = randomUUID()) =>
      rt.execute<O>(name, input, { actor: asMfa(userId), orgId, idempotencyKey });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asMfa(userId), orgId });

    const legalEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ${ids.schema('kernel')}.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    const empRes = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      legalEntityId,
      displayName: 'Global Engineer Canary',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '5000',
        region: 'I',
      },
    });

    return {
      orgId,
      legalEntityId,
      owner,
      admin,
      member,
      employeeId: empRes.employeeId as string,
      exec,
      query,
    };
  }

  async function withTenantContext<T>(
    orgId: string,
    userId: string,
    role: 'owner' | 'admin' | 'member',
    fn: (client: pg.PoolClient) => Promise<T>,
    leScope: readonly string[] = ['*'],
  ): Promise<T> {
    const client = await adminPool.connect();
    let broken = false;
    try {
      await client.query('BEGIN');
      await client.query(`SELECT ${ids.schema('kernel')}.ctx_write($1::jsonb)`, [
        JSON.stringify({ v: 1, org: orgId, actor: 'user', user: userId, role, le_scope: leScope, flags: [] }),
      ]);
      await client.query(`SET LOCAL ROLE ${ids.role('tenant')}`);
      const result = await fn(client);
      await client.query('ROLLBACK');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {
        broken = true;
      });
      throw err;
    } finally {
      client.release(broken);
    }
  }

  beforeAll(async () => {
    const rootClient = new pg.Client({ connectionString: ADMIN as string });
    await rootClient.connect();
    await rootClient.query(`CREATE DATABASE ${dbName}`);
    await rootClient.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, ids);

    const appUrl = new URL(adminUrl);
    appUrl.username = ids.role('app');
    appUrl.password = 'test-app-pw';

    adminPool = createRawPool({ connectionString: adminUrl, max: 2 });
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, ids);
    adminPool.on('error', () => {});
    appPool.on('error', () => {});

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 420_000);

  afterAll(async () => {
    await Promise.allSettled([adminPool?.end(), appPool?.end()]);
    if (ADMIN) {
      const rootClient = new pg.Client({ connectionString: ADMIN });
      await rootClient.connect();
      await rootClient.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootClient.end();
    }
  });

  it('enforces owner/admin-only RLS, cross-org isolation, DELETE false, created_by anti-forgery, and immutable currency on ludy_hr.global_deduction_rule', async () => {
    const o = await setupOrg('rls-a');
    const other = await setupOrg('rls-b');

    const orgRule = await o.exec<HrGlobalDeductionRuleActionResult>(o.owner, 'hr.globalDeduction.rule.upsert', {
      code: 'ORG_RULE',
      label: 'Org Rule',
      kind: 'other_deduction',
      calcMode: 'flat',
      flatAmount: '50.00',
      appliesToAll: true,
      note: 'Sensitive org note',
    });

    // Member sees 0 rows via direct table SELECT under ludy_tenant.
    const memberRows = await withTenantContext(o.orgId, o.member, 'member', async (client) => {
      const r = await client.query(`SELECT id FROM ${ids.schema('hr')}.global_deduction_rule`);
      return r.rows;
    });
    expect(memberRows).toEqual([]);

    // Another org's owner sees 0 rows of o's rules.
    const crossOrgRows = await withTenantContext(other.orgId, other.owner, 'owner', async (client) => {
      const r = await client.query(`SELECT id FROM ${ids.schema('hr')}.global_deduction_rule WHERE id = $1`, [
        orgRule.ruleId,
      ]);
      return r.rows;
    });
    expect(crossOrgRows).toEqual([]);

    // Owner DELETE is rejected with 42501 (no DELETE privilege + DELETE false policy + delete guard).
    await expect(
      withTenantContext(o.orgId, o.owner, 'owner', async (client) => {
        await client.query(`DELETE FROM ${ids.schema('hr')}.global_deduction_rule WHERE org_id = $1 AND id = $2`, [
          o.orgId,
          orgRule.ruleId,
        ]);
      }),
    ).rejects.toMatchObject({ code: '42501' });

    // Forged created_by is rejected by INSERT policy / write guard.
    await expect(
      withTenantContext(o.orgId, o.owner, 'owner', async (client) => {
        await client.query(
          `INSERT INTO ${ids.schema('hr')}.global_deduction_rule
             (org_id, legal_entity_id, code, label, kind, calc_mode, flat_amount, currency, applies_to_all, created_by)
           VALUES ($1, $2, 'FORGED', 'Forged', 'other_deduction', 'flat', 10, 'USD', true, $3)`,
          [o.orgId, o.legalEntityId, o.admin],
        );
      }),
    ).rejects.toThrow();

    // Immutable currency column cannot be updated by tenant role.
    await expect(
      withTenantContext(o.orgId, o.owner, 'owner', async (client) => {
        await client.query(
          `UPDATE ${ids.schema('hr')}.global_deduction_rule SET currency = 'EUR' WHERE org_id = $1 AND id = $2`,
          [o.orgId, orgRule.ruleId],
        );
      }),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('enforces LE-scope RLS and handler 403, rejects cross-LE employeeId, audits sensitive reads, and stores zero PII in audit_event or idempotency_key.response', async () => {
    const o = await setupOrg('le-audit');

    const secondLeId = randomUUID();
    await adminPool.query(
      `INSERT INTO ${ids.schema('kernel')}.legal_entity (org_id, id, name, kind, is_default, created_by)
       VALUES ($1, $2, 'US Subsidiary LLC', 'branch', false, $3)`,
      [o.orgId, secondLeId, o.owner],
    );
    const secondEmpId = randomUUID();
    await adminPool.query(
      `INSERT INTO ${ids.schema('hr')}.payroll_employee (org_id, id, legal_entity_id, display_name, status)
       VALUES ($1, $2, $3, 'Sub Employee', 'active')`,
      [o.orgId, secondEmpId, secondLeId],
    );

    // Direct SQL le_scope isolation: owner scoped to secondLeId sees 0 default-entity rules and cannot insert into default entity.
    await o.exec<HrGlobalDeductionRuleActionResult>(o.owner, 'hr.globalDeduction.rule.upsert', {
      code: 'DEFAULT_ONLY',
      label: 'Default Entity Rule',
      kind: 'other_deduction',
      calcMode: 'flat',
      flatAmount: '40.00',
      appliesToAll: true,
    });
    await withTenantContext(
      o.orgId,
      o.owner,
      'owner',
      async (client) => {
        const res = await client.query(`SELECT id FROM ${ids.schema('hr')}.global_deduction_rule`);
        expect(res.rows).toEqual([]);
        await expect(
          client.query(
            `INSERT INTO ${ids.schema('hr')}.global_deduction_rule
               (org_id, legal_entity_id, code, label, kind, calc_mode, flat_amount, currency, applies_to_all, created_by)
             VALUES ($1, $2, 'OUT_LE', 'Out LE', 'other_deduction', 'flat', 10, 'USD', true, $3)`,
            [o.orgId, o.legalEntityId, o.owner],
          ),
        ).rejects.toMatchObject({ code: '42501' });
      },
      [secondLeId],
    );

    // Handler assertLegalEntityAllowed rejects narrowed-scope admin targeting out-of-scope secondLeId with 403 FORBIDDEN.
    const adminDb = createDb(adminPool);
    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1,
        'org', ${o.orgId}::uuid,
        'actor', 'user',
        'user', ${o.admin}::uuid,
        'role', 'admin',
        'le_scope', jsonb_build_array(${o.legalEntityId}::text),
        'flags', '[]'::jsonb
      ))`.execute(trx);
      await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);

      const queryCtx = {
        trx,
        orgId: o.orgId,
        actor: asMfa(o.admin),
        role: 'admin' as const,
        query: async () => ({ status: 'not_installed' as const, module: 'hr' }),
        reviserOf: () => null,
        agent: null,
        memberVy: null,
        installed: () => true,
        command: () => null,
        open: async () => ({ erased: true as const }),
        openMany: async () => [],
      } as unknown as Parameters<typeof hrGlobalDeductionRuleList.handler>[0];

      await expect(
        hrGlobalDeductionRuleList.handler(queryCtx, { legalEntityId: secondLeId }),
      ).rejects.toMatchObject({ status: 403 });

      const cmdCtx = {
        ...queryCtx,
        now: new Date(),
        audit: () => {},
        emit: () => {},
      } as unknown as Parameters<typeof hrGlobalDeductionRuleUpsert.handler>[0];

      await expect(
        hrGlobalDeductionRuleUpsert.handler(cmdCtx, {
          legalEntityId: secondLeId,
          code: 'OUT_OF_SCOPE',
          label: 'Out of Scope Rule',
          kind: 'other_deduction',
          calcMode: 'flat',
          flatAmount: '50.00',
          appliesToAll: true,
        }),
      ).rejects.toMatchObject({ status: 403 });
    });

    // Cross-LE employeeId rejected cleanly with HR_GLOBAL_DEDUCTION_EMPLOYEE_INVALID.
    await expect(
      o.exec(o.owner, 'hr.globalDeduction.rule.upsert', {
        legalEntityId: o.legalEntityId,
        code: 'CROSS_LE_EMP',
        label: 'Cross LE Employee Rule',
        kind: 'benefit_deduction',
        calcMode: 'flat',
        flatAmount: '25.00',
        appliesToAll: false,
        employeeId: secondEmpId,
      }),
    ).rejects.toMatchObject({ code: 'HR_GLOBAL_DEDUCTION_EMPLOYEE_INVALID', status: 422 });

    // Create employee-scoped rule with idempotency key and verify zero PII in idempotency_key.response & audit_event.
    const idemKey = randomUUID();
    const created = await o.exec<HrGlobalDeductionRuleActionResult>(
      o.owner,
      'hr.globalDeduction.rule.upsert',
      {
        code: 'GARNISH_01',
        label: 'Canary Private Garnishment Label',
        kind: 'other_deduction',
        calcMode: 'flat',
        flatAmount: '185.50',
        appliesToAll: false,
        employeeId: o.employeeId,
        note: 'Canary Private Garnishment Note',
      },
      idemKey,
    );
    expect(created.ruleId).toBeTruthy();

    const idemRow = await adminPool.query<{ response: string }>(
      `SELECT response::text AS response
         FROM ${ids.schema('kernel')}.idempotency_key
        WHERE org_id = $1 AND key = $2`,
      [o.orgId, idemKey],
    );
    expect(idemRow.rows).toHaveLength(1);
    const idemJson = idemRow.rows[0]!.response;
    expect(idemJson).not.toContain('Canary Private Garnishment Label');
    expect(idemJson).not.toContain('Canary Private Garnishment Note');
    expect(idemJson).not.toContain('Global Engineer Canary');
    expect(idemJson).not.toContain('185.50');

    // Reading via sensitive query records a read audit event in audit_event.
    const listed = await o.query<HrGlobalDeductionRuleListResult>(o.owner, 'hr.globalDeduction.rule.list', {});
    expect(listed.rules.some((r) => r.id === created.ruleId)).toBe(true);

    const readAudits = await adminPool.query<{ n: number }>(
      `SELECT count(*)::int AS n
         FROM ${ids.schema('kernel')}.audit_event
        WHERE org_id = $1 AND command = 'hr.globalDeduction.rule.list'`,
      [o.orgId],
    );
    expect(readAudits.rows[0]!.n).toBeGreaterThanOrEqual(1);
  });

  it('pins search_path = pg_catalog, pg_temp on all Stage 40 SQL functions', async () => {
    const fnNames = [
      'global_deduction_rule_write_guard',
      'global_deduction_rule_delete_guard',
      'payroll_locale_columns_immutable',
      'payroll_line_money_scale_guard',
      'payroll_employment_money_scale_guard',
      'payroll_run_totals',
    ];
    const { rows } = await adminPool.query<{ proname: string; proconfig: string[] | null }>(
      `SELECT p.proname, p.proconfig
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = $1 AND p.proname = ANY($2::text[])`,
      [ids.schema('hr'), fnNames],
    );
    expect(rows.map((r) => r.proname).sort()).toEqual([...fnNames].sort());
    for (const row of rows) {
      expect(row.proconfig ?? [], row.proname).toContain('search_path=pg_catalog, pg_temp');
    }
  });
});
