// SPDX-License-Identifier: AGPL-3.0-only
// Stage 44 S44-5 Wave 2 (#12707, docs/plan/payroll.md section 46):
// Self-contained PostgreSQL 17 security invariant suite for Leave Preview, the Team Leave Calendar, Ly's leave checks
// and Vy's two leave watches.
// 1. Peer privacy: a colleague never gets a teammate's leave kind, reason, certificate, decision note, pending request
//    or wage, from the calendar or from the preview; the database refuses the rows as well.
// 2. RBAC: a manager and an active hr_operational delegate get the detail of their own departments only; nobody
//    decides their own request but the only owner of an org with no other owner or admin; viewers and unlinked members are refused.
// 3. Tenancy: another org and a narrow le_scope reach no row through the calendar, the brief or the watches.
// 4. Money: the unpaid leave estimate is exact decimal math over the caller's own approved payslip; no statement
//    names payroll_employment and the vault stays closed.
// 5. Global mode: no Vietnamese holiday, statutory check or wording.
// 6. AI: the 4 checks run at llmCost 0 with AI off; the prompt builder refuses personal data; model text that names a
//    person or poses as an assistant is dropped; access lost mid-call withholds the brief; watches and audit are content-free.
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql, type Transaction } from 'kysely';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  PayrollPromptLeakError,
  askLeaveCalendarBrief,
  buildLeaveCalendarBriefPrompt,
  metered,
  type AiMeter,
  type HrLeaveCalendarBriefInput,
} from '@ludy/agent';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  vietnamToday,
  zHrTeamLeaveCalendarBriefInput,
  type HrDepartmentWritten,
  type HrRunSheet,
  type HrRunWritten,
  type HrSelfLeavePreviewResult,
  type HrSelfLeaveSubmitResult,
  type HrTeamLeaveCalendarAiStatusResult,
  type HrTeamLeaveCalendarReadResult,
  type HrWorkLocationView,
  type HrWritten,
  type TodayItem,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  type UserActor,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries, type HrTeamLeaveCalendarBriefSourceData } from '@ludy/mod-hr';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import {
  generateHrLeaveCalendarBrief,
  hrLeaveCalendarAi,
  type HrLeaveCalendarAi,
  type HrLeaveCalendarBriefPorts,
} from '../../src/hr-leave-calendar-ai.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import {
  createDbPool,
  createRawPool,
  dropTestDatabase,
  resolveDbIdentifiers,
  setActiveRolePasswords,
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
const suite = ADMIN ? describe : describe.skip;

const NAME = {
  mgrA: 'Truong Phong Alpha S445',
  delegate: 'Nguoi Uy Quyen S445',
  a1: 'Dong Nghiep Mot S445',
  a2: 'Tran Thi Kin S445',
  admin: 'Quan Tri Vien S445',
  mgrB: 'Truong Phong Beta S445',
  b1: 'Le Van Kin S445',
} as const;
const DEPT_A = 'Phong Kin Alpha S445';
const DEPT_B = 'Phong Kin Beta S445';
const REASON = {
  mgrA: 'Ly do truong phong S445',
  delegate: 'Ly do uy quyen S445',
  a1: 'Ly do ca nhan S445',
  a2: 'Chan doan y te S445',
  admin: 'Ly do quan tri S445',
  b1: 'Thai san rieng S445',
  b1Pending: 'Ly do khong luong S445',
} as const;
const CERTIFICATE = 'CT07-S445-889911';
const DECISION_NOTE = 'Ghi chu duyet rieng S445';
const WAGE = '23456789';
const RAW_CCCD = '079095445445';
/** Never in any leave calendar answer, whoever asks. */
const NEVER_SHOWN = [CERTIFICATE, DECISION_NOTE, WAGE, RAW_CCCD, '@hr44w2-inv.test'];
const TEAMMATE_REASONS = Object.values(REASON).filter((r) => r !== REASON.a1);
const ALL_CONTENT = [...Object.values(NAME), DEPT_A, DEPT_B, ...Object.values(REASON), ...NEVER_SHOWN];

const WATCHES = ['hr-leave-overlap-risk', 'hr-leave-pending-overdue'];
const VN_STATUTORY = /BHXH|BHYT|BHTN|KPC[ĐD]|b[ảa]o hi[ểe]m x[ãa] h[ộo]i|social insurance/iu;
const COWORKER_CHAT = /h[ỏo]i ly|ask ly|chat with ly|tr[ợo] l[ýy]|assistant|chatbot/iu;

interface Endpoint {
  readonly name: string;
  readonly sensitive?: boolean;
  readonly risk?: string;
  readonly writes?: readonly unknown[];
  readonly handler: (ctx: never, input: never) => Promise<unknown>;
}
const COMMANDS = hrCommands as unknown as readonly Endpoint[];
const QUERIES = hrQueries as unknown as readonly Endpoint[];
const isQuery = (name: string): boolean => QUERIES.some((q) => q.name === name);

