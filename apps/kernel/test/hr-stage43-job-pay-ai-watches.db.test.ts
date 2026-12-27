// SPDX-License-Identifier: AGPL-3.0-only
// Stage 43 S43-2 PostgreSQL 17 DB integration tests (#12519, docs/plan/payroll.md section 45):
// 1. `hr.job_pay_change.brief_read`: aliases and closed codes only, no unsealing, 5 Vietnam and 4 Global
//    checks on a saved change and on a draft, 403 for member and viewer, 404 across orgs, le_scope.
// 2. `generateHrJobPayChangeBrief`: AI off, kill switch, budget, prompt leak and metered paths; a 401, 403
//    or 404 of the audit write is re-thrown, any other failure logs `{ orgId, changeId }` alone.
// 3. The 2 content-free Vy watches of `hr.today`: they appear, clear and read no name, title or amount.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, askJobPayChangeBrief, metered, type AiMeter } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zHrJobPayChangeBriefAsk,
  zHrJobPayChangeBriefResult,
  type HrJobPayChangeApplyDueResult,
  type HrJobPayChangeBriefAsk,
  type HrJobPayChangeView,
  type HrPayrollGuidedAiStatusResult,
  type HrRunSheet,
  type HrRunWritten,
  type HrWritten,
  type TodayItem,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  DomainError,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  type UserActor,
} from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import {
  hrCommands,
  hrQueries,
  hrToday,
  jobPayChangeBriefAudit,
  jobPayChangeBriefRead,
  type HrJobPayChangeBriefSourceData,
} from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  generateHrJobPayChangeBrief,
  hrJobPayChangeAi,
  type HrJobPayChangeAi,
  type HrJobPayChangeBriefPorts,
} from '../src/hr-job-pay-change-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { createTestDatabase, dropTestDatabase } from './fixtures/test-db.ts';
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

const NAME = 'Tran Minh Khang S43S2';
const MANAGER_NAME = 'Pham Thi Quan Ly S43S2';
const TITLE = 'Ky su truong bi mat S43S2';
const DEPARTMENT = 'Secret Engineering Department S43';
const VN_STATUTORY = /BHXH|BHYT|BHTN|KPCĐ|Mẫu 08|minimum wage|tối thiểu vùng/iu;
const WATCHES = ['hr-job-pay-change-pending-approval', 'hr-job-pay-change-scheduled-due'];

