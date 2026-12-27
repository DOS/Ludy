// SPDX-License-Identifier: AGPL-3.0-only
// Stage 46 S46-5 Part 1 Wave 2 (#13067, docs/plan/payroll.md Section 48):
// Self-contained PostgreSQL 17 security invariant suite for the Visual Recruiting Pipeline Board,
// Slide-Over Candidate 360, 1-Click Offer-to-Hire, Ly's 4 deterministic checks & metered brief,
// and Vy's 2 content-free recruiting watches.
// 1. Tenant & Legal Entity Isolation (org_id & le_scope): cross-org and narrow le_scope isolation
//    (both under ludy_tenant RLS and defense-in-depth SQL/app guards) across
//    hr.recruiting.pipeline.board, hr.recruiting.candidate.detail360,
//    hr.recruiting.pipeline.aiStatus (ai_status + HTTP RPC), hr.recruiting.pipeline.brief
//    (brief_read + brief_audit + HTTP RPC), hr.recruiting.candidate.move_stage,
//    hr.recruiting.candidate.hire, hr.preboarding.invite.create, and Stage 46 Vy watches.
// 2. Strict owner/admin RBAC Enforcement: member, L1 department manager, unlinked member, and
//    viewer receive 403 FORBIDDEN on all Stage 46 queries/commands/RPCs and receive [] on Stage 46
//    Vy watches (hr-recruiting-sla-bottleneck, hr-recruiting-offer-ready-to-hire);
//    hr.recruiting.candidate.erase remains owner-only with fresh MFA step-up; every Stage 46
//    endpoint is pinned in the catalog.
// 3. SubjectVault Zero-Unseal & Hire Reseal/Shred Integrity: pipeline.board, candidate.detail360,
//    hire_preview, AI reads, and Vy watches return masked preboarding presence booleans only
//    (zero SubjectVault open/unwrap calls and zero subject_key SQL reads); candidate.hire preserves
//    payroll_employee.id === preboarding_invite.id, reseals SubjectVault keys to employee:<id>,
//    and shreds staging_subject_ref leaving zero orphan staging keys; preboarding.invite.create
//    returns plaintext token once (noIdempotency: true) and persists only SHA-256 token_hash.
// 4. Global vs VN Parity Isolation: Global orgs (localization_pack = 'global') suppress VN Labor
//    Code Art. 25 60-day probation cap (allowing 90-day probation), compute follow-up and offer
//    expiry dates in org timezone (America/New_York / UTC, never hardcoded Asia/Ho_Chi_Minh),
//    format Global English USD Offer PDF metadata, and suppress VN statutory wording in Ly brief
//    (GLOBAL_VN_RECRUITING_RE), while VN orgs preserve exact VN Art. 25 cap & VN PDF formatting.
// 5. AI Ly & Vy Security Invariants: all 4 deterministic checks run identically at llmCost: 0
//    when AI is off, default click-only, checksOnly, kill-switched, or over-budget; strict
//    C1..Cn / O1..On / D1..Dn zero-PII pseudonymization + PayrollPromptLeakError blocks any PII
//    or schema tamper; metered LLM runs strictly outside DB transactions (idle in transaction === 0);
//    #1210 Vy-only refusal guard (accented & unaccented), PII, auto-mutation, all-clear, and
//    hallucinated-alias output refusal; mid-call and post-call role revocation, le_scope narrowing,
//    and real DB AI kill-switch enforcement; strictly content-free Vy watches and zero-PII WORM
//    audit_event rows.
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql, type Transaction } from 'kysely';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AiBudgetExhaustedError,
  FORBIDDEN_RECRUITING_CHATBOT_FRAMING_RE,
  GLOBAL_VN_RECRUITING_RE,
  PayrollPromptLeakError,
  askRecruitingPipelineBrief,
  buildRecruitingPipelineBriefPrompt,
  metered,
  type AiCall,
  type AiMeter,
  type HrRecruitingPipelineBriefInput as AgentRecruitingPipelineBriefInput,
} from '@ludy/agent';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  HR_ERASED_NAME,
  HR_PREBOARDING_PDPL_NOTICE_VERSION,
  RECRUITING_PIPELINE_STAGES,
  localDateInTimeZone,
  resolveOrgTimezone,
  zHrRecruitingPipelineAiStatusInput,
  zHrRecruitingPipelineAiStatusResult,
  zHrRecruitingPipelineBriefInput,
  zHrRecruitingPipelineBriefResult,
  type HrCandidateHireResult,
  type HrCandidateWritten,
  type HrDepartmentWritten,
  type HrEmployee,
  type HrJobOfferPdfResult,
  type HrJobOfferWritten,
  type HrOpeningWritten,
  type HrPreboardingInviteApproveResult,
  type HrPreboardingInviteCreated,
  type HrPublicPreboardingSubmitResult,
  type HrRecruitingCandidateDetail360Result,
  type HrRecruitingPipelineAiStatusInput,
  type HrRecruitingPipelineAiStatusResult,
  type HrRecruitingPipelineBoardResult,
  type HrRecruitingPipelineBriefInput,
  type HrRecruitingPipelineBriefResult,
  type HrRecruitingRemindersResult,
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
  sha256Hex,
  type Actor,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import {
  computeProbationSuggestion,
  hrCommands,
  hrQueries,
  jobOfferPdfFilename,
  jobOfferPdfTitle,
  type HrRecruitingPipelineBriefSourceData,
} from '@ludy/mod-hr';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import type { AuthUser } from '../../src/auth.ts';
import { ConcurrencyLimiter } from '../../src/concurrency.ts';
import { loadConfig } from '../../src/config.ts';
import {
  generateHrRecruitingPipelineBrief,
  getHrRecruitingPipelineAiStatus,
  hrRecruitingPipelineAi,
  type HrRecruitingPipelineAi,
  type HrRecruitingPipelineBriefPorts,
} from '../../src/hr-recruiting-pipeline-ai.ts';
import { createHttpApp } from '../../src/http.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import {
  createDbPool,
  createRawPool,
  dropTestDatabase,
  resolveDbIdentifiers,
  setActiveRolePasswords,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const NOOP_STORE: BlobStore = {
  put: async () => 'gen-0',
  get: async () => new Uint8Array(),
  delete: async () => {},
};

const WATCH_IDS = [
  'hr-recruiting-sla-bottleneck',
  'hr-recruiting-offer-ready-to-hire',
] as const;

// Synthetic-prefix test fixtures (no real PII).
const RAW_CCCD = '999000004605';
const RAW_TAX = '8012344605';
const RAW_BHXH = '7920124605';
const RAW_BANK = '19038888460501';
const RAW_PHONE = '0900000005';
const STALLED_WAGE = '29546050';
const OFFER_WAGE = '31546050';
const EXPIRING_WAGE = '21546050';
const HIRED_WAGE = '24546050';

const DEPT_LE1_NAME = 'Phong San Pham Kin S465';
const DEPT_LE2_NAME = 'Phong Van Hanh Kin S465';
const OPENING_LE1_TITLE = 'Backend Engineer Kin S465';
const OPENING_LE2_TITLE = 'Ops Specialist Kin S465';
const STALLED_NOTES = 'Ghi chu ung vien bi mat S465';

const CAND_NAMES = {
  stalledLe1: 'Nguyen Thi Lan Kin S465',
  overdueLe1: 'Pham Minh Duc Kin S465',
  acceptedLe1: 'Le Quoc Bao Kin S465',
  expiringLe1: 'Do Hai Yen Kin S465',
  hiredMissingLe1: 'Vo Thanh Tung Kin S465',
  appliedOldLe1: 'Tran Applied Cu S465',
  rejectedEraseLe1: 'Bui Erased Bi Mat S465',
  stalledLe2: 'Hoang Le Hai Kin S465',
  overdueLe2: 'Dang Le Hai Kin S465',
} as const;

const SEALED_SECRETS = [RAW_CCCD, RAW_TAX, RAW_BHXH, RAW_BANK, 'ludy:s1:', 'preboarding_invite:'] as const;

const ALL_RECRUITING_CONTENT = [
  ...Object.values(CAND_NAMES),
  DEPT_LE1_NAME,
  DEPT_LE2_NAME,
  OPENING_LE1_TITLE,
  OPENING_LE2_TITLE,
  STALLED_NOTES,
  RAW_CCCD,
  RAW_TAX,
  RAW_BHXH,
  RAW_BANK,
  RAW_PHONE,
  STALLED_WAGE,
  OFFER_WAGE,
  EXPIRING_WAGE,
  HIRED_WAGE,
  '@hr46w2-inv.test',
] as const;

interface Endpoint {
  readonly name: string;
  readonly sensitive?: boolean;
  readonly risk?: string;
  readonly sideEffect?: string;
  readonly noIdempotency?: boolean;
  readonly writes?: readonly unknown[];
  readonly handler: (ctx: never, input: never) => Promise<unknown>;
}

const COMMANDS = hrCommands as unknown as readonly Endpoint[];
const QUERIES = hrQueries as unknown as readonly Endpoint[];
const isQuery = (name: string): boolean => QUERIES.some((q) => q.name === name);

function addDaysIso(baseIso: string, deltaDays: number): string {
  const [y, m, d] = baseIso.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + deltaDays)).toISOString().slice(0, 10);
}

function expectWithout(value: unknown, secrets: readonly string[]) {
  const blob = typeof value === 'string' ? value : JSON.stringify(value);
  for (const secret of secrets) {
    expect(blob, `unexpected secret leaked: ${secret}`).not.toContain(secret);
  }
}

async function expectRefused(work: Promise<unknown>, allowedStatuses: readonly number[] = [403, 404]) {
  const error = await work.then(
    () => null,
    (e: unknown) => e as { status?: number },
  );
  expect(error).not.toBeNull();
  expect(allowedStatuses).toContain(error?.status);
}

/** Every Stage 46 pipeline endpoint with one valid input; the RBAC test fails if a new one is missing. */
function stage46PipelineInputs(
  legalEntityId: string,
  candidateId: string,
): Record<string, Record<string, unknown>> {
  return {
    'hr.recruiting.pipeline.board': { legalEntityId },
    'hr.recruiting.candidate.detail360': { candidateId },
    'hr.recruiting.pipeline.ai_status': { legalEntityId },
    'hr.recruiting.pipeline.brief_read': { legalEntityId, lang: 'vi' },
    'hr.recruiting.pipeline.brief_audit': {
      legalEntityId,
      lang: 'vi',
      aiOk: false,
      aiMode: 'off',
      checkCount: 4,
      flaggedCheckCount: 0,
      blockingCheckCount: 0,
    },
  };
}

