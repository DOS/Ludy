// SPDX-License-Identifier: AGPL-3.0-only
// Stage 43 S43-5 Wave 2 (#12522, docs/plan/payroll.md section 45):
// Self-contained PostgreSQL 17 security invariant suite for Job & Pay Changes and the Employee Lifecycle Timeline.
// 1. RBAC: member and viewer are refused (403) on every hr.job_pay_change.* endpoint and on hr.timeline.get; the
//    timeline carries no amount for a role without pay access or when the caller asks for none.
// 2. Approval: R3 with no agent path, a fresh second factor, no approval by the creator or by the person the change
//    is about, and terminal rows (applied, cancelled, rejected) locked in the database.
// 3. Tenancy: another org and a narrow le_scope reach no change; self, transitive, cross-entity and cross-org managers
//    are refused.
// 4. Global mode: no Vietnamese statutory check, cost or wording; Vietnam keeps its wage floor and insurance ceilings.
// 5. eSign and apply_due never write a second payroll_employment row in either order; erasure redacts the notes and
//    unlinks direct reports; org_purge leaves no row.
// 6. AI off: Ly's 5 checks at llmCost 0; the prompt builder refuses personal data; access revoked mid-call withholds the
//    brief; Vy's watches and the audit trail hold no amount and no personal data.
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql, type Transaction } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PayrollPromptLeakError, askJobPayChangeBrief, type AiMeter } from '@ludy/agent';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrAddendumEsignSyncResult,
  HrAddendumPdfResult,
  HrJobPayChangeApplyDueResult,
  HrJobPayChangeBriefAsk,
  HrJobPayChangeBriefAuditInput,
  HrJobPayChangeListResult,
  HrJobPayChangePreviewResult,
  HrJobPayChangeView,
  HrPayrollGuidedAiStatusResult,
  HrTimelineResult,
  HrWritten,
  TodayItem,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  contentGeneration,
  fileKey,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { hrCommands, hrQueries, type HrJobPayChangeBriefSourceData } from '@ludy/mod-hr';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import { generateHrJobPayChangeBrief, hrJobPayChangeAi, type HrJobPayChangeAi } from '../../src/hr-job-pay-change-ai.ts';
import { orgPurgeCommand, purgeOrg } from '../../src/org-purge.ts';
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
const DAY_MS = 24 * 60 * 60 * 1000;

const NAME = 'Tran Thi Invariant S435';
const RAW_CCCD = '079095434343';
const RAW_BANK = '19038888435435';
const OLD_TITLE = 'Chuc danh cu S435';
const TITLE = 'Bi thu mat S435';
const NOTE = 'Ghi chu rieng S435';
const DECISION_NOTE = 'Ly do duyet rieng S435';
const WAGE = '18437000';
const NEW_WAGE = '24519000';
const SECRETS = [NAME, RAW_CCCD, RAW_BANK, TITLE, NOTE, DECISION_NOTE, WAGE, NEW_WAGE, '@hr43w2-inv.test'];
const VN_STATUTORY = /BHXH|BHYT|BHTN|KPC[ĐD]|\bCCCD\b|M[ẫa]u 08|minimum wage|t[ốo]i thi[ểe]u v[ùu]ng|social insurance/iu;
const WATCHES = ['hr-job-pay-change-pending-approval', 'hr-job-pay-change-scheduled-due'];

interface Endpoint {
  readonly name: string;
  readonly handler: (ctx: never, input: never) => Promise<unknown>;
}
const COMMANDS = hrCommands as unknown as readonly Endpoint[];
const QUERIES = hrQueries as unknown as readonly Endpoint[];
const isQuery = (name: string): boolean => QUERIES.some((q) => q.name === name);

