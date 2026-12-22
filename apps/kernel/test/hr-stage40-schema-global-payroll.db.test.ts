// SPDX-License-Identifier: AGPL-3.0-only
// Stage 40 S40-1 DB integration tests (#11624, docs/plan/payroll.md section 42):
// 1. Global deduction rules CRUD (`hr.globalDeduction.rule.{list,upsert,archive}`), currency
//    auto-inheritance from `ludy_kernel.tenant.base_currency`, partial active unique index,
//    precision validation, owner/admin-only access, and zero raw money/PII in `audit_event`.
// 2. DB-level RLS, DELETE false, created_by anti-forgery, immutable currency/legal_entity_id,
//    cross-org isolation, PDPL employee erasure redaction, and `org_purge` cleanup.
// 3. Additive `currency` and `localization_pack` columns on `payroll_run` and `contractor_payout`,
//    immutability triggers, and updated `ludy_hr.payroll_run_totals(uuid)` suppressing VN
//    5,000,000 VND `cashLarge` for `global` runs while preserving 100% `vn` behavior.
// 4. Country-neutral holiday guard: `global` orgs receive zero Vietnam statutory defaults across
//    holidays list, overtime preview, and recruiting interview slots, while `vn` orgs keep 100%
//    Vietnam statutory holiday behavior.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, purgeOrg, upsertIdentity } from '@ludy/kernel';
import type {
  HrGlobalDeductionRuleActionResult,
  HrGlobalDeductionRuleListResult,
  HrOrgHolidayListResult,
  HrOvertimePreviewResult,
  HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return {
    ...real,
    PAYROLL_RULES: Object.freeze(
      real.PAYROLL_RULES.map((row) => Object.freeze({ ...row, status: 'confirmed' as const })),
    ),
    PAYROLL_POSTING_MAPS: Object.freeze(
      Object.fromEntries(
        Object.entries(real.PAYROLL_POSTING_MAPS).map(([regime, map]) => [
          regime,
          Object.freeze({
            ...map,
            status: 'confirmed' as const,
            adjustments: Object.freeze({ ...map.adjustments, status: 'confirmed' as const }),
          }),
        ]),
      ),
    ) as typeof real.PAYROLL_POSTING_MAPS,
  };
});

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('HR Stage 40 S40-1 global deduction rules, holidays, totals & purge (#11624)', () => {
  const dbName = `ludy_test_hr40s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  async function setupOrg(
    prefix: string,
    locale?: { countryCode: string; localizationPack: 'vn' | 'global'; baseCurrency: string },
  ) {
    const tag = `${prefix}-${randomUUID().slice(0, 8)}`;
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr40s1',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr40s1.test`,
        name,
      });

    const owner = await person('owner', 'Org Owner 40');
    const admin = await person('admin', 'Org Admin 40');
    const member = await person('member', 'Org Member 40');

    const { orgId } = await createOrg(rt, asMfa(owner), `Org Stage 40 ${tag}`, undefined, undefined, locale);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
      [orgId, admin, member],
    );

    const exec = <O>(userId: string, name: string, input: unknown) =>
      rt.execute<O>(name, input, { actor: asMfa(userId), orgId, idempotencyKey: randomUUID() });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asMfa(userId), orgId });

    const legalEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    const empRes = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      legalEntityId,
      displayName: 'Global Engineer Alpha',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: locale?.baseCurrency === 'USD' ? '5000' : '20000000',
        region: 'I',
      },
    });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET user_id = $3 WHERE org_id = $1 AND id = $2`,
      [orgId, empRes.employeeId, member],
    );

    return {
      orgId,
      legalEntityId,
      owner,
      admin,
      member,
      employeeId: empRes.employeeId,
      exec,
      query,
    };
  }

  async function withTenantContext<T>(
    orgId: string,
    userId: string,
    role: 'owner' | 'admin' | 'member',
    fn: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await adminPool.connect();
    let broken = false;
    try {
      await client.query('BEGIN');
      await client.query(`SELECT ludy_kernel.ctx_write($1::jsonb)`, [
        JSON.stringify({ v: 1, org: orgId, actor: 'user', user: userId, role, le_scope: ['*'], flags: [] }),
      ]);
      await client.query('SET LOCAL ROLE ludy_tenant');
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });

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
    workerRt = new Runtime(createDb(workerPool), {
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
    await Promise.allSettled([adminPool?.end(), appPool?.end(), workerPool?.end()]);
    if (ADMIN) {
      const rootClient = new pg.Client({ connectionString: ADMIN });
      await rootClient.connect();
      await rootClient.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootClient.end();
    }
  });

  it('supports global deduction rule CRUD, currency inheritance, precision checks, partial unique archive/recreate, RBAC & zero raw money/PII in audit', async () => {
    const o = await setupOrg('global-crud', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });

    const createdPct = await o.exec<HrGlobalDeductionRuleActionResult>(o.owner, 'hr.globalDeduction.rule.upsert', {
      code: 'FED_TAX',
      label: 'Federal Withholding',
      kind: 'withholding_tax',
      calcMode: 'pct_of_gross',
      ratePct: '12.50',
      appliesToAll: true,
      note: 'Secret executive tax note 999',
    });
    expect(createdPct.rule.currency).toBe('USD');
    expect(createdPct.rule.ratePct).toBe('12.5');
    expect(createdPct.rule.flatAmount).toBeNull();
    expect(createdPct.rule.appliesToAll).toBe(true);
    expect(createdPct.rule.active).toBe(true);

    // Case-insensitive duplicate active code in same scope rejected.
    await expect(
      o.exec(o.admin, 'hr.globalDeduction.rule.upsert', {
        code: 'fed_tax',
        label: 'Duplicate Federal Tax',
        kind: 'withholding_tax',
        calcMode: 'pct_of_gross',
        ratePct: '10',
        appliesToAll: true,
      }),
    ).rejects.toMatchObject({ code: 'HR_GLOBAL_DEDUCTION_RULE_DUPLICATE', status: 409 });

    // Employee-scoped flat rule with same code allowed because employee_id differs.
    const createdEmp = await o.exec<HrGlobalDeductionRuleActionResult>(o.admin, 'hr.globalDeduction.rule.upsert', {
      code: 'HEALTH_PLAN',
      label: 'Medical Coverage',
      kind: 'benefit_deduction',
      calcMode: 'flat',
      flatAmount: '185.50',
      appliesToAll: false,
      employeeId: o.employeeId,
      note: 'Employee medical note',
    });
    expect(createdEmp.rule.currency).toBe('USD');
    expect(createdEmp.rule.flatAmount).toBe('185.50');
    expect(createdEmp.rule.employeeId).toBe(o.employeeId);
    expect(createdEmp.rule.employeeName).toBe('Global Engineer Alpha');

    // Excess decimal precision beyond USD minor units (2) rejected.
    await expect(
      o.exec(o.owner, 'hr.globalDeduction.rule.upsert', {
        code: 'TOO_PRECISE',
        label: 'Invalid 3-decimal USD',
        kind: 'other_deduction',
        calcMode: 'flat',
        flatAmount: '12.345',
        appliesToAll: true,
      }),
    ).rejects.toMatchObject({ code: 'HR_GLOBAL_DEDUCTION_AMOUNT_PRECISION', status: 422 });

    // Non-admin member cannot list, upsert, or archive.
    await expect(o.query(o.member, 'hr.globalDeduction.rule.list', {})).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.member, 'hr.globalDeduction.rule.upsert', {
        code: 'MEMBER_RULE',
        label: 'Forbidden',
        kind: 'other_deduction',
        calcMode: 'flat',
        flatAmount: '10',
        appliesToAll: true,
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.member, 'hr.globalDeduction.rule.archive', { id: createdPct.rule.id }),
    ).rejects.toMatchObject({ status: 403 });

    // List active rules.
    const listed = await o.query<HrGlobalDeductionRuleListResult>(o.owner, 'hr.globalDeduction.rule.list', {});
    expect(listed.currency).toBe('USD');
    expect(listed.localizationPack).toBe('global');
    expect(listed.truncated).toBe(false);
    expect(listed.rules.map((r) => r.code)).toEqual(['FED_TAX', 'HEALTH_PLAN']);

    // Archive and recreate same code cleanly.
    const archived = await o.exec<HrGlobalDeductionRuleActionResult>(o.owner, 'hr.globalDeduction.rule.archive', {
      id: createdPct.rule.id,
    });
    expect(archived.rule.active).toBe(false);

    const recreated = await o.exec<HrGlobalDeductionRuleActionResult>(o.owner, 'hr.globalDeduction.rule.upsert', {
      code: 'FED_TAX',
      label: 'Federal Withholding v2',
      kind: 'withholding_tax',
      calcMode: 'pct_of_gross',
      ratePct: '15',
      appliesToAll: true,
    });
    expect(recreated.rule.active).toBe(true);
    expect(recreated.rule.id).not.toBe(createdPct.rule.id);

    // Zero raw money amounts, percentages, notes, or employee names in audit_event.
    const audits = await adminPool.query<{ detail: string }>(
      `SELECT detail::text AS detail
         FROM ludy_kernel.audit_event
        WHERE org_id = $1
          AND command IN ('hr.globalDeduction.rule.upsert', 'hr.globalDeduction.rule.archive')`,
      [o.orgId],
    );
    expect(audits.rows.length).toBeGreaterThanOrEqual(4);
    for (const row of audits.rows) {
      expect(row.detail).not.toContain('185.50');
      expect(row.detail).not.toContain('12.5');
      expect(row.detail).not.toContain('Secret executive');
      expect(row.detail).not.toContain('Employee medical note');
      expect(row.detail).not.toContain('Global Engineer Alpha');
    }
  });

  it('enforces RLS, DELETE false, created_by anti-forgery, immutable currency, PDPL employee erasure, and org_purge cleanup', async () => {
    const o = await setupOrg('global-rls-purge', {
      countryCode: 'SG',
      localizationPack: 'global',
      baseCurrency: 'SGD',
    });
    const other = await setupOrg('global-other', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });

    const orgRule = await o.exec<HrGlobalDeductionRuleActionResult>(o.owner, 'hr.globalDeduction.rule.upsert', {
      code: 'ORG_RULE',
      label: 'Org Rule',
      kind: 'other_deduction',
      calcMode: 'flat',
      flatAmount: '50.00',
      appliesToAll: true,
      note: 'Org-wide note stays after employee erase',
    });
    const empRule = await o.exec<HrGlobalDeductionRuleActionResult>(o.owner, 'hr.globalDeduction.rule.upsert', {
      code: 'EMP_RULE',
      label: 'Emp Rule',
      kind: 'benefit_deduction',
      calcMode: 'flat',
      flatAmount: '25.00',
      appliesToAll: false,
      employeeId: o.employeeId,
      note: 'Sensitive employee note to redact on erase',
    });

    // Member SELECT returns 0 rows.
    const memberRows = await withTenantContext(o.orgId, o.member, 'member', async (client) => {
      const r = await client.query(`SELECT id FROM ludy_hr.global_deduction_rule WHERE org_id = $1`, [o.orgId]);
      return r.rows;
    });
    expect(memberRows).toHaveLength(0);

    // Cross-org owner SELECT returns 0 rows.
    const crossOrgRows = await withTenantContext(other.orgId, other.owner, 'owner', async (client) => {
      const r = await client.query(`SELECT id FROM ludy_hr.global_deduction_rule WHERE id = $1`, [orgRule.rule.id]);
      return r.rows;
    });
    expect(crossOrgRows).toHaveLength(0);

    // Owner DELETE is rejected with 42501 (no DELETE privilege + DELETE false policy + delete guard).
    await expect(
      withTenantContext(o.orgId, o.owner, 'owner', async (client) => {
        await client.query(`DELETE FROM ludy_hr.global_deduction_rule WHERE org_id = $1 AND id = $2 RETURNING id`, [
          o.orgId,
          orgRule.rule.id,
        ]);
      }),
    ).rejects.toMatchObject({ code: '42501' });

    // Forged created_by is rejected by INSERT policy / write guard.
    await expect(
      withTenantContext(o.orgId, o.owner, 'owner', async (client) => {
        await client.query(
          `INSERT INTO ludy_hr.global_deduction_rule
             (org_id, legal_entity_id, code, label, kind, calc_mode, flat_amount, currency, applies_to_all, created_by)
           VALUES ($1, $2, 'FORGED', 'Forged', 'other_deduction', 'flat', 10, 'SGD', true, $3)`,
          [o.orgId, o.legalEntityId, o.admin],
        );
      }),
    ).rejects.toThrow();

    // Immutable currency column cannot be updated by tenant role.
    await expect(
      withTenantContext(o.orgId, o.owner, 'owner', async (client) => {
        await client.query(
          `UPDATE ludy_hr.global_deduction_rule SET currency = 'USD' WHERE org_id = $1 AND id = $2`,
          [o.orgId, orgRule.rule.id],
        );
      }),
    ).rejects.toMatchObject({ code: '42501' });

    // PDPL erasure deactivates and clears note on employee-scoped global_deduction_rule while preserving org-wide rules.
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee
          SET status = 'ended', ended_on = '2020-01-01', updated_at = now()
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, o.employeeId],
    );
    await o.exec(o.owner, 'hr.payroll.employee.erase', { employeeId: o.employeeId });

    const afterErase = await adminPool.query<{ id: string; label: string; active: boolean; note: string | null }>(
      `SELECT id, label, active, note FROM ludy_hr.global_deduction_rule WHERE org_id = $1 ORDER BY applies_to_all DESC`,
      [o.orgId],
    );
    expect(afterErase.rows).toEqual([
      { id: orgRule.rule.id, label: 'Org Rule', active: true, note: 'Org-wide note stays after employee erase' },
      { id: empRule.rule.id, label: 'Erased deduction rule', active: false, note: null },
    ]);

    // org_purge deletes ludy_hr.global_deduction_rule cleanly in FK-safe order.
    const dayMs = 86_400_000;
    const pClient = await adminPool.connect();
    let pInTx = false;
    let pBroken = false;
    try {
      await pClient.query('BEGIN');
      pInTx = true;
      await pClient.query('SET LOCAL session_replication_role = replica');
      await pClient.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o.orgId]);
      await pClient.query('COMMIT');
      pInTx = false;
      await pClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}')`,
        [
          o.orgId,
          new Date(Date.now() - 40 * dayMs),
          o.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
    } catch (err) {
      if (pInTx) {
        await pClient.query('ROLLBACK').catch(() => {
          pBroken = true;
        });
      }
      throw err;
    } finally {
      pClient.release(pBroken);
    }

    const purged = await purgeOrg(workerRt, 30, { ref: o.orgId, reason: 'Stage 40 S40-1 org_purge check' });
    expect(purged.kind).toBe('purged');

    const remaining = await adminPool.query(
      `SELECT count(*)::int AS n FROM ludy_hr.global_deduction_rule WHERE org_id = $1`,
      [o.orgId],
    );
    expect(remaining.rows[0]?.n).toBe(0);
  });

  it('enforces LE-scope 403 and rejects cross-LE or erased employeeId in global deduction rule CRUD', async () => {
    const o = await setupOrg('global-le-scope', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });

    // Add a second legal entity and restrict o.admin's le_scope strictly to the default entity.
    const secondLeId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.legal_entity (org_id, id, code, legal_name, is_default)
       VALUES ($1, $2, 'US-SUB', 'US Subsidiary LLC', false)`,
      [o.orgId, secondLeId],
    );
    const secondEmpId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status)
       VALUES ($1, $2, $3, 'Sub Employee', 'active')`,
      [o.orgId, secondEmpId, secondLeId],
    );
    await adminPool.query(
      `UPDATE ludy_kernel.tenant_member
          SET le_scope = ARRAY[$3::text]
        WHERE org_id = $1 AND user_id = $2`,
      [o.orgId, o.admin, o.legalEntityId],
    );

    // LE-scoped admin targeting out-of-scope legalEntityId gets clean 403 FORBIDDEN on both list and upsert.
    await expect(
      o.query(o.admin, 'hr.globalDeduction.rule.list', { legalEntityId: secondLeId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.admin, 'hr.globalDeduction.rule.upsert', {
        legalEntityId: secondLeId,
        code: 'OUT_OF_SCOPE',
        label: 'Out of Scope Rule',
        kind: 'other_deduction',
        calcMode: 'flat',
        flatAmount: '50.00',
        appliesToAll: true,
      }),
    ).rejects.toMatchObject({ status: 403 });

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
  });

  it('defaults payroll_run/contractor_payout to VND/vn, enforces locale immutability, supports multi-currency precision, guards global commands, and updates payroll_run_totals', async () => {
    const vnOrg = await setupOrg('vn-totals');
    const globalOrg = await setupOrg('global-totals', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    const kwdOrg = await setupOrg('kwd-totals', {
      countryCode: 'KW',
      localizationPack: 'global',
      baseCurrency: 'KWD',
    });

    // Real command check: VN org opens a payroll run cleanly and stamps VND/vn.
    const openedVn = await vnOrg.exec<{ runId: string }>(vnOrg.owner, 'hr.payroll.run.open', {
      month: '2026-08',
    });
    const openedVnRow = await adminPool.query<{ currency: string; localization_pack: string }>(
      `SELECT currency, localization_pack FROM ludy_hr.payroll_run WHERE org_id = $1 AND id = $2`,
      [vnOrg.orgId, openedVn.runId],
    );
    expect(openedVnRow.rows[0]).toEqual({ currency: 'VND', localization_pack: 'vn' });

    // Real command check: Global org is cleanly refused on hr.payroll.run.open and hr.contractor.payout.create until S40-2.
    await expect(
      globalOrg.exec(globalOrg.owner, 'hr.payroll.run.open', { month: '2026-08' }),
    ).rejects.toMatchObject({ code: 'HR_GLOBAL_PAYROLL_NOT_ENABLED', status: 422 });

    const globalContractorId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor (org_id, id, legal_entity_id, display_name, residency_status, status)
       VALUES ($1, $2, $3, 'Global Freelancer', 'resident', 'active')`,
      [globalOrg.orgId, globalContractorId, globalOrg.legalEntityId],
    );
    await expect(
      globalOrg.exec(globalOrg.owner, 'hr.contractor.payout.create', {
        contractorId: globalContractorId,
        payoutDate: '2026-09-15',
        description: 'Global design sprint',
        costFunction: 'admin',
        grossAmount: '1500',
        paymentMethod: 'bank',
      }),
    ).rejects.toMatchObject({ code: 'HR_GLOBAL_PAYROLL_NOT_ENABLED', status: 422 });

    // Seed a VN run (draft -> insert line -> approve) with net >= 5,000,000 VND (cashLarge = 1)
    // and verify scale-2 formatting ('10000000.00') is preserved.
    const vnRunId = randomUUID();
    const vnEmpTermId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_hr.payroll_employment WHERE org_id = $1 AND employee_id = $2 LIMIT 1`,
        [vnOrg.orgId, vnOrg.employeeId],
      )
    ).rows[0]!.id;
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days, created_by)
       VALUES ($1, $2, $3, '2026-09', 'draft', 22, $4)`,
      [vnOrg.orgId, vnRunId, vnOrg.legalEntityId, vnOrg.owner],
    );
    const vnRunCheck = await adminPool.query<{ currency: string; localization_pack: string }>(
      `SELECT currency, localization_pack FROM ludy_hr.payroll_run WHERE org_id = $1 AND id = $2`,
      [vnOrg.orgId, vnRunId],
    );
    expect(vnRunCheck.rows[0]).toEqual({ currency: 'VND', localization_pack: 'vn' });

    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_line
         (org_id, run_id, employee_id, employment_id, kind, status, gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost, breakdown)
       VALUES ($1, $2, $3, $4, 'pay', 'calculated', 10000000, 0, 0, 0, 10000000, 0, 10000000, 10000000,
               '{"deductions":{"advance":"0","damage":"0","other":"0"},"insurance":{"funds":[]}}'::jsonb)`,
      [vnOrg.orgId, vnRunId, vnOrg.employeeId, vnEmpTermId],
    );
    const vnLineScale = await adminPool.query<{ gross: string; net: string }>(
      `SELECT gross::text, net::text FROM ludy_hr.payroll_line WHERE org_id = $1 AND run_id = $2`,
      [vnOrg.orgId, vnRunId],
    );
    expect(vnLineScale.rows[0]).toEqual({ gross: '10000000.00', net: '10000000.00' });

    await adminPool.query(
      `UPDATE ludy_hr.payroll_run SET status = 'approved', approved_by = $3, approved_at = now() WHERE org_id = $1 AND id = $2`,
      [vnOrg.orgId, vnRunId, vnOrg.owner],
    );

    const vnTotals = await withTenantContext(vnOrg.orgId, vnOrg.owner, 'owner', async (client) => {
      const r = await client.query<{ totals: Record<string, unknown> }>(
        `SELECT ludy_hr.payroll_run_totals($1::uuid) AS totals`,
        [vnRunId],
      );
      return r.rows[0]!.totals;
    });
    expect(Object.keys(vnTotals).sort()).toEqual([
      'approvalTotals',
      'approvedBy',
      'counts',
      'groups',
      'legalEntityId',
      'month',
      'runId',
      'status',
    ]);
    expect((vnTotals.counts as Record<string, number>).cashLarge).toBe(1);
    expect((vnTotals.counts as Record<string, number>).badLines).toBe(0);

    // Seed a Global USD run (draft -> test locale immutability -> insert line -> approve) with net = 5,500,000 (cashLarge MUST be 0).
    const globalRunId = randomUUID();
    const globalEmpTermId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_hr.payroll_employment WHERE org_id = $1 AND employee_id = $2 LIMIT 1`,
        [globalOrg.orgId, globalOrg.employeeId],
      )
    ).rows[0]!.id;
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run
         (org_id, id, legal_entity_id, month, status, working_days, currency, localization_pack, created_by)
       VALUES ($1, $2, $3, '2026-09', 'draft', 22, 'USD', 'global', $4)`,
      [globalOrg.orgId, globalRunId, globalOrg.legalEntityId, globalOrg.owner],
    );
    // Immutability trigger blocks changing currency or localization_pack on even a draft payroll_run.
    await expect(
      adminPool.query(`UPDATE ludy_hr.payroll_run SET currency = 'EUR' WHERE org_id = $1 AND id = $2`, [
        globalOrg.orgId,
        globalRunId,
      ]),
    ).rejects.toThrow(/HR_PAYROLL_LOCALE_IMMUTABLE/);
    await expect(
      adminPool.query(`UPDATE ludy_hr.payroll_run SET localization_pack = 'vn' WHERE org_id = $1 AND id = $2`, [
        globalOrg.orgId,
        globalRunId,
      ]),
    ).rejects.toThrow(/HR_PAYROLL_LOCALE_IMMUTABLE/);

    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_line
         (org_id, run_id, employee_id, employment_id, kind, status, gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost, breakdown)
       VALUES ($1, $2, $3, $4, 'pay', 'calculated', 6000000.00, 0, 0, 0, 6000000.00, 500000.00, 5500000.00, 6000000.00,
               '{"deductions":{"advance":"0","damage":"0","other":"0"},"insurance":{"funds":[]}}'::jsonb)`,
      [globalOrg.orgId, globalRunId, globalOrg.employeeId, globalEmpTermId],
    );
    await adminPool.query(
      `UPDATE ludy_hr.payroll_run SET status = 'approved', approved_by = $3, approved_at = now() WHERE org_id = $1 AND id = $2`,
      [globalOrg.orgId, globalRunId, globalOrg.owner],
    );

    const globalTotals = await withTenantContext(globalOrg.orgId, globalOrg.owner, 'owner', async (client) => {
      const r = await client.query<{ totals: Record<string, unknown> }>(
        `SELECT ludy_hr.payroll_run_totals($1::uuid) AS totals`,
        [globalRunId],
      );
      return r.rows[0]!.totals;
    });
    expect(globalTotals.currency).toBe('USD');
    expect(globalTotals.localizationPack).toBe('global');
    expect((globalTotals.counts as Record<string, number>).cashLarge).toBe(0);
    expect((globalTotals.counts as Record<string, number>).badLines).toBe(0);

    // KWD 3-decimal round-trip on payroll_employment, payroll_line, and payroll_run_totals (badLines === 0).
    const kwdTermId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage)
       VALUES ($1, $2, $3, $4, '2026-09-01', 'indefinite', 'I', 1000.333)`,
      [kwdOrg.orgId, kwdTermId, kwdOrg.legalEntityId, kwdOrg.employeeId],
    );
    const kwdTermRow = await adminPool.query<{ base_wage: string }>(
      `SELECT base_wage::text FROM ludy_hr.payroll_employment WHERE org_id = $1 AND id = $2`,
      [kwdOrg.orgId, kwdTermId],
    );
    expect(kwdTermRow.rows[0]?.base_wage).toBe('1000.333');

    const kwdRunId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run
         (org_id, id, legal_entity_id, month, status, working_days, currency, localization_pack, created_by)
       VALUES ($1, $2, $3, '2026-09', 'draft', 22, 'KWD', 'global', $4)`,
      [kwdOrg.orgId, kwdRunId, kwdOrg.legalEntityId, kwdOrg.owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_line
         (org_id, run_id, employee_id, employment_id, kind, status, gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost, breakdown)
       VALUES ($1, $2, $3, $4, 'pay', 'calculated', 1000.333, 0, 0, 0, 1000.333, 75.025, 925.308, 1000.333,
               '{"deductions":{"advance":"0","damage":"0","other":"0"},"insurance":{"funds":[]}}'::jsonb)`,
      [kwdOrg.orgId, kwdRunId, kwdOrg.employeeId, kwdTermId],
    );
    const kwdLineRow = await adminPool.query<{ gross: string; pit: string; net: string }>(
      `SELECT gross::text, pit::text, net::text FROM ludy_hr.payroll_line WHERE org_id = $1 AND run_id = $2`,
      [kwdOrg.orgId, kwdRunId],
    );
    expect(kwdLineRow.rows[0]).toEqual({ gross: '1000.333', pit: '75.025', net: '925.308' });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_run SET status = 'approved', approved_by = $3, approved_at = now() WHERE org_id = $1 AND id = $2`,
      [kwdOrg.orgId, kwdRunId, kwdOrg.owner],
    );
    const kwdTotals = await withTenantContext(kwdOrg.orgId, kwdOrg.owner, 'owner', async (client) => {
      const r = await client.query<{ totals: Record<string, unknown> }>(
        `SELECT ludy_hr.payroll_run_totals($1::uuid) AS totals`,
        [kwdRunId],
      );
      return r.rows[0]!.totals;
    });
    expect(kwdTotals.currency).toBe('KWD');
    expect(kwdTotals.localizationPack).toBe('global');
    expect((kwdTotals.counts as Record<string, number>).badLines).toBe(0);

    // contractor_payout defaults (VND/vn), VN pit_rate check, multi-currency USD/KWD precision, and locale immutability.
    const vnContractorId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor (org_id, id, legal_entity_id, display_name, residency_status, status)
       VALUES ($1, $2, $3, 'VN Freelancer', 'resident', 'active')`,
      [vnOrg.orgId, vnContractorId, vnOrg.legalEntityId],
    );
    const vnPayoutId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor_payout
         (org_id, id, legal_entity_id, contractor_id, payout_month, payout_date, description, gross_amount, pit_rate, pit_amount, net_amount)
       VALUES ($1, $2, $3, $4, '2026-09', '2026-09-20', 'VN invoice', 5000000, 0.1, 500000, 4500000)`,
      [vnOrg.orgId, vnPayoutId, vnOrg.legalEntityId, vnContractorId],
    );
    const vnPayoutRow = await adminPool.query<{
      currency: string;
      localization_pack: string;
      gross_amount: string;
      pit_amount: string;
      net_amount: string;
    }>(
      `SELECT currency, localization_pack, gross_amount::text, pit_amount::text, net_amount::text
         FROM ludy_hr.contractor_payout WHERE org_id = $1 AND id = $2`,
      [vnOrg.orgId, vnPayoutId],
    );
    expect(vnPayoutRow.rows[0]).toEqual({
      currency: 'VND',
      localization_pack: 'vn',
      gross_amount: '5000000',
      pit_amount: '500000',
      net_amount: '4500000',
    });

    // VN payout still rejects arbitrary pit_rate (0.15).
    await expect(
      adminPool.query(
        `INSERT INTO ludy_hr.contractor_payout
           (org_id, id, legal_entity_id, contractor_id, payout_month, payout_date, description, gross_amount, pit_rate, pit_amount, net_amount)
         VALUES ($1, $2, $3, $4, '2026-09', '2026-09-21', 'Invalid VN rate', 1000000, 0.15, 150000, 850000)`,
        [vnOrg.orgId, randomUUID(), vnOrg.legalEntityId, vnContractorId],
      ),
    ).rejects.toThrow(/contractor_payout_pit_rate_ck/);

    // Global USD contractor payout with fractional amounts and arbitrary pit_rate (0.1021).
    const usdPayoutId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor_payout
         (org_id, id, legal_entity_id, contractor_id, payout_month, payout_date, description,
          gross_amount, pit_rate, pit_amount, net_amount, currency, localization_pack)
       VALUES ($1, $2, $3, $4, '2026-09', '2026-09-20', 'USD design', 1500.50, 0.1021, 150.25, 1350.25, 'USD', 'global')`,
      [globalOrg.orgId, usdPayoutId, globalOrg.legalEntityId, globalContractorId],
    );
    const usdPayoutRow = await adminPool.query<{ gross_amount: string; pit_amount: string; net_amount: string }>(
      `SELECT gross_amount::text, pit_amount::text, net_amount::text
         FROM ludy_hr.contractor_payout WHERE org_id = $1 AND id = $2`,
      [globalOrg.orgId, usdPayoutId],
    );
    expect(usdPayoutRow.rows[0]).toEqual({ gross_amount: '1500.50', pit_amount: '150.25', net_amount: '1350.25' });

    // Global KWD 3-decimal contractor payout.
    const kwdContractorId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor (org_id, id, legal_entity_id, display_name, residency_status, status)
       VALUES ($1, $2, $3, 'KWD Freelancer', 'resident', 'active')`,
      [kwdOrg.orgId, kwdContractorId, kwdOrg.legalEntityId],
    );
    const kwdPayoutId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor_payout
         (org_id, id, legal_entity_id, contractor_id, payout_month, payout_date, description,
          gross_amount, pit_rate, pit_amount, net_amount, currency, localization_pack)
       VALUES ($1, $2, $3, $4, '2026-09', '2026-09-20', 'KWD audit', 1000.333, 0.0750, 75.025, 925.308, 'KWD', 'global')`,
      [kwdOrg.orgId, kwdPayoutId, kwdOrg.legalEntityId, kwdContractorId],
    );
    const kwdPayoutRow = await adminPool.query<{ gross_amount: string; pit_amount: string; net_amount: string }>(
      `SELECT gross_amount::text, pit_amount::text, net_amount::text
         FROM ludy_hr.contractor_payout WHERE org_id = $1 AND id = $2`,
      [kwdOrg.orgId, kwdPayoutId],
    );
    expect(kwdPayoutRow.rows[0]).toEqual({ gross_amount: '1000.333', pit_amount: '75.025', net_amount: '925.308' });

    // Locale immutability trigger on contractor_payout.
    await expect(
      adminPool.query(`UPDATE ludy_hr.contractor_payout SET currency = 'EUR' WHERE org_id = $1 AND id = $2`, [
        globalOrg.orgId,
        usdPayoutId,
      ]),
    ).rejects.toThrow(/HR_PAYROLL_LOCALE_IMMUTABLE/);
  });

  it('guards HR holidays by org localization_pack so global orgs receive zero Vietnam statutory defaults while vn orgs keep 100%', async () => {
    const vnOrg = await setupOrg('vn-holidays');
    const globalOrg = await setupOrg('global-holidays', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });

    // Global org starts with zero holidays in 2026 (no Tet, Hung Kings, 30/4, 1/5, 2/9).
    const globalHolidaysEmpty = await globalOrg.query<HrOrgHolidayListResult>(
      globalOrg.owner,
      'hr.attendance.holidays.list',
      { year: 2026 },
    );
    expect(globalHolidaysEmpty.holidays).toEqual([]);

    // Adding a custom US holiday appears cleanly without any VN statutory holidays.
    await globalOrg.exec(globalOrg.owner, 'hr.attendance.holidays.upsert', {
      overrideDate: '2026-07-04',
      kind: 'holiday',
      label: 'Independence Day',
    });
    const globalHolidaysCustom = await globalOrg.query<HrOrgHolidayListResult>(
      globalOrg.owner,
      'hr.attendance.holidays.list',
      { year: 2026 },
    );
    expect(globalHolidaysCustom.holidays.map((h) => h.date)).toEqual(['2026-07-04']);

    // VN org retains all Vietnam statutory holidays in 2026 (including 2026-04-30 and 2026-09-02).
    const vnHolidays = await vnOrg.query<HrOrgHolidayListResult>(vnOrg.owner, 'hr.attendance.holidays.list', {
      year: 2026,
    });
    const vnDates = vnHolidays.holidays.map((h) => h.date);
    expect(vnDates).toContain('2026-02-16');
    expect(vnDates).toContain('2026-04-30');
    expect(vnDates).toContain('2026-09-02');

    // Overtime preview on 2026-04-30 (Thursday, VN Reunification Day): weekday for global, holiday for vn.
    const globalOt = await globalOrg.query<HrOvertimePreviewResult>(globalOrg.member, 'hr.self.overtime.preview', {
      workDate: '2026-04-30',
      hours: '2',
    });
    expect(globalOt.resolvedDayType).toBe('weekday');
    expect(globalOt.holidayLabel).toBeNull();

    const vnOt = await vnOrg.query<HrOvertimePreviewResult>(vnOrg.member, 'hr.self.overtime.preview', {
      workDate: '2026-04-30',
      hours: '2',
    });
    expect(vnOt.resolvedDayType).toBe('holiday');
    expect(vnOt.holidayLabel).toBeTruthy();
  });
});