suite('HR Stage 43 S43-2 Ly job and pay change checks, brief and content-free Vy watches (#12519)', () => {
  const dbName = `ludy_test_hr43s2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;

  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(
    new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO),
  );

  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeAll(async () => {
    await createTestDatabase(ADMIN as string, dbName);

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'app_pw', ludy_worker: 'worker_pw' });

    const appUrlObj = new URL(adminUrl);
    appUrlObj.username = 'ludy_app';
    appUrlObj.password = 'app_pw';
    appUrl = appUrlObj.toString();

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl, max: 4 });

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...hrCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all([adminPool?.end(), appPool?.end()]);
    if (!ADMIN) return;
    await dropTestDatabase(ADMIN, dbName);
  });

  async function setupOrg(
    prefix: string,
    locale?: { countryCode: string; localizationPack: 'vn' | 'global'; baseCurrency: string },
  ) {
    const tag = `${prefix}-${randomUUID().slice(0, 8)}`;
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr43s2',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr43s2.test`,
        name,
      });

    const owner = await person('owner', `Owner S43S2 ${tag}`);
    const admin = await person('admin', `Admin S43S2 ${tag}`);
    const member = await person('member', `Member S43S2 ${tag}`);
    const viewer = await person('viewer', `Viewer S43S2 ${tag}`);

    const { orgId } = await createOrg(rt, asMfa(owner), `Org S43S2 ${tag}`, undefined, undefined, locale);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'viewer')`,
      [orgId, admin, member, viewer],
    );

    const legalEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: UserActor = asMfa(userId),
    ) => rt.execute<O>(name, input, { actor, orgId, idempotencyKey: randomUUID() });

    const query = <O>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: UserActor = asMfa(userId),
    ) => rt.query<O>(name, input, { actor, orgId });

    const ports = (userId: string, overrides: Partial<HrJobPayChangeBriefPorts> = {}): HrJobPayChangeBriefPorts => ({
      read: (ask) => query<HrJobPayChangeBriefSourceData>(userId, 'hr.job_pay_change.brief_read', ask),
      isAiStopped: async () =>
        (await query<HrPayrollGuidedAiStatusResult>(userId, 'hr.payroll.guided.ai_status', {})).aiStopped,
      record: (input) => exec(userId, 'hr.job_pay_change.brief_audit', input),
      ...overrides,
    });

    const brief = (
      ask: HrJobPayChangeBriefAsk,
      reader: HrJobPayChangeAi['reader'] = null,
      overrides: Partial<HrJobPayChangeBriefPorts> = {},
      meter: AiMeter | 'runtime' = 'runtime',
    ) =>
      generateHrJobPayChangeBrief(
        hrJobPayChangeAi(reader, new DraftBudget()),
        ports(owner, overrides),
        rt,
        orgId,
        asMfa(owner),
        zHrJobPayChangeBriefAsk.parse(ask),
        meter,
      );

    const addEmployee = async (displayName: string, baseWage: string, extra: Record<string, unknown> = {}) => {
      const { departmentId, jobTitle, entityId, ...terms } = extra;
      const added = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
        legalEntityId: entityId ?? legalEntityId,
        displayName,
        ...(departmentId ? { departmentId } : {}),
        ...(jobTitle ? { jobTitle } : {}),
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage, ...terms },
      });
      if (!added.employeeId) throw new Error('expected employeeId');
      return added.employeeId;
    };

    const watches = async (userId: string, now?: string) =>
      (await query<TodayItem[]>(userId, 'hr.today', now === undefined ? {} : { now })).filter((item) => WATCHES.includes(item.id));

    return { orgId, legalEntityId, owner, admin, member, viewer, exec, query, ports, brief, addEmployee, watches };
  }

  // Runs `work` as the org's admin whose role covers `scope` legal entities only.
  async function asScopedAdmin(
    o: Awaited<ReturnType<typeof setupOrg>>,
    scope: string,
    work: (ctx: never) => Promise<void>,
  ): Promise<void> {
    await createDb(adminPool)
      .transaction()
      .execute(async (trx) => {
        await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.admin}::uuid,
          'role', 'admin', 'le_scope', jsonb_build_array(${scope}::text), 'flags', '[]'::jsonb
        ))`.execute(trx);
        await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
        const ctx = {
          trx,
          orgId: o.orgId,
          actor: asMfa(o.admin),
          role: 'admin' as const,
          query: async () => ({ status: 'not_installed' as const, module: 'finance' }),
          reviserOf: () => null,
          agent: null,
          memberVy: null,
          installed: () => false,
          command: () => null,
          audit: () => undefined,
          emit: async () => randomUUID(),
          activity: async () => undefined,
          permissionEntity: () => undefined,
          now: new Date(),
        };
        await work(ctx as never);
      });
  }

  it('reads one Vietnam change as aliases and codes, and falls back or meters the brief around it', async () => {
    const o = await setupOrg('vn-s43s2');
    const department = await o.exec<{ departmentId: string }>(o.owner, 'hr.department.add', {
      legalEntityId: o.legalEntityId,
      name: DEPARTMENT,
      payFunction: 'admin',
    });
    // A department named with a common word must not turn the brief into a refusal.
    const common = await o.exec<{ departmentId: string }>(o.owner, 'hr.department.add', {
      legalEntityId: o.legalEntityId,
      name: 'Payroll',
      payFunction: 'admin',
    });
    const employeeId = await o.addEmployee(NAME, '40000000', {
      departmentId: department.departmentId,
      jobTitle: 'Ky su S43S2',
    });
    const managerId = await o.addEmployee(MANAGER_NAME, '30000000');
    const change = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
      employeeId,
      changeKind: 'promotion',
      effectiveOn: '2030-06-15',
      newJobTitle: TITLE,
      newDepartmentId: common.departmentId,
      newManagerEmployeeId: managerId,
      newBaseWage: '120000000',
      note: 'Private note S43S2',
    });

    // 1. The read: closed shape, no unsealing, names kept apart as forbidden terms.
    const spies = [vi.spyOn(subjectVault, 'open'), vi.spyOn(subjectVault, 'unwrap')];
    const data = await o.query<HrJobPayChangeBriefSourceData>(o.admin, 'hr.job_pay_change.brief_read', {
      changeId: change.id,
      lang: 'vi',
    });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(data.source).toMatchObject({
      localizationPack: 'vn',
      currency: 'VND',
      status: 'pending_approval',
      employeeAlias: 'E1',
      previousDepartmentAlias: 'D1',
      newDepartmentAlias: 'D2',
      newManagerAlias: 'E2',
      titleChanged: true,
      effectiveOn: '2030-06-15',
      payrollEffectiveMonth: '2030-07',
      isMidMonth: true,
      grossBefore: '40000000',
      grossAfter: '120000000',
      payDeltaPct: '200.00',
      hierarchyIssue: 'none',
      lockedPayrollMonths: [],
      duplicateEffectiveDate: false,
    });
    const secrets = [
      NAME,
      MANAGER_NAME,
      TITLE,
      DEPARTMENT,
      'Private note',
      change.id,
      employeeId,
      managerId,
      department.departmentId,
    ];
    for (const secret of secrets) expect(JSON.stringify(data.source)).not.toContain(secret);
    expect(data.forbiddenTerms).toEqual(expect.arrayContaining([NAME, MANAGER_NAME, TITLE, DEPARTMENT, employeeId]));

    // 2. AI off: 5 checks and the brief written by code.
    const off = await o.brief({ changeId: change.id, lang: 'vi' });
    expect(zHrJobPayChangeBriefResult.parse(off)).toEqual(off);
    expect(off).toMatchObject({
      changeId: change.id,
      ai: { ok: false, reason: 'off' },
      tainted: true,
      humanApprovalRequired: true,
    });
    expect(off.checks).toHaveLength(5);
    expect(off.checks.every((c) => c.llmCost === 0)).toBe(true);
    const severity = Object.fromEntries(off.checks.map((c) => [c.code, c.severity]));
    expect(severity).toEqual({
      mid_month_effective_date: 'warn',
      vn_bhxh_ceiling_or_min_wage: 'warn',
      probation_or_contract_conflict: 'info',
      reporting_hierarchy_risk: 'info',
      large_compensation_delta: 'warn',
    });
    for (const secret of [NAME, MANAGER_NAME, TITLE, DEPARTMENT]) expect(JSON.stringify(off)).not.toContain(secret);

    // 3. The metered call: the prompt holds no name, title or id, and the verified text is shown.
    const events: string[] = [];
    const meter: AiMeter = {
      admit: async (call) => {
        events.push(`admit:${call.feature}`);
      },
      record: async (call) => {
        events.push(`record:${call.feature}`);
      },
    };
    const reader: HrJobPayChangeAi['reader'] = {
      hrJobPayChangeBrief: (input, options) =>
        askJobPayChangeBrief(input, {
          ...options,
          generate: async ({ prompt }) => {
            for (const secret of secrets) expect(prompt).not.toContain(secret);
            const { output, usage } = await metered('hr.job_pay_change_brief', async () => ({
              output: {
                summary: 'Yêu cầu thăng chức của E1 có hiệu lực từ 2030-06-15, tổng thu nhập từ 40000000 lên 120000000 VND.',
                highlights: ['E1 chuyển từ D1 sang D2 và báo cáo cho E2.'],
                nextActions: ['Kiểm tra phụ lục trước khi duyệt.'],
              },
              usage: { inputTokens: 180, outputTokens: 70 },
            }));
            return { output, usage };
          },
        }),
    };
    const shown = await o.brief({ changeId: change.id, lang: 'vi' }, reader, {}, meter);
    expect(shown.ai).toEqual({ ok: true, reason: 'ok' });
    expect(shown.summary).toContain('thăng chức của E1');
    expect(events).toEqual(['admit:hr.job_pay_change_brief', 'record:hr.job_pay_change_brief']);

    // 4. Checks alone and every fallback keep the 5 checks; checks alone reach neither the model nor the audit.
    const never = vi.fn(async () => {
      throw new Error('the model must not be called');
    });
    const record = vi.fn(async () => undefined);
    const checksOnly = await o.brief({ changeId: change.id, checksOnly: true }, { hrJobPayChangeBrief: never }, { record });
    expect(checksOnly.ai).toEqual({ ok: false, reason: 'not_requested' });
    expect(checksOnly.checks).toEqual(off.checks);
    expect(record).not.toHaveBeenCalled();

    const spent = await o.brief(
      { changeId: change.id, lang: 'en' },
      { hrJobPayChangeBrief: () => Promise.reject(new AiBudgetExhaustedError('org', null)) },
      {},
      meter,
    );
    expect(spent.ai).toEqual({ ok: false, reason: 'budget' });
    expect(spent.summary).toContain('promotion for E1');

    const leaked = await o.brief({ changeId: change.id }, { hrJobPayChangeBrief: never }, {
      read: async (ask) => {
        const real = await o.ports(o.owner).read(ask);
        return { ...real, aiStopped: true, forbiddenTerms: ['2030-06-15'] };
      },
    });
    expect(leaked.ai).toEqual({ ok: false, reason: 'refused' });
    expect(leaked.checks).toHaveLength(5);

    await adminPool.query(
      `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
       VALUES ($1, 'module', 'hr', 'test pause', $2)`,
      [o.orgId, o.owner],
    );
    const stopped = await o.brief({ changeId: change.id }, { hrJobPayChangeBrief: never }, {}, meter);
    expect(stopped.ai).toEqual({ ok: false, reason: 'off' });
    expect(stopped.checks).toHaveLength(5);
    expect(never).not.toHaveBeenCalled();
    expect(events).toHaveLength(2);

    // 5. The append-only audit holds counts and codes.
    const { rows } = await adminPool.query<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'hr.job_pay_change.brief_audit'`,
      [o.orgId],
    );
    expect(rows).toHaveLength(5);
    const audit = JSON.stringify(rows);
    for (const secret of [NAME, MANAGER_NAME, TITLE, DEPARTMENT, 'Private note', '40000000', '120000000', '2030-06-15']) {
      expect(audit).not.toContain(secret);
    }
  });

  it('names every conflict of a draft and refuses a closed change', async () => {
    const o = await setupOrg('vn-draft');
    const branch = await o.exec<{ id: string }>(o.owner, 'kernel.legal_entity.create', {
      name: 'Branch S43S2',
      kind: 'branch',
      taxCode: null,
      parentId: o.legalEntityId,
    });
    const employeeId = await o.addEmployee(NAME, '20000000');
    const colleagueId = await o.addEmployee(MANAGER_NAME, '20000000');
    const branchManagerId = await o.addEmployee('Branch Manager S43S2', '20000000', { entityId: branch.id });
    const leaverId = await o.addEmployee('Leaver S43S2', '20000000');
    const newcomerId = await o.addEmployee('Newcomer S43S2', '20000000', {
      entityId: branch.id,
      contractType: 'fixed_term',
      termMonths: 12,
      contractEndOn: '2026-12-31',
      probationRoleTier: 'college_or_above',
      probationEndOn: '2026-02-28',
      probationWage: '17000000',
    });
    const run = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
      month: '2026-08',
      legalEntityId: o.legalEntityId,
    });
    const sheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: run.runId });
    await o.exec(o.owner, 'hr.payroll.run.approve', {
      runId: run.runId,
      fingerprint: sheet.fingerprint,
      acceptFlags: true,
    });
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: leaverId, endedOn: '2026-09-30' });

    const checks = async (draft: NonNullable<HrJobPayChangeBriefAsk['draft']>) => {
      const res = await o.brief({ draft, checksOnly: true });
      expect(res.changeId).toBeNull();
      return Object.fromEntries(res.checks.map((c) => [c.code, c]));
    };
    const raise = (effectiveOn: string, newBaseWage: string, id = employeeId) =>
      checks({ employeeId: id, changeKind: 'pay_adjustment', effectiveOn, newBaseWage });
    const manager = async (newManagerEmployeeId: string) =>
      (await checks({ employeeId, changeKind: 'manager_change', effectiveOn: '2026-10-01', newManagerEmployeeId }))[
        'reporting_hierarchy_risk'
      ];

    // The effective month is locked although the pay starts one payroll later.
    const locked = await raise('2026-08-15', '21000000');
    expect(locked['probation_or_contract_conflict']).toMatchObject({ severity: 'block', count: 1 });
    expect(locked['probation_or_contract_conflict']?.summaryEn).toContain('2026-08');
    const sameDay = await raise('2026-01-01', '21000000');
    expect(sameDay['probation_or_contract_conflict']).toMatchObject({ severity: 'block', count: 1 });
    const low = await raise('2026-10-01', '3000000');
    expect(low['vn_bhxh_ceiling_or_min_wage']?.severity).toBe('block');
    expect(low['large_compensation_delta']?.severity).toBe('warn');
    expect((await raise('2026-10-01', '25000000'))['large_compensation_delta']?.severity).toBe('warn');
    expect((await raise('2026-10-01', '24999999'))['large_compensation_delta']?.severity).toBe('info');
    expect((await raise('2026-02-01', '21000000', newcomerId))['probation_or_contract_conflict']).toMatchObject({
      severity: 'warn',
      count: 1,
    });
    expect((await raise('2027-02-01', '21000000', newcomerId))['probation_or_contract_conflict']).toMatchObject({
      severity: 'warn',
      count: 1,
    });

    expect(await manager(colleagueId)).toMatchObject({ severity: 'info' });
    expect(await manager(employeeId)).toMatchObject({ severity: 'block', aliases: ['E1'] });
    expect(await manager(branchManagerId)).toMatchObject({ severity: 'warn', aliases: ['E1', 'E2'] });
    expect(await manager(leaverId)).toMatchObject({ severity: 'warn', aliases: ['E1', 'E2'] });

    // A piece rate is no month of pay: neither below the minimum wage nor a 99% cut.
    const piece = await checks({
      employeeId,
      changeKind: 'pay_adjustment',
      effectiveOn: '2026-10-01',
      newPayBasis: 'piece_rate',
      newPieceRate: '30000',
    });
    expect(piece['vn_bhxh_ceiling_or_min_wage']?.severity).toBe('info');
    expect(piece['large_compensation_delta']?.summaryEn).toContain('piece rate');

    // A piece-rate employee with a recurring monthly allowance compares raw per-piece rates, never rate + allowance.
    const pieceWorkerId = await o.addEmployee('Piece Worker S43S2', '0', {
      payBasis: 'piece_rate',
      pieceRate: '30000',
    });
    await o.exec(o.owner, 'hr.payroll.allowance.create', {
      employeeId: pieceWorkerId,
      code: 'lunch',
      label: 'Lunch allowance S43S2',
      amount: '1000000',
      taxExemptAmount: '730000',
      namedInContract: true,
      calcBasis: 'flat_monthly',
    });
    const pieceRaiseBrief = await o.brief({
      draft: {
        employeeId: pieceWorkerId,
        changeKind: 'raise',
        effectiveOn: '2026-10-01',
        newPayBasis: 'piece_rate',
        newPieceRate: '60000',
      },
      lang: 'en',
      checksOnly: true,
    });
    const pieceDeltaCheck = pieceRaiseBrief.checks.find((c) => c.code === 'large_compensation_delta');
    expect(pieceDeltaCheck).toMatchObject({ severity: 'warn', count: 1 });
    expect(pieceDeltaCheck?.summaryEn).toContain('30000 to 60000 VND (100.00%)');
    expect(pieceRaiseBrief.summary).toContain('rate per piece goes from 30000 to 60000 VND');
    expect(pieceRaiseBrief.summary).not.toContain('1030000');
    expect(pieceRaiseBrief.summary).not.toContain('1060000');
    // A department `create` would refuse is refused here with the same code.
    const transfer = (newDepartmentId: string) =>
      checks({ employeeId, changeKind: 'transfer', effectiveOn: '2026-10-01', newDepartmentId });
    const addDepartment = async (name: string, legalEntityId: string) =>
      (await o.exec<{ departmentId: string }>(o.owner, 'hr.department.add', { legalEntityId, name, payFunction: 'admin' }))
        .departmentId;
    await expect(transfer(randomUUID())).rejects.toMatchObject({ code: 'HR_DEPARTMENT_NOT_FOUND', status: 404 });
    await expect(transfer(await addDepartment('Branch team S43S2', branch.id))).rejects.toMatchObject({
      code: 'HR_DEPARTMENT_WRONG_ENTITY',
      status: 422,
    });
    const archived = await addDepartment('Closed team S43S2', o.legalEntityId);
    await o.exec(o.owner, 'hr.department.archive', { departmentId: archived });
    await expect(transfer(archived)).rejects.toMatchObject({ code: 'HR_DEPARTMENT_ARCHIVED', status: 409 });

    // The colleague reports to the employee, so the employee cannot report to the colleague.
    const link = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
      employeeId: colleagueId,
      changeKind: 'manager_change',
      effectiveOn: '2030-05-01',
      newManagerEmployeeId: employeeId,
    });
    await o.exec(o.admin, 'hr.job_pay_change.approve', { changeId: link.id });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2030-05-01T03:00:00Z'));
    let applied: HrJobPayChangeApplyDueResult;
    try {
      applied = await o.exec<HrJobPayChangeApplyDueResult>(o.admin, 'hr.job_pay_change.apply_due', {
        asOfDate: '2030-05-01',
        changeId: link.id,
      });
    } finally {
      vi.useRealTimers();
    }
    expect(applied.appliedCount).toBe(1);
    expect(await manager(colleagueId)).toMatchObject({ severity: 'block', aliases: ['E1', 'E2'] });

    await expect(o.brief({ changeId: link.id })).rejects.toMatchObject({
      code: 'HR_LIFECYCLE_CHANGE_CLOSED',
      status: 409,
    });
  });

  it('keeps Global orgs free of Vietnamese rules and closes the read to other roles, orgs and entities', async () => {
    const g = await setupOrg('global-s43s2', { countryCode: 'US', localizationPack: 'global', baseCurrency: 'USD' });
    const employeeId = await g.addEmployee('Alex Global S43S2', '5000.00');
    const change = await g.exec<HrJobPayChangeView>(g.owner, 'hr.job_pay_change.create', {
      employeeId,
      changeKind: 'raise',
      effectiveOn: '2030-06-15',
      newBaseWage: '6500.00',
    });
    const res = await g.brief({ changeId: change.id, lang: 'en' });
    expect(res).toMatchObject({ localizationPack: 'global', currency: 'USD' });
    expect(res.checks.map((c) => c.code)).toEqual([
      'mid_month_effective_date',
      'probation_or_contract_conflict',
      'reporting_hierarchy_risk',
      'large_compensation_delta',
    ]);
    expect(JSON.stringify(res)).not.toMatch(VN_STATUTORY);
    expect(JSON.stringify(res)).not.toContain('Alex Global');

    const audit = {
      changeId: change.id,
      lang: 'en' as const,
      aiOk: false,
      aiOutcome: 'off' as const,
      checkCount: 4,
      flaggedCheckCount: 2,
      blockingCheckCount: 0,
    };
    for (const denied of [g.member, g.viewer]) {
      await expect(g.query(denied, 'hr.job_pay_change.brief_read', { changeId: change.id })).rejects.toMatchObject({
        status: 403,
      });
      await expect(g.exec(denied, 'hr.job_pay_change.brief_audit', audit)).rejects.toMatchObject({ status: 403 });
      expect(await g.watches(denied)).toEqual([]);
    }

    const other = await setupOrg('other-s43s2');
    await expect(
      other.query(other.owner, 'hr.job_pay_change.brief_read', { changeId: change.id }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      other.query(other.owner, 'hr.job_pay_change.brief_read', {
        draft: { employeeId, changeKind: 'raise', effectiveOn: '2030-06-15', newBaseWage: '6500.00' },
      }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(other.exec(other.owner, 'hr.job_pay_change.brief_audit', audit)).rejects.toMatchObject({ status: 404 });
    expect(await other.watches(other.owner)).toEqual([]);

    // An admin scoped to another legal entity sees neither the change nor its watch.
    const branch = await g.exec<{ id: string }>(g.owner, 'kernel.legal_entity.create', {
      name: 'Second Branch US LLC S43S2',
      kind: 'branch',
      taxCode: null,
      parentId: g.legalEntityId,
    });
    expect((await g.watches(g.admin)).map((w) => w.id)).toEqual(['hr-job-pay-change-pending-approval']);
    await asScopedAdmin(g, branch.id, async (ctx) => {
      await expect(jobPayChangeBriefRead.handler(ctx, { changeId: change.id })).rejects.toMatchObject({ status: 404 });
      await expect(jobPayChangeBriefAudit.handler(ctx, audit)).rejects.toMatchObject({ status: 404 });
      const items = await hrToday.handler(ctx, {});
      expect(items.filter((item) => WATCHES.includes(item.id))).toEqual([]);
    });

    // Access taken away between the read and the audit: the brief is not returned.
    await expect(
      g.brief({ changeId: change.id }, null, {
        record: (input) => asScopedAdmin(g, branch.id, async (ctx) => void (await jobPayChangeBriefAudit.handler(ctx, input))),
      }),
    ).rejects.toMatchObject({ status: 404 });
    for (const [code, status] of [
      ['UNAUTHORIZED', 401],
      ['FORBIDDEN', 403],
      ['HR_LIFECYCLE_CHANGE_NOT_FOUND', 404],
    ] as const) {
      const record = () => Promise.reject(new DomainError(code, status, 'refused'));
      await expect(g.brief({ changeId: change.id }, null, { record })).rejects.toMatchObject({ code, status });
    }

    // Any other audit failure keeps the brief and logs the two ids alone.
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const degraded = await g.brief({ changeId: change.id }, null, {
      record: () => Promise.reject(new Error('write failed: 6500.00 Alex Global S43S2')),
    });
    expect(degraded.checks).toHaveLength(4);
    expect(errorSpy.mock.calls).toEqual([
      ['[hr-job-pay-change-ai] audit write failed', { orgId: g.orgId, changeId: change.id }],
    ]);
  });

  it('shows and clears the two content-free watches of hr.today', async () => {
    const o = await setupOrg('watches-s43s2');
    const employeeId = await o.addEmployee(NAME, '20000000');
    expect(await o.watches(o.owner)).toEqual([]);
    const create = (effectiveOn: string, newBaseWage: string) =>
      o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
        employeeId,
        changeKind: 'raise',
        effectiveOn,
        newJobTitle: TITLE,
        newBaseWage,
      });
    const first = await create('2030-06-01', '23456789');
    const second = await create('2030-09-01', '24567891');

    const pending = await o.watches(o.owner);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      id: 'hr-job-pay-change-pending-approval',
      href: '/hr/employees?tab=approvals&section=job_pay_changes',
      count: 2,
      title: { key: 'hr.jobPayChangePendingApproval', params: { count: 2 } },
    });

    await o.exec(o.admin, 'hr.job_pay_change.approve', { changeId: first.id });
    await o.exec(o.admin, 'hr.job_pay_change.reject', { changeId: second.id, decisionNote: 'Not now' });
    // Approved for a later date: nothing to do until it arrives.
    expect(await o.watches(o.owner)).toEqual([]);

    const onDueDay = '2030-06-01T03:00:00Z';
    expect(await o.watches(o.owner, '2030-05-31T03:00:00Z')).toEqual([]);
    const due = await o.watches(o.owner, onDueDay);
    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({
      id: 'hr-job-pay-change-scheduled-due',
      href: '/hr/employees?tab=directory&filter=scheduled_changes',
      count: 1,
      title: { key: 'hr.jobPayChangeScheduledDue', params: { count: 1 } },
    });
    expect(due[0]?.dueAt).toContain('2030-06-01');

    for (const watch of [...pending, ...due]) {
      expect(watch.amount).toBeUndefined();
      const json = JSON.stringify(watch);
      for (const secret of [NAME, TITLE, employeeId, first.id, '23456789', '24567891', '20000000']) {
        expect(json).not.toContain(secret);
      }
    }

    await o.exec(o.owner, 'hr.job_pay_change.cancel', { changeId: first.id, decisionNote: 'Postponed' });
    expect(await o.watches(o.owner, onDueDay)).toEqual([]);
  });
});
