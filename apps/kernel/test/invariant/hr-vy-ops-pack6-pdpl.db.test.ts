// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 security, RBAC, and PDPL invariant suite for Vy-to-HR Pack #6
// (`payroll_variance_review_pack`, #14062 / #14179 / #14518):
// - Single-person department suppression (1->1) and sole-mover department suppression (3->2 leaver,
//   2->3 single net contributor), with unsuppressed departments (2->2, 2 movers) aliased first and
//   suppressed departments placed afterward to avoid leaking rank order by |deltaNet|.
// - Mover deltaPercent is always nulled whenever department deltaNet is exposed so 2x2 linear
//   systems cannot solve individual baseline/current net salaries; mover objects contain exact
//   closed keys (`alias`, `departmentAlias`, `deltaPercent`, `reasons`).
// - Total suppression and contributor-count guards: ignores zero-delta `probation_end` reasons and
//   employer-cost-only changes when counting net contributors; nulls all four fields of any metric
//   with a single contributor so `current - baseline` cannot reconstruct the secret figure; sets
//   `totalsSuppressed: true` when exactly 1 suppressed employee changed or 1 suppressed dept exists.
// - Suppresses a 2->2 department when one employee has a `refused` baseline line (`net = NULL`).
// - Explicit non-adjacent `baselineMonth` bypasses intervening runs, returns 404 when absent
//   (no silent fallback), and fails fast with 400 when `baselineMonth >= month` or used on another pack.
// - Zero PII, department names, sealed insurance values, raw salaries/deltas, or employee/dept/run
//   UUIDs leaked anywhere in the response (including summaries and draftTasks).
// - Exact decimal-string money representation (never JS numbers) on every non-null money field.
// - AI-off determinism, idempotency replay, zero DB side effects, empty draft run handling,
//   baseline-only run handling, missing-run handling, and generic zero-count admin-only task
//   staging (VI/EN).
// - RBAC and tenancy denials matching `hr_operations_pulse` semantics: member, viewer,
//   cross-admin `expectedOwnerUserId` (403), NULL `expectedOwnerUserId` (409), real company/member
//   MCP grants (403), real `member_vy` agent context (403), cross-org `legalEntityId` (404), and
//   same-org multi-entity isolation.
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under
// test and ./fixtures/.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  HR_VY_OPS_DISPATCH_COMMAND,
  HR_VY_OPS_READINESS_QUERY,
  type HrVyOpsDispatchResult,
  type HrVyOpsReadinessResult,
  type HrVyOpsVarianceMetric,
} from '@ludy/kernel-contract';
import {
  DomainError,
  Runtime,
  memberVyRuntime,
  type UserActor,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import {
  createDbPool,
  createRawPool,
  dropTestDatabase,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type Pack6 = Extract<HrVyOpsDispatchResult['pack'], { kind: 'payroll_variance_review_pack' }>;

const DECIMAL_STRING_RE = /^-?\d+(\.\d+)?$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC_SECRET_RE = /^\d+(\.\d+)?$/;

const NULL_METRIC: HrVyOpsVarianceMetric = {
  current: null,
  baseline: null,
  deltaAmount: null,
  deltaPercent: null,
};

suite('invariant: Vy-to-HR Pack #6 payroll variance PDPL suppression and RBAC (#14518)', () => {
  const dbName = `ludy_inv_hr_vy_p6_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  let adminUrl = '';
  let ids: DbIdentifiers | undefined;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  const companyMcp = (userId: string, grantId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: {
      grantId,
      clientId: `client-${grantId}`,
      clientName: 'Vy MCP',
      scopes: ['ludy.read'],
      kind: 'company',
    },
  });

  const memberMcp = (userId: string, grantId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: {
      grantId,
      clientId: `client-${grantId}`,
      clientName: 'Member MCP',
      scopes: ['ludy.read'],
      kind: 'member',
    },
  });

  async function expectRefused(
    promise: Promise<unknown>,
    status: number,
    code?: string,
  ): Promise<DomainError> {
    try {
      await promise;
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      const de = err as DomainError;
      expect(de.status).toBe(status);
      if (code !== undefined) expect(de.code).toBe(code);
      return de;
    }
    throw new Error(`Expected DomainError(${status}${code ? `, ${code}` : ''}) but call resolved`);
  }

  function expectPack6(res: HrVyOpsDispatchResult): Pack6 {
    expect(res.kind).toBe('payroll_variance_review_pack');
    expect(res.pack.kind).toBe('payroll_variance_review_pack');
    if (res.pack.kind !== 'payroll_variance_review_pack') {
      throw new Error(`Expected payroll_variance_review_pack, got ${res.pack.kind}`);
    }
    return res.pack;
  }

  function assertNoSecrets(payload: unknown, secrets: readonly string[], label: string): void {
    const serializedFull = JSON.stringify(payload);
    // Strip confirmed random UUID output fields only for pure-numeric substring checks so a
    // random legalEntityId or stagedTaskId cannot flake when it happens to contain digits.
    let serializedForNumeric = serializedFull;
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      const clone: Record<string, unknown> = { ...(payload as Record<string, unknown>) };
      if (typeof clone.legalEntityId === 'string' && UUID_RE.test(clone.legalEntityId)) {
        clone.legalEntityId = '<uuid>';
      }
      if (Array.isArray(clone.stagedTaskIds)) {
        clone.stagedTaskIds = clone.stagedTaskIds.map((id) =>
          typeof id === 'string' && UUID_RE.test(id) ? '<uuid>' : id,
        );
      }
      serializedForNumeric = JSON.stringify(clone);
    }
    for (const secret of secrets) {
      if (NUMERIC_SECRET_RE.test(secret)) {
        const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const tokenRe = new RegExp(`(?<!\\d)${escaped}(?!\\d)`);
        expect(tokenRe.test(serializedForNumeric), `${label} leaked forbidden value: ${secret}`).toBe(
          false,
        );
      } else {
        expect(serializedFull, `${label} leaked forbidden value: ${secret}`).not.toContain(secret);
      }
    }
  }

  function assertMoneyStringOrNull(value: unknown, label: string): void {
    if (value === null) return;
    expect(typeof value, `${label} must be a decimal string or null`).toBe('string');
    expect(value as string, `${label} must match decimal string format`).toMatch(
      DECIMAL_STRING_RE,
    );
  }

  function assertPack6MoneyStrings(pack: Pack6, label: string): void {
    for (const [metricName, metric] of Object.entries(pack.totals)) {
      for (const [field, val] of Object.entries(metric)) {
        assertMoneyStringOrNull(val, `${label}.totals.${metricName}.${field}`);
      }
    }
    for (const d of pack.departments) {
      assertMoneyStringOrNull(d.deltaNet, `${label}.departments[${d.alias}].deltaNet`);
      assertMoneyStringOrNull(d.deltaPercent, `${label}.departments[${d.alias}].deltaPercent`);
    }
    for (const m of pack.movers) {
      assertMoneyStringOrNull(m.deltaPercent, `${label}.movers[${m.alias}].deltaPercent`);
    }
  }

  async function assertGenericZeroCountTask(
    orgId: string,
    taskId: string,
    language: 'vi' | 'en',
    secrets: readonly string[],
    label: string,
  ): Promise<void> {
    const taskRow = (
      await adminPool.query<{
        title: string;
        description: string | null;
        assignee_position_id: string | null;
      }>(
        `SELECT title, description, assignee_position_id
         FROM ludy_kernel.task
         WHERE org_id = $1 AND id = $2`,
        [orgId, taskId],
      )
    ).rows[0]!;
    expect(taskRow.assignee_position_id, `${label} must be unassigned admin-only`).toBeNull();
    const title = taskRow.title;
    const desc = taskRow.description ?? '';
    expect(title, `${label} title must contain zero digits`).not.toMatch(/\d/);
    expect(desc, `${label} description must contain zero digits`).not.toMatch(/\d/);
    const combinedLower = `${title} ${desc}`.toLowerCase();
    for (const forbiddenTerm of [
      'payroll',
      'variance',
      'salary',
      'biến động',
      'lương',
      'thực lĩnh',
      'net',
      'gross',
      'pit',
      'tncn',
      'insurance',
      'bảo hiểm',
      'department',
      'phòng ban',
      'flagged',
      'gắn cờ',
      'suppressed',
      'refused',
    ]) {
      expect(combinedLower, `${label} leaked HR detail keyword: ${forbiddenTerm}`).not.toContain(
        forbiddenTerm,
      );
    }
    if (language === 'en') {
      expect(title, `${label} EN title must be ASCII English`).toMatch(/^[\x20-\x7E]+$/);
      expect(desc, `${label} EN description must be ASCII English`).toMatch(/^[\x20-\x7E]+$/);
      expect(combinedLower, `${label} EN task must name admin-only audience`).toContain('admin');
    } else {
      expect(combinedLower, `${label} VI task must use Vietnamese audience copy`).toMatch(
        /quản trị|chủ sở hữu/,
      );
    }
    assertNoSecrets(taskRow, secrets, label);
  }

  async function mkUser(tag: string): Promise<string> {
    const db = createDb(appPool);
    return upsertIdentity(db, {
      issuer: 'inv-hr-vy-pack6-14518',
      subject: `${tag}-${randomUUID()}`,
      email: `${tag}-${randomUUID().slice(0, 8)}@inv-pack6.test`,
      name: null,
    });
  }

  // Fresh owner per org avoids hitting the org_create_per_day = 5 limit.
  async function createCaseOrg(
    name: string,
  ): Promise<{ orgId: string; entityId: string; caseOwner: string }> {
    const caseOwner = await mkUser('case-owner');
    const { orgId } = await createOrg(rt, asUser(caseOwner), name);
    const entityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;
    return { orgId, entityId, caseOwner };
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }

    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(
      adminUrl,
      { ludy_app: 'inv-app-pw', ludy_worker: 'inv-worker-pw' },
      ids,
    );

    const appUrl = new URL(adminUrl);
    appUrl.username = ids.roleName('ludy_app');
    appUrl.password = 'inv-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = ids.roleName('ludy_worker');
    workerUrl.password = 'inv-worker-pw';

    adminPool = createRawPool({ connectionString: adminUrl, max: 4 }, ids);
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 6 }, ids);
    workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 4 }, ids);

    const appDb = createDb(appPool);
    rt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.test' }), ...hrQueries],
    });
    const workerDb = createDb(workerPool);
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.test' }), ...hrQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all([workerPool?.end(), appPool?.end(), adminPool?.end()]);
    if (!ADMIN) return;
    await dropTestDatabase(ADMIN, dbName);
  }, 60_000);

  it('Case 1: suppresses single-person and sole-leaver depts, nulls mover deltaPercent, hides PII/salaries/UUIDs, preserves AI-off determinism, idempotency, zero DB side effects, and generic VI task staging', async () => {
    const orgName = 'Inv Pack6 Core Variance Org 14518';
    const { orgId, entityId, caseOwner } = await createCaseOrg(orgName);
    const admin = await mkUser('c1-admin');
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin')`,
      [orgId, admin],
    );

    const readiness = await rt.query<HrVyOpsReadinessResult>(
      HR_VY_OPS_READINESS_QUERY,
      {},
      { actor: asUser(admin), orgId },
    );
    expect(readiness.coworkerKey).toBe('gm');
    expect(readiness.appEnabled).toBe(true);
    expect(readiness.supportedPacks).toContain('payroll_variance_review_pack');

    const deptMultiId = randomUUID();
    const deptSingleId = randomUUID();
    const deptLeaverId = randomUUID();
    const deptMultiName = 'Secret Engineering 14518';
    const deptSingleName = 'Solo Executive 14518';
    const deptLeaverName = 'Operations Leaver 14518';
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, $4, 'ENG', 'production', $5),
         ($1, $6, $3, $7, 'EXEC', 'admin', $5),
         ($1, $8, $3, $9, 'OPS', 'admin', $5)`,
      [
        orgId,
        deptMultiId,
        entityId,
        deptMultiName,
        caseOwner,
        deptSingleId,
        deptSingleName,
        deptLeaverId,
        deptLeaverName,
      ],
    );

    const empM1 = randomUUID();
    const empM2 = randomUUID();
    const empSolo = randomUUID();
    const empL1 = randomUUID();
    const empL2 = randomUUID();
    const empL3 = randomUUID();
    const nameM1 = 'Nguyen Van Multi One 14518';
    const nameM2 = 'Tran Thi Multi Two 14518';
    const nameSolo = 'Pham Solo Secret 14518';
    const nameL3 = 'Le Van Leaver 14518';
    const sealedSolo = ['ludy', 's1', empSolo, 'c2VjcmV0X2NjY2RfMTQ1MTg'].join(':');

    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, department_id, display_name, status, ended_on, insurance_number_sealed, created_by)
       VALUES
         ($1, $2, $3, $4, $5, 'active', NULL, NULL, $6),
         ($1, $7, $3, $4, $8, 'active', NULL, NULL, $6),
         ($1, $9, $3, $10, $11, 'active', NULL, $12, $6),
         ($1, $13, $3, $14, 'Ops Keep 1 14518', 'active', NULL, NULL, $6),
         ($1, $15, $3, $14, 'Ops Keep 2 14518', 'active', NULL, NULL, $6),
         ($1, $16, $3, $14, $17, 'ended', '2026-10-31'::date, NULL, $6)`,
      [
        orgId,
        empM1,
        entityId,
        deptMultiId,
        nameM1,
        caseOwner,
        empM2,
        nameM2,
        empSolo,
        deptSingleId,
        nameSolo,
        sealedSolo,
        empL1,
        deptLeaverId,
        empL2,
        empL3,
        nameL3,
      ],
    );

    const termM1 = randomUUID();
    const termM2 = randomUUID();
    const termSolo = randomUUID();
    const termL1 = randomUUID();
    const termL2 = randomUUID();
    const termL3 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 20000000, $5),
         ($1, $6, $3, $7, '2026-01-01'::date, 'indefinite', 'I', 15000000, $5),
         ($1, $8, $3, $9, '2026-01-01'::date, 'indefinite', 'I', 70000000, $5),
         ($1, $10, $3, $11, '2026-01-01'::date, 'indefinite', 'I', 12000000, $5),
         ($1, $12, $3, $13, '2026-01-01'::date, 'indefinite', 'I', 12000000, $5),
         ($1, $14, $3, $15, '2026-01-01'::date, 'indefinite', 'I', 31000000, $5)`,
      [
        orgId,
        termM1,
        entityId,
        empM1,
        caseOwner,
        termM2,
        empM2,
        termSolo,
        empSolo,
        termL1,
        empL1,
        termL2,
        empL2,
        termL3,
        empL3,
      ],
    );

    const prevMonth = '2026-10';
    const currMonth = '2026-11';
    const emptyMonth = '2026-08';
    const prevRunId = randomUUID();
    const currRunId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days)
       VALUES
         ($1, $2, $3, $4, 'draft', 22),
         ($1, $5, $3, $6, 'draft', 22)`,
      [orgId, prevRunId, entityId, prevMonth, currRunId, currMonth],
    );

    // Baseline month (2026-10):
    // - Dept Multi (2->2, 2 movers): empM1 net 17000000, empM2 net 13000000 -> total 30000000
    // - Dept Single (1->1, 1 mover): empSolo net 64000000
    // - Dept Leaver (3->2, 1 leaver): empL1 10000000, empL2 10000000, empL3 28000000 -> total 48000000
    // Current month (2026-11):
    // - Dept Multi: empM1 net 22000000 (+5000000, net_jump_over_20pct), empM2 net 14000000 (+1000000) -> delta +6000000
    // - Dept Single: empSolo net 78000000 (+14000000 -> suppressed)
    // - Dept Leaver: empL1 10000000, empL2 10000000 (unchanged), empL3 left (-28000000 -> sole mover suppressed)
    // Total net delta = +6000000 + 14000000 - 28000000 = -8000000; gross delta = 150M - 160M = -10000000.
    // Because 2 departments are suppressed, totals - D1 cannot recover either D2 or D3.
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_line
         (org_id, id, legal_entity_id, run_id, employee_id, employment_id, kind, status,
          gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost)
       VALUES
         ($1, $2, $3, $4, $5, $6, 'pay', 'calculated', 20000000, 2100000, 4300000, 400000, 17900000, 900000, 17000000, 24700000),
         ($1, $7, $3, $4, $8, $9, 'pay', 'calculated', 15000000, 1575000, 3225000, 300000, 13425000, 425000, 13000000, 18525000),
         ($1, $10, $3, $4, $11, $12, 'pay', 'calculated', 70000000, 2100000, 4300000, 400000, 67900000, 3900000, 64000000, 74700000),
         ($1, $13, $3, $4, $14, $15, 'pay', 'calculated', 12000000, 1260000, 2580000, 240000, 10740000, 740000, 10000000, 14820000),
         ($1, $16, $3, $4, $17, $18, 'pay', 'calculated', 12000000, 1260000, 2580000, 240000, 10740000, 740000, 10000000, 14820000),
         ($1, $19, $3, $4, $20, $21, 'pay', 'calculated', 31000000, 2100000, 4300000, 400000, 28900000, 900000, 28000000, 35700000),
         ($1, $22, $3, $23, $5, $6, 'pay', 'calculated', 25000000, 2100000, 4300000, 400000, 22900000, 900000, 22000000, 29700000),
         ($1, $24, $3, $23, $8, $9, 'pay', 'calculated', 16000000, 1575000, 3225000, 300000, 14425000, 425000, 14000000, 19525000),
         ($1, $25, $3, $23, $11, $12, 'pay', 'calculated', 85000000, 2100000, 4300000, 400000, 82900000, 4900000, 78000000, 89700000),
         ($1, $26, $3, $23, $14, $15, 'pay', 'calculated', 12000000, 1260000, 2580000, 240000, 10740000, 740000, 10000000, 14820000),
         ($1, $27, $3, $23, $17, $18, 'pay', 'calculated', 12000000, 1260000, 2580000, 240000, 10740000, 740000, 10000000, 14820000)`,
      [
        orgId,
        randomUUID(),
        entityId,
        prevRunId,
        empM1,
        termM1,
        randomUUID(),
        empM2,
        termM2,
        randomUUID(),
        empSolo,
        termSolo,
        randomUUID(),
        empL1,
        termL1,
        randomUUID(),
        empL2,
        termL2,
        randomUUID(),
        empL3,
        termL3,
        randomUUID(),
        currRunId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
      ],
    );
    await adminPool.query(
      `UPDATE ludy_hr.payroll_run
       SET status = 'approved', approved_by = $3, approved_at = pg_catalog.now(), approval = '{}'::jsonb
       WHERE org_id = $1 AND id = $2`,
      [orgId, prevRunId, caseOwner],
    );

    // Month without run degrades cleanly with hasRun: false and zero staged tasks.
    const emptyRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_variance_review_pack', month: emptyMonth, stageTasks: true },
      { actor: asUser(admin), orgId, idempotencyKey: `inv-p6-empty-${randomUUID().slice(0, 10)}` },
    );
    const emptyPack = expectPack6(emptyRes);
    assertPack6MoneyStrings(emptyPack, 'Case 1 emptyMonth');
    expect(emptyPack.hasRun).toBe(false);
    expect(emptyPack.runStatus).toBeNull();
    expect(emptyPack.hasBaseline).toBe(false);
    expect(emptyRes.draftTasks).toEqual([]);
    expect(emptyRes.stagedTaskIds).toEqual([]);

    // Baseline-only first run reports zero fabricated variance deltas or movers.
    const baselineOnlyRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_variance_review_pack', month: prevMonth },
      { actor: asUser(admin), orgId, idempotencyKey: `inv-p6-base-${randomUUID().slice(0, 10)}` },
    );
    const basePack = expectPack6(baselineOnlyRes);
    assertPack6MoneyStrings(basePack, 'Case 1 baselineOnly');
    expect(basePack.hasRun).toBe(true);
    expect(basePack.hasBaseline).toBe(false);
    expect(basePack.totals.net.deltaAmount).toBeNull();
    expect(basePack.departments.every((d) => d.deltaNet === null)).toBe(true);
    expect(basePack.movers).toEqual([]);
    expect(basePack.suppressedMoverCount).toBe(0);
    assertNoSecrets(
      baselineOnlyRes,
      [
        orgName,
        deptMultiName,
        deptSingleName,
        deptLeaverName,
        nameM1,
        nameM2,
        nameSolo,
        nameL3,
        'ludy:s1:',
        sealedSolo,
        empM1,
        empM2,
        empSolo,
        empL1,
        empL2,
        empL3,
        deptMultiId,
        deptSingleId,
        deptLeaverId,
        prevRunId,
        '64000000',
        '70000000',
        '28000000',
        '31000000',
        '17000000',
        '13000000',
      ],
      'Case 1 baselineOnly',
    );

    const runBefore = (
      await adminPool.query(
        `SELECT id, status, approved_by, updated_at
         FROM ludy_hr.payroll_run
         WHERE org_id = $1
         ORDER BY id`,
        [orgId],
      )
    ).rows;
    const empBefore = (
      await adminPool.query(
        `SELECT id, status, insurance_number_sealed, updated_at
         FROM ludy_hr.payroll_employee
         WHERE org_id = $1
         ORDER BY id`,
        [orgId],
      )
    ).rows;

    const replayKey = `inv-p6-c1-${randomUUID().slice(0, 10)}`;
    const result = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'payroll_variance_review_pack',
        month: currMonth,
        stageTasks: true,
        language: 'vi',
        taintedAiInput: true,
      },
      { actor: asUser(admin), orgId, idempotencyKey: replayKey },
    );
    const replayed = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'payroll_variance_review_pack',
        month: currMonth,
        stageTasks: true,
        language: 'vi',
        taintedAiInput: true,
      },
      { actor: asUser(admin), orgId, idempotencyKey: replayKey },
    );

    expect(replayed.stagedTaskIds).toEqual(result.stagedTaskIds);
    expect(result.stagedTaskIds).toHaveLength(1);
    const taskCount = (
      await adminPool.query<{ cnt: number }>(
        `SELECT pg_catalog.count(*)::int AS cnt FROM ludy_kernel.task WHERE org_id = $1`,
        [orgId],
      )
    ).rows[0]!.cnt;
    expect(taskCount).toBe(1);

    // Separate non-replayed call proves deterministic AI-off output.
    const secondRun = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'payroll_variance_review_pack',
        month: currMonth,
        stageTasks: false,
        language: 'vi',
        taintedAiInput: true,
      },
      { actor: asUser(admin), orgId, idempotencyKey: `inv-p6-c1-det-${randomUUID().slice(0, 10)}` },
    );
    expect(secondRun.stagedTaskIds).toEqual([]);
    expect(secondRun.pack).toEqual(result.pack);
    expect(secondRun.draftTasks).toEqual(result.draftTasks);
    expect(secondRun.summaryVi).toBe(result.summaryVi);
    expect(secondRun.summaryEn).toBe(result.summaryEn);

    expect(result.ai).toBe('off');
    expect(result.fallback).toBe(false);
    expect(result.rationale).toBeNull();
    expect(result.tainted).toBe(true);
    expect(result.requiresHumanApproval).toBe(true);
    expect(result.autoApproved).toBe(0);
    expect(result.autoTerminated).toBe(0);
    expect(result.outboundSendsCreated).toBe(0);

    const pack = expectPack6(result);
    assertPack6MoneyStrings(pack, 'Case 1');
    expect(pack.hasRun).toBe(true);
    expect(pack.hasBaseline).toBe(true);
    expect(pack.baselineMonth).toBe(prevMonth);
    expect(pack.totalsSuppressed).toBe(false);
    expect(pack.totals.net.deltaAmount).toBe('-8000000');
    expect(pack.totals.employeeInsurance).toEqual(NULL_METRIC);
    expect(pack.totals.pit).toEqual(NULL_METRIC);
    expect(pack.headcount).toMatchObject({
      current: 5,
      baseline: 6,
      joiners: 0,
      leavers: 1,
      unchanged: 2,
    });
    expect(pack.suppressedDepartmentCount).toBe(2);
    expect(pack.suppressedMoverCount).toBe(2);

    const multiDept = pack.departments.find((d) => !d.suppressed)!;
    const suppressedDepts = pack.departments.filter((d) => d.suppressed);
    expect(multiDept.alias).toBe('D1');
    expect(multiDept.isUnassigned).toBe(false);
    expect(multiDept.headcountCurrent).toBe(2);
    expect(multiDept.headcountBaseline).toBe(2);
    expect(multiDept.deltaNet).toBe('6000000');
    expect(suppressedDepts).toHaveLength(2);
    expect(suppressedDepts.map((d) => d.alias)).toEqual(['D2', 'D3']);
    expect(suppressedDepts.every((d) => d.deltaNet === null && d.deltaPercent === null)).toBe(true);

    expect(pack.movers).toHaveLength(2);
    expect(pack.movers.map((m) => m.alias)).toEqual(['E1', 'E2']);
    expect(pack.movers.every((m) => m.departmentAlias === multiDept.alias)).toBe(true);
    expect(pack.movers.every((m) => m.deltaPercent === null)).toBe(true);
    expect(pack.movers[0]!.reasons).toContain('net_jump_over_20pct');
    for (const m of pack.movers) {
      expect(Object.keys(m).sort()).toEqual([
        'alias',
        'deltaPercent',
        'departmentAlias',
        'reasons',
      ]);
    }

    const secrets = [
      orgName,
      deptMultiName,
      deptSingleName,
      deptLeaverName,
      nameM1,
      nameM2,
      nameSolo,
      nameL3,
      'Ops Keep 1 14518',
      'Ops Keep 2 14518',
      'ludy:s1:',
      sealedSolo,
      empM1,
      empM2,
      empSolo,
      empL1,
      empL2,
      empL3,
      termM1,
      termM2,
      termSolo,
      termL1,
      termL2,
      termL3,
      deptMultiId,
      deptSingleId,
      deptLeaverId,
      prevRunId,
      currRunId,
      '64000000',
      '78000000',
      '14000000',
      '70000000',
      '85000000',
      '28000000',
      '31000000',
      '22000000',
      '17000000',
      '13000000',
      '15000000',
      '16000000',
      '20000000',
      '25000000',
    ];
    assertNoSecrets(result, secrets, 'Case 1 Pack #6 result');
    await assertGenericZeroCountTask(
      orgId,
      result.stagedTaskIds[0]!,
      'vi',
      secrets,
      'Case 1 staged VI task',
    );

    // Zero DB side effects: payroll_run and payroll_employee remain untouched.
    expect(
      (
        await adminPool.query(
          `SELECT id, status, approved_by, updated_at
           FROM ludy_hr.payroll_run
           WHERE org_id = $1
           ORDER BY id`,
          [orgId],
        )
      ).rows,
    ).toEqual(runBefore);
    expect(
      (
        await adminPool.query(
          `SELECT id, status, insurance_number_sealed, updated_at
           FROM ludy_hr.payroll_employee
           WHERE org_id = $1
           ORDER BY id`,
          [orgId],
        )
      ).rows,
    ).toEqual(empBefore);
  }, 60_000);

  it('Case 2: suppresses totals when only one suppressed employee changed, ignores zero-delta probation_end, and handles empty draft run', async () => {
    const { orgId, entityId, caseOwner } = await createCaseOrg('Inv Pack6 Edge Org 14518');

    const deptSoloId = randomUUID();
    const deptProbJoinId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, 'Unchanged Solo 14518', 'SOLO', 'admin', $4),
         ($1, $5, $3, 'Joiner And Probation 14518', 'JPROB', 'production', $4)`,
      [orgId, deptSoloId, entityId, caseOwner, deptProbJoinId],
    );

    const empSolo = randomUUID();
    const empProb = randomUUID();
    const empKeep = randomUUID();
    const empJoin = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, department_id, display_name, status, ended_on, created_by)
       VALUES
         ($1, $2, $3, $4, 'Solo Flat 14518', 'active', NULL, $5),
         ($1, $6, $3, $7, 'Probation Flat 14518', 'active', NULL, $5),
         ($1, $8, $3, $7, 'Keep Flat 14518', 'active', NULL, $5),
         ($1, $9, $3, $7, 'New Joiner Secret 14518', 'active', NULL, $5)`,
      [orgId, empSolo, entityId, deptSoloId, caseOwner, empProb, deptProbJoinId, empKeep, empJoin],
    );

    const termSolo = randomUUID();
    const termProb = randomUUID();
    const termKeep = randomUUID();
    const termJoin = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, probation_end_on, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 20000000, NULL, $5),
         ($1, $6, $3, $7, '2026-09-15'::date, 'fixed_term', 'I', 15000000, '2026-11-15'::date, $5),
         ($1, $8, $3, $9, '2026-01-01'::date, 'indefinite', 'I', 15000000, NULL, $5),
         ($1, $10, $3, $11, '2026-11-01'::date, 'indefinite', 'I', 33000000, NULL, $5)`,
      [
        orgId,
        termSolo,
        entityId,
        empSolo,
        caseOwner,
        termProb,
        empProb,
        termKeep,
        empKeep,
        termJoin,
        empJoin,
      ],
    );

    const prevRunId = randomUUID();
    const currRunId = randomUUID();
    const emptyDraftRunId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days)
       VALUES
         ($1, $2, $3, '2026-10', 'draft', 22),
         ($1, $4, $3, '2026-11', 'draft', 22),
         ($1, $5, $3, '2026-12', 'draft', 22)`,
      [orgId, prevRunId, entityId, currRunId, emptyDraftRunId],
    );

    // Dept Solo (1->1): flat 17000000 -> 0 money delta (still suppressed for headcount = 1).
    // Dept Joiner+Probation (2->3): empProb has probation_end reason in 2026-11 with ZERO money delta,
    // empKeep has an employer-cost-only change (+500000 employer_insurance, ZERO net delta),
    // empJoin is the ONLY employee with non-zero net delta (30000000).
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_line
         (org_id, id, legal_entity_id, run_id, employee_id, employment_id, kind, status,
          gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost)
       VALUES
         ($1, $2, $3, $4, $5, $6, 'pay', 'calculated', 20000000, 2100000, 4300000, 400000, 17900000, 900000, 17000000, 24700000),
         ($1, $7, $3, $4, $8, $9, 'pay', 'calculated', 15000000, 1575000, 3225000, 300000, 13425000, 425000, 13000000, 18525000),
         ($1, $10, $3, $4, $11, $12, 'pay', 'calculated', 15000000, 1575000, 3225000, 300000, 13425000, 425000, 13000000, 18525000),
         ($1, $13, $3, $14, $5, $6, 'pay', 'calculated', 20000000, 2100000, 4300000, 400000, 17900000, 900000, 17000000, 24700000),
         ($1, $15, $3, $14, $8, $9, 'pay', 'calculated', 15000000, 1575000, 3225000, 300000, 13425000, 425000, 13000000, 18525000),
         ($1, $16, $3, $14, $11, $12, 'pay', 'calculated', 15000000, 1575000, 3725000, 300000, 13425000, 425000, 13000000, 19025000),
         ($1, $17, $3, $14, $18, $19, 'pay', 'calculated', 33000000, 2100000, 4300000, 400000, 30900000, 900000, 30000000, 37700000)`,
      [
        orgId,
        randomUUID(),
        entityId,
        prevRunId,
        empSolo,
        termSolo,
        randomUUID(),
        empProb,
        termProb,
        randomUUID(),
        empKeep,
        termKeep,
        randomUUID(),
        currRunId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        empJoin,
        termJoin,
      ],
    );
    await adminPool.query(
      `UPDATE ludy_hr.payroll_run
       SET status = 'approved', approved_by = $3, approved_at = pg_catalog.now(), approval = '{}'::jsonb
       WHERE org_id = $1 AND id = $2`,
      [orgId, prevRunId, caseOwner],
    );

    const res = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_variance_review_pack', month: '2026-11' },
      { actor: asUser(caseOwner), orgId, idempotencyKey: `inv-p6-c2-${randomUUID().slice(0, 10)}` },
    );
    const pack = expectPack6(res);
    assertPack6MoneyStrings(pack, 'Case 2');
    expect(pack.suppressedDepartmentCount).toBe(2);
    expect(pack.departments.every((d) => d.suppressed && d.deltaNet === null)).toBe(true);
    expect(pack.totalsSuppressed).toBe(false);
    // Net and gross each have only 1 changing contributor (empJoin), so all four fields are nulled.
    expect(pack.totals.net).toEqual(NULL_METRIC);
    expect(pack.totals.gross).toEqual(NULL_METRIC);
    expect(pack.totals.employeeInsurance).toEqual(NULL_METRIC);
    expect(pack.totals.pit).toEqual(NULL_METRIC);
    // Employer cost has 2 changing contributors (empKeep +500000, empJoin +37700000).
    expect(pack.totals.employerCost.deltaAmount).toBe('38200000');
    expect(pack.movers).toEqual([]);
    expect(pack.reasonCounts).toContainEqual({ reason: 'probation_end', count: 1 });
    expect(pack.suppressedMoverCount).toBe(3);
    expect(res.summaryVi).toContain('PDPL');
    expect(res.summaryVi).not.toContain('quy mô 1 nhân sự');
    expect(res.summaryEn).toContain('PDPL');
    expect(res.summaryEn).not.toContain('single-headcount');
    assertNoSecrets(
      res,
      [
        'Unchanged Solo 14518',
        'Joiner And Probation 14518',
        'Solo Flat 14518',
        'Probation Flat 14518',
        'Keep Flat 14518',
        'New Joiner Secret 14518',
        empSolo,
        empProb,
        empKeep,
        empJoin,
        deptSoloId,
        deptProbJoinId,
        prevRunId,
        currRunId,
        '30000000',
        '33000000',
        '37700000',
        '20000000',
        '17000000',
        '13000000',
        '15000000',
      ],
      'Case 2 single-contributor net guard',
    );

    // Empty draft run with zero payroll_line rows keeps real run/baseline metadata without
    // flagging every baseline employee as a leaver.
    const emptyDraftRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_variance_review_pack', month: '2026-12', stageTasks: true },
      {
        actor: asUser(caseOwner),
        orgId,
        idempotencyKey: `inv-p6-c2-empty-${randomUUID().slice(0, 10)}`,
      },
    );
    const emptyDraftPack = expectPack6(emptyDraftRes);
    assertPack6MoneyStrings(emptyDraftPack, 'Case 2 emptyDraft');
    expect(emptyDraftPack.hasRun).toBe(true);
    expect(emptyDraftPack.runStatus).toBe('draft');
    expect(emptyDraftPack.hasBaseline).toBe(true);
    expect(emptyDraftPack.baselineMonth).toBe('2026-11');
    expect(emptyDraftPack.headcount).toEqual({
      current: 0,
      baseline: 4,
      joiners: 0,
      leavers: 0,
      unchanged: 0,
      flaggedCount: 0,
    });
    expect(emptyDraftPack.departments).toEqual([]);
    expect(emptyDraftPack.movers).toEqual([]);
    expect(emptyDraftPack.totals.net).toEqual(NULL_METRIC);
    expect(emptyDraftRes.stagedTaskIds).toEqual([]);

    // Separate fresh org: 2 suppressed depts where ONLY 1 suppressed employee changed money
    // triggers full totalsSuppressed: true and nulls all five totals metrics.
    const soloChangeOrg = await createCaseOrg('Inv Pack6 Single Suppressed Changer 14518');
    const scDeptSolo = randomUUID();
    const scDeptTwo = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, 'SC Solo Dept', 'SCS', 'admin', $4),
         ($1, $5, $3, 'SC Two Dept', 'SCT', 'admin', $4)`,
      [soloChangeOrg.orgId, scDeptSolo, soloChangeOrg.entityId, soloChangeOrg.caseOwner, scDeptTwo],
    );
    const scEmpSolo = randomUUID();
    const scEmpFlat = randomUUID();
    const scEmpChanged = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, department_id, display_name, status, ended_on, created_by)
       VALUES
         ($1, $2, $3, $4, 'SC Solo Emp', 'active', NULL, $5),
         ($1, $6, $3, $7, 'SC Flat Emp', 'active', NULL, $5),
         ($1, $8, $3, $7, 'SC Changed Emp', 'active', NULL, $5)`,
      [
        soloChangeOrg.orgId,
        scEmpSolo,
        soloChangeOrg.entityId,
        scDeptSolo,
        soloChangeOrg.caseOwner,
        scEmpFlat,
        scDeptTwo,
        scEmpChanged,
      ],
    );
    const scTermSolo = randomUUID();
    const scTermFlat = randomUUID();
    const scTermChanged = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 20000000, $5),
         ($1, $6, $3, $7, '2026-01-01'::date, 'indefinite', 'I', 15000000, $5),
         ($1, $8, $3, $9, '2026-01-01'::date, 'indefinite', 'I', 18000000, $5)`,
      [
        soloChangeOrg.orgId,
        scTermSolo,
        soloChangeOrg.entityId,
        scEmpSolo,
        soloChangeOrg.caseOwner,
        scTermFlat,
        scEmpFlat,
        scTermChanged,
        scEmpChanged,
      ],
    );
    const scPrev = randomUUID();
    const scCurr = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days)
       VALUES
         ($1, $2, $3, '2026-10', 'draft', 22),
         ($1, $4, $3, '2026-11', 'draft', 22)`,
      [soloChangeOrg.orgId, scPrev, soloChangeOrg.entityId, scCurr],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_line
         (org_id, id, legal_entity_id, run_id, employee_id, employment_id, kind, status,
          gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost)
       VALUES
         ($1, $2, $3, $4, $5, $6, 'pay', 'calculated', 20000000, 2100000, 4300000, 400000, 17900000, 900000, 17000000, 24700000),
         ($1, $7, $3, $4, $8, $9, 'pay', 'calculated', 15000000, 1575000, 3225000, 300000, 13425000, 425000, 13000000, 18525000),
         ($1, $10, $3, $4, $11, $12, 'pay', 'calculated', 18000000, 1890000, 3870000, 360000, 16110000, 1110000, 15000000, 22230000),
         ($1, $13, $3, $14, $5, $6, 'pay', 'calculated', 20000000, 2100000, 4300000, 400000, 17900000, 900000, 17000000, 24700000),
         ($1, $15, $3, $14, $8, $9, 'pay', 'calculated', 15000000, 1575000, 3225000, 300000, 13425000, 425000, 13000000, 18525000),
         ($1, $16, $3, $14, $11, $12, 'pay', 'calculated', 24000000, 2100000, 4300000, 400000, 21900000, 900000, 21000000, 28700000)`,
      [
        soloChangeOrg.orgId,
        randomUUID(),
        soloChangeOrg.entityId,
        scPrev,
        scEmpSolo,
        scTermSolo,
        randomUUID(),
        scEmpFlat,
        scTermFlat,
        randomUUID(),
        scEmpChanged,
        scTermChanged,
        randomUUID(),
        scCurr,
        randomUUID(),
        randomUUID(),
      ],
    );
    await adminPool.query(
      `UPDATE ludy_hr.payroll_run
       SET status = 'approved', approved_by = $3, approved_at = pg_catalog.now(), approval = '{}'::jsonb
       WHERE org_id = $1 AND id = $2`,
      [soloChangeOrg.orgId, scPrev, soloChangeOrg.caseOwner],
    );
    const scRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_variance_review_pack', month: '2026-11' },
      {
        actor: asUser(soloChangeOrg.caseOwner),
        orgId: soloChangeOrg.orgId,
        idempotencyKey: `inv-p6-c2-sc-${randomUUID().slice(0, 10)}`,
      },
    );
    const scPack = expectPack6(scRes);
    assertPack6MoneyStrings(scPack, 'Case 2b single suppressed changer');
    expect(scPack.suppressedDepartmentCount).toBe(2);
    expect(scPack.totalsSuppressed).toBe(true);
    expect(scPack.totals).toEqual({
      gross: NULL_METRIC,
      net: NULL_METRIC,
      employerCost: NULL_METRIC,
      employeeInsurance: NULL_METRIC,
      pit: NULL_METRIC,
    });
    expect(scPack.movers).toEqual([]);
    expect(scPack.suppressedMoverCount).toBe(1);
    assertNoSecrets(
      scRes,
      ['21000000', '24000000', '28700000', '6000000', '17000000', '15000000', scEmpChanged],
      'Case 2b totalsSuppressed',
    );
  }, 60_000);

  it('Case 3: suppresses a 2->2 department when one employee has a refused baseline line', async () => {
    const { orgId, entityId, caseOwner } = await createCaseOrg('Inv Pack6 Refused Org 14518');

    const deptId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES ($1, $2, $3, 'Refused Baseline Dept 14518', 'REF', 'admin', $4)`,
      [orgId, deptId, entityId, caseOwner],
    );

    const empA = randomUUID();
    const empB = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, department_id, display_name, status, ended_on, created_by)
       VALUES
         ($1, $2, $3, $4, 'Refused Baseline Emp 14518', 'active', NULL, $5),
         ($1, $6, $3, $4, 'Paid Both Emp 14518', 'active', NULL, $5)`,
      [orgId, empA, entityId, deptId, caseOwner, empB],
    );

    const termA = randomUUID();
    const termB = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 12000000, $5),
         ($1, $6, $3, $7, '2026-01-01'::date, 'indefinite', 'I', 23000000, $5)`,
      [orgId, termA, entityId, empA, caseOwner, termB, empB],
    );

    const prevRunId = randomUUID();
    const currRunId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days)
       VALUES
         ($1, $2, $3, '2026-10', 'draft', 22),
         ($1, $4, $3, '2026-11', 'draft', 22)`,
      [orgId, prevRunId, entityId, currRunId],
    );

    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_line
         (org_id, id, legal_entity_id, run_id, employee_id, employment_id, kind, status, refusal,
          gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost)
       VALUES
         ($1, $2, $3, $4, $5, $6, 'pay', 'refused', 'missing rate', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
         ($1, $7, $3, $4, $8, $9, 'pay', 'calculated', NULL, 23000000, 2100000, 4300000, 400000, 20900000, 900000, 20000000, 27700000),
         ($1, $10, $3, $11, $5, $6, 'pay', 'calculated', NULL, 12000000, 1260000, 2580000, 240000, 10740000, 740000, 10000000, 14820000),
         ($1, $12, $3, $11, $8, $9, 'pay', 'calculated', NULL, 25000000, 2100000, 4300000, 400000, 22900000, 900000, 22000000, 29700000)`,
      [
        orgId,
        randomUUID(),
        entityId,
        prevRunId,
        empA,
        termA,
        randomUUID(),
        empB,
        termB,
        randomUUID(),
        currRunId,
        randomUUID(),
      ],
    );

    const res = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_variance_review_pack', month: '2026-11' },
      { actor: asUser(caseOwner), orgId, idempotencyKey: `inv-p6-c3-${randomUUID().slice(0, 10)}` },
    );
    const pack = expectPack6(res);
    assertPack6MoneyStrings(pack, 'Case 3');
    expect(pack.departments).toHaveLength(1);
    expect(pack.departments[0]).toMatchObject({
      suppressed: true,
      deltaNet: null,
      deltaPercent: null,
    });
    expect(pack.totalsSuppressed).toBe(true);
    expect(pack.totals).toEqual({
      gross: NULL_METRIC,
      net: NULL_METRIC,
      employerCost: NULL_METRIC,
      employeeInsurance: NULL_METRIC,
      pit: NULL_METRIC,
    });
    expect(pack.movers).toEqual([]);
    assertNoSecrets(
      res,
      [
        'Refused Baseline Dept 14518',
        'Refused Baseline Emp 14518',
        'Paid Both Emp 14518',
        empA,
        empB,
        deptId,
        prevRunId,
        currRunId,
        '20000000',
        '22000000',
        '10000000',
        '12000000',
        '23000000',
        '25000000',
      ],
      'Case 3 refused baseline line',
    );
  }, 60_000);

  it('Case 4: enforces explicit non-adjacent baselineMonth guards without silent fallback', async () => {
    const { orgId, entityId, caseOwner } = await createCaseOrg('Inv Pack6 NonAdj Org 14518');

    const deptId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES ($1, $2, $3, 'Ops NonAdj Dept 14518', 'OPS', 'admin', $4)`,
      [orgId, deptId, entityId, caseOwner],
    );

    const emp1 = randomUUID();
    const emp2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, department_id, display_name, status, ended_on, created_by)
       VALUES
         ($1, $2, $3, $4, 'NonAdj Emp 1 14518', 'active', NULL, $5),
         ($1, $6, $3, $4, 'NonAdj Emp 2 14518', 'active', NULL, $5)`,
      [orgId, emp1, entityId, deptId, caseOwner, emp2],
    );

    const term1 = randomUUID();
    const term2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 20000000, $5),
         ($1, $6, $3, $7, '2026-01-01'::date, 'indefinite', 'I', 20000000, $5)`,
      [orgId, term1, entityId, emp1, caseOwner, term2, emp2],
    );

    const janRunId = randomUUID();
    const febRunId = randomUUID();
    const marRunId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days)
       VALUES
         ($1, $2, $3, '2026-01', 'draft', 22),
         ($1, $4, $3, '2026-02', 'draft', 20),
         ($1, $5, $3, '2026-03', 'draft', 22)`,
      [orgId, janRunId, entityId, febRunId, marRunId],
    );

    // Jan net = 30M (15M + 15M, gross 36M); Feb net = 38M (19M + 19M, gross 44M); Mar net = 44M (22M + 22M, gross 52M).
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_line
         (org_id, id, legal_entity_id, run_id, employee_id, employment_id, kind, status,
          gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost)
       VALUES
         ($1, $2, $3, $4, $5, $6, 'pay', 'calculated', 18000000, 1890000, 3870000, 360000, 16110000, 1110000, 15000000, 22230000),
         ($1, $7, $3, $4, $8, $9, 'pay', 'calculated', 18000000, 1890000, 3870000, 360000, 16110000, 1110000, 15000000, 22230000),
         ($1, $10, $3, $11, $5, $6, 'pay', 'calculated', 22000000, 2100000, 4300000, 400000, 19900000, 900000, 19000000, 26700000),
         ($1, $12, $3, $11, $8, $9, 'pay', 'calculated', 22000000, 2100000, 4300000, 400000, 19900000, 900000, 19000000, 26700000),
         ($1, $13, $3, $14, $5, $6, 'pay', 'calculated', 26000000, 2100000, 4300000, 400000, 23900000, 1900000, 22000000, 30700000),
         ($1, $15, $3, $14, $8, $9, 'pay', 'calculated', 26000000, 2100000, 4300000, 400000, 23900000, 1900000, 22000000, 30700000)`,
      [
        orgId,
        randomUUID(),
        entityId,
        janRunId,
        emp1,
        term1,
        randomUUID(),
        emp2,
        term2,
        randomUUID(),
        febRunId,
        randomUUID(),
        randomUUID(),
        marRunId,
        randomUUID(),
      ],
    );
    await adminPool.query(
      `UPDATE ludy_hr.payroll_run
       SET status = 'approved', approved_by = $3, approved_at = pg_catalog.now(), approval = '{}'::jsonb
       WHERE org_id = $1 AND id IN ($2, $4)`,
      [orgId, janRunId, caseOwner, febRunId],
    );

    // Explicit baselineMonth=2026-01 bypasses 2026-02 and yields deltaNet = 44M - 30M = 14M (not 8M).
    const res = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_variance_review_pack', month: '2026-03', baselineMonth: '2026-01' },
      { actor: asUser(caseOwner), orgId, idempotencyKey: `inv-p6-c4-${randomUUID().slice(0, 10)}` },
    );
    const pack = expectPack6(res);
    assertPack6MoneyStrings(pack, 'Case 4 non-adjacent baseline');
    expect(pack.hasRun).toBe(true);
    expect(pack.hasBaseline).toBe(true);
    expect(pack.baselineMonth).toBe('2026-01');
    expect(pack.totals.net.deltaAmount).toBe('14000000');
    expect(pack.totals.net.baseline).toBe('30000000');
    expect(pack.totals.net.current).toBe('44000000');
    assertNoSecrets(
      res,
      ['15000000', '19000000', '22000000', '38000000', '26700000', '26000000', emp1, emp2, deptId, febRunId],
      'Case 4 non-adjacent baseline',
    );

    // Missing explicit baselineMonth returns 404 instead of silently substituting 2026-02.
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'payroll_variance_review_pack', month: '2026-03', baselineMonth: '2025-12' },
        { actor: asUser(caseOwner), orgId, idempotencyKey: `inv-p6-c4-m-${randomUUID().slice(0, 8)}` },
      ),
      404,
      'HR_RUN_NOT_FOUND',
    );

    // baselineMonth >= month fails fast with 400 INVALID_INPUT.
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'payroll_variance_review_pack', month: '2026-03', baselineMonth: '2026-03' },
        { actor: asUser(caseOwner), orgId, idempotencyKey: `inv-p6-c4-eq-${randomUUID().slice(0, 8)}` },
      ),
      400,
      'INVALID_INPUT',
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'payroll_variance_review_pack', month: '2026-03', baselineMonth: '2026-04' },
        { actor: asUser(caseOwner), orgId, idempotencyKey: `inv-p6-c4-gt-${randomUUID().slice(0, 8)}` },
      ),
      400,
      'INVALID_INPUT',
    );

    // baselineMonth on non-variance pack fails fast with 400 INVALID_INPUT.
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'payroll_close_readiness_pack', month: '2026-03', baselineMonth: '2026-01' },
        { actor: asUser(caseOwner), orgId, idempotencyKey: `inv-p6-c4-nw-${randomUUID().slice(0, 8)}` },
      ),
      400,
      'INVALID_INPUT',
    );
  }, 60_000);

  it('Case 5: denies member, viewer, cross-admin, NULL owner, company/member MCP, member_vy, cross-org entity, isolates same-org entities, and stages generic zero-count EN reminder only when requested', async () => {
    const { orgId, entityId: entityA1, caseOwner: owner } = await createCaseOrg(
      'Inv Pack6 RBAC Org 14518',
    );
    const { entityId: otherEntityId } = await createCaseOrg('Inv Pack6 Other Org 14518');
    const adminA = await mkUser('c5-admin-a');
    const adminB = await mkUser('c5-admin-b');
    const member = await mkUser('c5-member');
    const viewer = await mkUser('c5-viewer');
    const entityA2 = randomUUID();
    const companyGrantId = randomUUID();
    const memberGrantId = randomUUID();
    const prevMonth = '2026-10';
    const currMonth = '2026-11';

    await adminPool.query(
      `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, is_default, created_by)
       VALUES ($1, $2, 'Inv Pack6 Branch Two 14518', false, $3)`,
      [orgId, entityA2, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'admin'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
      [orgId, adminA, adminB, member, viewer],
    );
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`,
      [orgId],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant
         (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
       VALUES ($1, $2, $3, $4, 'Vy MCP', 'client.example.com', ARRAY['ludy.read'], $5, pg_catalog.now(), pg_catalog.now() + interval '30 days', $3, 'company')`,
      [orgId, companyGrantId, owner, `client-${companyGrantId}`, `oauth-${companyGrantId}`],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant
         (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Member MCP', 'client.example.com', ARRAY['ludy.read'], $5, pg_catalog.now(), pg_catalog.now() + interval '30 days', $3, 'member', $3)`,
      [orgId, memberGrantId, owner, `client-${memberGrantId}`, `oauth-${memberGrantId}`],
    );

    // Non-admin roles
    await expectRefused(
      rt.query(HR_VY_OPS_READINESS_QUERY, {}, { actor: asUser(member), orgId }),
      403,
    );
    await expectRefused(
      rt.query(HR_VY_OPS_READINESS_QUERY, {}, { actor: asUser(viewer), orgId }),
      403,
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'payroll_variance_review_pack', month: currMonth },
        { actor: asUser(member), orgId, idempotencyKey: `inv-p6-mem-${randomUUID().slice(0, 8)}` },
      ),
      403,
      'FORBIDDEN',
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'payroll_variance_review_pack', month: currMonth },
        { actor: asUser(viewer), orgId, idempotencyKey: `inv-p6-vw-${randomUUID().slice(0, 8)}` },
      ),
      403,
      'FORBIDDEN',
    );

    // Cross-admin (403) and NULL expectedOwnerUserId (409)
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'payroll_variance_review_pack', month: currMonth, expectedOwnerUserId: adminA },
        { actor: asUser(adminB), orgId, idempotencyKey: `inv-p6-xa-${randomUUID().slice(0, 8)}` },
      ),
      403,
      'FORBIDDEN',
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'payroll_variance_review_pack', month: currMonth, expectedOwnerUserId: null },
        {
          actor: asUser(adminA),
          orgId,
          idempotencyKey: `inv-p6-null-${randomUUID().slice(0, 8)}`,
        },
      ),
      409,
      'ROUTINE_OWNER_INELIGIBLE',
    );

    // Real MCP grants (company + member) sealed closed
    await expectRefused(
      rt.query(HR_VY_OPS_READINESS_QUERY, {}, { actor: companyMcp(owner, companyGrantId), orgId }),
      403,
      'FORBIDDEN',
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'payroll_variance_review_pack', month: currMonth },
        {
          actor: companyMcp(owner, companyGrantId),
          orgId,
          idempotencyKey: `inv-p6-cmcp-${randomUUID().slice(0, 8)}`,
        },
      ),
      403,
      'FORBIDDEN',
    );
    await expectRefused(
      rt.query(HR_VY_OPS_READINESS_QUERY, {}, { actor: memberMcp(owner, memberGrantId), orgId }),
      403,
      'FORBIDDEN',
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'payroll_variance_review_pack', month: currMonth },
        {
          actor: memberMcp(owner, memberGrantId),
          orgId,
          idempotencyKey: `inv-p6-mmcp-${randomUUID().slice(0, 8)}`,
        },
      ),
      403,
      'FORBIDDEN',
    );

    // Real member_vy agent context sealed closed
    const started = await workerRt.execute<{ agentId: string; runId: string }>(
      'kernel.member_vy.run.start_daily',
      { userId: owner, feature: 'vy.routine_run', subjectId: randomUUID() },
      { actor: { type: 'system', component: 'vy.routines.worker' }, orgId },
    );
    const vyRt = memberVyRuntime(workerRt, orgId, {
      agentId: started.agentId,
      runId: started.runId,
    });
    await expectRefused(vyRt.query(HR_VY_OPS_READINESS_QUERY, {}), 403);
    await expectRefused(
      vyRt.execute(HR_VY_OPS_DISPATCH_COMMAND, {
        kind: 'payroll_variance_review_pack',
        month: currMonth,
      }),
      403,
    );

    // Cross-org entity refused cleanly with 404
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'payroll_variance_review_pack', month: currMonth, legalEntityId: otherEntityId },
        { actor: asUser(owner), orgId, idempotencyKey: `inv-p6-xorg-${randomUUID().slice(0, 8)}` },
      ),
      404,
      'HR_LEGAL_ENTITY_NOT_FOUND',
    );

    // Same-org multi-entity isolation: entityA1 net delta +6M (26M->32M), entityA2 net delta +10M (40M->50M).
    const deptA1 = randomUUID();
    const deptA2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, 'Entity A1 Dept 14518', 'A1D', 'admin', $4),
         ($1, $5, $6, 'Entity A2 Dept 14518', 'A2D', 'admin', $4)`,
      [orgId, deptA1, entityA1, owner, deptA2, entityA2],
    );
    const e1a = randomUUID();
    const e1b = randomUUID();
    const e2a = randomUUID();
    const e2b = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, department_id, display_name, status, ended_on, created_by)
       VALUES
         ($1, $2, $3, $4, 'Entity A1 Emp One 14518', 'active', NULL, $5),
         ($1, $6, $3, $4, 'Entity A1 Emp Two 14518', 'active', NULL, $5),
         ($1, $7, $8, $9, 'Entity A2 Emp One 14518', 'active', NULL, $5),
         ($1, $10, $8, $9, 'Entity A2 Emp Two 14518', 'active', NULL, $5)`,
      [orgId, e1a, entityA1, deptA1, owner, e1b, e2a, entityA2, deptA2, e2b],
    );
    const t1a = randomUUID();
    const t1b = randomUUID();
    const t2a = randomUUID();
    const t2b = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 15000000, $5),
         ($1, $6, $3, $7, '2026-01-01'::date, 'indefinite', 'I', 17000000, $5),
         ($1, $8, $9, $10, '2026-01-01'::date, 'indefinite', 'I', 23000000, $5),
         ($1, $11, $9, $12, '2026-01-01'::date, 'indefinite', 'I', 23000000, $5)`,
      [orgId, t1a, entityA1, e1a, owner, t1b, e1b, t2a, entityA2, e2a, t2b, e2b],
    );
    const runA1Prev = randomUUID();
    const runA1Curr = randomUUID();
    const runA2Prev = randomUUID();
    const runA2Curr = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days)
       VALUES
         ($1, $2, $3, $4, 'draft', 22),
         ($1, $5, $3, $6, 'draft', 22),
         ($1, $7, $8, $4, 'draft', 22),
         ($1, $9, $8, $6, 'draft', 22)`,
      [orgId, runA1Prev, entityA1, prevMonth, runA1Curr, currMonth, runA2Prev, entityA2, runA2Curr],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_line
         (org_id, id, legal_entity_id, run_id, employee_id, employment_id, kind, status,
          gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost)
       VALUES
         ($1, $2, $3, $4, $5, $6, 'pay', 'calculated', 15000000, 1575000, 3225000, 300000, 13425000, 1425000, 12000000, 18525000),
         ($1, $7, $3, $4, $8, $9, 'pay', 'calculated', 17000000, 1785000, 3655000, 340000, 15215000, 1215000, 14000000, 20995000),
         ($1, $10, $3, $11, $5, $6, 'pay', 'calculated', 18000000, 1890000, 3870000, 360000, 16110000, 1110000, 15000000, 22230000),
         ($1, $12, $3, $11, $8, $9, 'pay', 'calculated', 20000000, 2100000, 4300000, 400000, 17900000, 900000, 17000000, 24700000),
         ($1, $13, $14, $15, $16, $17, 'pay', 'calculated', 23000000, 2100000, 4300000, 400000, 20900000, 900000, 20000000, 27700000),
         ($1, $18, $14, $15, $19, $20, 'pay', 'calculated', 23000000, 2100000, 4300000, 400000, 20900000, 900000, 20000000, 27700000),
         ($1, $21, $14, $22, $16, $17, 'pay', 'calculated', 28000000, 2100000, 4300000, 400000, 25900000, 900000, 25000000, 32700000),
         ($1, $23, $14, $22, $19, $20, 'pay', 'calculated', 28000000, 2100000, 4300000, 400000, 25900000, 900000, 25000000, 32700000)`,
      [
        orgId,
        randomUUID(),
        entityA1,
        runA1Prev,
        e1a,
        t1a,
        randomUUID(),
        e1b,
        t1b,
        randomUUID(),
        runA1Curr,
        randomUUID(),
        randomUUID(),
        entityA2,
        runA2Prev,
        e2a,
        t2a,
        randomUUID(),
        e2b,
        t2b,
        randomUUID(),
        runA2Curr,
        randomUUID(),
      ],
    );
    await adminPool.query(
      `UPDATE ludy_hr.payroll_run
       SET status = 'approved', approved_by = $3, approved_at = pg_catalog.now(), approval = '{}'::jsonb
       WHERE org_id = $1 AND id IN ($2, $4)`,
      [orgId, runA1Prev, owner, runA2Prev],
    );

    const taskCountBefore = (
      await adminPool.query<{ cnt: number }>(
        `SELECT pg_catalog.count(*)::int AS cnt FROM ludy_kernel.task WHERE org_id = $1`,
        [orgId],
      )
    ).rows[0]!.cnt;

    const resA1 = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_variance_review_pack', month: currMonth, legalEntityId: entityA1 },
      { actor: asUser(adminA), orgId, idempotencyKey: `inv-p6-e1-${randomUUID().slice(0, 8)}` },
    );
    const packA1 = expectPack6(resA1);
    assertPack6MoneyStrings(packA1, 'Case 5 entityA1');
    expect(resA1.legalEntityId).toBe(entityA1);
    expect(resA1.stagedTaskIds).toEqual([]);
    expect(packA1.totals.net.baseline).toBe('26000000');
    expect(packA1.totals.net.current).toBe('32000000');
    expect(packA1.totals.net.deltaAmount).toBe('6000000');
    assertNoSecrets(
      resA1,
      [
        'Entity A1 Dept 14518',
        'Entity A2 Dept 14518',
        'Entity A1 Emp One 14518',
        'Entity A1 Emp Two 14518',
        'Entity A2 Emp One 14518',
        'Entity A2 Emp Two 14518',
        'Inv Pack6 Branch Two 14518',
        'Inv Pack6 RBAC Org 14518',
        deptA1,
        deptA2,
        e1a,
        e1b,
        e2a,
        e2b,
        runA1Prev,
        runA1Curr,
        runA2Prev,
        runA2Curr,
        '12000000',
        '14000000',
        '15000000',
        '17000000',
        '18000000',
        '20000000',
        '23000000',
        '25000000',
        '28000000',
        '40000000',
        '50000000',
        '46000000',
        '56000000',
        '10000000',
      ],
      'Case 5 entityA1 isolation',
    );

    const resA2NoTask = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_variance_review_pack', month: currMonth, legalEntityId: entityA2 },
      { actor: asUser(adminA), orgId, idempotencyKey: `inv-p6-e2-${randomUUID().slice(0, 8)}` },
    );
    const packA2NoTask = expectPack6(resA2NoTask);
    assertPack6MoneyStrings(packA2NoTask, 'Case 5 entityA2 no-task');
    expect(resA2NoTask.legalEntityId).toBe(entityA2);
    expect(resA2NoTask.stagedTaskIds).toEqual([]);
    expect(packA2NoTask.totals.net.baseline).toBe('40000000');
    expect(packA2NoTask.totals.net.current).toBe('50000000');
    expect(packA2NoTask.totals.net.deltaAmount).toBe('10000000');
    assertNoSecrets(
      resA2NoTask,
      [
        'Entity A1 Dept 14518',
        'Entity A2 Dept 14518',
        'Entity A1 Emp One 14518',
        'Entity A1 Emp Two 14518',
        'Entity A2 Emp One 14518',
        'Entity A2 Emp Two 14518',
        'Inv Pack6 Branch Two 14518',
        'Inv Pack6 RBAC Org 14518',
        deptA1,
        deptA2,
        e1a,
        e1b,
        e2a,
        e2b,
        runA1Prev,
        runA1Curr,
        runA2Prev,
        runA2Curr,
        '23000000',
        '25000000',
        '28000000',
        '26000000',
        '32000000',
        '38000000',
        '6000000',
        '12000000',
        '14000000',
        '15000000',
        '17000000',
      ],
      'Case 5 entityA2 isolation',
    );

    const taskCountAfterNoStage = (
      await adminPool.query<{ cnt: number }>(
        `SELECT pg_catalog.count(*)::int AS cnt FROM ludy_kernel.task WHERE org_id = $1`,
        [orgId],
      )
    ).rows[0]!.cnt;
    expect(taskCountAfterNoStage).toBe(taskCountBefore);

    // stageTasks: true with language: 'en' creates strictly one generic zero-count EN reminder.
    const resA2En = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'payroll_variance_review_pack',
        month: currMonth,
        legalEntityId: entityA2,
        stageTasks: true,
        language: 'en',
      },
      { actor: asUser(adminA), orgId, idempotencyKey: `inv-p6-e2-en-${randomUUID().slice(0, 8)}` },
    );
    expect(resA2En.stagedTaskIds).toHaveLength(1);
    await assertGenericZeroCountTask(
      orgId,
      resA2En.stagedTaskIds[0]!,
      'en',
      [
        'Entity A2 Dept 14518',
        'Entity A2 Emp One 14518',
        'Entity A1 Emp One 14518',
        'Inv Pack6 RBAC Org 14518',
        '40000000',
        '50000000',
        '10000000',
        e2a,
        deptA2,
        runA2Curr,
      ],
      'Case 5 staged EN task',
    );
  }, 60_000);
});