/** Runs `work` with `Date` pinned to 10:00 Vietnam time (`Asia/Ho_Chi_Minh`) on `dateIso`. */
async function withVietnamDate<T>(dateIso: string, work: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${dateIso}T03:00:00Z`));
  try {
    return await work();
  } finally {
    vi.useRealTimers();
  }
}

/** One valid input for every `hr.job_pay_change.*` endpoint; the first test fails when one is missing here. */
function inputs(employeeId: string, changeId: string): Record<string, Record<string, unknown>> {
  const draft = { employeeId, changeKind: 'raise', effectiveOn: '2030-11-01', newBaseWage: '21000000' };
  return {
    'hr.job_pay_change.preview': draft,
    'hr.job_pay_change.list': { employeeId },
    'hr.job_pay_change.brief_read': { changeId },
    'hr.job_pay_change.create': draft,
    'hr.job_pay_change.approve': { changeId },
    'hr.job_pay_change.reject': { changeId, decisionNote: 'No' },
    'hr.job_pay_change.cancel': { changeId },
    'hr.job_pay_change.apply_due': { changeId },
    'hr.job_pay_change.brief_audit': {
      changeId,
      lang: 'vi',
      aiOk: false,
      aiOutcome: 'off',
      checkCount: 5,
      flaggedCheckCount: 0,
      blockingCheckCount: 0,
    },
  };
}

function memoryStore(): BlobStore {
  const map = new Map<string, Uint8Array>();
  return {
    put: async (key, bytes) => {
      map.set(key, bytes);
      return contentGeneration(sha256Hex(bytes));
    },
    get: async (key) => {
      const got = map.get(key);
      if (!got) throw new Error(`missing blob ${key}`);
      return got;
    },
    delete: async (key) => {
      map.delete(key);
    },
  };
}

suite('Stage 43 S43-5 Job & Pay Change Security Invariants (#12522)', () => {
  const dbName = `ludy_inv_hr43w2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  const store = memoryStore();
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

  const session = (userId: string, mfaAgeSeconds: number | null = 0): UserActor =>
    mfaAgeSeconds === null
      ? { type: 'user', userId, aal: 'aal1', sessionId: randomUUID() }
      : {
          type: 'user',
          userId,
          aal: 'aal2',
          mfaAt: Math.floor(Date.now() / 1000) - mfaAgeSeconds,
          sessionId: randomUUID(),
        };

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
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const loginUrl = (role: 'app' | 'worker', password: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds.role(role);
      url.password = password;
      return url.toString();
    };

    adminPool = createRawPool({ connectionString: adminUrl, max: 2 });
    appPool = createDbPool({ connectionString: loginUrl('app', 'test-app-pw'), max: 4 }, dbIds);
    workerPool = createDbPool({ connectionString: loginUrl('worker', 'test-worker-pw'), max: 2 }, dbIds);
    for (const pool of [appPool, workerPool]) pool.on('error', () => {});

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...financeCommands, ...hrCommands, ...signCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries, ...hrQueries, ...signQueries],
    });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, subjectVault }).register({
      commands: [...kernelCommands, ...hrCommands, orgPurgeCommand({ store })],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 420_000);

  afterAll(async () => {
    await Promise.allSettled([adminPool?.end(), appPool?.end(), workerPool?.end()]);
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
        issuer: 'hr43w2-inv',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr43w2-inv.test`,
        name: `${role} S435`,
      });
    const owner = await person('owner');
    const admin = await person('admin');
    const staff = await person('staff');
    const viewer = await person('viewer');
    const { orgId } = await createOrg(rt, session(owner), `Org S435 ${tag}`, undefined, undefined, locale);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, admin, staff, viewer],
    );
    const legalEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    const exec = <O>(userId: string, name: string, input: unknown = {}, actor = session(userId)) =>
      rt.execute<O>(name, input, { actor, orgId, idempotencyKey: randomUUID() });
    const query = <O>(userId: string, name: string, input: unknown = {}, actor = session(userId)) =>
      rt.query<O>(name, input, { actor, orgId });
    const call = (userId: string, name: string, input: unknown) =>
      isQuery(name) ? query<unknown>(userId, name, input) : exec<unknown>(userId, name, input);

    const addEmployee = async (displayName: string, baseWage = WAGE, extra: Record<string, unknown> = {}) => {
      const added = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
        legalEntityId,
        displayName,
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage },
        ...extra,
      });
      return added.employeeId as string;
    };
    const create = (input: Record<string, unknown>, by = owner) =>
      exec<HrJobPayChangeView>(by, 'hr.job_pay_change.create', { changeKind: 'raise', effectiveOn: '2030-06-01', ...input });
    const approve = (changeId: string, actor = session(admin), decisionNote?: string) =>
      exec<HrJobPayChangeView>(
        actor.userId,
        'hr.job_pay_change.approve',
        { changeId, ...(decisionNote === undefined ? {} : { decisionNote }) },
        actor,
      );
    const applyDue = (changeId: string, asOfDate = '2030-06-01') =>
      withVietnamDate(asOfDate, () =>
        exec<HrJobPayChangeApplyDueResult>(admin, 'hr.job_pay_change.apply_due', { changeId, asOfDate }),
      );
    const statusOf = async (changeId: string) =>
      (
        await adminPool.query<{ status: string }>(
          `SELECT status FROM ludy_hr.employee_lifecycle_change WHERE org_id = $1 AND id = $2`,
          [orgId, changeId],
        )
      ).rows[0]?.status;
    const employmentIds = async (employeeId: string) =>
      (
        await adminPool.query<{ id: string }>(
          `SELECT id FROM ludy_hr.payroll_employment WHERE org_id = $1 AND employee_id = $2 ORDER BY id`,
          [orgId, employeeId],
        )
      ).rows.map((r) => r.id);

    return {
      orgId, legalEntityId, owner, admin, staff, viewer,
      exec, query, call, addEmployee, create, approve, applyDue, statusOf, employmentIds,
    };
  }

  type Org = Awaited<ReturnType<typeof setupOrg>>;

  /** Runs `work` as the tenant role, in the sealed context of one person of the org with the given entity scope. */
  async function inContext(
    o: Org,
    who: { userId: string; role: 'admin' | 'member'; scope: string; handlerRole?: 'member' },
    work: (call: (name: string, input: unknown) => Promise<unknown>, trx: Transaction<unknown>) => Promise<void>,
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
          role: who.handlerRole ?? who.role,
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
        const call = async (name: string, input: unknown) => {
          const def = [...COMMANDS, ...QUERIES].find((d) => d.name === name);
          if (!def) throw new Error(`no endpoint ${name}`);
          return def.handler(ctx as never, input as never);
        };
        await work(call, trx as unknown as Transaction<unknown>);
      });
  }

  function expectClean(value: unknown, extra: readonly string[] = []) {
    const blob = JSON.stringify(value);
    for (const secret of [...SECRETS, ...extra]) expect(blob).not.toContain(secret);
  }

  it('refuses members and viewers on every endpoint and keeps amounts out of a salary-free timeline', async () => {
    const o = await setupOrg('rbac');
    const employeeId = await o.addEmployee(NAME, WAGE, { userId: o.staff, jobTitle: 'Nhan vien' });
    const change = await o.create({ employeeId, newBaseWage: NEW_WAGE, newJobTitle: TITLE, note: NOTE });
    const map = inputs(employeeId, change.id);

    // A new endpoint must be added to `inputs`, so the role, tenancy and entity cases below cover it.
    expect([...COMMANDS, ...QUERIES].map((d) => d.name).filter((n) => n.startsWith('hr.job_pay_change.')).sort()).toEqual(
      Object.keys(map).sort(),
    );
    for (const userId of [o.staff, o.viewer]) {
      for (const [name, input] of [...Object.entries(map), ['hr.timeline.get', { employeeId }] as const]) {
        await expect(o.call(userId, name, input), name).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      }
      // The person's own Home feed names no change either.
      const today = await o.query<TodayItem[]>(userId, 'hr.today', {});
      expect(today.filter((i) => WATCHES.includes(i.id))).toEqual([]);
    }
    expect(await o.statusOf(change.id)).toBe('pending_approval');

    // The database refuses the same person, whatever code runs the query.
    const count = async (userId: string, role: 'admin' | 'member') => {
      let n = -1;
      await inContext(o, { userId, role, scope: '*' }, async (_call, trx) => {
        const { rows } = await sql<{ n: number }>`SELECT count(*)::int AS n FROM ludy_hr.employee_lifecycle_change`.execute(trx);
        n = rows[0]!.n;
      });
      return n;
    };
    expect(await count(o.admin, 'admin')).toBe(1);
    expect(await count(o.staff, 'member')).toBe(0);

    const amounts = [WAGE, NEW_WAGE];
    const full = await o.query<HrTimelineResult>(o.owner, 'hr.timeline.get', { employeeId });
    expect(full.salaryVisible).toBe(true);
    for (const amount of amounts) expect(JSON.stringify(full)).toContain(amount);

    const expectSalaryFree = (timeline: HrTimelineResult) => {
      expect(timeline.salaryVisible).toBe(false);
      expect(timeline.events.map((e) => e.kind)).toEqual(['employment_started', 'job_pay_change']);
      for (const amount of [...amounts, '18.437.000', '24.519.000', '18,437,000', '24,519,000']) {
        expect(JSON.stringify(timeline)).not.toContain(amount);
      }
    };
    expectSalaryFree(await o.query<HrTimelineResult>(o.owner, 'hr.timeline.get', { employeeId, includeSalary: false }));
    // The handler decides by role: one without pay access gets no amount even when it asks for them.
    await inContext(o, { userId: o.admin, role: 'admin', scope: '*', handlerRole: 'member' }, async (call) => {
      expectSalaryFree((await call('hr.timeline.get', { employeeId, includeSalary: true })) as HrTimelineResult);
    });
  }, 120_000);

  it('approves only with a fresh second factor by someone else, and locks terminal rows in the database', async () => {
    const o = await setupOrg('approval');
    const employeeId = await o.addEmployee(NAME);
    const adminEmployeeId = await o.addEmployee('Admin Invariant S435', WAGE, { userId: o.admin });

    // R3 by a role list: no agent template, agent approver or member-mode Vy is declared for it.
    const approveDef = hrCommands.find((c) => c.name === 'hr.job_pay_change.approve');
    expect(approveDef?.risk).toBe('R3');
    expect(approveDef?.agent).toBeUndefined();
    expect(approveDef?.agentApprovers).toBeUndefined();
    expect(approveDef?.memberVy).toBeUndefined();

    const change = await o.create({ employeeId, newBaseWage: NEW_WAGE });
    for (const age of [null, 301]) {
      await expect(o.approve(change.id, session(o.admin, age))).rejects.toMatchObject({
        code: 'STEP_UP_REQUIRED',
        status: 403,
      });
    }
    const selfApproval = { code: 'HR_SELF_APPROVAL_BLOCKED', status: 403 };
    await expect(o.approve(change.id, session(o.owner))).rejects.toMatchObject(selfApproval);
    const ownRaise = await o.create({ employeeId: adminEmployeeId, newBaseWage: NEW_WAGE });
    await expect(o.approve(ownRaise.id, session(o.admin))).rejects.toMatchObject(selfApproval);
    expect(await o.statusOf(change.id)).toBe('pending_approval');
    expect(await o.statusOf(ownRaise.id)).toBe('pending_approval');
    expect(await o.employmentIds(employeeId)).toHaveLength(1);

    expect((await o.approve(change.id)).status).toBe('scheduled');
    expect((await o.applyDue(change.id)).appliedCount).toBe(1);
    const cancelled = await o.create({ employeeId, newBaseWage: '25000000', effectiveOn: '2030-08-01', note: NOTE });
    await o.exec(o.owner, 'hr.job_pay_change.cancel', { changeId: cancelled.id });
    const rejected = await o.create({ employeeId, newBaseWage: '26000000', effectiveOn: '2030-09-01', note: NOTE });
    await o.exec(o.admin, 'hr.job_pay_change.reject', { changeId: rejected.id, decisionNote: DECISION_NOTE });

    const employments = await o.employmentIds(employeeId);
    expect(employments).toHaveLength(2);
    for (const [status, id] of [['applied', change.id], ['cancelled', cancelled.id], ['rejected', rejected.id]] as const) {
      const closed = { status: 409 };
      await expect(o.approve(id), status).rejects.toMatchObject(closed);
      await expect(o.exec(o.admin, 'hr.job_pay_change.cancel', { changeId: id }), status).rejects.toMatchObject(closed);
      await expect(
        o.exec(o.admin, 'hr.job_pay_change.reject', { changeId: id, decisionNote: 'Again' }),
        status,
      ).rejects.toMatchObject(closed);
      expect(await o.applyDue(id, '2031-01-01')).toMatchObject({ checkedCount: 0, appliedCount: 0 });

      // Past the commands: the guard holds for the table owner, also with ordinary triggers switched off.
      for (const mode of ['origin', 'replica']) {
        for (const [statement, refusal] of [
          [`UPDATE ludy_hr.employee_lifecycle_change SET status = 'scheduled'`, /HR_LIFECYCLE_CHANGE_TERMINAL_LOCKED/],
          [`UPDATE ludy_hr.employee_lifecycle_change SET decision_note = '[erased]'`, /HR_LIFECYCLE_CHANGE_TERMINAL_LOCKED/],
          [`UPDATE ludy_hr.employee_lifecycle_change SET new_base_wage = 99000000`, /HR_LIFECYCLE_CHANGE_IMMUTABLE_COLUMN/],
          ['DELETE FROM ludy_hr.employee_lifecycle_change', /HR_LIFECYCLE_CHANGE_DELETE_FORBIDDEN/],
        ] as const) {
          const c = await adminPool.connect();
          try {
            await c.query('BEGIN');
            await c.query(`SET LOCAL session_replication_role = ${mode}`);
            await expect(
              c.query(`${statement} WHERE org_id = $1 AND id = $2`, [o.orgId, id]),
              `${status}, ${mode}: ${statement}`,
            ).rejects.toThrow(refusal);
          } finally {
            await c.query('ROLLBACK');
            c.release();
          }
        }
      }
      expect(await o.statusOf(id)).toBe(status);
    }
    expect(await o.employmentIds(employeeId)).toEqual(employments);

    // A one-person company has nobody else to ask: its only owner approves, still with a fresh second factor.
    const solo = await setupOrg('solo');
    await adminPool.query(`UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2`, [
      solo.orgId,
      solo.admin,
    ]);
    const own = await solo.create({ employeeId: await solo.addEmployee(NAME), newBaseWage: NEW_WAGE });
    await expect(solo.approve(own.id, session(solo.owner, 301))).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });
    expect((await solo.approve(own.id, session(solo.owner))).status).toBe('scheduled');
  }, 120_000);

  it('isolates changes across organizations and legal entities, and refuses broken reporting lines', async () => {
    const o = await setupOrg('tenant-a');
    const other = await setupOrg('tenant-b');
    const branch = await o.exec<{ id: string }>(o.owner, 'kernel.legal_entity.create', {
      name: 'S435 Scoped Branch',
      kind: 'branch',
      taxCode: null,
      parentId: o.legalEntityId,
    });
    const a = await o.addEmployee('Emp A S435');
    const b = await o.addEmployee('Emp B S435');
    const c = await o.addEmployee('Emp C S435');
    const branchEmployee = await o.addEmployee('Emp Branch S435', WAGE, { legalEntityId: branch.id });
    const foreigner = await other.addEmployee('Emp Foreign S435');
    const change = await o.create({ employeeId: a, newBaseWage: NEW_WAGE });
    const scheduled = await o.create({ employeeId: b, newBaseWage: NEW_WAGE });
    await o.approve(scheduled.id);

    const missing = { status: 404 };
    for (const [name, input] of Object.entries(inputs(a, change.id))) {
      if (name === 'hr.job_pay_change.list') {
        expect((await other.query<HrJobPayChangeListResult>(other.owner, name, input)).items).toEqual([]);
      } else {
        await expect(other.call(other.owner, name, input), name).rejects.toMatchObject(missing);
      }
    }
    await expect(other.query(other.owner, 'hr.timeline.get', { employeeId: a })).rejects.toMatchObject(missing);

    // An admin whose role covers the branch alone, on the head office's change.
    const outOfScope = (error: unknown) => [403, 404].includes((error as { status?: number }).status ?? 0);
    for (const [name, input] of [
      ...Object.entries(inputs(a, change.id)),
      ['hr.timeline.get', { employeeId: a }] as const,
    ]) {
      await inContext(o, { userId: o.admin, role: 'admin', scope: branch.id }, async (call) => {
        if (name === 'hr.job_pay_change.list') {
          expect(await call(name, {})).toEqual({ items: [] });
        } else {
          await expect(call(name, input), name).rejects.toSatisfy(outOfScope);
        }
      });
    }
    await withVietnamDate('2031-01-01', () =>
      inContext(o, { userId: o.admin, role: 'admin', scope: branch.id }, async (call, trx) => {
        // The batch run settles nothing outside the scope.
        expect(await call('hr.job_pay_change.apply_due', { asOfDate: '2031-01-01' })).toMatchObject({ checkedCount: 0 });
        const touched = await sql`UPDATE ludy_hr.employee_lifecycle_change SET updated_at = updated_at`.execute(trx);
        expect(Number(touched.numAffectedRows ?? 0)).toBe(0);
        await expect(
          sql`INSERT INTO ludy_hr.employee_lifecycle_change
                (org_id, legal_entity_id, employee_id, change_kind, effective_on, currency, new_job_title)
              VALUES (${o.orgId}::uuid, ${o.legalEntityId}::uuid, ${a}::uuid, 'title_change', '2030-06-01', 'VND', 'x')`.execute(trx),
        ).rejects.toMatchObject({ code: '42501' });
      }),
    );
    expect(await o.statusOf(change.id)).toBe('pending_approval');
    expect(await o.statusOf(scheduled.id)).toBe('scheduled');

    const report = (employeeId: string, newManagerEmployeeId: string) =>
      o.create({ employeeId, changeKind: 'manager_change', newManagerEmployeeId });
    const cycle = { code: 'HR_MANAGER_CYCLE_DETECTED', status: 409 };
    await expect(report(a, a)).rejects.toMatchObject(cycle);
    await expect(report(a, branchEmployee)).rejects.toMatchObject({ code: 'HR_MANAGER_CROSS_ENTITY', status: 400 });
    await expect(report(a, foreigner)).rejects.toMatchObject({ code: 'HR_MANAGER_NOT_FOUND', status: 404 });
    // Filed while it was still valid: a's line to b is refused again when it is applied.
    const stale = await report(a, b);
    await o.approve(stale.id);
    for (const [employeeId, managerId] of [[b, a], [c, b]] as const) {
      const line = await report(employeeId, managerId);
      await o.approve(line.id);
      expect((await o.applyDue(line.id)).appliedCount).toBe(1);
    }
    await expect(o.applyDue(stale.id)).rejects.toMatchObject(cycle);
    expect(await o.statusOf(stale.id)).toBe('scheduled');
    for (const managerId of [b, c]) {
      await expect(report(a, managerId)).rejects.toMatchObject(cycle);
      await expect(
        o.query(o.owner, 'hr.job_pay_change.preview', {
          employeeId: a,
          changeKind: 'manager_change',
          effectiveOn: '2030-06-01',
          newManagerEmployeeId: managerId,
        }),
      ).rejects.toMatchObject(cycle);
    }
    const setManager = (managerId: string) =>
      adminPool.query(`UPDATE ludy_hr.payroll_employee SET manager_employee_id = $3 WHERE org_id = $1 AND id = $2`, [
        o.orgId,
        a,
        managerId,
      ]);
    await expect(setManager(a)).rejects.toMatchObject({ code: '23514' });
    for (const outsider of [branchEmployee, foreigner]) {
      await expect(setManager(outsider)).rejects.toMatchObject({ code: '23503' });
    }
  }, 180_000);

  it('keeps Vietnamese statutory rules on Vietnam and off Global payroll', async () => {
    const preview = (org: Org, employeeId: string, newBaseWage: string) =>
      org.query<HrJobPayChangePreviewResult>(org.owner, 'hr.job_pay_change.preview', {
        employeeId,
        changeKind: 'pay_adjustment',
        effectiveOn: '2026-10-01',
        newBaseWage,
      });
    const facts = async (org: Org, employeeId: string, newBaseWage: string) => {
      const { source } = await org.query<HrJobPayChangeBriefSourceData>(org.owner, 'hr.job_pay_change.brief_read', {
        draft: { employeeId, changeKind: 'pay_adjustment', effectiveOn: '2026-10-01', newBaseWage },
        lang: 'en',
      });
      return { source, ...(await askJobPayChangeBrief({ source, language: 'en' }, { skip: 'off' })) };
    };

    const vn = await setupOrg('vn');
    const vnEmployee = await vn.addEmployee('Emp Floor S435', '40000000');
    const low = await preview(vn, vnEmployee, '3000000');
    expect(low.riskFindings.find((f) => f.code === 'below_regional_min_wage')?.severity).toBe('blocking');
    expect(Number(low.after.employerStatutoryCost)).toBeGreaterThan(0);
    const statutory = async (wage: string) =>
      (await facts(vn, vnEmployee, wage)).checks.find((c) => c.code === 'vn_bhxh_ceiling_or_min_wage');
    expect(await statutory('3000000')).toMatchObject({ severity: 'block' });
    // Past both ceilings: warned about social and unemployment insurance alike.
    const ceiling = await statutory('130000000');
    expect(ceiling).toMatchObject({ severity: 'warn', count: 2 });
    expect(ceiling?.summaryVi).toMatch(/BHXH, BHYT[\s\S]*BHTN/u);
    // Above both ceilings the contributions stop growing.
    const capped = await vn.addEmployee('Emp Ceiling S435', '130000000');
    const above = await preview(vn, capped, '150000000');
    expect(above.deltas).toMatchObject({ gross: '20000000', employeeDeductions: '0', employerStatutoryCost: '0' });

    const g = await setupOrg('global', { countryCode: 'US', localizationPack: 'global', baseCurrency: 'USD' });
    const globalEmployee = await g.addEmployee('Global Invariant S435', '5000.00');
    // Both amounts are far below the Vietnamese floor when read as bare numbers.
    for (const wage of ['100.00', '6500.00']) {
      const result = await preview(g, globalEmployee, wage);
      expect(result).toMatchObject({ localizationPack: 'global', currency: 'USD' });
      expect(result.riskFindings.filter((f) => f.severity === 'blocking')).toEqual([]);
      expect([result.before.employerStatutoryCost, result.after.employerStatutoryCost]).toEqual(['0', '0']);
      expect(JSON.stringify(result)).not.toMatch(VN_STATUTORY);

      const brief = await facts(g, globalEmployee, wage);
      expect(brief.source.statutory).toBeNull();
      expect(brief.checks.map((c) => c.code)).toEqual([
        'mid_month_effective_date',
        'probation_or_contract_conflict',
        'reporting_hierarchy_risk',
        'large_compensation_delta',
      ]);
      expect(brief.checks.some((c) => c.severity === 'block')).toBe(false);
      expect(JSON.stringify([brief.checks, brief.deterministic])).not.toMatch(VN_STATUTORY);
    }
  }, 120_000);

  it('writes one employment row per change whichever of eSign and apply_due comes first', async () => {
    const o = await setupOrg('esign');
    const employeeId = await o.addEmployee(NAME);

    const signAddendum = async (addendumId: string) => {
      await o.exec(o.owner, 'hr.addendum.issue', { addendumId });
      const pdf = await o.query<HrAddendumPdfResult>(o.owner, 'hr.addendum.pdf', { addendumId, includeSignTags: true });
      const bytes = Buffer.from(pdf.pdfBase64, 'base64');
      const storageKey = fileKey(o.orgId, pdf.sha256);
      const generation = await store.put(storageKey, new Uint8Array(bytes), 'application/pdf');
      const { fileId } = await o.exec<{ fileId: string }>(o.owner, 'kernel.file.ingest', {
        filename: pdf.filename,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256: pdf.sha256,
        storageKey,
        generation,
        source: 'sign_document',
      });
      const { envelopeId } = await o.exec<{ envelopeId: string }>(o.owner, 'sign.envelope.create', {
        title: 'Addendum S435',
        sourceKind: 'hr_contract',
        sourceId: addendumId,
        sourceFileId: fileId,
        routingMode: 'sequential',
      });
      await o.exec(o.owner, 'hr.addendum.esign.link', { addendumId, signEnvelopeId: envelopeId });
      const c = await adminPool.connect();
      try {
        await c.query('BEGIN');
        await c.query('SET LOCAL session_replication_role = replica');
        await c.query(
          `UPDATE ludy_sign.envelope SET status = 'completed', sealed_file_id = $2 WHERE org_id = $1 AND id = $3`,
          [o.orgId, fileId, envelopeId],
        );
        await c.query('COMMIT');
      } finally {
        c.release();
      }
    };
    const sync = (addendumId: string) =>
      o.exec<HrAddendumEsignSyncResult>(o.admin, 'hr.addendum.esign.sync', { addendumId });

    // Applied first, signed later: the signature reuses the row.
    const first = await o.create({ employeeId, newBaseWage: '20000000', createAddendumDraft: true, addendumNumber: 'S435-A' });
    await o.approve(first.id);
    const appliedId = (await o.applyDue(first.id)).items[0]!.appliedEmploymentId;
    expect(appliedId).toBeTruthy();
    await signAddendum(first.contractAddendumId!);
    expect((await sync(first.contractAddendumId!)).items[0]?.syncedEmploymentId).toBe(appliedId);
    expect(await o.employmentIds(employeeId)).toHaveLength(2);

    // Signed first: a signature is no approval, and the later apply reuses the signed row.
    const second = await o.create({
      employeeId,
      effectiveOn: '2030-07-01',
      newBaseWage: '22000000',
      newJobTitle: TITLE,
      createAddendumDraft: true,
      addendumNumber: 'S435-B',
    });
    await signAddendum(second.contractAddendumId!);
    await expect(sync(second.contractAddendumId!)).rejects.toMatchObject({
      code: 'HR_ADDENDUM_LINKED_CHANGE_NOT_APPROVED',
      status: 409,
    });
    expect(await o.employmentIds(employeeId)).toHaveLength(2);
    await o.approve(second.id);
    const syncedId = (await sync(second.contractAddendumId!)).items[0]?.syncedEmploymentId;
    expect(syncedId).toBeTruthy();
    expect(await o.employmentIds(employeeId)).toHaveLength(3);
    expect((await o.applyDue(second.id, '2030-07-01')).items[0]?.appliedEmploymentId).toBe(syncedId);

    // Repeating either step writes nothing more.
    expect((await o.applyDue(second.id, '2031-01-01')).appliedCount).toBe(0);
    expect((await sync(second.contractAddendumId!)).syncedCount).toBe(0);
    const employments = await o.employmentIds(employeeId);
    expect(employments).toHaveLength(3);
    expect(employments).toEqual(expect.arrayContaining([appliedId, syncedId]));
  }, 180_000);

  it('redacts an erased person, unlinks their direct reports and purges every row with the org', async () => {
    const o = await setupOrg('erase');
    const managerId = await o.addEmployee(NAME, WAGE, { jobTitle: OLD_TITLE });
    const reportId = await o.addEmployee('Direct Report S435');
    const line = await o.create({ employeeId: reportId, changeKind: 'manager_change', newManagerEmployeeId: managerId });
    await o.approve(line.id);
    await o.applyDue(line.id);
    const managerOf = async () =>
      (
        await adminPool.query<{ manager_employee_id: string | null }>(
          `SELECT manager_employee_id FROM ludy_hr.payroll_employee WHERE org_id = $1 AND id = $2`,
          [o.orgId, reportId],
        )
      ).rows[0]?.manager_employee_id;
    expect(await managerOf()).toBe(managerId);

    const applied = await o.create({ employeeId: managerId, newBaseWage: NEW_WAGE, newJobTitle: TITLE, note: NOTE });
    await o.approve(applied.id, session(o.admin), DECISION_NOTE);
    await o.applyDue(applied.id);
    const previousTitle = await adminPool.query<{ previous_job_title: string | null }>(
      `SELECT previous_job_title FROM ludy_hr.employee_lifecycle_change WHERE org_id = $1 AND id = $2`,
      [o.orgId, applied.id],
    );
    expect(previousTitle.rows).toEqual([{ previous_job_title: OLD_TITLE }]);
    const pending = await o.create({ employeeId: managerId, effectiveOn: '2030-10-01', newJobTitle: `${TITLE} 2`, note: NOTE });

    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: managerId, endedOn: '2026-11-30' });
    // Past the ten years a personnel record is kept.
    await adminPool.query(`UPDATE ludy_hr.payroll_employee SET ended_on = '2010-01-01' WHERE org_id = $1 AND id = $2`, [
      o.orgId,
      managerId,
    ]);
    await o.exec(o.owner, 'hr.payroll.employee.erase', { employeeId: managerId });

    const { rows } = await adminPool.query<Record<string, string | null>>(
      `SELECT id, status, note, decision_note, previous_job_title, new_job_title
         FROM ludy_hr.employee_lifecycle_change WHERE org_id = $1 AND employee_id = $2`,
      [o.orgId, managerId],
    );
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === applied.id)).toMatchObject({
      status: 'applied',
      note: '[erased]',
      decision_note: '[erased]',
      previous_job_title: null,
      new_job_title: null,
    });
    expect(rows.find((r) => r.id === pending.id)).toMatchObject({ status: 'cancelled', note: '[erased]', new_job_title: null });
    expect(await managerOf()).toBeNull();
    // The erasure exception of the terminal lock only ever redacts.
    await expect(
      adminPool.query(`UPDATE ludy_hr.employee_lifecycle_change SET note = $3 WHERE org_id = $1 AND id = $2`, [
        o.orgId,
        applied.id,
        NOTE,
      ]),
    ).rejects.toThrow(/HR_LIFECYCLE_CHANGE_TERMINAL_LOCKED/);

    // A live reporting line and an open change, so the purge meets both foreign keys.
    const nextManager = await o.addEmployee('Next Manager S435');
    const next = await o.create({
      employeeId: reportId,
      changeKind: 'manager_change',
      effectiveOn: '2030-07-01',
      newManagerEmployeeId: nextManager,
    });
    await o.approve(next.id);
    await o.applyDue(next.id, '2030-07-01');
    await o.create({ employeeId: reportId, effectiveOn: '2030-08-01', newBaseWage: NEW_WAGE });

    const c = await adminPool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o.orgId]);
      await c.query('COMMIT');
      for (const [command, actorType, actorId, daysAgo, detail] of [
        ['kernel.org.offboard', 'user', o.owner, 40, {}],
        ['kernel.org.export.record', 'system', null, 31, { format: 'crove.org-export.v2' }],
      ] as const) {
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
           VALUES ($1, $2, $3, $4, $5, $6, 'ok', $7, $8)`,
          [o.orgId, new Date(Date.now() - daysAgo * DAY_MS), actorType, actorId, command, randomUUID(), '0'.repeat(64), JSON.stringify(detail)],
        );
      }
    } finally {
      c.release();
    }
    const purged = await purgeOrg(workerRt, 30, { ref: o.orgId, reason: 'Stage 43 S43-5 purge invariant' });
    expect(purged.kind).toBe('purged');
    const left = await adminPool.query<{ n: number }>(
      `SELECT (SELECT count(*) FROM ludy_hr.employee_lifecycle_change WHERE org_id = $1)::int
            + (SELECT count(*) FROM ludy_hr.payroll_employee WHERE org_id = $1)::int AS n`,
      [o.orgId],
    );
    expect(left.rows[0]?.n).toBe(0);
  }, 180_000);

  it('works with AI off, withholds the brief once access is gone, and keeps watches and audit free of pay data', async () => {
    const o = await setupOrg('ai');
    const employeeId = await o.addEmployee(NAME, WAGE, { identityNumber: RAW_CCCD, bankCode: 'VCB', accountNumber: RAW_BANK });
    const change = await o.create({
      employeeId,
      changeKind: 'promotion',
      newBaseWage: NEW_WAGE,
      newJobTitle: TITLE,
      note: NOTE,
    });
    const meter: AiMeter = { admit: async () => undefined, record: async () => undefined };
    const brief = (
      reader: HrJobPayChangeAi['reader'] = null,
      record?: (input: HrJobPayChangeBriefAuditInput) => Promise<unknown>,
    ) =>
      generateHrJobPayChangeBrief(
        hrJobPayChangeAi(reader, new DraftBudget()),
        {
          read: (ask: HrJobPayChangeBriefAsk) =>
            o.query<HrJobPayChangeBriefSourceData>(o.admin, 'hr.job_pay_change.brief_read', ask),
          isAiStopped: async () =>
            (await o.query<HrPayrollGuidedAiStatusResult>(o.admin, 'hr.payroll.guided.ai_status', {})).aiStopped,
          record: record ?? ((input) => o.exec(o.admin, 'hr.job_pay_change.brief_audit', input)),
        },
        rt,
        o.orgId,
        session(o.admin),
        { changeId: change.id, lang: 'vi' },
        meter,
      );

    const off = await brief();
    expect(off).toMatchObject({ ai: { ok: false, reason: 'off' }, tainted: true, humanApprovalRequired: true });
    expect(off.checks.map((c) => c.code)).toEqual([
      'mid_month_effective_date',
      'vn_bhxh_ceiling_or_min_wage',
      'probation_or_contract_conflict',
      'reporting_hierarchy_risk',
      'large_compensation_delta',
    ]);
    expect(off.checks.every((c) => c.llmCost === 0)).toBe(true);
    for (const secret of [NAME, RAW_CCCD, RAW_BANK, TITLE, NOTE]) expect(JSON.stringify(off)).not.toContain(secret);

    // The prompt builder refuses an unknown key, a value outside its closed shape and a forbidden term, AI on or off.
    const { source, forbiddenTerms } = await o.query<HrJobPayChangeBriefSourceData>(o.admin, 'hr.job_pay_change.brief_read', {
      changeId: change.id,
      lang: 'vi',
    });
    expect(forbiddenTerms).toEqual(expect.arrayContaining([NAME, TITLE]));
    for (const secret of [NAME, TITLE, NOTE, employeeId, change.id]) expect(JSON.stringify(source)).not.toContain(secret);
    for (const leak of [
      { employeeName: NAME },
      { identityNumber: RAW_CCCD },
      { accountNumber: RAW_BANK },
      { note: NOTE },
      { employeeAlias: NAME },
      { employeeAlias: employeeId },
      { newDepartmentAlias: 'leak@hr43w2-inv.test' },
      { grossAfter: `${NEW_WAGE} ${NAME}` },
    ]) {
      const poisoned = { ...source, ...leak } as typeof source;
      await expect(askJobPayChangeBrief({ source: poisoned, language: 'vi' }), Object.keys(leak)[0]).rejects.toThrow(
        PayrollPromptLeakError,
      );
    }
    await expect(
      askJobPayChangeBrief({ source, language: 'vi' }, { forbidden: [source.effectiveOn] }),
    ).rejects.toThrow(PayrollPromptLeakError);

    // Vy's two watches: a count and a link.
    const watches = async (now?: string) =>
      (await o.query<TodayItem[]>(o.owner, 'hr.today', now === undefined ? {} : { now })).filter((i) => WATCHES.includes(i.id));
    const pending = await watches();
    await o.approve(change.id, session(o.admin), DECISION_NOTE);
    const due = await watches('2030-06-01T03:00:00Z');
    expect([...pending, ...due].map((w) => w.id)).toEqual(WATCHES);
    for (const watch of [...pending, ...due]) {
      expect(watch.amount).toBeUndefined();
      expectClean(watch, [employeeId, change.id]);
    }

    // The admin loses the role while the model runs, then between the read and the audit write: no brief either time.
    const setRole = (role: 'admin' | 'member') =>
      adminPool.query(`UPDATE ludy_kernel.tenant_member SET role = $3 WHERE org_id = $1 AND user_id = $2`, [o.orgId, o.admin, role]);
    const forbidden = { code: 'FORBIDDEN', status: 403 };
    let modelCalls = 0;
    await expect(
      brief({
        hrJobPayChangeBrief: async (input) => {
          modelCalls += 1;
          await setRole('member');
          return askJobPayChangeBrief(input, { skip: 'off' });
        },
      }),
    ).rejects.toMatchObject(forbidden);
    expect(modelCalls).toBe(1);
    await setRole('admin');
    await expect(
      brief(null, async (input) => {
        await setRole('member');
        return o.exec(o.admin, 'hr.job_pay_change.brief_audit', input);
      }),
    ).rejects.toMatchObject(forbidden);
    await setRole('admin');

    await o.applyDue(change.id);
    const cancelled = await o.create({ employeeId, effectiveOn: '2030-08-01', newJobTitle: `${TITLE} 2`, note: NOTE });
    await o.exec(o.owner, 'hr.job_pay_change.cancel', { changeId: cancelled.id, decisionNote: DECISION_NOTE });
    const rejected = await o.create({ employeeId, effectiveOn: '2030-09-01', newJobTitle: `${TITLE} 3`, note: NOTE });
    await o.exec(o.admin, 'hr.job_pay_change.reject', { changeId: rejected.id, decisionNote: DECISION_NOTE });
    await o.query(o.owner, 'hr.timeline.get', { employeeId });

    const audit = await adminPool.query<{ command: string; detail: unknown }>(
      `SELECT command, detail FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND (command LIKE 'hr.job\\_pay\\_change.%' OR command = 'hr.timeline.get')`,
      [o.orgId],
    );
    expect([...new Set(audit.rows.map((r) => r.command))]).toEqual(
      expect.arrayContaining(COMMANDS.map((d) => d.name).filter((n) => n.startsWith('hr.job_pay_change.'))),
    );
    expectClean(audit.rows);
  }, 180_000);
});