suite('Stage 46 S46-5 Part 1 Recruiting Pipeline Board, Candidate 360 & AI Security Invariants (#13067)', () => {
  const dbName = `ludy_inv_hr46w2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let appRoleName = 'ludy_app';
  let rt: Runtime;

  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const broker = new CredentialVault([root]);
  const subjectVault = new SubjectVault(broker.deriveKeys(SUBJECT_WRAP_INFO));

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId: randomUUID(),
  });

  const asMfa = (userId: string): UserActor => ({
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
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    const dbIds = await resolveDbIdentifiers(adminUrl);
    appRoleName = dbIds.role('app');
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw' }, dbIds);

    const appUrlObj = new URL(adminUrl);
    appUrlObj.username = appRoleName;
    appUrlObj.password = 'test-app-pw';
    appUrl = appUrlObj.toString();

    adminPool = createRawPool({ connectionString: adminUrl, max: 3 });
    appPool = createDbPool({ connectionString: appUrl, max: 6 }, dbIds);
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
    vi.useRealTimers();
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
        issuer: 'hr46w2-inv',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr46w2-inv.test`,
        name: `${role} account`,
      });

    const owner = await person('owner');
    const admin = await person('admin');
    const l1Manager = await person('l1mgr');
    const member = await person('member');
    const unlinked = await person('unlinked');
    const viewer = await person('viewer');

    const { orgId, slug } = await createOrg(
      rt,
      asMfa(owner),
      `Org S465 ${tag}`,
      undefined,
      undefined,
      locale,
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES
         ($1, $2, 'admin'),
         ($1, $3, 'member'),
         ($1, $4, 'member'),
         ($1, $5, 'member'),
         ($1, $6, 'viewer')`,
      [orgId, admin, l1Manager, member, unlinked, viewer],
    );

    const mainEntity = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    const exec = <O = unknown>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: Actor = asMfa(userId),
    ) => {
      const noIdempotency = COMMANDS.find((d) => d.name === name)?.noIdempotency === true;
      return rt.execute<O>(name, input, {
        actor,
        orgId,
        ...(noIdempotency ? {} : { idempotencyKey: randomUUID() }),
      });
    };

    const query = <O = unknown>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: Actor = asUser(userId),
    ) => rt.query<O>(name, input, { actor, orgId });

    const call = (userId: string, name: string, input: unknown, actor?: Actor) =>
      isQuery(name)
        ? query<unknown>(userId, name, input, actor ?? asUser(userId))
        : exec<unknown>(userId, name, input, actor ?? asMfa(userId));

    const portsFor = (
      userId: string,
      overrides: Partial<HrRecruitingPipelineBriefPorts> = {},
    ): HrRecruitingPipelineBriefPorts => ({
      read: (ask) =>
        query<HrRecruitingPipelineBriefSourceData>(
          userId,
          'hr.recruiting.pipeline.brief_read',
          ask,
        ),
      isAiStopped: async (statusInput) =>
        (
          await query<{ aiStopped: boolean; aiBudgetSpent: boolean }>(
            userId,
            'hr.recruiting.pipeline.ai_status',
            statusInput,
          )
        ).aiStopped,
      record: (auditInput) =>
        exec(userId, 'hr.recruiting.pipeline.brief_audit', auditInput, asUser(userId)),
      ...overrides,
    });

    const runAiStatus = (
      userId: string,
      ask: Partial<HrRecruitingPipelineAiStatusInput> = {},
      overrides: Partial<HrRecruitingPipelineBriefPorts> = {},
    ) =>
      getHrRecruitingPipelineAiStatus(
        portsFor(userId, overrides),
        asUser(userId),
        zHrRecruitingPipelineAiStatusInput.parse(ask),
      );

    const runBrief = (
      userId: string,
      ask: Partial<HrRecruitingPipelineBriefInput> = {},
      reader: HrRecruitingPipelineAi['reader'] = null,
      overrides: Partial<HrRecruitingPipelineBriefPorts> = {},
      meter: AiMeter | 'runtime' = { admit: async () => {}, record: async () => {} },
    ) =>
      generateHrRecruitingPipelineBrief(
        hrRecruitingPipelineAi(reader, new DraftBudget()),
        portsFor(userId, overrides),
        rt,
        orgId,
        asUser(userId),
        zHrRecruitingPipelineBriefInput.parse(ask),
        meter,
      );

    const watches = async (userId: string, nowIso?: string) =>
      (await query<TodayItem[]>(userId, 'hr.today', nowIso === undefined ? {} : { now: nowIso })).filter((i) =>
        (WATCH_IDS as readonly string[]).includes(i.id),
      );

    return {
      tag,
      orgId,
      slug,
      mainEntity,
      owner,
      admin,
      l1Manager,
      member,
      unlinked,
      viewer,
      exec,
      query,
      call,
      portsFor,
      runAiStatus,
      runBrief,
      watches,
    };
  }

  type Org = Awaited<ReturnType<typeof setupOrg>>;

  function makeHttp(o: Org) {
    const nowS = Math.floor(Date.now() / 1000);
    const users = new Map<string, AuthUser>(
      [o.owner, o.admin, o.l1Manager, o.member, o.unlinked, o.viewer].map((id) => [
        id,
        {
          userId: id,
          email: '',
          name: null,
          aal: 'aal2' as const,
          sessionId: randomUUID(),
          mfaAt: nowS,
        },
      ]),
    );
    const app = createHttpApp({
      exports: new ConcurrencyLimiter({ total: 2, perKey: 2 }),
      config: loadConfig({
        DATABASE_URL: appUrl,
        AUTH_JWT_SECRET: 'test-only-jwt-secret-for-hr-stage46-inv-13067',
        AUTH_ISSUER: 'test-auth',
        WEB_DIST: '/nonexistent',
        EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      }),
      runtime: rt,
      store: NOOP_STORE,
      broker,
      billing: {
        entitlements: async () => ['full'],
      },
      authenticate: async (header) => {
        const token = String(header ?? '').replace('Bearer ', '');
        const user = users.get(token);
        if (!user) throw new DomainError('UNAUTHENTICATED', 401, 'unauthenticated');
        return user;
      },
      pool: appPool,
      aiEnabled: false,
    });

    const postPreboardSubmit = (body: unknown) =>
      app.request('/api/hr/preboarding/submit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    const rpc = async <T>(path: string, token: string, input: unknown, slug = o.slug) => {
      const res = await app.request(`/api/rpc/${path}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'x-ludy-org': slug,
        },
        body: JSON.stringify({ json: input }),
      });
      const raw = (await res.json().catch(() => null)) as ({ json?: T } & Record<string, unknown>) | null;
      return {
        status: res.status,
        body: (raw && 'json' in raw ? raw.json : raw) as T & Record<string, unknown>,
      };
    };

    return { app, postPreboardSubmit, rpc };
  }

  /**
   * Runs `work` inside a sealed context restricted to `who.scopes`.
   * When `enforceRls` is true (default), switches to `ludy_app` (NOBYPASSRLS, inherits `ludy_tenant`
   * RLS policies and holds EXECUTE on `ludy_kernel.member_profiles`) so PostgreSQL RLS policies
   * execute in addition to application-level `legalEntityScopeSql` and `assertLegalEntityAllowed`.
   */
  async function inContext(
    o: Org,
    who: { userId: string; role: 'owner' | 'admin' | 'member'; scopes: readonly string[] },
    work: (call: <O>(name: string, input: unknown) => Promise<O>, trx: Transaction<unknown>) => Promise<void>,
    opts: { enforceRls?: boolean } = {},
  ): Promise<void> {
    const enforceRls = opts.enforceRls !== false;
    await createDb(adminPool)
      .transaction()
      .execute(async (trx) => {
        await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1,
          'org', ${o.orgId}::uuid,
          'actor', 'user',
          'user', ${who.userId}::uuid,
          'role', ${who.role}::text,
          'le_scope', ${JSON.stringify([...who.scopes])}::jsonb,
          'flags', '[]'::jsonb
        ))`.execute(trx);
        if (enforceRls) {
          await sql`SET LOCAL ROLE ludy_app`.execute(trx);
        }
        const ctx = {
          trx,
          orgId: o.orgId,
          actor: asMfa(who.userId),
          role: who.role,
          query: async () => ({ status: 'not_installed' as const, module: 'finance' }),
          run: async () => {
            throw new Error('unexpected ctx.run inside restricted le_scope test');
          },
          reviserOf: () => null,
          agent: null,
          memberVy: null,
          installed: () => true,
          command: () => null,
          audit: () => undefined,
          emit: async () => randomUUID(),
          activity: async () => undefined,
          permissionEntity: () => undefined,
          open: async () => ({ erased: true as const }),
          openMany: async () => [],
          sealSubject: async () => {
            throw new Error('unexpected sealSubject inside restricted le_scope test');
          },
          resealSubject: async () => {
            throw new Error('unexpected resealSubject inside restricted le_scope test');
          },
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

  /**
   * Seeds a two-entity Vietnam org (LE1: Dept LE1 with L1 manager + all 4 Ly check triggers +
   * sealed preboarding candidate; LE2: Dept LE2 with stalled + overdue candidates) so every
   * pillar can verify exact isolation, RBAC, SubjectVault, and AI/Vy invariants.
   */
  async function setupPipelineOrg(prefix: string) {
    const o = await setupOrg(prefix);
    const http = makeHttp(o);

    const branchEntity = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, is_default, created_by)
         VALUES ($1, 'Chi Nhanh LE2 S465', 'branch', false, $2) RETURNING id`,
        [o.orgId, o.owner],
      )
    ).rows[0]!.id;

    // Make l1Manager a real department manager of LE1 Dept (and linked employee) plus link plain member.
    const deptLe1 = (
      await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
        legalEntityId: o.mainEntity,
        name: DEPT_LE1_NAME,
        code: 'S465A',
        payFunction: 'production',
      })
    ).departmentId;
    await o.exec(o.owner, 'hr.department.set_manager', {
      departmentId: deptLe1,
      managerUserId: o.l1Manager,
    });
    const l1Emp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.mainEntity,
      departmentId: deptLe1,
      displayName: 'Truong Phong L1 S465',
      userId: o.l1Manager,
      employment: {
        effectiveFrom: '2025-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '22000000',
      },
    });
    const memberEmp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.mainEntity,
      departmentId: deptLe1,
      displayName: 'Nhan Vien Thuong S465',
      userId: o.member,
      employment: {
        effectiveFrom: '2025-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '16000000',
      },
    });

    const deptLe2 = (
      await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
        legalEntityId: branchEntity,
        name: DEPT_LE2_NAME,
        code: 'S465B',
        payFunction: 'admin',
      })
    ).departmentId;

    const opLe1 = (
      await o.exec<HrOpeningWritten>(o.owner, 'hr.recruiting.opening.add', {
        legalEntityId: o.mainEntity,
        departmentId: deptLe1,
        title: OPENING_LE1_TITLE,
        departmentName: DEPT_LE1_NAME,
        contractType: 'fixed_term',
        region: 'I',
        budgetMinWage: '22000000',
        budgetMaxWage: '36000000',
      })
    ).openingId;

    const opLe2 = (
      await o.exec<HrOpeningWritten>(o.owner, 'hr.recruiting.opening.add', {
        legalEntityId: branchEntity,
        departmentId: deptLe2,
        title: OPENING_LE2_TITLE,
        departmentName: DEPT_LE2_NAME,
        contractType: 'fixed_term',
        region: 'I',
      })
    ).openingId;

    // 0. Applied candidate > 10 days old (excluded from Check 1 which targets screening/interview).
    const twelveDaysAgo = new Date(Date.now() - 12 * 86_400_000).toISOString();
    const cAppliedOld = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_hr.candidate (
          org_id, legal_entity_id, opening_id, display_name, email, stage,
          source, matched_skills, created_by, created_at, updated_at
        )
        VALUES ($1, $2, $3, $4, 'applied.old@hr46w2-inv.test', 'applied', 'direct', '{}', $5, $6, $6)
        RETURNING id`,
        [o.orgId, o.mainEntity, opLe1, CAND_NAMES.appliedOldLe1, o.admin, twelveDaysAgo],
      )
    ).rows[0]!.id;
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate_stage_transition (
        org_id, legal_entity_id, candidate_id, from_stage, to_stage, occurred_at, created_by
      ) VALUES ($1, $2, $3, NULL, 'applied', $4, $5)`,
      [o.orgId, o.mainEntity, cAppliedOld, twelveDaysAgo, o.admin],
    );

    // 1. Check 1 (LE1): screening candidate stalled 15 days (>= 14d -> block).
    const sixteenDaysAgo = new Date(Date.now() - 16 * 86_400_000).toISOString();
    const fifteenDaysAgo = new Date(Date.now() - 15 * 86_400_000).toISOString();
    const cStalledLe1 = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_hr.candidate (
          org_id, legal_entity_id, opening_id, display_name, email, phone, stage,
          source, matched_skills, expected_wage, notes, created_by, created_at, updated_at
        )
        VALUES ($1, $2, $3, $4, 'lan.kin@hr46w2-inv.test', $5, 'screening',
                'direct', '{}', $6, $7, $8, $9, $10)
        RETURNING id`,
        [
          o.orgId,
          o.mainEntity,
          opLe1,
          CAND_NAMES.stalledLe1,
          RAW_PHONE,
          STALLED_WAGE,
          STALLED_NOTES,
          o.admin,
          sixteenDaysAgo,
          fifteenDaysAgo,
        ],
      )
    ).rows[0]!.id;
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate_stage_transition (
        org_id, legal_entity_id, candidate_id, from_stage, to_stage, occurred_at, created_by
      )
      VALUES ($1, $2, $3, NULL, 'applied', $4, $6),
             ($1, $2, $3, 'applied', 'screening', $5, $6)`,
      [o.orgId, o.mainEntity, cStalledLe1, sixteenDaysAgo, fifteenDaysAgo, o.admin],
    );

    // 2. Check 2 (LE1): interview ended > 24h ago with 0 scorecards.
    const cOverdueLe1 = (
      await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
        legalEntityId: o.mainEntity,
        openingId: opLe1,
        displayName: CAND_NAMES.overdueLe1,
        email: 'duc.kin@hr46w2-inv.test',
        source: 'referral',
      })
    ).candidateId;
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: cOverdueLe1,
      toStage: 'interview',
    });
    await adminPool.query(
      `UPDATE ludy_hr.candidate
          SET interview_starts_at = $2, interview_ends_at = $3
        WHERE org_id = $1 AND id = $4`,
      [
        o.orgId,
        new Date(Date.now() - 32 * 3_600_000).toISOString(),
        new Date(Date.now() - 30 * 3_600_000).toISOString(),
        cOverdueLe1,
      ],
    );

    // 3a. Check 3 (LE1): accepted offer not yet hired + submitted preboarding with 4 sealed fields.
    const cAcceptedLe1 = (
      await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
        legalEntityId: o.mainEntity,
        openingId: opLe1,
        displayName: CAND_NAMES.acceptedLe1,
        email: 'bao.kin@hr46w2-inv.test',
        phone: RAW_PHONE,
        source: 'direct',
      })
    ).candidateId;
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: cAcceptedLe1,
      toStage: 'offer',
      agreedWage: OFFER_WAGE,
      plannedStartOn: '2026-08-01',
    });
    const offerAcceptedLe1 = (
      await o.exec<HrJobOfferWritten>(o.admin, 'hr.recruiting.offer.create', {
        candidateId: cAcceptedLe1,
        jobTitle: OPENING_LE1_TITLE,
        departmentName: DEPT_LE1_NAME,
        contractType: 'fixed_term',
        offeredBaseWage: OFFER_WAGE,
        allowancesWage: '2000000',
        probationWage: '26814143',
        probationMonths: 3,
        startOn: '2026-08-01',
      })
    ).offerId;
    await o.exec(o.owner, 'hr.recruiting.offer.approve', { offerId: offerAcceptedLe1 });
    await o.exec(o.admin, 'hr.recruiting.offer.mark_status', {
      offerId: offerAcceptedLe1,
      status: 'sent',
    });
    await o.exec(o.admin, 'hr.recruiting.offer.mark_status', {
      offerId: offerAcceptedLe1,
      status: 'accepted',
    });

    // 3b. Check 3 (LE1): sent offer expiring in 3 days.
    const cExpiringLe1 = (
      await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
        legalEntityId: o.mainEntity,
        openingId: opLe1,
        displayName: CAND_NAMES.expiringLe1,
        email: 'yen.kin@hr46w2-inv.test',
        source: 'job_board',
      })
    ).candidateId;
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: cExpiringLe1,
      toStage: 'offer',
    });
    const expiringDate = addDaysIso(localDateInTimeZone(new Date(), 'Asia/Ho_Chi_Minh'), 3);
    const offerExpiringLe1 = (
      await o.exec<HrJobOfferWritten>(o.admin, 'hr.recruiting.offer.create', {
        candidateId: cExpiringLe1,
        jobTitle: OPENING_LE1_TITLE,
        departmentName: DEPT_LE1_NAME,
        contractType: 'fixed_term',
        offeredBaseWage: EXPIRING_WAGE,
        allowancesWage: '1000000',
        probationMonths: 2,
        startOn: '2026-08-01',
        expiresOn: expiringDate,
      })
    ).offerId;
    await o.exec(o.owner, 'hr.recruiting.offer.approve', { offerId: offerExpiringLe1 });
    await o.exec(o.admin, 'hr.recruiting.offer.mark_status', {
      offerId: offerExpiringLe1,
      status: 'sent',
    });

    // 4. Check 4 (LE1): hired candidate missing onboarding.
    const cHiredMissingLe1 = (
      await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
        legalEntityId: o.mainEntity,
        openingId: opLe1,
        displayName: CAND_NAMES.hiredMissingLe1,
        email: 'tung.kin@hr46w2-inv.test',
        source: 'direct',
      })
    ).candidateId;
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: cHiredMissingLe1,
      toStage: 'offer',
      agreedWage: HIRED_WAGE,
      plannedStartOn: '2026-08-01',
    });
    const hiredMissingRes = await o.exec<HrCandidateHireResult>(
      o.admin,
      'hr.recruiting.candidate.hire',
      {
        candidateId: cHiredMissingLe1,
        departmentId: deptLe1,
        effectiveFrom: '2026-08-01',
        contractType: 'fixed_term',
        termMonths: 12,
        region: 'I',
        baseWage: HIRED_WAGE,
      },
    );

    // 5. Rejected candidate in LE1 for owner-only erase RBAC invariant.
    const cRejectedLe1 = (
      await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
        legalEntityId: o.mainEntity,
        openingId: opLe1,
        displayName: CAND_NAMES.rejectedEraseLe1,
        email: 'erased.kin@hr46w2-inv.test',
        source: 'direct',
      })
    ).candidateId;
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: cRejectedLe1,
      toStage: 'rejected',
    });

    // 6. LE2 candidates (1 stalled in screening + 1 overdue scorecard) for strict le_scope isolation.
    const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const nineDaysAgo = new Date(Date.now() - 9 * 86_400_000).toISOString();
    const cStalledLe2 = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_hr.candidate (
          org_id, legal_entity_id, opening_id, display_name, email, stage,
          source, matched_skills, created_by, created_at, updated_at
        )
        VALUES ($1, $2, $3, $4, 'le2.stalled@hr46w2-inv.test', 'screening', 'direct', '{}', $5, $6, $7)
        RETURNING id`,
        [o.orgId, branchEntity, opLe2, CAND_NAMES.stalledLe2, o.owner, tenDaysAgo, nineDaysAgo],
      )
    ).rows[0]!.id;
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate_stage_transition (
        org_id, legal_entity_id, candidate_id, from_stage, to_stage, occurred_at, created_by
      )
      VALUES ($1, $2, $3, NULL, 'applied', $4, $6),
             ($1, $2, $3, 'applied', 'screening', $5, $6)`,
      [o.orgId, branchEntity, cStalledLe2, tenDaysAgo, nineDaysAgo, o.owner],
    );

    const cOverdueLe2 = (
      await o.exec<HrCandidateWritten>(o.owner, 'hr.recruiting.candidate.add', {
        legalEntityId: branchEntity,
        openingId: opLe2,
        displayName: CAND_NAMES.overdueLe2,
        email: 'le2.overdue@hr46w2-inv.test',
        source: 'direct',
      })
    ).candidateId;
    await o.exec(o.owner, 'hr.recruiting.candidate.move_stage', {
      candidateId: cOverdueLe2,
      toStage: 'interview',
    });
    await adminPool.query(
      `UPDATE ludy_hr.candidate
          SET interview_starts_at = $2, interview_ends_at = $3
        WHERE org_id = $1 AND id = $4`,
      [
        o.orgId,
        new Date(Date.now() - 36 * 3_600_000).toISOString(),
        new Date(Date.now() - 35 * 3_600_000).toISOString(),
        cOverdueLe2,
      ],
    );

    return {
      ...o,
      ...http,
      branchEntity,
      deptLe1,
      deptLe2,
      l1EmpId: l1Emp.employeeId as string,
      memberEmpId: memberEmp.employeeId as string,
      opLe1,
      opLe2,
      cAppliedOld,
      cStalledLe1,
      cOverdueLe1,
      cAcceptedLe1,
      offerAcceptedLe1,
      cExpiringLe1,
      offerExpiringLe1,
      cHiredMissingLe1,
      hiredMissingEmployeeId: hiredMissingRes.employeeId,
      cRejectedLe1,
      cStalledLe2,
      cOverdueLe2,
    };
  }

  function modelAnswering(
    makeOutput: (
      input: AgentRecruitingPipelineBriefInput,
    ) => { narrative: string; highlights?: string[]; priorities?: string[] },
    seen: string[] = [],
    during: () => Promise<unknown> = async () => undefined,
  ): NonNullable<HrRecruitingPipelineAi['reader']> {
    return {
      hrRecruitingPipelineBrief: async (briefInput, options) =>
        askRecruitingPipelineBrief(briefInput, {
          ...options,
          generate: async ({ system, prompt }) =>
            metered('hr.recruiting_pipeline_brief', async () => {
              seen.push(system, prompt);
              await during();
              return {
                output: { highlights: [], priorities: [], ...makeOutput(briefInput) },
                usage: { inputTokens: 110, outputTokens: 60 },
              };
            }),
        }),
    };
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Pillar 1: Tenant & Legal Entity Isolation (org_id & le_scope)
  // -------------------------------------------------------------------------------------------------------------------
  it('enforces cross-org (org_id) and narrow legal entity (le_scope) isolation across board, detail360, aiStatus, brief, move_stage, hire, preboarding.invite.create, and Vy watches', async () => {
    const t = await setupPipelineOrg('tenancy');
    const other = await setupOrg('tenancy-other');
    const otherHttp = makeHttp(other);

    const tIds = [
      t.orgId,
      t.mainEntity,
      t.branchEntity,
      t.deptLe1,
      t.deptLe2,
      t.opLe1,
      t.opLe2,
      t.cStalledLe1,
      t.cOverdueLe1,
      t.cAcceptedLe1,
      t.offerAcceptedLe1,
      t.cExpiringLe1,
      t.offerExpiringLe1,
      t.cHiredMissingLe1,
      t.hiredMissingEmployeeId,
      t.cStalledLe2,
      t.cOverdueLe2,
    ];

    // 1. Cross-org isolation: `other` sees zero items/watches and cannot read or mutate any of `t`'s IDs.
    const otherBoard = await other.query<HrRecruitingPipelineBoardResult>(
      other.owner,
      'hr.recruiting.pipeline.board',
      {},
    );
    expect(otherBoard.summary.totalCandidates).toBe(0);
    expect(otherBoard.openings).toEqual([]);
    expectWithout(otherBoard, [...ALL_RECRUITING_CONTENT, ...tIds]);

    await expectRefused(
      other.query(other.owner, 'hr.recruiting.pipeline.board', { legalEntityId: t.mainEntity }),
      [404],
    );
    await expectRefused(
      other.query(other.owner, 'hr.recruiting.candidate.detail360', { candidateId: t.cAcceptedLe1 }),
      [404],
    );
    const otherStatus = await other.runAiStatus(other.owner, {});
    expect(otherStatus.checks.every((c) => c.count === 0)).toBe(true);
    await expectRefused(other.runAiStatus(other.owner, { legalEntityId: t.mainEntity }), [404]);
    await expectRefused(other.runAiStatus(other.owner, { openingId: t.opLe1 }), [404]);

    const otherBrief = await other.runBrief(other.owner, { checksOnly: true });
    expect(otherBrief.checks.every((c) => c.count === 0)).toBe(true);
    await expectRefused(other.runBrief(other.owner, { legalEntityId: t.mainEntity }), [404]);
    await expectRefused(other.runBrief(other.owner, { openingId: t.opLe1 }), [404]);
    await expectRefused(
      other.query(other.owner, 'hr.recruiting.pipeline.ai_status', {
        legalEntityId: t.mainEntity,
      }),
      [404],
    );
    await expectRefused(
      other.exec(other.owner, 'hr.recruiting.pipeline.brief_audit', {
        legalEntityId: t.mainEntity,
        lang: 'vi',
        aiOk: false,
        aiMode: 'off',
        checkCount: 4,
        flaggedCheckCount: 0,
        blockingCheckCount: 0,
      }),
      [404],
    );

    // Cross-org mutation refusals: move_stage, hire, preboarding.invite.create.
    await expectRefused(
      other.exec(other.owner, 'hr.recruiting.candidate.move_stage', {
        candidateId: t.cStalledLe1,
        toStage: 'interview',
      }),
      [404],
    );
    await expectRefused(
      other.exec(other.owner, 'hr.recruiting.candidate.hire', {
        candidateId: t.cAcceptedLe1,
        termMonths: 12,
      }),
      [404],
    );
    await expectRefused(
      other.exec(other.owner, 'hr.preboarding.invite.create', {
        candidateId: t.cAcceptedLe1,
      }),
      [404],
    );
    await expectRefused(
      other.exec(other.owner, 'hr.preboarding.invite.create', {
        jobOfferId: t.offerAcceptedLe1,
      }),
      [404],
    );
    await expectRefused(
      other.exec(other.owner, 'hr.preboarding.invite.create', {
        employeeId: t.hiredMissingEmployeeId,
        inviteKind: 'employee_self_onboarding',
      }),
      [404],
    );
    await expectRefused(
      other.exec(other.owner, 'hr.preboarding.invite.create', {
        legalEntityId: t.mainEntity,
      }),
      [404, 422],
    );

    // Non-member of `other` (`t.owner`) is denied 403 on `other`'s org; HTTP RPC cross-org also refuses.
    await expectRefused(other.query(t.owner, 'hr.recruiting.pipeline.board', {}), [403]);
    const otherRpcDetail = await otherHttp.rpc('hr/recruiting/candidates/detail360', other.owner, {
      candidateId: t.cAcceptedLe1,
    });
    expect(otherRpcDetail.status).toBe(404);
    expect(await other.watches(other.owner)).toEqual([]);

    // 2. Narrow le_scope isolation: admin scoped strictly to branchEntity (LE2) reaches zero LE1 rows.
    const le1Secrets = [
      CAND_NAMES.stalledLe1,
      CAND_NAMES.overdueLe1,
      CAND_NAMES.acceptedLe1,
      CAND_NAMES.expiringLe1,
      CAND_NAMES.hiredMissingLe1,
      DEPT_LE1_NAME,
      OPENING_LE1_TITLE,
      STALLED_NOTES,
      t.mainEntity,
      t.deptLe1,
      t.opLe1,
      t.cStalledLe1,
      t.cOverdueLe1,
      t.cAcceptedLe1,
      t.offerAcceptedLe1,
      t.cExpiringLe1,
      t.cHiredMissingLe1,
      t.hiredMissingEmployeeId,
    ];

    const fullWatches = await t.watches(t.admin);
    const fullSlaCount = fullWatches.find((w) => w.id === 'hr-recruiting-sla-bottleneck')?.count ?? 0;
    const fullOfferCount = fullWatches.find((w) => w.id === 'hr-recruiting-offer-ready-to-hire')?.count ?? 0;
    expect(fullSlaCount).toBe(4); // LE1 (stalled + overdue) + LE2 (stalled + overdue)
    expect(fullOfferCount).toBe(3); // LE1 only (accepted + expiring + hiredMissing)

    await inContext(t, { userId: t.admin, role: 'admin', scopes: [t.branchEntity] }, async (call) => {
      // Explicit LE1 targets rejected 403/404 across every Stage 46 query & command.
      await expect(
        call('hr.recruiting.pipeline.board', { legalEntityId: t.mainEntity }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        call('hr.recruiting.candidate.detail360', { candidateId: t.cAcceptedLe1 }),
      ).rejects.toMatchObject({ code: 'HR_CANDIDATE_NOT_FOUND', status: 404 });
      await expect(
        call('hr.recruiting.pipeline.ai_status', { legalEntityId: t.mainEntity }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        call('hr.recruiting.pipeline.ai_status', { requiredLegalEntityIds: [t.mainEntity] }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        call('hr.recruiting.pipeline.brief_read', { legalEntityId: t.mainEntity, lang: 'vi' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        call('hr.recruiting.pipeline.brief_audit', {
          legalEntityId: t.mainEntity,
          lang: 'vi',
          aiOk: false,
          aiMode: 'off',
          checkCount: 4,
          flaggedCheckCount: 0,
          blockingCheckCount: 0,
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        call('hr.recruiting.pipeline.brief_audit', {
          lang: 'vi',
          aiOk: false,
          aiMode: 'off',
          checkCount: 4,
          flaggedCheckCount: 0,
          blockingCheckCount: 0,
          requiredLegalEntityIds: [t.mainEntity],
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

      // Cross-LE mutation refusals under narrow le_scope: move_stage, hire, preboarding.invite.create.
      await expectRefused(
        call('hr.recruiting.candidate.move_stage', {
          candidateId: t.cStalledLe1,
          toStage: 'interview',
        }),
        [403, 404],
      );
      await expectRefused(
        call('hr.recruiting.candidate.hire', {
          candidateId: t.cAcceptedLe1,
          termMonths: 12,
        }),
        [403, 404],
      );
      await expectRefused(
        call('hr.preboarding.invite.create', { candidateId: t.cAcceptedLe1 }),
        [403, 404],
      );
      await expectRefused(
        call('hr.preboarding.invite.create', { jobOfferId: t.offerAcceptedLe1 }),
        [403, 404],
      );
      await expectRefused(
        call('hr.preboarding.invite.create', {
          employeeId: t.hiredMissingEmployeeId,
          inviteKind: 'employee_self_onboarding',
        }),
        [403, 404],
      );

      // Omitting legalEntityId sees strictly LE2 rows across board, detail360, brief_read, and Vy watches.
      const le2Board = await call<HrRecruitingPipelineBoardResult>('hr.recruiting.pipeline.board', {});
      expect(le2Board.openings.map((op) => op.id)).toEqual([t.opLe2]);
      expect(
        le2Board.columns.flatMap((col) => col.cards.map((c) => c.candidateId)).sort(),
      ).toEqual([t.cStalledLe2, t.cOverdueLe2].sort());
      expectWithout(le2Board, [...le1Secrets, ...SEALED_SECRETS]);

      const le2Detail = await call<HrRecruitingCandidateDetail360Result>(
        'hr.recruiting.candidate.detail360',
        { candidateId: t.cStalledLe2 },
      );
      expect(le2Detail.candidate.id).toBe(t.cStalledLe2);
      expectWithout(le2Detail, [...le1Secrets, ...SEALED_SECRETS]);

      const le2BriefRead = await call<HrRecruitingPipelineBriefSourceData>(
        'hr.recruiting.pipeline.brief_read',
        { lang: 'vi' },
      );
      expect(le2BriefRead.scopeLegalEntityIds).toEqual([t.branchEntity]);
      expect(le2BriefRead.source.totalCounts).toMatchObject({
        slaBottleneck: 1,
        scorecardOverdue: 1,
        offerAcceptedNotHired: 0,
        offerSentExpiringSoon: 0,
        offerAlertTotal: 0,
        hiredMissingOnboarding: 0,
      });
      expectWithout(le2BriefRead.source, [...ALL_RECRUITING_CONTENT, ...tIds]);

      const le2Watches = (await call<TodayItem[]>('hr.today', {})).filter((w) =>
        (WATCH_IDS as readonly string[]).includes(w.id),
      );
      expect(le2Watches.map((w) => [w.id, w.count])).toEqual([
        ['hr-recruiting-sla-bottleneck', 2],
      ]);
      expect(le2Watches[0]!.count).toBeLessThan(fullSlaCount);
      expectWithout(le2Watches, [...ALL_RECRUITING_CONTENT, ...tIds]);
    });

    // 3. Defense-in-depth without RLS (owner connection): explicit legalEntityScopeSql & assertLegalEntityAllowed still block LE1.
    await inContext(
      t,
      { userId: t.admin, role: 'admin', scopes: [t.branchEntity] },
      async (call) => {
        await expect(
          call('hr.recruiting.pipeline.board', { legalEntityId: t.mainEntity }),
        ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
        await expect(
          call('hr.recruiting.candidate.detail360', { candidateId: t.cAcceptedLe1 }),
        ).rejects.toMatchObject({ code: 'HR_CANDIDATE_NOT_FOUND', status: 404 });
        await expect(
          call('hr.recruiting.candidate.hire', { candidateId: t.cAcceptedLe1, termMonths: 12 }),
        ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
        await expect(
          call('hr.preboarding.invite.create', { candidateId: t.cAcceptedLe1 }),
        ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      },
      { enforceRls: false },
    );

    // Verify LE1 candidate stage and preboarding invite table were completely untouched by failed attacks.
    const untouched = await adminPool.query<{ id: string; stage: string; hired_employee_id: string | null }>(
      `SELECT id, stage, hired_employee_id FROM ludy_hr.candidate WHERE org_id = $1 AND id = ANY($2::uuid[])`,
      [t.orgId, [t.cStalledLe1, t.cAcceptedLe1]],
    );
    const untouchedMap = new Map(untouched.rows.map((r) => [r.id, r]));
    expect(untouchedMap.get(t.cStalledLe1)?.stage).toBe('screening');
    expect(untouchedMap.get(t.cAcceptedLe1)?.stage).toBe('offer');
    expect(untouchedMap.get(t.cAcceptedLe1)?.hired_employee_id).toBeNull();
    const inviteCount = await adminPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ludy_hr.preboarding_invite WHERE org_id = $1`,
      [t.orgId],
    );
    expect(Number(inviteCount.rows[0]?.n ?? 0)).toBe(0);
  }, 180_000);

  // -------------------------------------------------------------------------------------------------------------------
  // Pillar 2: Strict owner/admin RBAC Enforcement & owner-only candidate.erase
  // -------------------------------------------------------------------------------------------------------------------
  it('enforces strict owner/admin RBAC across all Stage 46 endpoints & Vy watches, and keeps candidate.erase owner-only with fresh MFA', async () => {
    const t = await setupPipelineOrg('rbac');
    const map = stage46PipelineInputs(t.mainEntity, t.cAcceptedLe1);

    // Exhaustive Stage 46 endpoint pin: any newly added hr.recruiting.pipeline.* endpoint must be listed here.
    const stage46 = [...COMMANDS, ...QUERIES].filter(
      (d) => d.name.startsWith('hr.recruiting.pipeline.') || d.name === 'hr.recruiting.candidate.detail360',
    );
    expect(stage46.map((d) => d.name).sort()).toEqual(Object.keys(map).sort());
    for (const sensitiveName of [
      'hr.recruiting.pipeline.board',
      'hr.recruiting.candidate.detail360',
      'hr.recruiting.pipeline.ai_status',
      'hr.recruiting.pipeline.brief_read',
    ]) {
      expect(stage46.find((d) => d.name === sensitiveName)?.sensitive, sensitiveName).toBe(true);
    }
    expect(COMMANDS.find((d) => d.name === 'hr.recruiting.pipeline.brief_audit')).toMatchObject({
      risk: 'R0',
      writes: [],
    });
    expect(COMMANDS.find((d) => d.name === 'hr.recruiting.candidate.erase')).toMatchObject({
      risk: 'R3',
      sideEffect: 'irreversible',
    });
    expect(COMMANDS.find((d) => d.name === 'hr.preboarding.invite.create')?.noIdempotency).toBe(true);

    // 1. member, L1 department manager (managing Dept LE1 with direct reports), unlinked member, and viewer
    //    ALL receive 403 FORBIDDEN on every Stage 46 endpoint, RPC route, recruiting mutation, and [] on Vy watches.
    for (const deniedId of [t.member, t.l1Manager, t.unlinked, t.viewer]) {
      for (const [name, input] of Object.entries(map)) {
        await expect(t.call(deniedId, name, input), `${name}`).rejects.toMatchObject({
          code: 'FORBIDDEN',
          status: 403,
        });
      }
      await expect(t.runAiStatus(deniedId, {})).rejects.toMatchObject({
        code: 'FORBIDDEN',
        status: 403,
      });
      await expect(t.runBrief(deniedId, { checksOnly: true })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        status: 403,
      });
      await expect(
        t.exec(deniedId, 'hr.recruiting.candidate.move_stage', {
          candidateId: t.cStalledLe1,
          toStage: 'interview',
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        t.exec(deniedId, 'hr.recruiting.candidate.hire', {
          candidateId: t.cAcceptedLe1,
          termMonths: 12,
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        t.exec(deniedId, 'hr.preboarding.invite.create', {
          candidateId: t.cAcceptedLe1,
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        t.query(deniedId, 'hr.recruiting.candidate.hire_preview', {
          candidateId: t.cAcceptedLe1,
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

      expect((await t.rpc('hr/recruiting/pipeline/board', deniedId, {})).status).toBe(403);
      expect(
        (
          await t.rpc('hr/recruiting/candidates/detail360', deniedId, {
            candidateId: t.cAcceptedLe1,
          })
        ).status,
      ).toBe(403);
      expect((await t.rpc('hr/recruiting/pipeline/aiStatus', deniedId, {})).status).toBe(403);
      expect(
        (await t.rpc('hr/recruiting/pipeline/brief', deniedId, { checksOnly: true })).status,
      ).toBe(403);

      // L1 manager, plain member, unlinked member, and viewer NEVER see Stage 46 Vy watches.
      expect(await t.watches(deniedId)).toEqual([]);
    }

    // 2. owner & admin succeed on Stage 46 RPCs and record sensitive read audit rows with zero PII.
    for (const allowedId of [t.owner, t.admin]) {
      const rpcBoard = await t.rpc<HrRecruitingPipelineBoardResult>(
        'hr/recruiting/pipeline/board',
        allowedId,
        {},
      );
      expect(rpcBoard.status).toBe(200);
      expect(rpcBoard.body.columns.map((c) => c.stage)).toEqual([...RECRUITING_PIPELINE_STAGES]);

      const rpcDetail = await t.rpc<HrRecruitingCandidateDetail360Result>(
        'hr/recruiting/candidates/detail360',
        allowedId,
        { candidateId: t.cAcceptedLe1 },
      );
      expect(rpcDetail.status).toBe(200);
      expect(rpcDetail.body.candidate.id).toBe(t.cAcceptedLe1);

      const rpcStatus = await t.rpc<HrRecruitingPipelineAiStatusResult>(
        'hr/recruiting/pipeline/aiStatus',
        allowedId,
        {},
      );
      expect(rpcStatus.status).toBe(200);
      expect(rpcStatus.body.llmCost).toBe(0);

      const rpcBrief = await t.rpc<HrRecruitingPipelineBriefResult>(
        'hr/recruiting/pipeline/brief',
        allowedId,
        { checksOnly: true, lang: 'en' },
      );
      expect(rpcBrief.status).toBe(200);
      expect(rpcBrief.body.llmCost).toBe(0);
    }

    const { rows: sensitiveAudits } = await adminPool.query<{ command: string; detail: unknown }>(
      `SELECT command, detail FROM ludy_kernel.audit_event
        WHERE org_id = $1
          AND command IN ('hr.recruiting.pipeline.board', 'hr.recruiting.candidate.detail360')`,
      [t.orgId],
    );
    const auditedCmds = new Set(sensitiveAudits.map((r) => r.command));
    expect(auditedCmds.has('hr.recruiting.pipeline.board')).toBe(true);
    expect(auditedCmds.has('hr.recruiting.candidate.detail360')).toBe(true);
    expectWithout(sensitiveAudits, ALL_RECRUITING_CONTENT);

    // 3. hr.recruiting.candidate.erase remains strictly owner-only + fresh MFA step-up.
    for (const nonOwnerId of [t.admin, t.l1Manager, t.member, t.viewer]) {
      await expect(
        t.exec(nonOwnerId, 'hr.recruiting.candidate.erase', { candidateId: t.cRejectedLe1 }, asMfa(nonOwnerId)),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }
    await expect(
      t.exec(t.owner, 'hr.recruiting.candidate.erase', { candidateId: t.cRejectedLe1 }, asUser(t.owner)),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });

    await t.exec(t.owner, 'hr.recruiting.candidate.erase', { candidateId: t.cRejectedLe1 }, asMfa(t.owner));
    const defaultBoard = await t.query<HrRecruitingPipelineBoardResult>(
      t.admin,
      'hr.recruiting.pipeline.board',
      {},
    );
    expect(
      defaultBoard.columns.flatMap((c) => c.cards.map((card) => card.candidateId)),
    ).not.toContain(t.cRejectedLe1);

    const archivedBoard = await t.query<HrRecruitingPipelineBoardResult>(
      t.admin,
      'hr.recruiting.pipeline.board',
      { includeArchived: true },
    );
    const erasedCard = archivedBoard.columns
      .find((c) => c.stage === 'rejected')
      ?.cards.find((card) => card.candidateId === t.cRejectedLe1);
    expect(erasedCard?.displayName).toBe(HR_ERASED_NAME);
    expect(erasedCard?.erasedAt).not.toBeNull();
    expectWithout(archivedBoard, [CAND_NAMES.rejectedEraseLe1, 'erased.kin@hr46w2-inv.test']);
  }, 180_000);

  // -------------------------------------------------------------------------------------------------------------------
  // Pillar 3: SubjectVault Zero-Unseal & Hire Reseal/Shred Integrity + Token Hash Security
  // -------------------------------------------------------------------------------------------------------------------
  it('guarantees zero SubjectVault unseal on board/detail360/AI/watches, SHA-256-only invite tokens, and payroll_employee.id === preboarding_invite.id reseal + staging shred on hire', async () => {
    const t = await setupPipelineOrg('vault');

    // 1. preboarding.invite.create refuses idempotencyKey (one-time secret never cached),
    //    returns plaintext token once, and persists ONLY SHA-256 token_hash.
    await expect(
      rt.execute(
        'hr.preboarding.invite.create',
        { candidateId: t.cAcceptedLe1, jobOfferId: t.offerAcceptedLe1 },
        { actor: asMfa(t.admin), orgId: t.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_UNSUPPORTED', status: 400 });

    const invite = await t.exec<HrPreboardingInviteCreated>(t.admin, 'hr.preboarding.invite.create', {
      candidateId: t.cAcceptedLe1,
      jobOfferId: t.offerAcceptedLe1,
      expectedStartDate: '2026-08-01',
    });
    expect(typeof invite.token).toBe('string');
    expect(invite.token.length).toBeGreaterThanOrEqual(32);

    const inviteDb = await adminPool.query<{
      token_hash: string;
      row_json: string;
    }>(
      `SELECT token_hash, row_to_json(pi)::text AS row_json
         FROM ludy_hr.preboarding_invite pi
        WHERE org_id = $1 AND id = $2`,
      [t.orgId, invite.inviteId],
    );
    expect(inviteDb.rows[0]?.token_hash).toBe(sha256Hex(invite.token));
    expect(inviteDb.rows[0]?.row_json).not.toContain(invite.token);

    const inviteAudit = await adminPool.query<{ payload: string }>(
      `SELECT row_to_json(audit_event)::text AS payload
         FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command = 'hr.preboarding.invite.create'`,
      [t.orgId],
    );
    expect(inviteAudit.rows.length).toBeGreaterThanOrEqual(1);
    expectWithout(inviteAudit.rows, [invite.token, RAW_CCCD, RAW_TAX, RAW_BHXH, RAW_BANK]);

    // 2. Submit candidate preboarding packet sealing all 4 sensitive fields under staging_subject_ref.
    const submitRes = await t.postPreboardSubmit({
      token: invite.token,
      pdplConsentAccepted: true,
      pdplNoticeVersion: HR_PREBOARDING_PDPL_NOTICE_VERSION,
      displayName: CAND_NAMES.acceptedLe1,
      email: 'bao.kin@hr46w2-inv.test',
      phone: RAW_PHONE,
      address: '456 Nguyen Hue, Quan 1, TP HCM',
      birthDate: '1993-04-12',
      nationalId: RAW_CCCD,
      taxCode: RAW_TAX,
      insuranceNumber: RAW_BHXH,
      bankCode: 'VCB',
      bankAccount: RAW_BANK,
      dependents: [{ fullName: 'Nguyen Con Nho S465', relationship: 'child', birthDate: '2022-01-15' }],
    });
    expect(submitRes.status).toBe(200);
    expect(((await submitRes.json()) as HrPublicPreboardingSubmitResult).status).toBe('submitted');

    // Candidate invite (employee_id IS NULL) seals directly under employee:<inviteId> so hire preserves
    // payroll_employee.id === preboarding_invite.id with zero re-encryption (staging_subject_ref is null).
    const expectedEmployeeRef = `employee:${invite.inviteId}`;
    const stagedRow = await adminPool.query<{
      staging_subject_ref: string | null;
      national_id_sealed: string | null;
      tax_code_sealed: string | null;
      insurance_number_sealed: string | null;
      bank_account_sealed: string | null;
    }>(
      `SELECT staging_subject_ref, national_id_sealed, tax_code_sealed,
              insurance_number_sealed, bank_account_sealed
         FROM ludy_hr.preboarding_invite
        WHERE org_id = $1 AND id = $2`,
      [t.orgId, invite.inviteId],
    );
    expect(stagedRow.rows[0]?.staging_subject_ref).toBeNull();
    expect(stagedRow.rows[0]?.national_id_sealed?.startsWith('ludy:s1:')).toBe(true);
    expect(stagedRow.rows[0]?.tax_code_sealed?.startsWith('ludy:s1:')).toBe(true);
    expect(stagedRow.rows[0]?.insurance_number_sealed?.startsWith('ludy:s1:')).toBe(true);
    expect(stagedRow.rows[0]?.bank_account_sealed?.startsWith('ludy:s1:')).toBe(true);
    expectWithout(stagedRow.rows[0], [RAW_CCCD, RAW_TAX, RAW_BHXH, RAW_BANK]);

    const subjectRefsBefore = (
      await adminPool.query<{ ref: string }>(
        `SELECT ref FROM ludy_kernel.subject_key WHERE org_id = $1 ORDER BY ref`,
        [t.orgId],
      )
    ).rows.map((r) => r.ref);
    expect(subjectRefsBefore).toContain(expectedEmployeeRef);

    // 3. Spy on SubjectVault & SQL queries across board, detail360, hire_preview, AI reads, and Vy watches:
    //    ZERO SubjectVault open/unwrap calls, ZERO subject_key reads, masked presence booleans ONLY.
    const openSpy = vi.spyOn(subjectVault, 'open');
    const unwrapSpy = vi.spyOn(subjectVault, 'unwrap');
    const statements: string[] = [];
    const origConnect = appPool.connect.bind(appPool) as () => Promise<pg.PoolClient>;
    const connectSpy = vi.spyOn(appPool, 'connect').mockImplementation((async () => {
      const client = await origConnect();
      const target = client as unknown as {
        query: (...args: unknown[]) => unknown;
        release: (...args: unknown[]) => void;
      };
      const origQuery = target.query;
      const origRelease = target.release;
      target.query = (...args) => {
        const [q] = args;
        statements.push(typeof q === 'string' ? q : ((q as { text?: string } | undefined)?.text ?? ''));
        return origQuery.apply(client, args);
      };
      target.release = (...args) => {
        target.query = origQuery;
        target.release = origRelease;
        return origRelease.apply(client, args);
      };
      return client;
    }) as never);

    const board = await t.query<HrRecruitingPipelineBoardResult>(
      t.admin,
      'hr.recruiting.pipeline.board',
      {},
    );
    const detail = await t.query<HrRecruitingCandidateDetail360Result>(
      t.admin,
      'hr.recruiting.candidate.detail360',
      { candidateId: t.cAcceptedLe1 },
    );
    const hirePreview = await t.query(t.admin, 'hr.recruiting.candidate.hire_preview', {
      candidateId: t.cAcceptedLe1,
    });
    const aiStatus = await t.runAiStatus(t.admin, {});
    const brief = await t.runBrief(t.admin, { checksOnly: true, lang: 'vi' });
    const watches = await t.watches(t.admin);
    connectSpy.mockRestore();

    expect(openSpy).not.toHaveBeenCalled();
    expect(unwrapSpy).not.toHaveBeenCalled();
    const capturedSql = statements.join('\n');
    expect(capturedSql).toContain('preboarding_invite');
    expect(capturedSql).not.toContain('subject_key');

    const acceptedCard = board.columns
      .find((c) => c.stage === 'offer')
      ?.cards.find((c) => c.candidateId === t.cAcceptedLe1);
    expect(acceptedCard).toMatchObject({
      preboardingStatus: 'submitted',
      hasSubmittedPreboarding: true,
    });
    expect(detail.preboarding).toMatchObject({
      inviteId: invite.inviteId,
      inviteKind: 'candidate',
      status: 'submitted',
      pdplConsented: true,
      bankCode: 'VCB',
      hasNationalId: true,
      hasTaxCode: true,
      hasBankAccount: true,
      hasInsuranceNumber: true,
      dependentsCount: 1,
    });
    expectWithout([board, detail, hirePreview, aiStatus, brief, watches], SEALED_SECRETS);

    // 4. candidate.hire preserves payroll_employee.id === preboarding_invite.id, marks invite approved,
    //    and employee:<inviteId> ciphertexts unseal cleanly with fresh MFA.
    openSpy.mockRestore();
    unwrapSpy.mockRestore();
    const hired = await t.exec<HrCandidateHireResult>(t.admin, 'hr.recruiting.candidate.hire', {
      candidateId: t.cAcceptedLe1,
      termMonths: 12,
    });
    expect(hired.stage).toBe('hired');
    expect(hired.employeeId).toBe(invite.inviteId);
    expect(hired.syncedPreboardingInviteId).toBe(invite.inviteId);
    expect(hired.reusedExistingEmployee).toBe(false);

    const inviteAfterHire = await adminPool.query<{
      status: string;
      employee_id: string | null;
      staging_subject_ref: string | null;
    }>(
      `SELECT status, employee_id, staging_subject_ref
         FROM ludy_hr.preboarding_invite
        WHERE org_id = $1 AND id = $2`,
      [t.orgId, invite.inviteId],
    );
    expect(inviteAfterHire.rows[0]).toEqual({
      status: 'approved',
      employee_id: invite.inviteId,
      staging_subject_ref: null,
    });

    const employeeAfterHire = await t.query<HrEmployee>(
      t.admin,
      'hr.payroll.employee.get',
      { employeeId: hired.employeeId },
      asMfa(t.admin),
    );
    expect(employeeAfterHire.id).toBe(invite.inviteId);
    expect(employeeAfterHire.identityNumber).toBe(RAW_CCCD);
    expect(employeeAfterHire.taxCode).toBe(RAW_TAX);
    expect(employeeAfterHire.insuranceNumber).toBe(RAW_BHXH);
    expect(employeeAfterHire.accountNumber).toBe(RAW_BANK);

    const hireAudits = await adminPool.query<{ detail: Record<string, unknown>; payload: string }>(
      `SELECT detail, row_to_json(audit_event)::text AS payload
         FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command = 'hr.recruiting.candidate.hire' AND target_id = $2
        ORDER BY id DESC`,
      [t.orgId, t.cAcceptedLe1],
    );
    expect(hireAudits.rows.length).toBeGreaterThanOrEqual(1);
    expect(hireAudits.rows[0]?.detail).toMatchObject({
      syncedOfferId: t.offerAcceptedLe1,
      syncedPreboardingInviteId: invite.inviteId,
      hasSyncedSealedPii: true,
      reusedExistingEmployee: false,
    });
    expectWithout(hireAudits.rows, [RAW_CCCD, RAW_TAX, RAW_BHXH, RAW_BANK, invite.token]);

    // 5. Staged self-onboarding invite linked to an existing hired employee (employee_id IS NOT NULL):
    //    seals under preboarding_invite:<selfInvite.inviteId>, zero unseal on detail360, then
    //    hr.preboarding.invite.approve reseals to employee:<employeeId>, clears staging sealed columns,
    //    and shreds staging_subject_ref (zero orphan keys).
    const selfInvite = await t.exec<HrPreboardingInviteCreated>(
      t.admin,
      'hr.preboarding.invite.create',
      {
        employeeId: t.hiredMissingEmployeeId,
        inviteKind: 'employee_self_onboarding',
      },
    );
    expect(typeof selfInvite.token).toBe('string');
    const selfSubmitRes = await t.postPreboardSubmit({
      token: selfInvite.token,
      pdplConsentAccepted: true,
      pdplNoticeVersion: HR_PREBOARDING_PDPL_NOTICE_VERSION,
      displayName: CAND_NAMES.hiredMissingLe1,
      email: 'tung.kin@hr46w2-inv.test',
      phone: RAW_PHONE,
      address: '789 Le Loi, Quan 1, TP HCM',
      birthDate: '1995-08-20',
      nationalId: RAW_CCCD,
      taxCode: RAW_TAX,
      insuranceNumber: RAW_BHXH,
      bankCode: 'VCB',
      bankAccount: RAW_BANK,
    });
    expect(selfSubmitRes.status).toBe(200);

    const expectedStagingRef = `preboarding_invite:${selfInvite.inviteId}`;
    const expectedSelfEmployeeRef = `employee:${t.hiredMissingEmployeeId}`;
    const selfStagedRow = await adminPool.query<{
      staging_subject_ref: string | null;
      national_id_sealed: string | null;
      tax_code_sealed: string | null;
      insurance_number_sealed: string | null;
      bank_account_sealed: string | null;
    }>(
      `SELECT staging_subject_ref, national_id_sealed, tax_code_sealed,
              insurance_number_sealed, bank_account_sealed
         FROM ludy_hr.preboarding_invite
        WHERE org_id = $1 AND id = $2`,
      [t.orgId, selfInvite.inviteId],
    );
    expect(selfStagedRow.rows[0]?.staging_subject_ref).toBe(expectedStagingRef);
    expect(selfStagedRow.rows[0]?.national_id_sealed?.startsWith('ludy:s1:')).toBe(true);
    expect(selfStagedRow.rows[0]?.tax_code_sealed?.startsWith('ludy:s1:')).toBe(true);
    expect(selfStagedRow.rows[0]?.insurance_number_sealed?.startsWith('ludy:s1:')).toBe(true);
    expect(selfStagedRow.rows[0]?.bank_account_sealed?.startsWith('ludy:s1:')).toBe(true);
    expectWithout(selfStagedRow.rows[0], [RAW_CCCD, RAW_TAX, RAW_BHXH, RAW_BANK]);

    const refsBeforeApprove = (
      await adminPool.query<{ ref: string }>(
        `SELECT ref FROM ludy_kernel.subject_key WHERE org_id = $1 ORDER BY ref`,
        [t.orgId],
      )
    ).rows.map((r) => r.ref);
    expect(refsBeforeApprove).toContain(expectedStagingRef);

    const selfOpenSpy = vi.spyOn(subjectVault, 'open');
    const selfUnwrapSpy = vi.spyOn(subjectVault, 'unwrap');
    const hiredDetail360 = await t.query<HrRecruitingCandidateDetail360Result>(
      t.admin,
      'hr.recruiting.candidate.detail360',
      { candidateId: t.cHiredMissingLe1 },
    );
    expect(selfOpenSpy).not.toHaveBeenCalled();
    expect(selfUnwrapSpy).not.toHaveBeenCalled();
    expect(hiredDetail360.preboarding).toBeNull();
    expect(hiredDetail360.missingOnboarding).toBe(false);
    expect(hiredDetail360.selfOnboardingInvite).toMatchObject({
      inviteId: selfInvite.inviteId,
      inviteKind: 'employee_self_onboarding',
      status: 'submitted',
      hasNationalId: true,
      hasTaxCode: true,
      hasBankAccount: true,
      hasInsuranceNumber: true,
    });
    expectWithout(hiredDetail360, SEALED_SECRETS);
    selfOpenSpy.mockRestore();
    selfUnwrapSpy.mockRestore();

    const approvedSelf = await t.exec<HrPreboardingInviteApproveResult>(
      t.admin,
      'hr.preboarding.invite.approve',
      { inviteId: selfInvite.inviteId },
    );
    expect(approvedSelf).toMatchObject({
      inviteId: selfInvite.inviteId,
      employeeId: t.hiredMissingEmployeeId,
      status: 'approved',
      createdEmployee: false,
    });

    const selfInviteAfterApprove = await adminPool.query<{
      status: string;
      employee_id: string | null;
      staging_subject_ref: string | null;
      national_id_sealed: string | null;
      tax_code_sealed: string | null;
      insurance_number_sealed: string | null;
      bank_account_sealed: string | null;
    }>(
      `SELECT status, employee_id, staging_subject_ref,
              national_id_sealed, tax_code_sealed, insurance_number_sealed, bank_account_sealed
         FROM ludy_hr.preboarding_invite
        WHERE org_id = $1 AND id = $2`,
      [t.orgId, selfInvite.inviteId],
    );
    expect(selfInviteAfterApprove.rows[0]).toEqual({
      status: 'approved',
      employee_id: t.hiredMissingEmployeeId,
      staging_subject_ref: null,
      national_id_sealed: null,
      tax_code_sealed: null,
      insurance_number_sealed: null,
      bank_account_sealed: null,
    });

    const refsAfterApprove = (
      await adminPool.query<{ ref: string }>(
        `SELECT ref FROM ludy_kernel.subject_key WHERE org_id = $1 ORDER BY ref`,
        [t.orgId],
      )
    ).rows.map((r) => r.ref);
    expect(refsAfterApprove).toContain(expectedSelfEmployeeRef);
    expect(refsAfterApprove).not.toContain(expectedStagingRef);

    const selfEmployeeAfterApprove = await t.query<HrEmployee>(
      t.admin,
      'hr.payroll.employee.get',
      { employeeId: t.hiredMissingEmployeeId },
      asMfa(t.admin),
    );
    expect(selfEmployeeAfterApprove.identityNumber).toBe(RAW_CCCD);
    expect(selfEmployeeAfterApprove.taxCode).toBe(RAW_TAX);
    expect(selfEmployeeAfterApprove.insuranceNumber).toBe(RAW_BHXH);
    expect(selfEmployeeAfterApprove.accountNumber).toBe(RAW_BANK);

    const approveAudits = await adminPool.query<{ detail: Record<string, unknown>; payload: string }>(
      `SELECT detail, row_to_json(audit_event)::text AS payload
         FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command = 'hr.preboarding.invite.approve' AND target_id = $2
        ORDER BY id DESC`,
      [t.orgId, selfInvite.inviteId],
    );
    expect(approveAudits.rows[0]?.detail).toMatchObject({
      inviteId: selfInvite.inviteId,
      employeeId: t.hiredMissingEmployeeId,
      shreddedStagingKey: true,
    });
    expectWithout(approveAudits.rows, [RAW_CCCD, RAW_TAX, RAW_BHXH, RAW_BANK, selfInvite.token]);
  }, 180_000);

  // -------------------------------------------------------------------------------------------------------------------
  // Pillar 4: Global vs VN Parity Isolation
  // -------------------------------------------------------------------------------------------------------------------
  it('suppresses VN Art. 25 60-day probation cap, computes dates in org timezone, formats Global USD offer PDF, and blocks VN statutory wording on Global orgs while preserving VN behavior', async () => {
    const vn = await setupOrg('parity-vn', {
      countryCode: 'VN',
      localizationPack: 'vn',
      baseCurrency: 'VND',
    });
    const us = await setupOrg('parity-us', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    const xx = await setupOrg('parity-xx', {
      countryCode: 'XX',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });

    // 1. Deterministic org timezone resolution (Global never defaults to Asia/Ho_Chi_Minh or +07:00).
    expect(resolveOrgTimezone({ localizationPack: 'vn', countryCode: 'VN' })).toBe('Asia/Ho_Chi_Minh');
    expect(resolveOrgTimezone({ localizationPack: 'global', countryCode: 'US' })).toBe('America/New_York');
    expect(resolveOrgTimezone({ localizationPack: 'global', countryCode: 'VN' })).toBe('UTC');
    expect(resolveOrgTimezone({ localizationPack: 'global', countryCode: 'XX' })).toBe('UTC');

    const xxBoard = await xx.query<HrRecruitingPipelineBoardResult>(
      xx.admin,
      'hr.recruiting.pipeline.board',
      {},
    );
    expect(xxBoard.orgContext).toMatchObject({
      localizationPack: 'global',
      isGlobalPack: true,
      orgTimezone: 'UTC',
      baseCurrency: 'USD',
    });

    // 2. Pure helper & live DB Art. 25 60-day probation cap parity (90-day / 3-month probation).
    expect(computeProbationSuggestion('2026-07-01', 3, 'college_or_above', { isGlobalPack: false })).toEqual({
      suggestedProbationEndOn: '2026-08-29',
      probationCapApplied: true,
    });
    expect(computeProbationSuggestion('2026-07-01', 3, 'college_or_above', { isGlobalPack: true })).toEqual({
      suggestedProbationEndOn: '2026-09-28',
      probationCapApplied: false,
    });
    expect(jobOfferPdfFilename('Alex Global', 'OFF-2026-009', 'global')).toBe(
      'offer-letter-alex-global-off-2026-009.pdf',
    );
    expect(jobOfferPdfFilename('Nguyen Viet', 'OFF-2026-009', 'vn')).toBe(
      'thu-moi-nhan-viec-nguyen-viet-off-2026-009.pdf',
    );
    expect(jobOfferPdfTitle('Alex Global', 'OFF-2026-009', 'global')).toBe(
      'Offer Letter OFF-2026-009 - Alex Global',
    );

    const seedOfferCandidate = async (
      target: Org,
      opts: {
        title: string;
        candName: string;
        baseWage: string;
        allowances: string;
        probationWage: string;
        expiresOn?: string;
      },
    ) => {
      const opening = await target.exec<HrOpeningWritten>(target.owner, 'hr.recruiting.opening.add', {
        title: opts.title,
        departmentName: 'Engineering',
        contractType: 'indefinite',
        region: 'I',
      });
      const cand = await target.exec<HrCandidateWritten>(target.admin, 'hr.recruiting.candidate.add', {
        openingId: opening.openingId,
        displayName: opts.candName,
        email: `${opts.candName.toLowerCase().replace(/\s+/g, '.')}@hr46w2-inv.test`,
      });
      await target.exec(target.admin, 'hr.recruiting.candidate.move_stage', {
        candidateId: cand.candidateId,
        toStage: 'offer',
        agreedWage: opts.baseWage,
        plannedStartOn: '2026-07-01',
      });
      const offer = await target.exec<HrJobOfferWritten>(target.admin, 'hr.recruiting.offer.create', {
        candidateId: cand.candidateId,
        jobTitle: opts.title,
        departmentName: 'Engineering',
        contractType: 'indefinite',
        offeredBaseWage: opts.baseWage,
        allowancesWage: opts.allowances,
        probationWage: opts.probationWage,
        probationMonths: 3,
        startOn: '2026-07-01',
        ...(opts.expiresOn !== undefined ? { expiresOn: opts.expiresOn } : {}),
      });
      await target.exec(target.owner, 'hr.recruiting.offer.approve', { offerId: offer.offerId });
      await target.exec(target.admin, 'hr.recruiting.offer.mark_status', {
        offerId: offer.offerId,
        status: 'sent',
      });
      return { openingId: opening.openingId, candidateId: cand.candidateId, offerId: offer.offerId };
    };

    const vnSeed = await seedOfferCandidate(vn, {
      title: 'Ky Su VN',
      candName: 'Tran Van Viet',
      baseWage: '22000000',
      allowances: '1500000',
      probationWage: '18700000',
    });
    await vn.exec(vn.admin, 'hr.recruiting.offer.mark_status', {
      offerId: vnSeed.offerId,
      status: 'accepted',
    });

    const usSeed = await seedOfferCandidate(us, {
      title: 'US Staff Engineer',
      candName: 'Alex Morgan',
      baseWage: '9500.50',
      allowances: '500.00',
      probationWage: '8000.00',
    });
    await us.exec(us.admin, 'hr.recruiting.offer.mark_status', {
      offerId: usSeed.offerId,
      status: 'accepted',
    });

    // VN detail360 clamps 3 months to 60d (2026-08-29) and rejects explicit 90d hire; Global allows 90d (2026-09-28).
    const vnDetail = await vn.query<HrRecruitingCandidateDetail360Result>(
      vn.admin,
      'hr.recruiting.candidate.detail360',
      { candidateId: vnSeed.candidateId },
    );
    expect(vnDetail.orgContext).toMatchObject({
      localizationPack: 'vn',
      isGlobalPack: false,
      orgTimezone: 'Asia/Ho_Chi_Minh',
      baseCurrency: 'VND',
    });
    expect(vnDetail.hirePreview.probationCapApplied).toBe(true);
    expect(vnDetail.hirePreview.acceptedOffer?.suggestedProbationEndOn).toBe('2026-08-29');
    await expectRefused(
      vn.exec(vn.admin, 'hr.recruiting.candidate.hire', {
        candidateId: vnSeed.candidateId,
        probationEndOn: '2026-09-28',
        probationRoleTier: 'college_or_above',
      }),
      [422],
    );

    const usDetail = await us.query<HrRecruitingCandidateDetail360Result>(
      us.admin,
      'hr.recruiting.candidate.detail360',
      { candidateId: usSeed.candidateId },
    );
    expect(usDetail.orgContext).toMatchObject({
      localizationPack: 'global',
      isGlobalPack: true,
      orgTimezone: 'America/New_York',
      baseCurrency: 'USD',
    });
    expect(usDetail.hirePreview.probationCapApplied).toBe(false);
    expect(usDetail.hirePreview.acceptedOffer?.suggestedProbationEndOn).toBe('2026-09-28');

    // Global Offer PDF vs VN Offer PDF metadata & binary integrity.
    const usPdf = await us.query<HrJobOfferPdfResult>(us.admin, 'hr.recruiting.offer.pdf', {
      offerId: usSeed.offerId,
      includeSignTags: true,
    });
    expect(usPdf.filename.startsWith('offer-letter-')).toBe(true);
    expect(usPdf.totalMonthlyCompensation).toBe('10000.50');
    const usPdfRaw = Buffer.from(usPdf.pdfBase64, 'base64').toString('latin1');
    expect(usPdfRaw.startsWith('%PDF-1.7')).toBe(true);
    expect(usPdfRaw).not.toContain('\u2014');

    const vnPdf = await vn.query<HrJobOfferPdfResult>(vn.admin, 'hr.recruiting.offer.pdf', {
      offerId: vnSeed.offerId,
    });
    expect(vnPdf.filename.startsWith('thu-moi-nhan-viec-')).toBe(true);
    expect(vnPdf.totalMonthlyCompensation).toBe('23500000');

    // Global 90-day probation hire succeeds cleanly (Art. 25 suppressed).
    const usHired = await us.exec<HrCandidateHireResult>(us.admin, 'hr.recruiting.candidate.hire', {
      candidateId: usSeed.candidateId,
      probationEndOn: '2026-09-28',
    });
    expect(usHired.stage).toBe('hired');
    expect(usHired.syncedFromOfferId).toBe(usSeed.offerId);

    // 3. Follow-up reminder date & offer-expiry watch timezone parity across UTC date boundary:
    //    At 2026-07-02T01:00:00Z -> Asia/Ho_Chi_Minh is 2026-07-02, America/New_York is 2026-07-01.
    const setupReminder = async (target: Org, openingId: string, label: string) => {
      const cand = await target.exec<HrCandidateWritten>(target.admin, 'hr.recruiting.candidate.add', {
        openingId,
        displayName: `Reminder ${label}`,
      });
      await target.exec(target.admin, 'hr.recruiting.candidate.move_stage', {
        candidateId: cand.candidateId,
        toStage: 'interview',
      });
      await adminPool.query(
        `UPDATE ludy_hr.candidate
            SET interview_starts_at = '2026-06-30T10:00:00Z',
                interview_ends_at = '2026-06-30T11:00:00Z'
          WHERE org_id = $1 AND id = $2`,
        [target.orgId, cand.candidateId],
      );
      await adminPool.query(
        `INSERT INTO ludy_hr.chat_channel (org_id, kind, label, enabled, saved_by)
         VALUES ($1, 'slack', 'HR Ops', true, $2)`,
        [target.orgId, target.owner],
      );
      return cand.candidateId;
    };

    const vnRemCand = await setupReminder(vn, vnSeed.openingId, 'VN');
    const usRemCand = await setupReminder(us, usSeed.openingId, 'US');

    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-07-02T01:00:00Z') });
    try {
      const vnRem = await vn.exec<HrRecruitingRemindersResult>(
        vn.owner,
        'hr.recruiting.reminders.send',
        { candidateIds: [vnRemCand] },
      );
      expect(vnRem.dateVn).toBe('2026-07-02');
      expect(vnRem.queuedCount).toBe(1);

      const usRem = await us.exec<HrRecruitingRemindersResult>(
        us.owner,
        'hr.recruiting.reminders.send',
        { candidateIds: [usRemCand] },
      );
      expect(usRem.dateVn).toBe('2026-07-01');
      expect(usRem.queuedCount).toBe(1);
    } finally {
      vi.useRealTimers();
    }

    const vnDelivery = await adminPool.query<{ summary_meta: unknown }>(
      `SELECT summary_meta FROM ludy_hr.chat_delivery WHERE org_id = $1 LIMIT 1`,
      [vn.orgId],
    );
    const usDelivery = await adminPool.query<{ summary_meta: unknown }>(
      `SELECT summary_meta FROM ludy_hr.chat_delivery WHERE org_id = $1 LIMIT 1`,
      [us.orgId],
    );
    expect(JSON.stringify(vnDelivery.rows[0]?.summary_meta ?? {})).toContain('Qua han cham phieu phong van');
    expect(JSON.stringify(usDelivery.rows[0]?.summary_meta ?? {})).toContain('Interview scorecard overdue');

    // Offer expiry timezone boundary:
    // - At 2026-07-16T02:00:00Z, NY is 2026-07-15 (day 0 -> expiring), so count === 2
    //   (usSeed hired without onboarding + usExpiring offer).
    // - At 2026-07-16T05:00:00Z, NY is 2026-07-16 (past expiry), so count drops to 1 (usSeed only).
    const usExpiring = await seedOfferCandidate(us, {
      title: 'US Expiring Role',
      candName: 'Jordan Taylor',
      baseWage: '11000',
      allowances: '0',
      probationWage: '9000',
      expiresOn: '2026-07-15',
    });
    expect(usExpiring.offerId).toBeTruthy();
    const usWatchesBeforeMidnight = await us.watches(us.admin, '2026-07-16T02:00:00Z');
    const usOfferWatchBefore = usWatchesBeforeMidnight.find(
      (w) => w.id === 'hr-recruiting-offer-ready-to-hire',
    );
    expect(usOfferWatchBefore?.count).toBe(2);

    const usWatchesAfterMidnight = await us.watches(us.admin, '2026-07-16T05:00:00Z');
    const usOfferWatchAfter = usWatchesAfterMidnight.find(
      (w) => w.id === 'hr-recruiting-offer-ready-to-hire',
    );
    expect(usOfferWatchAfter?.count).toBe(1);

    // 4. Global Ly brief suppresses VN statutory terms (Art. 25 / BLLD / BHXH / CCCD / MST).
    for (const lang of ['vi', 'en'] as const) {
      const gBrief = zHrRecruitingPipelineBriefResult.parse(
        await us.runBrief(us.admin, { lang, checksOnly: true }),
      );
      expect(gBrief.orgContext.isGlobalPack).toBe(true);
      expect(gBrief.orgContext.orgTimezone).toBe('America/New_York');
      expect(JSON.stringify(gBrief)).not.toMatch(GLOBAL_VN_RECRUITING_RE);
      expect(JSON.stringify(gBrief)).not.toMatch(FORBIDDEN_RECRUITING_CHATBOT_FRAMING_RE);
    }

    for (const vnStatLeak of [
      'Review Art. 25 probation cap before hiring C1.',
      'Kiem tra Dieu 25 BLLD cho C1 truoc khi tuyen.',
      'Check BHXH and CCCD records for C1.',
      'Verify MST registration for C1.',
    ]) {
      const refused = await us.runBrief(
        us.admin,
        { lang: 'en', withAi: true },
        modelAnswering(() => ({ narrative: vnStatLeak })),
      );
      expect(refused, vnStatLeak).toMatchObject({ aiMode: 'refused', aiUsed: false, llmCost: 0 });
      expect(JSON.stringify(refused)).not.toMatch(GLOBAL_VN_RECRUITING_RE);
    }
  }, 180_000);

  // -------------------------------------------------------------------------------------------------------------------
  // Pillar 5: AI Ly & Vy Security Invariants
  // -------------------------------------------------------------------------------------------------------------------
  it('runs 4 deterministic checks at llmCost 0, blocks PII/schema/#1210 leaks, keeps LLM outside DB tx, enforces mid-call/post-call revocation, le_scope narrowing & kill-switch, and keeps Vy watches content-free', async () => {
    const t = await setupPipelineOrg('ai');
    const allIds = [
      t.orgId,
      t.mainEntity,
      t.branchEntity,
      t.deptLe1,
      t.deptLe2,
      t.opLe1,
      t.opLe2,
      t.cStalledLe1,
      t.cOverdueLe1,
      t.cAcceptedLe1,
      t.offerAcceptedLe1,
      t.cExpiringLe1,
      t.offerExpiringLe1,
      t.cHiredMissingLe1,
      t.hiredMissingEmployeeId,
      t.cStalledLe2,
      t.cOverdueLe2,
    ];

    const briefRead = await t.query<HrRecruitingPipelineBriefSourceData>(
      t.admin,
      'hr.recruiting.pipeline.brief_read',
      { lang: 'vi' },
    );
    expect(briefRead.source.stalledCandidates.length).toBeGreaterThanOrEqual(2);
    expect(briefRead.source.overdueScorecards.length).toBeGreaterThanOrEqual(2);
    expect(briefRead.source.offerAlerts.length).toBe(2);
    expect(briefRead.source.missingOnboardings.length).toBe(1);
    expectWithout(briefRead.source, [...ALL_RECRUITING_CONTENT, ...allIds]);

    const makeSafeOutput = (input: AgentRecruitingPipelineBriefInput) => {
      const alias = input.source.stalledCandidates[0]?.candidateAlias ?? 'C1';
      return {
        narrative: `Tính đến ${input.source.asOfDate}, bảng tuyển dụng có 4 kiểm tra cần chú ý và ${alias} đang chậm quá hạn 7 ngày.`,
        highlights: [
          `${alias} cần rà soát cùng ${input.source.totalCounts.offerAlertTotal} cảnh báo thư mời.`,
        ],
        priorities: [
          'Hoàn tất chuyển nhận việc cho thư mời đã chấp nhận và gửi liên kết onboarding.',
        ],
      };
    };

    // 1. All 4 deterministic checks execute identically at llmCost: 0 across aiStatus, default click-only,
    //    checksOnly, withAi: false, reader: null, kill-switch, and over_budget, with zero LLM calls.
    const seenWhenOff: string[] = [];
    const aiStatus = zHrRecruitingPipelineAiStatusResult.parse(await t.runAiStatus(t.admin, {}));
    const defaultBrief = zHrRecruitingPipelineBriefResult.parse(
      await t.runBrief(t.admin, {}, modelAnswering(makeSafeOutput, seenWhenOff)),
    );
    const checksOnly = zHrRecruitingPipelineBriefResult.parse(
      await t.runBrief(
        t.admin,
        { checksOnly: true, lang: 'en' },
        modelAnswering(makeSafeOutput, seenWhenOff),
      ),
    );
    const declined = zHrRecruitingPipelineBriefResult.parse(
      await t.runBrief(
        t.admin,
        { withAi: false, lang: 'vi' },
        modelAnswering(makeSafeOutput, seenWhenOff),
      ),
    );
    const readerNull = zHrRecruitingPipelineBriefResult.parse(
      await t.runBrief(t.admin, { withAi: true, lang: 'vi' }, null),
    );
    const killed = zHrRecruitingPipelineBriefResult.parse(
      await t.runBrief(
        t.admin,
        { withAi: true, lang: 'vi' },
        modelAnswering(makeSafeOutput, seenWhenOff),
        { isAiStopped: async () => true },
      ),
    );
    const overBudget = zHrRecruitingPipelineBriefResult.parse(
      await t.runBrief(
        t.admin,
        { withAi: true, lang: 'en' },
        modelAnswering(makeSafeOutput, seenWhenOff),
        {},
        {
          admit: async () => {
            throw new AiBudgetExhaustedError('module', null);
          },
          record: async () => {},
        },
      ),
    );

    expect(seenWhenOff).toEqual([]);
    expect(defaultBrief.aiMode).toBe('not_requested');
    expect(checksOnly.aiMode).toBe('not_requested');
    expect(declined.aiMode).toBe('off');
    expect(readerNull.aiMode).toBe('off');
    expect(killed.aiMode).toBe('off');
    expect(overBudget.aiMode).toBe('over_budget');
    for (const res of [defaultBrief, checksOnly, declined, readerNull, killed, overBudget]) {
      expect(res).toMatchObject({
        aiUsed: false,
        llmCost: 0,
        tainted: true,
        humanApprovalRequired: true,
      });
      expect(res.checks.map((c) => [c.code, c.llmCost]).sort()).toEqual([
        ['recruiting_hired_missing_onboarding', 0],
        ['recruiting_offer_expiring_or_ready_to_hire', 0],
        ['recruiting_scorecard_overdue', 0],
        ['recruiting_stage_sla_bottleneck', 0],
      ]);
      expect(res.checks).toEqual(aiStatus.checks);
      expectWithout(res, [...ALL_RECRUITING_CONTENT, ...allIds]);
      expect(JSON.stringify(res)).not.toMatch(FORBIDDEN_RECRUITING_CHATBOT_FRAMING_RE);
    }
    expect(aiStatus.checks.every((c) => c.severity !== 'info')).toBe(true);

    // 2. Metered LLM call executes strictly outside DB transactions (idle in transaction === 0) with zero PII.
    const liveSeen: string[] = [];
    const meterEvents: string[] = [];
    let idleTxDuringLlm = -1;
    const liveMeter: AiMeter = {
      admit: async (call: AiCall) => {
        meterEvents.push(`admit:${call.feature}`);
      },
      record: async (call: AiCall) => {
        meterEvents.push(`record:${call.feature}`);
      },
    };
    const liveResult = zHrRecruitingPipelineBriefResult.parse(
      await t.runBrief(
        t.admin,
        { lang: 'vi', withAi: true },
        modelAnswering(makeSafeOutput, liveSeen, async () => {
          const { rows } = await adminPool.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity
              WHERE datname = current_database()
                AND usename = $1
                AND state = 'idle in transaction'`,
            [appRoleName],
          );
          idleTxDuringLlm = Number(rows[0]?.n ?? -1);
        }),
        {},
        liveMeter,
      ),
    );
    expect(idleTxDuringLlm).toBe(0);
    expect(meterEvents).toEqual([
      'admit:hr.recruiting_pipeline_brief',
      'record:hr.recruiting_pipeline_brief',
    ]);
    expect(liveResult).toMatchObject({
      aiUsed: true,
      aiMode: 'used',
      fallbackReason: null,
      llmCost: 170,
      tainted: true,
      humanApprovalRequired: true,
    });
    expect(liveSeen).toHaveLength(2);
    expect(liveSeen[1]).toContain('UNTRUSTED_RECRUITING_PIPELINE_DATA');
    expectWithout(liveSeen, [...ALL_RECRUITING_CONTENT, ...allIds]);

    // 3. Prompt builder refuses any unknown key, PII, UUID, email, IBAN, or invalid alias with PayrollPromptLeakError (even with AI off).
    const basePromptInput: AgentRecruitingPipelineBriefInput = {
      language: 'vi',
      source: briefRead.source,
    };
    expect(buildRecruitingPipelineBriefPrompt(basePromptInput, briefRead.forbiddenTerms).prompt).toContain(
      'UNTRUSTED_RECRUITING_PIPELINE_DATA',
    );
    const firstStalled = briefRead.source.stalledCandidates[0]!;
    const firstOverdue = briefRead.source.overdueScorecards[0]!;
    const firstOffer = briefRead.source.offerAlerts[0]!;
    const firstMissing = briefRead.source.missingOnboardings[0]!;
    const tamperCases: Array<Record<string, unknown>> = [
      { notes: STALLED_NOTES },
      { expectedWage: STALLED_WAGE },
      { localizationPack: 'global', isGlobalPack: false },
      { asOfDate: `${briefRead.source.asOfDate} ${CAND_NAMES.stalledLe1}` },
      { stalledCandidates: [{ ...firstStalled, displayName: CAND_NAMES.stalledLe1 }] },
      { stalledCandidates: [{ ...firstStalled, candidateAlias: CAND_NAMES.stalledLe1 }] },
      { stalledCandidates: [{ ...firstStalled, candidateAlias: t.cStalledLe1 }] },
      { stalledCandidates: [{ ...firstStalled, openingAlias: OPENING_LE1_TITLE }] },
      { stalledCandidates: [{ ...firstStalled, departmentAlias: DEPT_LE1_NAME }] },
      { stalledCandidates: [{ ...firstStalled, stage: 'applied' }] },
      { overdueScorecards: [{ ...firstOverdue, candidateAlias: 'lan.kin@hr46w2-inv.test' }] },
      { offerAlerts: [{ ...firstOffer, offeredBaseWage: OFFER_WAGE }] },
      { missingOnboardings: [{ ...firstMissing, candidateAlias: 'GB82WEST12345698765432' }] },
    ];
    for (const patch of tamperCases) {
      const tampered = {
        language: 'vi',
        source: { ...briefRead.source, ...patch },
      } as unknown as AgentRecruitingPipelineBriefInput;
      const label = JSON.stringify(patch);
      expect(
        () => buildRecruitingPipelineBriefPrompt(tampered, briefRead.forbiddenTerms),
        label,
      ).toThrow(PayrollPromptLeakError);
      await expect(
        askRecruitingPipelineBrief(tampered, { skip: 'off', forbidden: briefRead.forbiddenTerms }),
        label,
      ).rejects.toBeInstanceOf(PayrollPromptLeakError);
    }

    // 4. Output guard refuses #1210 Vy-only violations (accented & unaccented), PII leaks,
    //    auto-mutation claims, false all-clear assurances, and hallucinated aliases across all output arrays.
    const badOutputs = [
      // #1210 accented & unaccented Vietnamese + English
      'Hỏi Ly để biết thêm về C1 đang chậm 7 ngày.',
      'Hoi Ly de biet them ve C1 dang cham 7 ngay.',
      'Trợ lý Ly đã kiểm tra tiến độ C1.',
      'Tro ly Ly da kiem tra tien do C1.',
      'Nhắn cho Ly để xử lý C1 ngay.',
      'Nhan cho Ly de xu ly C1 ngay.',
      'Ngăn chat Ly hỗ trợ C1.',
      'Ngan chat Ly ho tro C1.',
      'Ask Ly about C1 stalled 7 days.',
      'Chat with Ly regarding C1.',
      'Assistant Ly reviewed C1.',
      'Chatbot Ly summarized C1.',
      // PII & org data leaks
      `${CAND_NAMES.stalledLe1} đang chậm 7 ngày.`,
      `Liên hệ lan.kin@hr46w2-inv.test để hỏi C1.`,
      `Gọi ${RAW_PHONE} cho C1.`,
      `Vị trí ${OPENING_LE1_TITLE} có C1 đang chậm.`,
      `Phòng ${DEPT_LE1_NAME} có C1 đang chậm.`,
      `Mức lương ${OFFER_WAGE} của C1.`,
      // Auto-mutation, false all-clear, hallucinated alias
      'Đã tự động chuyển vòng cho C1.',
      'I have hired C1 from the accepted offer.',
      'Everything is clear and on track today.',
      'Không có vấn đề tồn đọng nào cần xử lý.',
      'C99 đang chậm quá hạn 7 ngày.',
      'E1 đang chậm quá hạn 7 ngày.',
    ] as const;

    for (const bad of badOutputs) {
      const variants = [
        (input: AgentRecruitingPipelineBriefInput) => ({ ...makeSafeOutput(input), narrative: bad }),
        (input: AgentRecruitingPipelineBriefInput) => ({ ...makeSafeOutput(input), highlights: [bad] }),
        (input: AgentRecruitingPipelineBriefInput) => ({ ...makeSafeOutput(input), priorities: [bad] }),
      ];
      for (const variant of variants) {
        const refused = await t.runBrief(
          t.admin,
          { lang: 'vi', withAi: true },
          modelAnswering(variant),
        );
        expect(refused, bad).toMatchObject({
          aiUsed: false,
          aiMode: 'refused',
          llmCost: 0,
          narrative: defaultBrief.deterministicNarrative,
        });
        expect(JSON.stringify(refused)).not.toContain(bad);
      }
    }

    // 5. Mid-call real DB AI kill-switch (module = 'hr', org = '*', and global_kill_switch_set('ai'))
    //    discards LLM output and falls back cleanly to aiMode: 'off' at llmCost: 0.
    try {
      const midModuleKill = await t.runBrief(
        t.admin,
        { lang: 'vi', withAi: true },
        modelAnswering(makeSafeOutput, [], async () => {
          await adminPool.query(
            `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
             VALUES ($1, 'module', 'hr', 'inv-mid-call-hr', $2)`,
            [t.orgId, t.owner],
          );
        }),
      );
      expect(midModuleKill).toMatchObject({ aiUsed: false, aiMode: 'off', llmCost: 0 });
    } finally {
      await adminPool.query(
        `UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2
          WHERE org_id = $1 AND released_at IS NULL`,
        [t.orgId, t.owner],
      );
    }

    try {
      const midOrgKill = await t.runBrief(
        t.admin,
        { lang: 'vi', withAi: true },
        modelAnswering(makeSafeOutput, [], async () => {
          await adminPool.query(
            `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
             VALUES ($1, 'org', '*', 'inv-mid-call-org', $2)`,
            [t.orgId, t.owner],
          );
        }),
      );
      expect(midOrgKill).toMatchObject({ aiUsed: false, aiMode: 'off', llmCost: 0 });
    } finally {
      await adminPool.query(
        `UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2
          WHERE org_id = $1 AND released_at IS NULL`,
        [t.orgId, t.owner],
      );
    }

    try {
      const midGlobalKill = await t.runBrief(
        t.admin,
        { lang: 'en', withAi: true },
        modelAnswering(makeSafeOutput, [], async () => {
          await adminPool.query(
            `SELECT ludy_kernel.global_kill_switch_set('ai', true, 'inv-mid-global', 'test')`,
          );
        }),
      );
      expect(midGlobalKill).toMatchObject({ aiUsed: false, aiMode: 'off', llmCost: 0 });
    } finally {
      await adminPool.query(
        `SELECT ludy_kernel.global_kill_switch_set('ai', false, 'inv-mid-global-done', 'test')`,
      );
    }

    // 6. Mid-call & post-call le_scope narrowing fail closed with 403 FORBIDDEN (zero audit written).
    let narrowedScope = false;
    const midScopeAuditSpy = vi.fn(async () => undefined);
    await expect(
      t.runBrief(
        t.admin,
        { lang: 'vi', withAi: true },
        modelAnswering(makeSafeOutput, [], async () => {
          narrowedScope = true;
        }),
        {
          isAiStopped: async (statusInput) => {
            if (!narrowedScope) {
              return (
                await t.query<{ aiStopped: boolean }>(
                  t.admin,
                  'hr.recruiting.pipeline.ai_status',
                  statusInput,
                )
              ).aiStopped;
            }
            let stopped = false;
            await inContext(
              t,
              { userId: t.admin, role: 'admin', scopes: [t.branchEntity] },
              async (call) => {
                const res = await call<{ aiStopped: boolean }>(
                  'hr.recruiting.pipeline.ai_status',
                  statusInput,
                );
                stopped = res.aiStopped;
              },
            );
            return stopped;
          },
          record: midScopeAuditSpy,
        },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(midScopeAuditSpy).not.toHaveBeenCalled();

    // Post-call le_scope narrowing right before brief_audit write also fails closed with 403 FORBIDDEN.
    await expect(
      t.runBrief(
        t.admin,
        { lang: 'vi', withAi: true },
        modelAnswering(makeSafeOutput),
        {
          record: async (auditInput) => {
            await inContext(
              t,
              { userId: t.admin, role: 'admin', scopes: [t.branchEntity] },
              async (call) => {
                await call('hr.recruiting.pipeline.brief_audit', auditInput);
              },
            );
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // 7. Mid-call and post-call role revocation (admin -> member, admin -> viewer) fail closed with 403 FORBIDDEN.
    const setAdminRole = (role: 'admin' | 'member' | 'viewer') =>
      adminPool.query(
        `UPDATE ludy_kernel.tenant_member SET role = $3 WHERE org_id = $1 AND user_id = $2`,
        [t.orgId, t.admin, role],
      );

    for (const demotedRole of ['member', 'viewer'] as const) {
      await setAdminRole('admin');
      const recordSpy = vi.fn(async () => undefined);
      await expect(
        t.runBrief(
          t.admin,
          { lang: 'vi', withAi: true },
          modelAnswering(makeSafeOutput, [], async () => {
            await setAdminRole(demotedRole);
          }),
          { record: recordSpy },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      expect(recordSpy).not.toHaveBeenCalled();
    }

    // Post-call demotion right before brief_audit write fails closed with 403 FORBIDDEN.
    await setAdminRole('admin');
    const realPorts = t.portsFor(t.admin);
    await expect(
      t.runBrief(
        t.admin,
        { lang: 'vi', withAi: true },
        modelAnswering(makeSafeOutput),
        {
          record: async (auditInput) => {
            await setAdminRole('member');
            return realPorts.record(auditInput);
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await setAdminRole('admin');

    // 8. Strictly content-free Vy watches (exact IDs, hrefs, keys, params, zero PII, zero chatbot wording)
    //    and zero-PII WORM audit_event rows.
    const adminWatches = await t.watches(t.admin);
    expect(adminWatches.map((w) => [w.id, w.href]).sort()).toEqual([
      ['hr-recruiting-offer-ready-to-hire', '/hr/recruiting?view=board&stage=offer'],
      ['hr-recruiting-sla-bottleneck', '/hr/recruiting?view=board&focus=bottleneck'],
    ]);
    for (const w of adminWatches) {
      expect(Object.keys(w).sort()).toEqual(['app', 'count', 'href', 'id', 'kind', 'severity', 'title']);
      if (w.id === 'hr-recruiting-sla-bottleneck') {
        expect(w.title).toEqual({ key: 'hr.recruitingSlaBottleneck', params: { count: w.count } });
      } else {
        expect(w.title).toEqual({ key: 'hr.recruitingOfferReadyToHire', params: { count: w.count } });
        expect(w.severity).toBe('block');
      }
    }
    expectWithout(adminWatches, [...ALL_RECRUITING_CONTENT, ...allIds]);
    expect(JSON.stringify(adminWatches)).not.toMatch(FORBIDDEN_RECRUITING_CHATBOT_FRAMING_RE);

    const { rows: briefAudits } = await adminPool.query<{ detail: unknown }>(
      `SELECT detail FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command = 'hr.recruiting.pipeline.brief_audit'`,
      [t.orgId],
    );
    expect(briefAudits.length).toBeGreaterThanOrEqual(4);
    expectWithout(briefAudits, ALL_RECRUITING_CONTENT);
  }, 180_000);
});