function addDays(iso: string, delta: number): string {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

/** Every Stage 44 endpoint with one valid input; the first test fails when a new one is missing here. */
function inputs(startOn: string, endOn: string): Record<string, Record<string, unknown>> {
  return {
    'hr.self.leave.preview': { startOn, endOn: startOn, kind: 'annual_leave' },
    'hr.team.leave_calendar.read': { startOn, endOn },
    'hr.team.leave_calendar.ai_status': {},
    'hr.team.leave_calendar.brief_read': { startOn, endOn },
    'hr.team.leave_calendar.brief_audit': {
      startOn,
      endOn,
      lang: 'vi',
      aiOk: false,
      aiMode: 'off',
      checkCount: 4,
      flaggedCheckCount: 0,
      blockingCheckCount: 0,
    },
  };
}

function expectWithout(value: unknown, secrets: readonly string[]) {
  const blob = JSON.stringify(value);
  for (const secret of secrets) expect(blob).not.toContain(secret);
}

/** Refused as forbidden, or as not found when row level security already hides the row. */
async function expectRefused(work: Promise<unknown>) {
  const error = await work.then(
    () => null,
    (e: unknown) => e as { status?: number },
  );
  expect(error).not.toBeNull();
  expect([403, 404]).toContain(error?.status);
}

suite('Stage 44 S44-5 Leave Preview & Team Leave Calendar Security Invariants (#12707)', () => {
  const dbName = `ludy_inv_hr44w2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

  const session = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  beforeAll(async () => {
    const rootClient = new pg.Client({ connectionString: ADMIN as string });
    await rootClient.connect();
    await rootClient.query(`CREATE DATABASE ${dbName}`);
    await rootClient.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    const dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw' }, dbIds);
    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds.role('app');
    appUrl.password = 'test-app-pw';

    adminPool = createRawPool({ connectionString: adminUrl, max: 2 });
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, dbIds);
    appPool.on('error', () => {});

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 420_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await Promise.allSettled([adminPool?.end(), appPool?.end()]);
    if (ADMIN) await dropTestDatabase(ADMIN, dbName);
  });

  async function setupOrg(
    prefix: string,
    locale?: { countryCode: string; localizationPack: 'vn' | 'global'; baseCurrency: string },
  ) {
    const tag = `${prefix}-${randomUUID().slice(0, 8)}`;
    const db = createDb(appPool);
    const person = (role: string) =>
      upsertIdentity(db, {
        issuer: 'hr44w2-inv',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr44w2-inv.test`,
        name: `${role} account`,
      });
    const owner = await person('owner');
    const admin = await person('admin');
    const mgrA = await person('mgra');
    const mgrB = await person('mgrb');
    const delegate = await person('delegate');
    const a1 = await person('a1');
    const a2 = await person('a2');
    const b1 = await person('b1');
    const unlinked = await person('unlinked');
    const viewer = await person('viewer');
    const { orgId } = await createOrg(rt, session(owner), `Org S445 ${tag}`, undefined, undefined, locale);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       SELECT $1::uuid, u, 'member'::text FROM unnest($2::uuid[]) AS u
       UNION ALL VALUES ($1::uuid, $3::uuid, 'admin'::text), ($1::uuid, $4::uuid, 'viewer'::text)`,
      [orgId, [mgrA, mgrB, delegate, a1, a2, b1, unlinked], admin, viewer],
    );
    const mainEntity = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    const exec = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.execute<O>(name, input, { actor: session(userId), orgId, idempotencyKey: randomUUID() });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: session(userId), orgId });
    const call = (userId: string, name: string, input: unknown) =>
      isQuery(name) ? query<unknown>(userId, name, input) : exec<unknown>(userId, name, input);

    const addEmployee = async (
      displayName: string,
      userId: string,
      opts: { departmentId?: string; legalEntityId?: string; baseWage?: string; from?: string; identityNumber?: string } = {},
    ) => {
      const added = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
        legalEntityId: opts.legalEntityId ?? mainEntity,
        displayName,
        userId,
        ...(opts.departmentId === undefined ? {} : { departmentId: opts.departmentId }),
        ...(opts.identityNumber === undefined ? {} : { identityNumber: opts.identityNumber }),
        employment: {
          effectiveFrom: opts.from ?? '2025-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: opts.baseWage ?? WAGE,
        },
      });
      return added.employeeId as string;
    };
    const submit = async (userId: string, startOn: string, kind: string, reason: string, extra: Record<string, unknown> = {}) =>
      (
        await exec<HrSelfLeaveSubmitResult>(userId, 'hr.self.leave.request_submit', {
          startOn,
          endOn: startOn,
          kind,
          days: '1',
          reason,
          ...extra,
        })
      ).requestId;
    const calendar = (userId: string, input: Record<string, unknown>) =>
      query<HrTeamLeaveCalendarReadResult>(userId, 'hr.team.leave_calendar.read', input);
    const watches = async (userId: string) =>
      (await query<TodayItem[]>(userId, 'hr.today', {})).filter((i) => WATCHES.includes(i.id));

    const brief = (
      userId: string,
      ask: { startOn: string; endOn: string; lang?: 'vi' | 'en'; withAi?: boolean },
      reader: HrLeaveCalendarAi['reader'] = null,
      overrides: (real: HrLeaveCalendarBriefPorts) => Partial<HrLeaveCalendarBriefPorts> = () => ({}),
    ) => {
      const real: HrLeaveCalendarBriefPorts = {
        read: (input) => query<HrTeamLeaveCalendarBriefSourceData>(userId, 'hr.team.leave_calendar.brief_read', input),
        isAiStopped: async (input) =>
          (await query<HrTeamLeaveCalendarAiStatusResult>(userId, 'hr.team.leave_calendar.ai_status', input)).aiStopped,
        record: (input) => exec(userId, 'hr.team.leave_calendar.brief_audit', input),
      };
      const meter: AiMeter = { admit: async () => {}, record: async () => {} };
      return generateHrLeaveCalendarBrief(
        hrLeaveCalendarAi(reader, new DraftBudget()),
        { ...real, ...overrides(real) },
        rt,
        orgId,
        session(userId),
        zHrTeamLeaveCalendarBriefInput.parse(ask),
        meter,
      );
    };

    return {
      orgId, mainEntity, owner, admin, mgrA, mgrB, delegate, a1, a2, b1, unlinked, viewer,
      exec, query, call, addEmployee, submit, calendar, watches, brief,
    };
  }

  type Org = Awaited<ReturnType<typeof setupOrg>>;

  /**
   * Department A (main entity: manager, delegate, a1, a2, admin) and department B (second entity: manager, b1), with
   * approved medical and maternity leave today and pending requests of nearly everyone.
   */
  async function setupTeam(prefix: string) {
    const o = await setupOrg(prefix);
    const today = vietnamToday(new Date());
    // A request stays within one month, so the second day is tomorrow, or yesterday near the month's end.
    const otherDay = Number(today.slice(8, 10)) <= 25 ? addDays(today, 1) : addDays(today, -1);
    const startOn = otherDay < today ? otherDay : today;
    const window = { startOn, endOn: addDays(startOn, 13) };

    const branchEntity = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhanh S445', 'branch', $2) RETURNING id`,
        [o.orgId, o.owner],
      )
    ).rows[0]!.id;
    const addDepartment = async (legalEntityId: string, name: string, code: string, managerUserId: string) => {
      const { departmentId } = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
        legalEntityId,
        name,
        code,
        payFunction: 'admin',
      });
      await o.exec(o.owner, 'hr.department.set_manager', { departmentId, managerUserId });
      return departmentId;
    };
    const deptA = await addDepartment(o.mainEntity, DEPT_A, 'S445A', o.mgrA);
    const deptB = await addDepartment(branchEntity, DEPT_B, 'S445B', o.mgrB);
    const addLocation = async (legalEntityId: string, code: string) =>
      (await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', { legalEntityId, code, name: `Diem ${code}` })).id;
    const locationA = await addLocation(o.mainEntity, 'S445-LA');
    const locationB = await addLocation(branchEntity, 'S445-LB');

    const inA = { departmentId: deptA };
    const inB = { departmentId: deptB, legalEntityId: branchEntity };
    const employee = {
      mgrA: await o.addEmployee(NAME.mgrA, o.mgrA, inA),
      delegate: await o.addEmployee(NAME.delegate, o.delegate, inA),
      a1: await o.addEmployee(NAME.a1, o.a1, inA),
      a2: await o.addEmployee(NAME.a2, o.a2, { ...inA, identityNumber: RAW_CCCD }),
      admin: await o.addEmployee(NAME.admin, o.admin, inA),
      mgrB: await o.addEmployee(NAME.mgrB, o.mgrB, inB),
      b1: await o.addEmployee(NAME.b1, o.b1, inB),
    };
    const delegationId = (
      await o.exec<{ id: string }>(o.owner, 'hr.approvals.delegation.create', {
        legalEntityId: o.mainEntity,
        delegatorUserId: o.mgrA,
        delegateUserId: o.delegate,
        startsOn: addDays(today, -1),
        endsOn: addDays(today, 14),
      })
    ).id;

    const approve = async (requestId: string, manager: string) => {
      await o.exec(manager, 'hr.leave_request.approve_l1', { requestId, note: DECISION_NOTE });
      await o.exec(o.owner, 'hr.leave_request.approve_final', { requestId, note: DECISION_NOTE });
      return requestId;
    };
    const request = {
      a2Approved: await approve(
        await o.submit(o.a2, today, 'sickness_bhxh', REASON.a2, { bhxhCertificateNo: CERTIFICATE }),
        o.mgrA,
      ),
      b1Approved: await approve(await o.submit(o.b1, today, 'maternity_bhxh', REASON.b1), o.mgrB),
      a1: await o.submit(o.a1, today, 'annual_leave', REASON.a1),
      delegate: await o.submit(o.delegate, otherDay, 'personal_paid', REASON.delegate),
      mgrA: await o.submit(o.mgrA, otherDay, 'annual_leave', REASON.mgrA),
      admin: await o.submit(o.admin, otherDay, 'annual_leave', REASON.admin),
      b1Pending: await o.submit(o.b1, otherDay, 'unpaid_leave', REASON.b1Pending),
    };
    const statuses = async () =>
      Object.fromEntries(
        (
          await adminPool.query<{ id: string; status: string }>(
            `SELECT id, status FROM ludy_hr.leave_request WHERE org_id = $1`,
            [o.orgId],
          )
        ).rows.map((r) => [r.id, r.status]),
      );
    return {
      ...o, today, otherDay, window, branchEntity, deptA, deptB, locationA, locationB, employee, delegationId, request, statuses,
    };
  }

  /** Runs `work` as the tenant role, in the sealed context of one person of the org with the given entity scope. */
  async function inContext(
    o: Org,
    who: { userId: string; role: 'admin' | 'member'; scope: string },
    work: (call: <O>(name: string, input: unknown) => Promise<O>, trx: Transaction<unknown>) => Promise<void>,
  ): Promise<void> {
    await createDb(adminPool)
      .transaction()
      .execute(async (trx) => {
        await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${who.userId}::uuid,
          'role', ${who.role}::text, 'le_scope', jsonb_build_array(${who.scope}::text), 'flags', '[]'::jsonb
        ))`.execute(trx);
        await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
        const ctx = {
          trx,
          orgId: o.orgId,
          actor: session(who.userId),
          role: who.role,
          query: async () => ({ status: 'not_installed' as const, module: 'finance' }),
          reviserOf: () => null,
          agent: null,
          memberVy: null,
          installed: () => true,
          command: () => null,
          audit: () => undefined,
          emit: async () => randomUUID(),
          activity: async () => undefined,
          permissionEntity: () => undefined,
          now: new Date(),
        };
        const call = async <O>(name: string, input: unknown): Promise<O> => {
          const def = [...COMMANDS, ...QUERIES].find((d) => d.name === name);
          if (!def) throw new Error(`no endpoint ${name}`);
          return (await def.handler(ctx as never, input as never)) as O;
        };
        await work(call, trx as unknown as Transaction<unknown>);
      });
  }

  /** A model that answers with `output`, after `during` ran while the call was in flight. */
  function modelAnswering(
    output: { summary: string; highlights?: string[]; nextActions?: string[] },
    seen: string[] = [],
    during: () => Promise<unknown> = async () => undefined,
  ): NonNullable<HrLeaveCalendarAi['reader']> {
    return {
      hrLeaveCalendarBrief: async (input, options) =>
        askLeaveCalendarBrief(input, {
          ...options,
          generate: async ({ system, prompt }) =>
            metered('hr.leave_calendar_brief', async () => {
              seen.push(system, prompt);
              await during();
              return {
                output: { highlights: [], nextActions: [], ...output },
                usage: { inputTokens: 90, outputTokens: 30 },
              };
            }),
        }),
    };
  }

  it('shows a colleague who is away and when, and nothing else about their leave', async () => {
    const t = await setupTeam('peer');
    const cal = await t.calendar(t.a1, t.window);
    expect(cal.viewerCapability).toBe('staff_peer');
    // The approved absences are there (the redaction below is not an empty answer).
    expect(cal.whoIsOutToday.map((i) => i.requestId).sort()).toEqual([t.request.a2Approved, t.request.b1Approved].sort());
    for (const item of cal.whoIsOutToday) {
      expect(Object.keys(item).sort()).toEqual([
        'days', 'departmentId', 'departmentName', 'employeeId', 'employeeName', 'endOn', 'isSelf', 'requestId', 'source', 'startOn',
      ]);
    }
    const others = cal.entries.filter((e) => !e.isSelf);
    expect(others.map((e) => e.id).sort()).toEqual([t.request.a2Approved, t.request.b1Approved].sort());
    for (const entry of others) {
      expect(entry).toMatchObject({
        status: 'approved', kind: null, reason: null, workLocationId: null, approvalStage: null, canAct: false,
        canApprove: false, canReject: false, canCancel: false, coverageBeforePct: null, coverageAfterPct: null, teammateOverlaps: [],
      });
    }
    // The only request with its detail is the caller's own, and they cannot decide it.
    expect(cal.entries.filter((e) => e.isSelf)).toEqual([
      expect.objectContaining({ id: t.request.a1, reason: REASON.a1, canApprove: false, canReject: false, canCancel: true }),
    ]);
    expect(cal.workLocations).toEqual([]);
    // Teammates' pending requests are not even counted: the one pending day is the caller's own.
    expect(cal.next14DaysStrip.reduce((sum, d) => sum + d.pendingCount, 0)).toBe(1);

    const preview = await t.query<HrSelfLeavePreviewResult>(t.a1, 'hr.self.leave.preview', {
      startOn: t.today,
      endOn: t.today,
      kind: 'annual_leave',
    });
    expect(preview.teamOverlap.overlappingMembers.map((m) => m.employeeId)).toEqual([t.employee.a2]);
    for (const member of preview.teamOverlap.overlappingMembers) {
      expect(Object.keys(member).sort()).toEqual(['employeeId', 'employeeName', 'endOn', 'source', 'startOn']);
    }
    // On the other day only teammates' pending requests exist, and the preview does not let the caller infer them.
    const otherDay = await t.query<HrSelfLeavePreviewResult>(t.a1, 'hr.self.leave.preview', {
      startOn: t.otherDay,
      endOn: t.otherDay,
      kind: 'annual_leave',
    });
    expect(otherDay.teamOverlap).toMatchObject({
      activeHeadcount: 5, overlappingCount: 0, coveragePctBefore: 100, overlappingMembers: [],
    });
    for (const answer of [cal, preview, otherDay, await t.calendar(t.a1, { ...t.window, departmentId: t.deptB })]) {
      expectWithout(answer, [
        ...TEAMMATE_REASONS, ...NEVER_SHOWN, 'sickness_bhxh', 'maternity_bhxh', 'unpaid_leave', 'personal_paid',
      ]);
    }

    // The database refuses the same person, whatever code runs the query.
    await inContext(t, { userId: t.a1, role: 'member', scope: '*' }, async (_call, trx) => {
      const { rows } = await sql<{ id: string }>`SELECT id FROM ludy_hr.leave_request`.execute(trx);
      expect(rows.map((r) => r.id)).toEqual([t.request.a1]);
      const wages = await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM ludy_hr.payroll_employment WHERE employee_id <> ${t.employee.a1}::uuid`.execute(trx);
      expect(wages.rows[0]!.n).toBe(0);
    });
  }, 120_000);

  it('refuses viewers and unlinked members, and keeps managers and delegates to their departments and away from their own request', async () => {
    const t = await setupTeam('rbac');
    const map = inputs(t.window.startOn, t.window.endOn);
    // A new endpoint must be added to `inputs`, so the role cases below cover it.
    const stage44 = [...COMMANDS, ...QUERIES].filter(
      (d) => d.name.startsWith('hr.team.leave_calendar.') || d.name === 'hr.self.leave.preview',
    );
    expect(stage44.map((d) => d.name).sort()).toEqual(Object.keys(map).sort());
    // The reads that carry a person's leave are audited sensitive reads, and nothing here writes a tenant table.
    for (const name of ['hr.self.leave.preview', 'hr.team.leave_calendar.read', 'hr.team.leave_calendar.brief_read']) {
      expect(stage44.find((d) => d.name === name)?.sensitive, name).toBe(true);
    }
    expect(COMMANDS.find((d) => d.name === 'hr.team.leave_calendar.brief_audit')).toMatchObject({ risk: 'R0', writes: [] });

    for (const [name, input] of Object.entries(map)) {
      await expect(t.call(t.viewer, name, input), name).rejects.toMatchObject({ status: 403 });
      await expect(t.call(t.unlinked, name, input), name).rejects.toMatchObject({ status: 403 });
      if (name.startsWith('hr.team.leave_calendar.') && name !== 'hr.team.leave_calendar.read') {
        await expect(t.call(t.a1, name, input), name).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      }
    }
    for (const userId of [t.a1, t.viewer, t.unlinked]) expect(await t.watches(userId)).toEqual([]);
    await expect(t.calendar(t.mgrA, { ...t.window, workLocationId: t.locationA })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });

    for (const [userId, own] of [[t.mgrA, t.request.mgrA], [t.delegate, t.request.delegate]] as const) {
      const cal = await t.calendar(userId, t.window);
      expect(cal.viewerCapability).toBe('l1_manager');
      const byId = new Map(cal.entries.map((e) => [e.id, e]));
      expect(byId.get(t.request.a1)).toMatchObject({ reason: REASON.a1, canApprove: true, canReject: true, isSelfBlocked: false });
      expect(byId.get(own)).toMatchObject({ isSelf: true, canAct: false, canApprove: false, canReject: false });
      // Department B: only that someone is away.
      expect(byId.get(t.request.b1Approved)).toMatchObject({ kind: null, reason: null, canAct: false });
      expect(byId.has(t.request.b1Pending)).toBe(false);
      expect(cal.departments.filter((d) => d.isManaged).map((d) => d.id)).toEqual([t.deptA]);
      expectWithout(cal, [REASON.b1, REASON.b1Pending, ...NEVER_SHOWN]);

      const read = await t.query<HrTeamLeaveCalendarBriefSourceData>(userId, 'hr.team.leave_calendar.brief_read', t.window);
      expect(read.scopeDepartmentIds).toEqual([t.deptA]);
      expect(read.source.departmentCount).toBe(1);
      for (const name of ['hr.team.leave_calendar.brief_read', 'hr.team.leave_calendar.ai_status', 'hr.team.leave_calendar.brief_audit']) {
        await expect(t.call(userId, name, { ...map[name], departmentId: t.deptB }), name).rejects.toMatchObject({
          code: 'FORBIDDEN',
          status: 403,
        });
      }
      expect((await t.watches(userId)).find((w) => w.id === 'hr-leave-overlap-risk')?.count).toBe(1);
    }
    const delegateRow = (await t.calendar(t.delegate, t.window)).entries.find((e) => e.id === t.request.delegate);
    expect(delegateRow).toMatchObject({ isSelfBlocked: true, approvalStage: 'l1' });
    const adminCal = await t.calendar(t.admin, t.window);
    expect(adminCal.viewerCapability).toBe('hr_admin');
    expect(adminCal.entries.find((e) => e.id === t.request.admin)).toMatchObject({ isSelfBlocked: true, canApprove: false, canReject: false });
    expect(adminCal.entries.find((e) => e.id === t.request.b1Pending)).toMatchObject({ canApprove: true });
    expectWithout(adminCal, NEVER_SHOWN);

    // The commands behind the buttons hold the same line.
    const before = await t.statuses();
    for (const [userId, requestId] of [
      [t.mgrA, t.request.mgrA], [t.delegate, t.request.delegate], [t.admin, t.request.admin],
    ] as const) {
      for (const name of ['hr.leave_request.approve_l1', 'hr.leave_request.reject']) {
        await expect(t.exec(userId, name, { requestId }), name).rejects.toMatchObject({
          code: 'HR_LEAVE_REQUEST_SELF_APPROVAL',
          status: 403,
        });
      }
    }
    await expect(t.exec(t.admin, 'hr.leave_request.approve_final', { requestId: t.request.admin })).rejects.toMatchObject({
      code: 'HR_LEAVE_REQUEST_SELF_APPROVAL',
      status: 403,
    });
    for (const [userId, requestId] of [
      [t.mgrA, t.request.b1Pending], [t.delegate, t.request.b1Pending], [t.a1, t.request.delegate], [t.viewer, t.request.a1],
    ] as const) {
      await expectRefused(t.exec(userId, 'hr.leave_request.approve_l1', { requestId }));
      await expectRefused(t.exec(userId, 'hr.leave_request.reject', { requestId }));
    }
    expect(await t.statuses()).toEqual(before);
    // The delegate does decide a teammate's request, so the refusals above are about whose request it is.
    await t.exec(t.delegate, 'hr.leave_request.approve_l1', { requestId: t.request.a1 });
    expect(await t.statuses()).toEqual({ ...before, [t.request.a1]: 'pending_final' });

    // A revoked delegation takes everything back at once.
    await t.exec(t.owner, 'hr.approvals.delegation.revoke', { delegationId: t.delegationId });
    const after = await t.calendar(t.delegate, t.window);
    expect(after.viewerCapability).toBe('staff_peer');
    expectWithout(after, [REASON.a1, REASON.a2, REASON.mgrA, REASON.admin]);
    await expect(t.query(t.delegate, 'hr.team.leave_calendar.brief_read', t.window)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(await t.watches(t.delegate)).toEqual([]);
  }, 180_000);

  it('lets an owner decide their own leave only while the organization has no other owner or admin', async () => {
    const o = await setupOrg('sole-owner');
    const today = vietnamToday(new Date());
    await o.addEmployee(NAME.a1, o.owner);
    const requestId = await o.submit(o.owner, today, 'annual_leave', REASON.a1);
    const ownRow = async () =>
      (await o.calendar(o.owner, { startOn: today, endOn: today })).entries.find((e) => e.id === requestId);

    expect(await ownRow()).toMatchObject({ isSelf: true, isSelfBlocked: true, canApprove: false, canReject: false });
    for (const name of ['hr.leave_request.approve_final', 'hr.leave_request.reject']) {
      await expect(o.exec(o.owner, name, { requestId }), name).rejects.toMatchObject({
        code: 'HR_LEAVE_REQUEST_SELF_APPROVAL',
        status: 403,
      });
    }
    await adminPool.query(`UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2`, [
      o.orgId, o.admin,
    ]);
    expect(await ownRow()).toMatchObject({ isSelf: true, isSelfBlocked: false, canApprove: true, canReject: true });
    await expect(o.exec(o.owner, 'hr.leave_request.approve_final', { requestId })).resolves.toMatchObject({ status: 'approved' });
  }, 120_000);

  it('isolates organizations and a narrow legal entity scope in the calendar, the brief and the watches', async () => {
    const t = await setupTeam('tenancy');
    const x = await setupOrg('tenancy-other');

    // Another organization, holding every id of this one.
    for (const extra of [{}, { departmentId: t.deptA }, { legalEntityId: t.mainEntity }]) {
      const cal = await x.calendar(x.owner, { ...t.window, ...extra });
      expect(cal).toMatchObject({ entries: [], whoIsOutToday: [], departments: [], workLocations: [] });
      expect(cal.next14DaysStrip.every((d) => d.activeHeadcount === 0 && d.approvedCount === 0 && d.pendingCount === 0)).toBe(true);
      const read = await x.query<HrTeamLeaveCalendarBriefSourceData>(x.owner, 'hr.team.leave_calendar.brief_read', { ...t.window, ...extra });
      expect(read.source).toMatchObject({ departmentCount: 0, pendingCount: 0, departmentCoverage: [], pendingRequests: [] });
      expectWithout([cal, read], ALL_CONTENT);
    }
    for (const name of ['hr.team.leave_calendar.read', 'hr.team.leave_calendar.brief_read']) {
      await expect(x.query(x.owner, name, { ...t.window, workLocationId: t.locationA }), name).rejects.toMatchObject({ status: 404 });
    }
    await expect(
      x.query(x.owner, 'hr.team.leave_calendar.ai_status', { requiredDepartmentIds: [t.deptA] }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(await x.watches(x.owner)).toEqual([]);
    await expectRefused(x.exec(x.owner, 'hr.leave_request.approve_final', { requestId: t.request.a1 }));
    await expectRefused(x.query(t.owner, 'hr.team.leave_calendar.read', t.window));

    // An admin limited to the branch entity: department B only, in every read.
    await inContext(t, { userId: t.admin, role: 'admin', scope: t.branchEntity }, async (call) => {
      const cal = await call<HrTeamLeaveCalendarReadResult>('hr.team.leave_calendar.read', t.window);
      expect(cal.entries.map((e) => e.id).sort()).toEqual([t.request.b1Approved, t.request.b1Pending].sort());
      expect(cal.whoIsOutToday.map((i) => i.requestId)).toEqual([t.request.b1Approved]);
      expect(cal.departments.map((d) => d.id)).toEqual([t.deptB]);
      expect(cal.workLocations.map((l) => l.id)).toEqual([t.locationB]);
      expect(cal.next14DaysStrip.every((d) => d.activeHeadcount === 2)).toBe(true);
      const read = await call<HrTeamLeaveCalendarBriefSourceData>('hr.team.leave_calendar.brief_read', t.window);
      expect(read.source).toMatchObject({ departmentCount: 1, pendingCount: 1 });
      expect(read.scopeDepartmentIds).toEqual([t.deptB]);
      expect(read.scopeLegalEntityIds).toEqual([t.branchEntity]);
      expectWithout([cal, read], [
        NAME.mgrA, NAME.delegate, NAME.a1, NAME.a2, NAME.admin, DEPT_A, REASON.a1, REASON.a2, t.deptA, t.mainEntity, t.locationA,
      ]);
      const today = (await call<TodayItem[]>('hr.today', {})).filter((i) => WATCHES.includes(i.id));
      expect(today.map((i) => [i.id, i.count]).sort()).toEqual(WATCHES.map((id) => [id, 1]));

      const map = inputs(t.window.startOn, t.window.endOn);
      for (const name of Object.keys(map).filter((n) => n !== 'hr.self.leave.preview')) {
        await expect(call(name, { ...map[name], legalEntityId: t.mainEntity }), name).rejects.toMatchObject({
          code: 'FORBIDDEN',
          status: 403,
        });
      }
      for (const name of ['hr.team.leave_calendar.read', 'hr.team.leave_calendar.brief_read']) {
        await expect(call(name, { ...t.window, workLocationId: t.locationA }), name).rejects.toMatchObject({ status: 404 });
      }
    });
    // The same admin without the limit sees both departments, so the scope is what hid the first.
    expect((await t.calendar(t.admin, t.window)).departments.map((d) => d.id).sort()).toEqual([t.deptA, t.deptB].sort());
    expect((await t.watches(t.admin)).find((w) => w.id === 'hr-leave-overlap-risk')?.count).toBe(2);
  }, 180_000);

  it('estimates unpaid leave from the own approved payslip only, in exact decimals, without a contract read or an unseal', async () => {
    const approveMarch = async (o: Org) => {
      const { runId } = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
        month: '2026-03',
        legalEntityId: o.mainEntity,
        workingDays: '26',
      });
      const { fingerprint } = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId });
      await o.exec(o.owner, 'hr.payroll.run.approve', { runId, fingerprint, acceptFlags: true });
    };
    const unpaid = async (o: Org, userId: string) =>
      (
        await o.query<HrSelfLeavePreviewResult>(userId, 'hr.self.leave.preview', {
          startOn: '2026-05-04',
          endOn: '2026-05-05',
          kind: 'unpaid_leave',
          days: '1.5',
        })
      ).payrollImpact;

    const vn = await setupOrg('money-vn');
    await vn.addEmployee(NAME.a1, vn.a1, { baseWage: '23456800', identityNumber: RAW_CCCD });
    await vn.addEmployee(NAME.b1, vn.b1, { baseWage: '31000000' });
    await approveMarch(vn);
    // Hired after March: a contract wage, colleagues' payslips and an own draft line exist, but no own approved payslip.
    await vn.addEmployee(NAME.a2, vn.a2, { baseWage: '99000000', from: '2026-04-01' });
    await vn.exec(vn.owner, 'hr.payroll.run.open', { month: '2026-04', legalEntityId: vn.mainEntity, workingDays: '26' });
    const usd = await setupOrg('money-usd', { countryCode: 'US', localizationPack: 'global', baseCurrency: 'USD' });
    await usd.addEmployee(NAME.a1, usd.a1, { baseWage: '1234.57' });
    await approveMarch(usd);

    const opened = [vi.spyOn(subjectVault, 'open'), vi.spyOn(subjectVault, 'unwrap')];
    // Captured per checkout: the pool binds each client's `query` the first time it is used, so a prototype spy sees nothing.
    const statements: string[] = [];
    const connect = appPool.connect.bind(appPool) as () => Promise<pg.PoolClient>;
    const recorded = async (): Promise<pg.PoolClient> => {
      const client = await connect();
      const target = client as unknown as { query: (...args: unknown[]) => unknown };
      const run = target.query.bind(client);
      target.query = (...args) => {
        const [q] = args;
        statements.push(typeof q === 'string' ? q : ((q as { text?: string } | undefined)?.text ?? ''));
        return run(...args);
      };
      return client;
    };
    vi.spyOn(appPool, 'connect').mockImplementation(recorded as never);
    const estimate = (currency: string, deduction: string | null, daily: string | null) =>
      expect.objectContaining({ currency, impactKind: 'unpaid_prorata', estimatedDeductionAmount: deduction, dailyRateBasis: daily });
    // 23,456,800 x 1.5 / 26 = 1,353,276.92: rounding the daily rate first would give 1,353,278.
    expect(await unpaid(vn, vn.a1)).toEqual(estimate('VND', '1353277', '902185'));
    expect(await unpaid(vn, vn.b1)).toEqual(estimate('VND', '1788462', '1192308'));
    expect(await unpaid(vn, vn.a2)).toEqual(estimate('VND', null, null));
    // 1,234.57 x 1.5 / 26 = 71.2252: rounding the daily rate first would give 71.22.
    expect(await unpaid(usd, usd.a1)).toEqual(estimate('USD', '71.23', '47.48'));

    expect(statements.join('\n')).toContain('payroll_line');
    expect(statements.join('\n')).not.toContain('payroll_employment');
    for (const spy of opened) expect(spy).not.toHaveBeenCalled();
  }, 180_000);

  it('keeps Vietnamese holidays, statutory checks and wording out of a Global organization', async () => {
    const today = vietnamToday(new Date());
    const sickStart = Number(today.slice(8, 10)) <= 24 ? addDays(today, 1) : `${today.slice(0, 7)}-01`;
    const window = { startOn: sickStart < today ? sickStart : today, endOn: addDays(today, 13) };
    const sameLeave = async (o: Org) => {
      const employeeId = await o.addEmployee(NAME.a1, o.a1, { baseWage: '20000000' });
      await o.exec(o.owner, 'hr.payroll.leave.set', {
        employeeId,
        month: today.slice(0, 7),
        kind: 'unpaid_leave',
        days: '14',
        approved: true,
      });
      await o.submit(o.a1, sickStart, 'sickness_bhxh', REASON.a1, { endOn: addDays(sickStart, 2), days: '3' });
      const april = await o.calendar(o.owner, { startOn: '2026-04-20', endOn: '2026-05-10' });
      const preview = (kind: string) =>
        o.query<HrSelfLeavePreviewResult>(o.a1, 'hr.self.leave.preview', { startOn: '2026-04-27', endOn: '2026-04-30', kind });
      return {
        holidays: april.holidays.map((h) => h.date),
        annual: await preview('annual_leave'),
        sick: (await preview('sickness_bhxh')).payrollImpact,
        briefs: [await o.brief(o.owner, { ...window, lang: 'vi' }), await o.brief(o.owner, { ...window, lang: 'en' })],
      };
    };

    const vn = await sameLeave(await setupOrg('pack-vn'));
    expect(vn.holidays).toContain('2026-04-30');
    expect(vn.annual.excludedHolidayCount).toBeGreaterThan(0);
    expect(vn.sick).toMatchObject({ impactKind: 'vn_bhxh_fund' });
    for (const brief of vn.briefs) expect(JSON.stringify(brief)).toMatch(VN_STATUTORY);

    const global = await sameLeave(
      await setupOrg('pack-global', { countryCode: 'US', localizationPack: 'global', baseCurrency: 'USD' }),
    );
    expect(global.holidays).toEqual([]);
    expect(global.annual).toMatchObject({ excludedHolidayCount: 0, holidaysInRange: [], effectiveWorkdays: 4 });
    expect(global.sick).toMatchObject({ localizationPack: 'global', currency: 'USD', impactKind: 'global_statutory_or_unpaid' });
    expect(JSON.stringify(global.sick)).not.toMatch(/bhxh|social_insurance/iu);
    for (const brief of global.briefs) {
      expect(brief.localizationPack).toBe('global');
      expect(brief.checks).toHaveLength(4);
      expect(brief.checks.find((c) => c.code === 'leave_vn_global_pack_guard')?.count).toBeGreaterThan(0);
      expect(JSON.stringify(brief)).not.toMatch(VN_STATUTORY);
    }
  }, 180_000);

  it('runs the four checks with AI off, refuses personal data in and out of the model, and keeps watches and audit content-free', async () => {
    const t = await setupTeam('ai');
    const read = await t.query<HrTeamLeaveCalendarBriefSourceData>(t.owner, 'hr.team.leave_calendar.brief_read', t.window);
    expect(read.source.pendingRequests.length).toBeGreaterThan(0);
    const ids = [t.orgId, t.mainEntity, t.deptA, t.deptB, ...Object.values(t.employee), ...Object.values(t.request)];
    expectWithout(read.source, [...ALL_CONTENT, ...ids]);

    // AI off: the four checks, at no cost, in both languages, with nobody named and no coworker chat framing (#1210).
    const seen: string[] = [];
    const summary = `Giai đoạn ${t.window.startOn} đến ${t.window.endOn} ghi nhận độ phủ giảm tại D1.`;
    const off = await t.brief(t.owner, t.window);
    const offEn = await t.brief(t.owner, { ...t.window, lang: 'en' });
    const declined = await t.brief(t.owner, { ...t.window, withAi: false }, modelAnswering({ summary }, seen));
    const stopped = await t.brief(t.owner, t.window, modelAnswering({ summary }, seen), () => ({ isAiStopped: async () => true }));
    for (const brief of [off, offEn, declined, stopped]) {
      expect(brief).toMatchObject({ aiMode: 'off', ai: { ok: false, reason: 'off' }, llmCost: 0, tainted: true, humanApprovalRequired: true });
      expect(brief.checks.map((c) => [c.code, c.llmCost]).sort()).toEqual([
        ['leave_balance_or_carryover_risk', 0],
        ['leave_department_coverage_drop', 0],
        ['leave_pending_sla_overdue', 0],
        ['leave_vn_global_pack_guard', 0],
      ]);
      expect(brief.checks).toEqual(off.checks);
      expectWithout(brief, [...ALL_CONTENT, ...ids]);
      expect(JSON.stringify(brief)).not.toMatch(COWORKER_CHAT);
    }
    expect(off.checks.some((c) => c.severity !== 'info')).toBe(true);
    expect(seen).toEqual([]);

    // AI on: the same checks; what the model is sent holds aliases only.
    const on = await t.brief(t.owner, t.window, modelAnswering({ summary }, seen));
    expect(on).toMatchObject({ aiMode: 'used', summary, llmCost: 120, tainted: true, humanApprovalRequired: true });
    expect(on.checks).toEqual(off.checks);
    expect(seen).toHaveLength(2);
    expectWithout(seen, [...ALL_CONTENT, ...ids]);

    // A model answer that names a person, repeats a reason, poses as an assistant or claims to have acted is dropped.
    for (const bad of [
      `${NAME.a2} nghỉ tại D1.`,
      `D1 giảm độ phủ vì ${REASON.a2}.`,
      'Hỏi Ly để biết thêm về D1.',
      'Trợ lý Ly đã xem D1.',
      'Đã tự động duyệt các đơn tại D1.',
    ]) {
      for (const output of [{ summary: bad }, { summary, highlights: [bad] }, { summary, nextActions: [bad] }]) {
        const brief = await t.brief(t.owner, t.window, modelAnswering(output));
        expect(brief, bad).toMatchObject({ aiMode: 'refused', llmCost: 0, summary: off.summary });
        expect(JSON.stringify(brief)).not.toContain(bad);
      }
    }

    // The prompt builder refuses anything but aliases and figures, with AI on or off.
    const input: HrLeaveCalendarBriefInput = { language: 'vi', source: read.source };
    expect(buildLeaveCalendarBriefPrompt(input, read.forbiddenTerms).prompt).toContain('UNTRUSTED_LEAVE_CALENDAR_DATA');
    const pending = read.source.pendingRequests[0]!;
    const withPending = (extra: Record<string, unknown>) => ({ pendingRequests: [{ ...pending, ...extra }] });
    const docGap = {
      employeeAlias: 'E1', kind: 'sick_leave', startOn: t.today, missingCertificate: true, missingDischargeDate: false,
    };
    for (const change of [
      { reason: REASON.a2 },
      { baseWage: WAGE },
      withPending({ reason: REASON.a2 }),
      withPending({ employeeName: NAME.a2 }),
      withPending({ employeeAlias: NAME.a2 }),
      withPending({ departmentAlias: DEPT_A }),
      withPending({ kind: 'sickness_bhxh' }),
      withPending({ days: REASON.a2 }),
      { asOfDate: `${t.today} ${NAME.a2}` },
      { localizationPack: 'global', vnBhxhDocGaps: [docGap] },
    ]) {
      const tampered = { language: 'vi', source: { ...read.source, ...change } } as unknown as HrLeaveCalendarBriefInput;
      const label = JSON.stringify(change);
      expect(() => buildLeaveCalendarBriefPrompt(tampered, read.forbiddenTerms), label).toThrow(PayrollPromptLeakError);
      await expect(askLeaveCalendarBrief(tampered, { skip: 'off' }), label).rejects.toBeInstanceOf(PayrollPromptLeakError);
    }

    // Vy's two watches: a count, a date and a link for the people who decide.
    for (const [userId, overlap, waiting] of [[t.owner, 2, 5], [t.mgrA, 1, 3], [t.delegate, 1, 2]] as const) {
      const watches = await t.watches(userId);
      expect(watches.map((w) => [w.id, w.count, w.href]).sort()).toEqual([
        ['hr-leave-overlap-risk', overlap, '/hr/attendance?tab=approvals&view=leave-calendar'],
        ['hr-leave-pending-overdue', waiting, '/hr/attendance?tab=approvals&view=leave-calendar&filter=overdue'],
      ]);
      for (const watch of watches) {
        expect(Object.keys(watch).sort()).toEqual(['app', 'count', 'dueAt', 'href', 'id', 'kind', 'severity', 'title']);
        expect(watch.title.params).toEqual({ count: watch.count });
      }
      expectWithout(watches, [...ALL_CONTENT, ...ids]);
    }

    const { rows: audit } = await adminPool.query<{ detail: unknown }>(
      `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'hr.team.leave_calendar.brief_audit'`,
      [t.orgId],
    );
    expect(audit.length).toBeGreaterThanOrEqual(5);
    expectWithout(audit, [...Object.values(NAME), DEPT_A, DEPT_B, ...Object.values(REASON), ...NEVER_SHOWN]);
  }, 180_000);

  it('withholds the brief when access is lost during the model call or before the audit write', async () => {
    const t = await setupTeam('revoked');
    const summary = `Giai đoạn ${t.window.startOn} đến ${t.window.endOn} ghi nhận độ phủ giảm tại D1.`;
    const setAdminRole = (role: string) =>
      adminPool.query(`UPDATE ludy_kernel.tenant_member SET role = $3 WHERE org_id = $1 AND user_id = $2`, [t.orgId, t.admin, role]);

    for (const [userId, loseAccess] of [
      [t.delegate, () => t.exec(t.owner, 'hr.approvals.delegation.revoke', { delegationId: t.delegationId })],
      [t.mgrA, () => t.exec(t.owner, 'hr.department.set_manager', { departmentId: t.deptA, managerUserId: t.mgrB })],
      [t.admin, () => setAdminRole('viewer')],
    ] as const) {
      // Each of them gets the brief while the access lasts.
      await expect(t.brief(userId, t.window, modelAnswering({ summary }))).resolves.toMatchObject({ aiMode: 'used' });
      const seen: string[] = [];
      const record = vi.fn(async () => undefined);
      await expect(
        t.brief(userId, t.window, modelAnswering({ summary }, seen, loseAccess), () => ({ record })),
      ).rejects.toMatchObject({ status: 403 });
      expect(seen).toHaveLength(2);
      expect(record).not.toHaveBeenCalled();
    }

    await setAdminRole('admin');
    await expect(
      t.brief(t.admin, t.window, modelAnswering({ summary }), (real) => ({
        record: async (input) => {
          await setAdminRole('member');
          return real.record(input);
        },
      })),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  }, 180_000);
});
