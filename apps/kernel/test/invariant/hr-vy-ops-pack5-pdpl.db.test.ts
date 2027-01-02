// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 security, RBAC, and PDPL invariant suite for Vy-to-HR Pack #5
// (`bhxh_gl_reconcile_pack`, #14019 / #14501):
// - Zero unsealing / zero PII: verifies `insurance_number_sealed`, `national_id_sealed`,
//   `tax_code_sealed`, `bank_account_sealed`, employee names, addresses, C12 filenames/SHA-256,
//   org/entity names, and employee/employment/run/C12 UUIDs never leak anywhere in the response
//   (including `summaryVi`, `summaryEn`, `draftTasks`, and `pack`).
// - PDPL erasure handling: erased employees (`status = 'ended'`, `erased_at IS NOT NULL`) are
//   counted in `tk1ts.erasedCount` and excluded from `activeEmployeeCount`, `withInsuranceCount`,
//   and `missingInsuranceCount`. For an erased employee who still has a historical insured
//   `payroll_line` in the run month, `computeBhxhFundReconcile` blanks `contracts` while keeping
//   `ended_on`, so D02-LT counts the leaver anonymously in `d02Decrease` with zero PII/UUID leaked.
// - GL unavailable vs GL available (`tt99` code `3386` and `tt133` code `3385`): verifies
//   GL/fund/PIT statuses do not inflate `draftTasks` when `glAvailable` is false or when
//   `frozenRunCount` is 0; deduplicates 338x accounts/funds and 3335 PIT tie-out when GL is
//   available; handles C12 status precedence (`confirmed` > `previewed`, ignoring `archived`) and
//   the amount-diff sentinel when row discrepancy counts are all zero.
// - Exact decimal-string money representation (never JS numbers) on every money field across
//   `totals`, `accounts`, `pitTieOut`, `funds`, and `c12`.
// - AI-off determinism, zero DB side effects, idempotency replay, generic zero-count admin-only
//   task staging (VI/EN), and zero tasks created when `stageTasks` is false.
// - RBAC and tenancy denials matching `hr_operations_pulse` semantics: member, viewer,
//   cross-admin `expectedOwnerUserId` (403), NULL `expectedOwnerUserId` (409), invalid
//   `baselineMonth` (400), real company/member MCP grants (403), real `member_vy` agent context
//   (403), cross-org `legalEntityId` (404), and same-org multi-entity isolation.
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under
// test and ./fixtures/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import {
  buildKernelCommands,
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import {
  HR_VY_OPS_DISPATCH_COMMAND,
  HR_VY_OPS_READINESS_QUERY,
  type HrVyOpsDispatchResult,
  type HrVyOpsReadinessResult,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  DomainError,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  defineCommand,
  defineQuery,
  memberVyRuntime,
  parseVaultKey,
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

type Pack5 = Extract<HrVyOpsDispatchResult['pack'], { kind: 'bhxh_gl_reconcile_pack' }>;

type LedgerRowStub = {
  accountCode: string;
  openingDebit?: string;
  openingCredit?: string;
  debit: string;
  credit: string;
  closingDebit?: string;
  closingCredit?: string;
};

const DECIMAL_STRING_RE = /^-?\d+(\.\d+)?$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC_SECRET_RE = /^\d+(\.\d+)?$/;

const BALANCED_TT99_BREAKDOWN = {
  insurance: {
    suspended: null,
    funds: [
      { fund: 'retirement_death', wage: '20000000', employee: '1600000', employer: '2800000' },
      { fund: 'sickness_maternity', wage: '20000000', employee: '0', employer: '600000' },
      { fund: 'work_accident', wage: '20000000', employee: '0', employer: '100000' },
      { fund: 'health', wage: '20000000', employee: '300000', employer: '600000' },
      { fund: 'unemployment', wage: '20000000', employee: '200000', employer: '200000' },
    ],
  },
  deductions: {
    advance: '500000',
    damage: '0',
    other: '0',
  },
  tax: {
    mode: 'progressive',
  },
} as const;

suite('invariant: Vy-to-HR Pack #5 BHXH/GL reconcile PDPL suppression and RBAC (#14501)', () => {
  const dbName = `ludy_inv_hr_vy_p5_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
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

  function expectPack5(res: HrVyOpsDispatchResult): Pack5 {
    expect(res.kind).toBe('bhxh_gl_reconcile_pack');
    expect(res.pack.kind).toBe('bhxh_gl_reconcile_pack');
    if (res.pack.kind !== 'bhxh_gl_reconcile_pack') {
      throw new Error(`Expected bhxh_gl_reconcile_pack, got ${res.pack.kind}`);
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
      const haystack = NUMERIC_SECRET_RE.test(secret) ? serializedForNumeric : serializedFull;
      expect(haystack, `${label} leaked forbidden value: ${secret}`).not.toContain(secret);
    }
  }

  function assertMoneyString(value: unknown, label: string): void {
    expect(typeof value, `${label} must be a decimal string`).toBe('string');
    expect(value as string, `${label} must match decimal string format`).toMatch(DECIMAL_STRING_RE);
  }

  function assertPack5MoneyStrings(pack: Pack5, label: string): void {
    for (const [k, v] of Object.entries(pack.totals)) {
      assertMoneyString(v, `${label}.totals.${k}`);
    }
    for (const a of pack.accounts) {
      assertMoneyString(a.expectedAccrued, `${label}.accounts[${a.accountCode}].expectedAccrued`);
      assertMoneyString(a.glPeriodCredit, `${label}.accounts[${a.accountCode}].glPeriodCredit`);
      assertMoneyString(a.glPeriodDebit, `${label}.accounts[${a.accountCode}].glPeriodDebit`);
      assertMoneyString(a.accrualDelta, `${label}.accounts[${a.accountCode}].accrualDelta`);
      assertMoneyString(a.unpaidRemaining, `${label}.accounts[${a.accountCode}].unpaidRemaining`);
    }
    assertMoneyString(pack.pitTieOut.monthExpectedPit, `${label}.pitTieOut.monthExpectedPit`);
    assertMoneyString(pack.pitTieOut.monthGl3335Credit, `${label}.pitTieOut.monthGl3335Credit`);
    assertMoneyString(pack.pitTieOut.monthDelta, `${label}.pitTieOut.monthDelta`);
    assertMoneyString(pack.pitTieOut.quarterExpectedPit, `${label}.pitTieOut.quarterExpectedPit`);
    assertMoneyString(pack.pitTieOut.quarterGl3335Credit, `${label}.pitTieOut.quarterGl3335Credit`);
    assertMoneyString(pack.pitTieOut.quarterDelta, `${label}.pitTieOut.quarterDelta`);
    for (const f of pack.funds) {
      assertMoneyString(f.payrollTotal, `${label}.funds[${f.fund}].payrollTotal`);
      assertMoneyString(f.glCredit, `${label}.funds[${f.fund}].glCredit`);
      assertMoneyString(f.glDebit, `${label}.funds[${f.fund}].glDebit`);
      assertMoneyString(f.delta, `${label}.funds[${f.fund}].delta`);
      assertMoneyString(f.unpaidRemaining, `${label}.funds[${f.fund}].unpaidRemaining`);
    }
    assertMoneyString(pack.c12.c12Total, `${label}.c12.c12Total`);
    assertMoneyString(pack.c12.payrollBhxhTotal, `${label}.c12.payrollBhxhTotal`);
    assertMoneyString(pack.c12.diffTotal, `${label}.c12.diffTotal`);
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
      'bhxh',
      'bhyt',
      'bhtn',
      'kpcd',
      'kpcđ',
      'd02',
      'tk1',
      'tncn',
      'pit',
      'insurance',
      'bảo hiểm',
      'missing',
      'thiếu',
      'mismatch',
      'lệch',
      'erased',
      'đã xóa',
      'unposted',
      'chưa hạch toán',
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
      issuer: 'inv-hr-vy-pack5-14501',
      subject: `${tag}-${randomUUID()}`,
      email: `${tag}-${randomUUID().slice(0, 8)}@inv-pack5.test`,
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

  function makeGlRuntime(opts: {
    regime: 'tt133' | 'tt99';
    targetEntityId: string;
    ledgerByPeriod: Record<string, LedgerRowStub[]>;
    registerRegimeCommand?: boolean;
  }): Runtime {
    const shippedWithFinance = ['kernel', 'hr', 'finance'] as const;
    const ledgerStub = defineQuery({
      name: 'finance.ledger.period',
      input: z.strictObject({
        period: z.string().min(4).max(16),
        legalEntityId: z.string().uuid(),
      }),
      access: ['owner', 'admin'],
      handler: async (_ctx, inp) => ({
        trialBalance: {
          rows: (opts.ledgerByPeriod[inp.period] ?? []).map((r) => ({
            accountCode: r.accountCode,
            accountName: `Account ${r.accountCode}`,
            parentCode: null,
            level: 2,
            openingDebit: r.openingDebit ?? '0',
            openingCredit: r.openingCredit ?? '0',
            debit: r.debit,
            credit: r.credit,
            closingDebit: r.closingDebit ?? '0',
            closingCredit: r.closingCredit ?? '0',
          })),
        },
      }),
    });
    const booksRegimeStub = defineQuery({
      name: 'finance.books.regime_state',
      input: z.object({}),
      access: ['owner', 'admin'],
      handler: async () => ({
        entities: [
          {
            legalEntityId: opts.targetEntityId,
            regime: opts.regime,
            since: null,
            scheduled: null,
          },
        ],
      }),
    });
    const extraCommands = opts.registerRegimeCommand === false
      ? []
      : [
          defineCommand({
            name: 'finance.payroll_posting.regime',
            input: z.strictObject({
              legalEntityId: z.string().uuid(),
              date: z.string().min(10).max(10),
            }),
            risk: 'R1',
            sideEffect: 'internal',
            access: ['owner', 'admin'],
            writes: [],
            handler: async () => ({ regime: opts.regime, chartVersion: '2026.1' }),
          }),
        ];
    return new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      subjectVault: new SubjectVault(
        new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]).deriveKeys(
          SUBJECT_WRAP_INFO,
        ),
      ),
      readAuditKey: randomBytes(32),
    }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shippedWithFinance }),
        ...hrCommands,
        ...extraCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: 'in.test',
          apps: {
            shipped: shippedWithFinance,
            deployment: shippedWithFinance,
            entitlements: async () => ['full'],
          },
        }),
        ...hrQueries,
        ledgerStub,
        booksRegimeStub,
      ],
    });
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

  it('Case 1: enforces zero unsealing, PDPL erasure exclusion, C12 precedence, GL-unavailable task discipline, decimal strings, AI-off determinism, idempotency, zero DB side effects, and generic VI task staging', async () => {
    const orgName = 'Inv Pack5 GL Unavailable Org 14501';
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
    expect(readiness.supportedPacks).toContain('bhxh_gl_reconcile_pack');

    const month = '2026-10';
    const empWithIns = randomUUID();
    const empMissingIns = randomUUID();
    const empErasedPlain = randomUUID();
    const empErasedInRun = randomUUID();
    const employmentId = randomUUID();
    const erasedEmploymentId = randomUUID();
    const runId = randomUUID();
    const c12ConfirmedId = randomUUID();
    const c12PreviewedId = randomUUID();
    const c12ArchivedId = randomUUID();

    const sealedInsValue = ['ludy', 's1', empWithIns, 'c2VjcmV0X2luc3VyYW5jZV9ub18xNDUwMQ'].join(':');
    const sealedNatId = ['ludy', 's1', empWithIns, 'c2VjcmV0X25hdGlvbmFsX2lkXzE0NTAx'].join(':');
    const sealedTaxCode = ['ludy', 's1', empWithIns, 'c2VjcmV0X3RheF9jb2RlXzE0NTAx'].join(':');
    const sealedBank = ['ludy', 's1', empWithIns, 'c2VjcmV0X2JhbmtfYWNjdF8xNDUwMQ'].join(':');
    const nameWithIns = 'Nguyen Van Bao Hiem 14501';
    const nameMissing = 'Le Thi Thieu Ma 14501';
    const nameErasedPlain = 'Erased Staff Plain 14501';
    const nameErasedInRun = 'Erased Staff In Run 14501';
    const privateAddress = '123 Duong Bao Mat Quan 1 14501';
    const c12Filename = 'secret-c12-notice-2026-10-14501.csv';
    const c12ShaConfirmed = 'a'.repeat(64);
    const c12ShaPreviewed = 'b'.repeat(64);
    const c12ShaArchived = 'c'.repeat(64);

    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, display_name, address, status, ended_on, erased_at,
          insurance_number_sealed, national_id_sealed, tax_code_sealed, bank_account_sealed, created_by)
       VALUES
         ($1, $2, $3, $4, $5, 'active', NULL, NULL, $6, $7, $8, $9, $10),
         ($1, $11, $3, $12, NULL, 'active', NULL, NULL, NULL, NULL, NULL, NULL, $10),
         ($1, $13, $3, $14, NULL, 'ended', '2015-01-01'::date, pg_catalog.now(), NULL, NULL, NULL, NULL, $10),
         ($1, $15, $3, $16, NULL, 'ended', '2015-10-20'::date, pg_catalog.now(), NULL, NULL, NULL, NULL, $10)`,
      [
        orgId,
        empWithIns,
        entityId,
        nameWithIns,
        privateAddress,
        sealedInsValue,
        sealedNatId,
        sealedTaxCode,
        sealedBank,
        caseOwner,
        empMissingIns,
        nameMissing,
        empErasedPlain,
        nameErasedPlain,
        empErasedInRun,
        nameErasedInRun,
      ],
    );

    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-10-01'::date, 'indefinite', 'I', 20000000, 'admin', $5),
         ($1, $6, $3, $7, '2026-01-01'::date, 'fixed_term', 'I', 18000000, 'admin', $5)`,
      [orgId, employmentId, entityId, empWithIns, caseOwner, erasedEmploymentId, empErasedInRun],
    );

    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days, created_by)
       VALUES ($1, $2, $3, $4, 'draft', 22, $5)`,
      [orgId, runId, entityId, month, caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_line
         (org_id, id, legal_entity_id, run_id, employee_id, employment_id, kind, status,
          gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost, breakdown, created_by)
       VALUES
         ($1, $2, $3, $4, $5, $6, 'pay', 'calculated',
          20000000, 2100000, 4300000, 400000, 17900000, 350000, 17050000, 24700000, $7::jsonb, $8)`,
      [
        orgId,
        randomUUID(),
        entityId,
        runId,
        empWithIns,
        employmentId,
        JSON.stringify(BALANCED_TT99_BREAKDOWN),
        caseOwner,
      ],
    );
    await adminPool.query(
      `UPDATE ludy_hr.payroll_run
       SET status = 'approved', approved_by = $3, approved_at = pg_catalog.now(), approval = '{}'::jsonb
       WHERE org_id = $1 AND id = $2`,
      [orgId, runId, caseOwner],
    );

    // Seed confirmed (oldest), previewed (newer), and archived (newest) C12 rows with distinct
    // created_at timestamps so status precedence (`confirmed` > `previewed`) is verified independent
    // of insertion order and recency.
    await adminPool.query(
      `INSERT INTO ludy_hr.bhxh_c12_reconcile
         (org_id, id, legal_entity_id, period_month, payroll_run_id, source_filename, file_sha256,
          total_c12_rows, matched_count, base_mismatch_count, missing_on_ludy_count, missing_on_c12_count,
          c12_total_wage, c12_total_employee_contrib, c12_total_employer_contrib, status, confirmed_at, created_at)
       VALUES
         ($1, $2, $3, $4, $5, $6, $7,
          2, 0, 1, 0, 1,
          20000000, 2200000, 4400000, 'confirmed', '2026-10-25T08:00:00Z'::timestamptz, '2026-10-25T08:00:00Z'::timestamptz),
         ($1, $8, $3, $4, $5, 'previewed-14501.csv', $9,
          9, 0, 5, 4, 3,
          99000000, 9900000, 9900000, 'previewed', NULL, '2026-10-26T08:00:00Z'::timestamptz),
         ($1, $10, $3, $4, $5, 'archived-14501.csv', $11,
          8, 0, 8, 8, 8,
          88000000, 8800000, 8800000, 'archived', NULL, '2026-10-27T08:00:00Z'::timestamptz)`,
      [
        orgId,
        c12ConfirmedId,
        entityId,
        month,
        runId,
        c12Filename,
        c12ShaConfirmed,
        c12PreviewedId,
        c12ShaPreviewed,
        c12ArchivedId,
        c12ShaArchived,
      ],
    );

    const runBefore = (
      await adminPool.query(
        `SELECT status, approved_by, updated_at FROM ludy_hr.payroll_run WHERE org_id = $1 AND id = $2`,
        [orgId, runId],
      )
    ).rows;
    const empBefore = (
      await adminPool.query(
        `SELECT id, status, erased_at, insurance_number_sealed, updated_at
         FROM ludy_hr.payroll_employee WHERE org_id = $1 ORDER BY id`,
        [orgId],
      )
    ).rows;
    const c12Before = (
      await adminPool.query(
        `SELECT id, status, missing_on_c12_count, base_mismatch_count, updated_at
         FROM ludy_hr.bhxh_c12_reconcile WHERE org_id = $1 ORDER BY id`,
        [orgId],
      )
    ).rows;

    const replayKey = `inv-p5-c1-${randomUUID().slice(0, 10)}`;
    const result = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'bhxh_gl_reconcile_pack',
        month,
        stageTasks: true,
        language: 'vi',
        taintedAiInput: true,
      },
      { actor: asUser(admin), orgId, idempotencyKey: replayKey },
    );
    const replayed = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'bhxh_gl_reconcile_pack',
        month,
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

    expect(result.ai).toBe('off');
    expect(result.fallback).toBe(false);
    expect(result.rationale).toBeNull();
    expect(result.tainted).toBe(true);
    expect(result.requiresHumanApproval).toBe(true);
    expect(result.autoApproved).toBe(0);
    expect(result.autoTerminated).toBe(0);
    expect(result.outboundSendsCreated).toBe(0);

    const pack = expectPack5(result);
    assertPack5MoneyStrings(pack, 'Case 1');
    expect(pack.month).toBe(month);
    expect(pack.quarter).toBe('2026-Q4');
    expect(pack.glAvailable).toBe(false);
    expect(pack.frozenRunCount).toBe(1);
    expect(pack.tk1ts).toEqual({
      activeEmployeeCount: 2,
      withInsuranceCount: 1,
      missingInsuranceCount: 1,
      erasedCount: 2,
    });
    expect(pack.c12).toEqual({
      imported: true,
      status: 'confirmed',
      c12Total: '6600000',
      payrollBhxhTotal: '6400000',
      diffTotal: '200000',
      missingCount: 1,
      extraCount: 0,
      diffCount: 1,
    });
    expect(pack.movements.d02Increase).toBe(1);
    expect(pack.movements.d02Total).toBe(1);
    expect(pack.pitTieOut.status).toBe('unposted');
    expect(pack.funds.some((f) => f.fund === 'social' && f.status === 'unposted')).toBe(true);
    expect(pack.accounts.some((a) => a.accountCode === '334' && a.status === 'unposted')).toBe(true);

    // GL unavailable must NOT inflate draftTasks with unposted GL/fund/PIT statuses or name
    // unposted GL accounts in the bilingual summaries.
    expect(result.summaryVi).not.toMatch(/\b(334|338\d|338x|3335)\b/);
    expect(result.summaryEn).not.toMatch(/\b(334|338\d|338x|3335)\b/);
    expect(result.draftTasks).toMatchObject([
      { key: 'bhxh.reconcile', priority: 'high', count: 2 },
      { key: 'bhxh.tk1ts', priority: 'medium', count: 1 },
    ]);

    const secrets = [
      'ludy:s1:',
      sealedInsValue,
      sealedNatId,
      sealedTaxCode,
      sealedBank,
      nameWithIns,
      nameMissing,
      nameErasedPlain,
      nameErasedInRun,
      privateAddress,
      c12Filename,
      c12ShaConfirmed,
      c12ShaPreviewed,
      c12ShaArchived,
      'previewed-14501.csv',
      'archived-14501.csv',
      '9900000',
      '8800000',
      '19800000',
      '17600000',
      empWithIns,
      empMissingIns,
      empErasedPlain,
      empErasedInRun,
      employmentId,
      erasedEmploymentId,
      runId,
      c12ConfirmedId,
      c12PreviewedId,
      c12ArchivedId,
      orgName,
    ];
    assertNoSecrets(result, secrets, 'Case 1 Pack #5 result');
    await assertGenericZeroCountTask(
      orgId,
      result.stagedTaskIds[0]!,
      'vi',
      secrets,
      'Case 1 staged VI task',
    );

    // Zero DB side effects on payroll_run, payroll_employee, or bhxh_c12_reconcile.
    expect(
      (
        await adminPool.query(
          `SELECT status, approved_by, updated_at FROM ludy_hr.payroll_run WHERE org_id = $1 AND id = $2`,
          [orgId, runId],
        )
      ).rows,
    ).toEqual(runBefore);
    expect(
      (
        await adminPool.query(
          `SELECT id, status, erased_at, insurance_number_sealed, updated_at
           FROM ludy_hr.payroll_employee WHERE org_id = $1 ORDER BY id`,
          [orgId],
        )
      ).rows,
    ).toEqual(empBefore);
    expect(
      (
        await adminPool.query(
          `SELECT id, status, missing_on_c12_count, base_mismatch_count, updated_at
           FROM ludy_hr.bhxh_c12_reconcile WHERE org_id = $1 ORDER BY id`,
          [orgId],
        )
      ).rows,
    ).toEqual(c12Before);
  }, 60_000);

  it('Case 2: reconciles TT99 (3386) with fund-by-fund GL statuses, deduplicates 338x issues, applies C12 amount-diff sentinel, and skips draft-only months', async () => {
    const { orgId, entityId, caseOwner } = await createCaseOrg('Inv Pack5 TT99 GL Org 14501');
    const month = '2026-10';
    const draftMonth = '2026-11';
    const empId = randomUUID();
    const employmentId = randomUUID();
    const runId = randomUUID();
    const draftRunId = randomUUID();
    const sealedIns = ['ludy', 's1', empId, 'c2VjcmV0X3R0OTlfaW5zXzE0NTAx'].join(':');

    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, display_name, status, insurance_number_sealed, created_by)
       VALUES ($1, $2, $3, 'TT99 Employee Secret 14501', 'active', $4, $5)`,
      [orgId, empId, entityId, sealedIns, caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
       VALUES ($1, $2, $3, $4, '2026-10-01'::date, 'indefinite', 'I', 20000000, 'admin', $5)`,
      [orgId, employmentId, entityId, empId, caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days, created_by)
       VALUES
         ($1, $2, $3, $4, 'draft', 22, $5),
         ($1, $6, $3, $7, 'draft', 22, $5)`,
      [orgId, runId, entityId, month, caseOwner, draftRunId, draftMonth],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_line
         (org_id, id, legal_entity_id, run_id, employee_id, employment_id, kind, status,
          gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost, breakdown, created_by)
       VALUES
         ($1, $2, $3, $4, $5, $6, 'pay', 'calculated',
          20000000, 2100000, 4300000, 400000, 17900000, 350000, 17050000, 24700000, $7::jsonb, $8)`,
      [
        orgId,
        randomUUID(),
        entityId,
        runId,
        empId,
        employmentId,
        JSON.stringify(BALANCED_TT99_BREAKDOWN),
        caseOwner,
      ],
    );
    await adminPool.query(
      `UPDATE ludy_hr.payroll_run
       SET status = 'approved', approved_by = $3, approved_at = pg_catalog.now(), approval = '{}'::jsonb
       WHERE org_id = $1 AND id = $2`,
      [orgId, runId, caseOwner],
    );
    // Previewed C12 with zero row discrepancy counts, but non-zero amount diff (6600000 vs 6400000 = 200000).
    await adminPool.query(
      `INSERT INTO ludy_hr.bhxh_c12_reconcile
         (org_id, id, legal_entity_id, period_month, payroll_run_id, source_filename, file_sha256,
          total_c12_rows, matched_count, base_mismatch_count, missing_on_ludy_count, missing_on_c12_count,
          c12_total_wage, c12_total_employee_contrib, c12_total_employer_contrib, status)
       VALUES
         ($1, $2, $3, $4, $5, 'tt99-c12-sentinel.csv', $6,
          1, 1, 0, 0, 0,
          20000000, 2200000, 4400000, 'previewed')`,
      [orgId, randomUUID(), entityId, month, runId, 'd'.repeat(64)],
    );

    const glRt = makeGlRuntime({
      regime: 'tt99',
      targetEntityId: entityId,
      ledgerByPeriod: {
        '2026-10': [
          { accountCode: '6421', debit: '24700000', credit: '0' },
          { accountCode: '334', debit: '17050000', credit: '17050000' },
          { accountCode: '3383', debit: '5100000', credit: '5100000' },
          { accountCode: '3384', debit: '400000', credit: '900000' },
          { accountCode: '3386', debit: '0', credit: '300000' },
          { accountCode: '3382', debit: '0', credit: '0' },
          { accountCode: '3335', debit: '0', credit: '350000' },
          { accountCode: '141', debit: '0', credit: '500000' },
        ],
        // Non-zero GL activity in draft-only month 2026-11 creates real account mismatches so the
        // `hasFrozenRun` gate in `draftTasksForPack` is genuinely exercised.
        '2026-11': [
          { accountCode: '334', debit: '0', credit: '500000' },
          { accountCode: '3383', debit: '0', credit: '300000' },
        ],
        '2026-Q4': [{ accountCode: '3335', debit: '0', credit: '350000' }],
      },
    });

    const res = await glRt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'bhxh_gl_reconcile_pack', month, stageTasks: false },
      {
        actor: asUser(caseOwner),
        orgId,
        idempotencyKey: `inv-p5-c2-${randomUUID().slice(0, 8)}`,
      },
    );
    const pack = expectPack5(res);
    assertPack5MoneyStrings(pack, 'Case 2 TT99');
    expect(pack.regime).toBe('tt99');
    expect(pack.mapStatus).toBe('confirmed');
    expect(pack.glAvailable).toBe(true);
    expect(pack.frozenRunCount).toBe(1);
    expect(pack.totals.expectedAccrued).toBe('24700000');
    expect(pack.totals.expectedExpenseDebit).toBe('24700000');
    expect(pack.totals.glExpenseDebit).toBe('24700000');
    expect(pack.totals.expenseDelta).toBe('0');
    expect(pack.pitTieOut).toMatchObject({
      quarter: '2026-Q4',
      monthExpectedPit: '350000',
      monthGl3335Credit: '350000',
      monthDelta: '0',
      quarterExpectedPit: '350000',
      quarterGl3335Credit: '350000',
      quarterDelta: '0',
      status: 'matched',
    });
    expect(pack.funds.find((f) => f.fund === 'social')).toMatchObject({
      accountCode: '3383',
      status: 'matched',
      unpaidRemaining: '0',
    });
    expect(pack.funds.find((f) => f.fund === 'health')).toMatchObject({
      accountCode: '3384',
      status: 'partial_payment',
      unpaidRemaining: '500000',
    });
    expect(pack.funds.find((f) => f.fund === 'unemployment')).toMatchObject({
      accountCode: '3386',
      status: 'mismatch',
    });
    expect(pack.funds.find((f) => f.fund === 'union')).toMatchObject({
      accountCode: '3382',
      status: 'unposted',
    });
    expect(pack.c12).toMatchObject({
      imported: true,
      status: 'previewed',
      missingCount: 0,
      extraCount: 0,
      diffCount: 0,
      diffTotal: '200000',
    });
    // Deduplicated across accounts & funds: 3386 (mismatch) + 3382 (unposted) + C12 amount sentinel (1) = 3.
    expect(res.draftTasks).toMatchObject([
      { key: 'bhxh.reconcile', priority: 'high', count: 3 },
    ]);
    expect(res.stagedTaskIds).toEqual([]);
    assertNoSecrets(
      res,
      [
        'ludy:s1:',
        sealedIns,
        'TT99 Employee Secret 14501',
        'tt99-c12-sentinel.csv',
        empId,
        employmentId,
        runId,
      ],
      'Case 2 TT99',
    );

    // Draft-only month has real GL credit mismatches, yet must report frozenRunCount: 0 and zero
    // reconcile draftTasks/stagedTaskIds because `hasFrozenRun` is false.
    const draftRes = await glRt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'bhxh_gl_reconcile_pack', month: draftMonth, stageTasks: true },
      {
        actor: asUser(caseOwner),
        orgId,
        idempotencyKey: `inv-p5-c2-draft-${randomUUID().slice(0, 8)}`,
      },
    );
    const draftPack = expectPack5(draftRes);
    assertPack5MoneyStrings(draftPack, 'Case 2 draft-only');
    expect(draftPack.glAvailable).toBe(true);
    expect(draftPack.frozenRunCount).toBe(0);
    expect(draftPack.accounts.find((a) => a.accountCode === '334')?.status).toBe('mismatch');
    expect(draftPack.accounts.find((a) => a.accountCode === '3383')?.status).toBe('mismatch');
    expect(draftRes.draftTasks).toEqual([]);
    expect(draftRes.stagedTaskIds).toEqual([]);
  }, 60_000);

  it('Case 3: falls back cleanly to TT133 (3385), counts quarter PIT mismatch once via pitExtra, and keeps erased leaver anonymous in D02-LT', async () => {
    const { orgId, entityId, caseOwner } = await createCaseOrg('Inv Pack5 TT133 PIT Org 14501');
    const month = '2026-09';
    const activeEmp = randomUUID();
    const erasedEmp = randomUUID();
    const activeEmployment = randomUUID();
    const erasedEmployment = randomUUID();
    const runId = randomUUID();

    // Post-retention `erased_at` satisfies `b_employee_retention` while keeping `ended_on` inside
    // the 2026-09 run month so the historical erased-employee payroll line actually enters D02-LT.
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, display_name, status, ended_on, erased_at, insurance_number_sealed, created_by)
       VALUES
         ($1, $2, $3, 'TT133 Active Secret 14501', 'active', NULL, NULL, $4, $5),
         ($1, $6, $3, 'TT133 Erased Secret 14501', 'ended', '2026-09-15'::date, '2036-09-16T00:00:00Z'::timestamptz, NULL, $5)`,
      [
        orgId,
        activeEmp,
        entityId,
        ['ludy', 's1', activeEmp, 'c2VjcmV0X3R0MTMzX2luc18xNDUwMQ'].join(':'),
        caseOwner,
        erasedEmp,
      ],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-09-01'::date, 'indefinite', 'I', 20000000, 'admin', $5),
         ($1, $6, $3, $7, '2026-01-01'::date, 'fixed_term', 'I', 20000000, 'admin', $5)`,
      [orgId, activeEmployment, entityId, activeEmp, caseOwner, erasedEmployment, erasedEmp],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days, created_by)
       VALUES ($1, $2, $3, $4, 'draft', 22, $5)`,
      [orgId, runId, entityId, month, caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_line
         (org_id, id, legal_entity_id, run_id, employee_id, employment_id, kind, status,
          gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost, breakdown, created_by)
       VALUES
         ($1, $2, $3, $4, $5, $6, 'pay', 'calculated',
          20000000, 2100000, 4300000, 400000, 17900000, 350000, 17050000, 24700000, $7::jsonb, $8),
         ($1, $9, $3, $4, $10, $11, 'pay', 'calculated',
          20000000, 2100000, 4300000, 400000, 17900000, 350000, 17050000, 24700000, $7::jsonb, $8)`,
      [
        orgId,
        randomUUID(),
        entityId,
        runId,
        activeEmp,
        activeEmployment,
        JSON.stringify(BALANCED_TT99_BREAKDOWN),
        caseOwner,
        randomUUID(),
        erasedEmp,
        erasedEmployment,
      ],
    );
    await adminPool.query(
      `UPDATE ludy_hr.payroll_run
       SET status = 'approved', approved_by = $3, approved_at = pg_catalog.now(), approval = '{}'::jsonb
       WHERE org_id = $1 AND id = $2`,
      [orgId, runId, caseOwner],
    );

    const glRt = makeGlRuntime({
      regime: 'tt133',
      targetEntityId: entityId,
      registerRegimeCommand: false,
      ledgerByPeriod: {
        '2026-09': [
          { accountCode: '6422', debit: '49400000', credit: '0' },
          { accountCode: '334', debit: '34100000', credit: '34100000' },
          { accountCode: '3383', debit: '10200000', credit: '10200000' },
          { accountCode: '3384', debit: '1800000', credit: '1800000' },
          { accountCode: '3385', debit: '800000', credit: '800000' },
          { accountCode: '3382', debit: '800000', credit: '800000' },
          { accountCode: '3335', debit: '700000', credit: '700000' },
          { accountCode: '141', debit: '0', credit: '1000000' },
        ],
        // Quarter 3335 credit differs from expected quarter PIT (700000) -> pitExtra = 1.
        '2026-Q3': [{ accountCode: '3335', debit: '200000', credit: '200000' }],
      },
    });

    const res = await glRt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'bhxh_gl_reconcile_pack', month, stageTasks: false },
      {
        actor: asUser(caseOwner),
        orgId,
        idempotencyKey: `inv-p5-c3-${randomUUID().slice(0, 8)}`,
      },
    );
    const pack = expectPack5(res);
    assertPack5MoneyStrings(pack, 'Case 3 TT133');
    expect(pack.regime).toBe('tt133');
    expect(pack.mapStatus).toBe('commentary');
    expect(pack.funds.find((f) => f.fund === 'unemployment')?.accountCode).toBe('3385');
    expect(pack.accounts.find((a) => a.accountCode === '3335')?.status).toBe('matched');
    expect(pack.pitTieOut).toMatchObject({
      quarter: '2026-Q3',
      monthExpectedPit: '700000',
      monthGl3335Credit: '700000',
      quarterExpectedPit: '700000',
      quarterGl3335Credit: '200000',
      quarterDelta: '500000',
      status: 'mismatch',
    });
    expect(pack.tk1ts).toEqual({
      activeEmployeeCount: 1,
      withInsuranceCount: 1,
      missingInsuranceCount: 0,
      erasedCount: 1,
    });
    // Erased employee's historical insured line in the month it ended still counts anonymously in
    // d02Decrease (current production contract), while zero PII/UUID leaks.
    expect(pack.movements).toEqual({
      d02Increase: 1,
      d02Adjust: 0,
      d02Decrease: 1,
      d02Total: 2,
    });
    // Only pitExtra = 1 causes bhxh.reconcile (high priority).
    expect(res.draftTasks).toMatchObject([
      { key: 'bhxh.reconcile', priority: 'high', count: 1 },
    ]);
    assertNoSecrets(
      res,
      [
        'ludy:s1:',
        'TT133 Active Secret 14501',
        'TT133 Erased Secret 14501',
        activeEmp,
        erasedEmp,
        activeEmployment,
        erasedEmployment,
        runId,
      ],
      'Case 3 TT133',
    );
  }, 60_000);

  it('Case 4: denies member, viewer, cross-admin, NULL owner, invalid baselineMonth, company/member MCP, member_vy, cross-org entity, isolates same-org entities, and stages generic zero-count EN reminder only when requested', async () => {
    const { orgId, entityId: entityA1, caseOwner: owner } = await createCaseOrg(
      'Inv Pack5 RBAC Org 14501',
    );
    const { entityId: otherEntityId } = await createCaseOrg('Inv Pack5 Other Org 14501');
    const adminA = await mkUser('c4-admin-a');
    const adminB = await mkUser('c4-admin-b');
    const member = await mkUser('c4-member');
    const viewer = await mkUser('c4-viewer');
    const entityA2 = randomUUID();
    const companyGrantId = randomUUID();
    const memberGrantId = randomUUID();
    const month = '2026-10';

    await adminPool.query(
      `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, is_default, created_by)
       VALUES ($1, $2, 'Inv Pack5 Branch Two 14501', false, $3)`,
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
        { kind: 'bhxh_gl_reconcile_pack', month },
        { actor: asUser(member), orgId, idempotencyKey: `inv-p5-mem-${randomUUID().slice(0, 8)}` },
      ),
      403,
      'FORBIDDEN',
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'bhxh_gl_reconcile_pack', month },
        { actor: asUser(viewer), orgId, idempotencyKey: `inv-p5-vw-${randomUUID().slice(0, 8)}` },
      ),
      403,
      'FORBIDDEN',
    );

    // Cross-admin (403), NULL owner (409), and unsupported baselineMonth (400)
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'bhxh_gl_reconcile_pack', month, expectedOwnerUserId: adminA },
        { actor: asUser(adminB), orgId, idempotencyKey: `inv-p5-xa-${randomUUID().slice(0, 8)}` },
      ),
      403,
      'FORBIDDEN',
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'bhxh_gl_reconcile_pack', month, expectedOwnerUserId: null },
        {
          actor: asUser(adminA),
          orgId,
          idempotencyKey: `inv-p5-null-${randomUUID().slice(0, 8)}`,
        },
      ),
      409,
      'ROUTINE_OWNER_INELIGIBLE',
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'bhxh_gl_reconcile_pack', month, baselineMonth: '2026-09' },
        {
          actor: asUser(adminA),
          orgId,
          idempotencyKey: `inv-p5-base-${randomUUID().slice(0, 8)}`,
        },
      ),
      400,
      'INVALID_INPUT',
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
        { kind: 'bhxh_gl_reconcile_pack', month },
        {
          actor: companyMcp(owner, companyGrantId),
          orgId,
          idempotencyKey: `inv-p5-cmcp-${randomUUID().slice(0, 8)}`,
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
        { kind: 'bhxh_gl_reconcile_pack', month },
        {
          actor: memberMcp(owner, memberGrantId),
          orgId,
          idempotencyKey: `inv-p5-mmcp-${randomUUID().slice(0, 8)}`,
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
      vyRt.execute(HR_VY_OPS_DISPATCH_COMMAND, { kind: 'bhxh_gl_reconcile_pack', month }),
      403,
    );

    // Cross-org entity refused cleanly with 404
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'bhxh_gl_reconcile_pack', month, legalEntityId: otherEntityId },
        { actor: asUser(owner), orgId, idempotencyKey: `inv-p5-xorg-${randomUUID().slice(0, 8)}` },
      ),
      404,
      'HR_LEGAL_ENTITY_NOT_FOUND',
    );

    // Same-org multi-entity isolation: entityA1 has 2 insured staff + an archived-only C12 row
    // (must stay ignored); entityA2 has 1 uninsured staff + a confirmed C12 row.
    const eA1a = randomUUID();
    const eA1b = randomUUID();
    const eA2 = randomUUID();
    const c12A1ArchivedId = randomUUID();
    const c12A2Id = randomUUID();
    const c12A1ArchivedSha = 'f'.repeat(64);
    const c12A2Sha = 'e'.repeat(64);
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, display_name, status, insurance_number_sealed, created_by)
       VALUES
         ($1, $2, $5, 'Entity A1 Emp One 14501', 'active', $7, $9),
         ($1, $3, $5, 'Entity A1 Emp Two 14501', 'active', $8, $9),
         ($1, $4, $6, 'Entity A2 Uninsured 14501', 'active', NULL, $9)`,
      [
        orgId,
        eA1a,
        eA1b,
        eA2,
        entityA1,
        entityA2,
        ['ludy', 's1', eA1a, 'c2VjcmV0X2ExYV8xNDUwMQ'].join(':'),
        ['ludy', 's1', eA1b, 'c2VjcmV0X2ExYl8xNDUwMQ'].join(':'),
        owner,
      ],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.bhxh_c12_reconcile
         (org_id, id, legal_entity_id, period_month, source_filename, file_sha256,
          total_c12_rows, matched_count, base_mismatch_count, missing_on_ludy_count, missing_on_c12_count,
          c12_total_wage, c12_total_employee_contrib, c12_total_employer_contrib, status, confirmed_at)
       VALUES
         ($1, $2, $3, $4, 'a1-archived-only.csv', $5,
          3, 0, 2, 1, 0,
          30000000, 3300000, 6600000, 'archived', NULL),
         ($1, $6, $7, $4, 'a2-only-c12.csv', $8,
          1, 0, 0, 0, 1,
          10000000, 1100000, 2200000, 'confirmed', pg_catalog.now())`,
      [orgId, c12A1ArchivedId, entityA1, month, c12A1ArchivedSha, c12A2Id, entityA2, c12A2Sha],
    );

    const taskCountBefore = (
      await adminPool.query<{ cnt: number }>(
        `SELECT pg_catalog.count(*)::int AS cnt FROM ludy_kernel.task WHERE org_id = $1`,
        [orgId],
      )
    ).rows[0]!.cnt;

    const resA1 = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'bhxh_gl_reconcile_pack', month, legalEntityId: entityA1 },
      { actor: asUser(adminA), orgId, idempotencyKey: `inv-p5-e1-${randomUUID().slice(0, 8)}` },
    );
    const packA1 = expectPack5(resA1);
    assertPack5MoneyStrings(packA1, 'Case 4 entityA1');
    expect(resA1.legalEntityId).toBe(entityA1);
    expect(resA1.stagedTaskIds).toEqual([]);
    expect(packA1.tk1ts).toEqual({
      activeEmployeeCount: 2,
      withInsuranceCount: 2,
      missingInsuranceCount: 0,
      erasedCount: 0,
    });
    expect(packA1.c12.imported).toBe(false);
    assertNoSecrets(
      resA1,
      [
        'ludy:s1:',
        '3300000',
        '9900000',
        'Entity A1 Emp One 14501',
        'Entity A1 Emp Two 14501',
        'Entity A2 Uninsured 14501',
        'Inv Pack5 Branch Two 14501',
        'Inv Pack5 RBAC Org 14501',
        'a1-archived-only.csv',
        'a2-only-c12.csv',
        c12A1ArchivedSha,
        c12A2Sha,
        eA1a,
        eA1b,
        eA2,
        c12A1ArchivedId,
        c12A2Id,
      ],
      'Case 4 entityA1 isolation',
    );

    const resA2NoTask = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'bhxh_gl_reconcile_pack', month, legalEntityId: entityA2 },
      { actor: asUser(adminA), orgId, idempotencyKey: `inv-p5-e2-${randomUUID().slice(0, 8)}` },
    );
    const packA2NoTask = expectPack5(resA2NoTask);
    assertPack5MoneyStrings(packA2NoTask, 'Case 4 entityA2 no-task');
    expect(resA2NoTask.legalEntityId).toBe(entityA2);
    expect(resA2NoTask.stagedTaskIds).toEqual([]);
    expect(packA2NoTask.tk1ts).toEqual({
      activeEmployeeCount: 1,
      withInsuranceCount: 0,
      missingInsuranceCount: 1,
      erasedCount: 0,
    });
    expect(packA2NoTask.c12).toMatchObject({
      imported: true,
      status: 'confirmed',
      c12Total: '3300000',
      missingCount: 1,
    });
    assertNoSecrets(
      resA2NoTask,
      [
        'ludy:s1:',
        '9900000',
        'Entity A1 Emp One 14501',
        'Entity A1 Emp Two 14501',
        'Entity A2 Uninsured 14501',
        'Inv Pack5 Branch Two 14501',
        'Inv Pack5 RBAC Org 14501',
        'a1-archived-only.csv',
        'a2-only-c12.csv',
        c12A1ArchivedSha,
        c12A2Sha,
        eA1a,
        eA1b,
        eA2,
        c12A1ArchivedId,
        c12A2Id,
      ],
      'Case 4 entityA2 isolation',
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
        kind: 'bhxh_gl_reconcile_pack',
        month,
        legalEntityId: entityA2,
        stageTasks: true,
        language: 'en',
      },
      { actor: asUser(adminA), orgId, idempotencyKey: `inv-p5-e2-en-${randomUUID().slice(0, 8)}` },
    );
    expect(resA2En.stagedTaskIds).toHaveLength(1);
    await assertGenericZeroCountTask(
      orgId,
      resA2En.stagedTaskIds[0]!,
      'en',
      [
        'ludy:s1:',
        '3300000',
        'Entity A2 Uninsured 14501',
        'Entity A1 Emp One 14501',
        'Inv Pack5 RBAC Org 14501',
        c12A2Sha,
        eA2,
        c12A2Id,
      ],
      'Case 4 staged EN task',
    );
  }, 60_000);
});
