// SPDX-License-Identifier: AGPL-3.0-only
// Stage 46 S46-2 PostgreSQL 17 DB integration tests (#13064, docs/plan/payroll.md Section 48):
// 1. Ly's 4 deterministic recruiting checks (`llmCost: 0`) via `hr.recruiting.pipeline.aiStatus`
//    and `hr.recruiting.pipeline.brief` (`checksOnly: true` / default click-only):
//    - `recruiting_stage_sla_bottleneck` (>= 7d in screening/interview; excludes applied and < 7d).
//    - `recruiting_scorecard_overdue` (completed interview_ends_at < now - 24h with 0 scorecards;
//      clears when a scorecard is submitted or interview is cancelled).
//    - `recruiting_offer_expiring_or_ready_to_hire` (accepted offer not yet hired OR sent offer
//      expiring within <= 5 days in org timezone).
//    - `recruiting_hired_missing_onboarding` (hired candidate/employee missing submitted/approved
//      preboarding or Stage 41 `employee_self_onboarding` invite; clears once created).
// 2. Click-only metered brief (`hr.recruiting_pipeline_brief`):
//    - Executes strictly outside DB transactions (`idle in transaction === 0`), under `guardAiMeter`
//      + `withAiScope`, with zero PII in prompt, zero PII in WORM `audit_event`, zero SubjectVault
//      unseals, AI-off / over-budget / kill-switch deterministic VI/EN fallback, mid-call kill-switch
//      & role/le_scope revocation enforcement.
// 3. Strict `owner`/`admin` RBAC (`member`, L1 department manager, `viewer` -> 403 FORBIDDEN),
//    cross-org isolation, `le_scope` isolation, and Global Mode (`global` / `US` / `USD` /
//    `America/New_York`) parity.
// 4. 2 strictly content-free Vy Today watches in `hr.today` (`owner`/`admin` ONLY; NEVER L1 manager,
//    `member`, or `viewer`):
//    - `hr-recruiting-sla-bottleneck` -> `/hr/recruiting?view=board&focus=bottleneck`
//    - `hr-recruiting-offer-ready-to-hire` -> `/hr/recruiting?view=board&stage=offer`
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AiBudgetExhaustedError,
  FORBIDDEN_RECRUITING_CHATBOT_FRAMING_RE,
  GLOBAL_VN_RECRUITING_RE,
  askRecruitingPipelineBrief,
  metered,
  type AiCall,
  type AiMeter,
} from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  localDateInTimeZone,
  zHrRecruitingPipelineAiStatusInput,
  zHrRecruitingPipelineAiStatusResult,
  zHrRecruitingPipelineBriefInput,
  zHrRecruitingPipelineBriefResult,
  type HrCandidateHireResult,
  type HrCandidateWritten,
  type HrDepartmentWritten,
  type HrJobOfferWritten,
  type HrOpeningWritten,
  type HrPreboardingInviteCreated,
  type HrRecruitingPipelineAiStatusInput,
  type HrRecruitingPipelineAiStatusResult,
  type HrRecruitingPipelineBriefInput,
  type HrRecruitingPipelineBriefResult,
  type HrScorecardWritten,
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
  type Actor,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import {
  hrCommands,
  hrQueries,
  hrToday,
  recruitingPipelineAiStatus,
  recruitingPipelineBriefRead,
  type HrRecruitingPipelineBriefSourceData,
} from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import type { AuthUser } from '../src/auth.ts';
import { ConcurrencyLimiter } from '../src/concurrency.ts';
import { loadConfig } from '../src/config.ts';
import {
  generateHrRecruitingPipelineBrief,
  getHrRecruitingPipelineAiStatus,
  hrRecruitingPipelineAi,
  type HrRecruitingPipelineAi,
  type HrRecruitingPipelineBriefPorts,
} from '../src/hr-recruiting-pipeline-ai.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { createTestDatabase, dropTestDatabase } from './fixtures/test-db.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const WATCH_IDS = ['hr-recruiting-sla-bottleneck', 'hr-recruiting-offer-ready-to-hire'];

const NOOP_STORE: BlobStore = {
  put: async () => 'gen-0',
  get: async () => new Uint8Array(),
  delete: async () => {},
};

function addDaysIso(baseIso: string, deltaDays: number): string {
  const [y, m, d] = baseIso.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

suite('HR Stage 46 S46-2 Ly 4 Recruiting Checks, Metered Brief & 2 Content-Free Vy Watches (#13064)', () => {
  const dbName = `ludy_test_hr46s2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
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

    adminPool = createPool({ connectionString: adminUrl, max: 3, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl, max: 6 });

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
        issuer: 'hr46s2',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr46s2.test`,
        name,
      });

    const owner = await person('owner', `Owner S46S2 ${tag}`);
    const admin = await person('admin', `Admin S46S2 ${tag}`);
    const l1Manager = await person('l1', `L1 Manager ${tag}`);
    const member = await person('member', `Plain Member ${tag}`);
    const viewer = await person('viewer', `Viewer ${tag}`);

    const { orgId, slug } = await createOrg(
      rt,
      asMfa(owner),
      `Org S46S2 ${tag}`,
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
         ($1, $5, 'viewer')`,
      [orgId, admin, l1Manager, member, viewer],
    );

    const legalEntityId = (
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
    ) => rt.execute<O>(name, input, { actor, orgId, idempotencyKey: randomUUID() });

    const query = <O = unknown>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: Actor = asUser(userId),
    ) => rt.query<O>(name, input, { actor, orgId });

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
      meter: AiMeter | 'runtime' = 'runtime',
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

    const watches = async (userId: string, now?: string) =>
      (await query<TodayItem[]>(userId, 'hr.today', now === undefined ? {} : { now })).filter((i) =>
        WATCH_IDS.includes(i.id),
      );

    return {
      tag,
      orgId,
      slug,
      legalEntityId,
      owner,
      admin,
      l1Manager,
      member,
      viewer,
      exec,
      query,
      portsFor,
      runAiStatus,
      runBrief,
      watches,
    };
  }

  function makeHttp(o: Awaited<ReturnType<typeof setupOrg>>) {
    const nowS = Math.floor(Date.now() / 1000);
    const users = new Map<string, AuthUser>(
      [o.owner, o.admin, o.l1Manager, o.member, o.viewer].map((id) => [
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
        AUTH_JWT_SECRET: 'test-only-jwt-secret-for-hr-stage46-13064',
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

    return { app, rpc };
  }

  async function asScopedAdmin(
    o: Awaited<ReturnType<typeof setupOrg>>,
    leScopeValue: string,
    work: (ctx: never) => Promise<void>,
  ): Promise<void> {
    await createDb(adminPool)
      .transaction()
      .execute(async (trx) => {
        await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1,
          'org', ${o.orgId}::uuid,
          'actor', 'user',
          'user', ${o.admin}::uuid,
          'role', 'admin',
          'le_scope', jsonb_build_array(${leScopeValue}::text),
          'flags', '[]'::jsonb
        ))`.execute(trx);
        await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
        const ctx = {
          trx,
          orgId: o.orgId,
          actor: asUser(o.admin),
          role: 'admin' as const,
          now: new Date(),
          installed: () => true,
        };
        await work(ctx as never);
      });
  }

  it('evaluates all 4 deterministic checks at llmCost: 0, executes metered brief outside DB tx with zero PII, enforces kill-switch/budget/RPC, and surfaces 2 content-free Vy watches', async () => {
    const o = await setupOrg('vn-full');
    const { rpc } = makeHttp(o);

    const dept = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Phong San Pham Bi Mat',
      code: 'PROD',
      payFunction: 'production',
    });

    const openRole = await o.exec<HrOpeningWritten>(o.owner, 'hr.recruiting.opening.add', {
      departmentId: dept.departmentId,
      title: 'Backend Engineer Bi Mat',
      departmentName: 'Phong San Pham Bi Mat',
      contractType: 'fixed_term',
      region: 'I',
      budgetMinWage: '22000000',
      budgetMaxWage: '35000000',
    });

    const secondRole = await o.exec<HrOpeningWritten>(o.owner, 'hr.recruiting.opening.add', {
      departmentId: dept.departmentId,
      title: 'QA Engineer Bi Mat',
      departmentName: 'Phong San Pham Bi Mat',
      contractType: 'fixed_term',
      region: 'I',
    });

    // 0. Applied candidate > 10 days old must NOT trigger Check 1 (Check 1 only checks screening/interview).
    const twelveDaysAgo = new Date(Date.now() - 12 * 86_400_000).toISOString();
    const appliedRow = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_hr.candidate (
        org_id, legal_entity_id, opening_id, display_name, email, stage,
        source, matched_skills, created_by, created_at, updated_at
      )
      VALUES ($1, $2, $3, 'Tran Applied Old', 'applied.old@hr46s2.test', 'applied', 'direct', '{}', $4, $5, $5)
      RETURNING id`,
      [o.orgId, o.legalEntityId, openRole.openingId, o.admin, twelveDaysAgo],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate_stage_transition (
        org_id, legal_entity_id, candidate_id, from_stage, to_stage, occurred_at, created_by
      )
      VALUES ($1, $2, $3, NULL, 'applied', $4, $5)`,
      [o.orgId, o.legalEntityId, appliedRow.rows[0]!.id, twelveDaysAgo, o.admin],
    );

    // 1. Check 1 (`recruiting_stage_sla_bottleneck`): screening candidate stalled 15 days (>= 14d -> block).
    //    Insert directly because `ludy_hr.candidate_stage_transition` is append-only.
    const sixteenDaysAgo = new Date(Date.now() - 16 * 86_400_000).toISOString();
    const fifteenDaysAgo = new Date(Date.now() - 15 * 86_400_000).toISOString();
    const stalledRow = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_hr.candidate (
        org_id, legal_entity_id, opening_id, display_name, email, phone, stage,
        source, matched_skills, expected_wage, notes, created_by, created_at, updated_at
      )
      VALUES ($1, $2, $3, 'Nguyen Thi Lan Bi Mat', 'lan.secret@hr46s2.test', '0901234567', 'screening',
              'direct', '{}', '29500000', 'Ghi chu ung vien bi mat', $4, $5, $6)
      RETURNING id`,
      [o.orgId, o.legalEntityId, openRole.openingId, o.admin, sixteenDaysAgo, fifteenDaysAgo],
    );
    const cStalled = { candidateId: stalledRow.rows[0]!.id };
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate_stage_transition (
        org_id, legal_entity_id, candidate_id, from_stage, to_stage, occurred_at, created_by
      )
      VALUES ($1, $2, $3, NULL, 'applied', $4, $6),
             ($1, $2, $3, 'applied', 'screening', $5, $6)`,
      [o.orgId, o.legalEntityId, cStalled.candidateId, sixteenDaysAgo, fifteenDaysAgo, o.admin],
    );

    // 2. Check 2 (`recruiting_scorecard_overdue`): completed interview > 24h ago with 0 scorecards.
    const cOverdue = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: openRole.openingId,
      displayName: 'Pham Minh Duc Bi Mat',
      email: 'duc.secret@hr46s2.test',
      source: 'referral',
    });
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: cOverdue.candidateId,
      toStage: 'interview',
    });
    const pastStart = new Date(Date.now() - 32 * 3_600_000).toISOString();
    const pastEnd = new Date(Date.now() - 30 * 3_600_000).toISOString();
    await adminPool.query(
      `UPDATE ludy_hr.candidate
         SET interview_starts_at = $2, interview_ends_at = $3
       WHERE org_id = $1 AND id = $4`,
      [o.orgId, pastStart, pastEnd, cOverdue.candidateId],
    );

    // 3a. Check 3 (`recruiting_offer_expiring_or_ready_to_hire`): accepted offer not yet hired.
    const cAccepted = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: openRole.openingId,
      displayName: 'Le Quoc Bao Bi Mat',
      email: 'bao.secret@hr46s2.test',
      source: 'direct',
    });
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: cAccepted.candidateId,
      toStage: 'offer',
    });
    const acceptedOffer = await o.exec<HrJobOfferWritten>(o.admin, 'hr.recruiting.offer.create', {
      candidateId: cAccepted.candidateId,
      jobTitle: 'Backend Engineer Bi Mat',
      departmentName: 'Phong San Pham Bi Mat',
      contractType: 'fixed_term',
      offeredBaseWage: '31000000',
      allowancesWage: '2000000',
      probationWage: '26350000',
      probationMonths: 2,
      startOn: '2026-08-01',
    });
    await o.exec(o.owner, 'hr.recruiting.offer.approve', { offerId: acceptedOffer.offerId });
    await o.exec(o.admin, 'hr.recruiting.offer.mark_status', {
      offerId: acceptedOffer.offerId,
      status: 'sent',
    });
    await o.exec(o.admin, 'hr.recruiting.offer.mark_status', {
      offerId: acceptedOffer.offerId,
      status: 'accepted',
    });

    // 3b. Check 3 (`sent_expiring_soon`): sent offer expiring in 3 days on secondRole.
    const cExpiring = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: secondRole.openingId,
      displayName: 'Do Hai Yen Bi Mat',
      email: 'yen.secret@hr46s2.test',
      source: 'job_board',
    });
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: cExpiring.candidateId,
      toStage: 'offer',
    });
    const expiringDate = addDaysIso(localDateInTimeZone(new Date(), 'Asia/Ho_Chi_Minh'), 4);
    const expiringOffer = await o.exec<HrJobOfferWritten>(o.admin, 'hr.recruiting.offer.create', {
      candidateId: cExpiring.candidateId,
      jobTitle: 'QA Engineer Bi Mat',
      departmentName: 'Phong San Pham Bi Mat',
      contractType: 'fixed_term',
      offeredBaseWage: '21500000',
      allowancesWage: '1000000',
      probationMonths: 2,
      startOn: '2026-08-01',
      expiresOn: expiringDate,
    });
    await o.exec(o.owner, 'hr.recruiting.offer.approve', { offerId: expiringOffer.offerId });
    await o.exec(o.admin, 'hr.recruiting.offer.mark_status', {
      offerId: expiringOffer.offerId,
      status: 'sent',
    });

    // 4. Check 4 (`recruiting_hired_missing_onboarding`): hired candidate missing preboarding/self-onboarding.
    const cHired = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: openRole.openingId,
      displayName: 'Vo Thanh Tung Bi Mat',
      email: 'tung.secret@hr46s2.test',
      source: 'direct',
    });
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: cHired.candidateId,
      toStage: 'offer',
      agreedWage: '24000000',
      plannedStartOn: '2026-08-01',
    });
    const hiredRes = await o.exec<HrCandidateHireResult>(o.admin, 'hr.recruiting.candidate.hire', {
      candidateId: cHired.candidateId,
      departmentId: dept.departmentId,
      effectiveFrom: '2026-08-01',
      contractType: 'fixed_term',
      termMonths: 12,
      region: 'I',
      baseWage: '24000000',
    });

    // Spy on SubjectVault to prove ZERO unseals across aiStatus, brief, and Vy watches.
    const openSpy = vi.spyOn(subjectVault, 'open');
    const unwrapSpy = vi.spyOn(subjectVault, 'unwrap');

    // A. `getHrRecruitingPipelineAiStatus` returns 4 deterministic checks at llmCost: 0.
    const aiStatus = zHrRecruitingPipelineAiStatusResult.parse(
      await o.runAiStatus(o.admin, {}),
    );
    expect(aiStatus.aiStopped).toBe(false);
    expect(aiStatus.aiBudgetSpent).toBe(false);
    expect(aiStatus.llmCost).toBe(0);
    expect(aiStatus.orgContext.localizationPack).toBe('vn');
    expect(aiStatus.orgContext.orgTimezone).toBe('Asia/Ho_Chi_Minh');
    expect(aiStatus.checks).toHaveLength(4);
    expect(aiStatus.checks.every((c) => c.llmCost === 0)).toBe(true);
    const statusByCode = Object.fromEntries(aiStatus.checks.map((c) => [c.code, c]));
    expect(statusByCode.recruiting_stage_sla_bottleneck).toMatchObject({
      severity: 'block',
      count: 1,
      llmCost: 0,
    });
    expect(statusByCode.recruiting_scorecard_overdue).toMatchObject({
      severity: 'warn',
      count: 1,
      llmCost: 0,
    });
    expect(statusByCode.recruiting_offer_expiring_or_ready_to_hire).toMatchObject({
      severity: 'block',
      count: 2,
      llmCost: 0,
    });
    expect(statusByCode.recruiting_hired_missing_onboarding).toMatchObject({
      severity: 'block',
      count: 1,
      llmCost: 0,
    });

    // Scoped `openingId` filters checks accurately (secondRole only has the 1 expiring sent offer).
    const scopedStatus = await o.runAiStatus(o.admin, { openingId: secondRole.openingId });
    const scopedByCode = Object.fromEntries(scopedStatus.checks.map((c) => [c.code, c]));
    expect(scopedByCode.recruiting_stage_sla_bottleneck?.count).toBe(0);
    expect(scopedByCode.recruiting_scorecard_overdue?.count).toBe(0);
    expect(scopedByCode.recruiting_offer_expiring_or_ready_to_hire).toMatchObject({
      severity: 'warn',
      count: 1,
    });
    expect(scopedByCode.recruiting_hired_missing_onboarding?.count).toBe(0);

    // B. Click-only default (`{}` and `{ checksOnly: true }`) stay at llmCost: 0 with zero audit writes.
    const defaultBrief = zHrRecruitingPipelineBriefResult.parse(
      await o.runBrief(o.admin, {}),
    );
    expect(defaultBrief.aiUsed).toBe(false);
    expect(defaultBrief.llmCost).toBe(0);
    expect(defaultBrief.aiMode).toBe('not_requested');
    expect(defaultBrief.fallbackReason).toBe('not_requested');
    expect(defaultBrief.checks).toEqual(aiStatus.checks);
    expect(defaultBrief.tainted).toBe(true);
    expect(defaultBrief.humanApprovalRequired).toBe(true);

    const auditBefore = await adminPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command = 'hr.recruiting.pipeline.brief_audit'`,
      [o.orgId],
    );
    expect(Number(auditBefore.rows[0]?.n ?? 0)).toBe(0);

    // C. Metered brief (`withAi: true`) runs strictly outside DB tx (`idle in transaction === 0`),
    //    passes zero PII in prompt, and writes zero-PII WORM audit event.
    const meterCalls: string[] = [];
    let capturedPrompt = '';
    const fakeMeter: AiMeter = {
      admit: async (call: AiCall) => {
        meterCalls.push(`admit:${call.feature}`);
      },
      record: async (call: AiCall) => {
        meterCalls.push(`record:${call.feature}`);
      },
    };
    const fakeReader: HrRecruitingPipelineAi['reader'] = {
      hrRecruitingPipelineBrief: async (briefInput, options) =>
        askRecruitingPipelineBrief(briefInput, {
          ...options,
          generate: async ({ prompt }) => {
            capturedPrompt = prompt;
            const activeTx = await adminPool.query<{ n: number }>(
              `SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity
                WHERE datname = current_database()
                  AND usename = 'ludy_app'
                  AND state = 'idle in transaction'`,
            );
            expect(Number(activeTx.rows[0]?.n ?? 0)).toBe(0);
            const firstAlias = briefInput.source.stalledCandidates[0]?.candidateAlias ?? 'C1';
            return metered('hr.recruiting_pipeline_brief', async () => ({
              output: {
                narrative: `Tính đến ${briefInput.source.asOfDate}, bảng tuyển dụng có 4 kiểm tra cần xử lý và ${firstAlias} đang chậm quá hạn 7 ngày.`,
                highlights: [
                  `${firstAlias} đang chậm ở vòng sàng lọc và cần rà soát cùng 2 cảnh báo thư mời.`,
                ],
                priorities: [
                  'Hoàn tất chuyển nhận việc cho thư mời đã chấp nhận và gửi liên kết onboarding.',
                ],
              },
              usage: { inputTokens: 115, outputTokens: 65 },
            }));
          },
        }),
    };

    const withAi = zHrRecruitingPipelineBriefResult.parse(
      await o.runBrief(o.admin, { lang: 'vi', withAi: true }, fakeReader, {}, fakeMeter),
    );
    expect(withAi.aiUsed).toBe(true);
    expect(withAi.aiMode).toBe('used');
    expect(withAi.fallbackReason).toBeNull();
    expect(withAi.ai).toEqual({ ok: true, reason: 'ok' });
    expect(withAi.llmCost).toBe(180);
    expect(withAi.tainted).toBe(true);
    expect(withAi.humanApprovalRequired).toBe(true);
    expect(meterCalls).toEqual([
      'admit:hr.recruiting_pipeline_brief',
      'record:hr.recruiting_pipeline_brief',
    ]);

    for (const secret of [
      'Nguyen Thi Lan Bi Mat',
      'lan.secret@hr46s2.test',
      '0901234567',
      '29500000',
      'Ghi chu ung vien bi mat',
      'Pham Minh Duc Bi Mat',
      'Le Quoc Bao Bi Mat',
      '31000000',
      'Do Hai Yen Bi Mat',
      '21500000',
      'Vo Thanh Tung Bi Mat',
      'Backend Engineer Bi Mat',
      'Phong San Pham Bi Mat',
      o.orgId,
      cStalled.candidateId,
      openRole.openingId,
      dept.departmentId,
    ]) {
      expect(capturedPrompt).not.toContain(secret);
    }

    const auditRows = await adminPool.query<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command = 'hr.recruiting.pipeline.brief_audit'
        ORDER BY occurred_at DESC, id DESC LIMIT 1`,
      [o.orgId],
    );
    expect(auditRows.rows).toHaveLength(1);
    const auditJson = JSON.stringify(auditRows.rows[0]!.detail);
    expect(auditRows.rows[0]!.detail).toMatchObject({
      lang: 'vi',
      aiOk: true,
      aiMode: 'used',
      checkCount: 4,
      flaggedCheckCount: 4,
      blockingCheckCount: 3,
    });
    expect(auditJson).not.toContain('Nguyen Thi Lan');
    expect(auditJson).not.toContain('lan.secret');

    // D. Over-budget & kill-switch fall back cleanly to deterministic VI/EN brief at llmCost: 0.
    const budgetMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
      record: async () => {},
    };
    const overBudget = await o.runBrief(
      o.admin,
      { lang: 'en', withAi: true },
      fakeReader,
      {},
      budgetMeter,
    );
    expect(overBudget.aiUsed).toBe(false);
    expect(overBudget.aiMode).toBe('over_budget');
    expect(overBudget.fallbackReason).toBe('budget');
    expect(overBudget.llmCost).toBe(0);
    expect(overBudget.checks).toEqual(aiStatus.checks);

    const killSwitched = await o.runBrief(
      o.admin,
      { lang: 'vi', withAi: true },
      fakeReader,
      { isAiStopped: async () => true },
      fakeMeter,
    );
    expect(killSwitched.aiUsed).toBe(false);
    expect(killSwitched.aiMode).toBe('off');
    expect(killSwitched.fallbackReason).toBe('off');
    expect(killSwitched.llmCost).toBe(0);

    // E. HTTP RPC wiring verification (`hr/recruiting/pipeline/aiStatus` & `hr/recruiting/pipeline/brief`).
    const rpcStatus = await rpc<HrRecruitingPipelineAiStatusResult>(
      'hr/recruiting/pipeline/aiStatus',
      o.owner,
      {},
    );
    expect(rpcStatus.status).toBe(200);
    expect(rpcStatus.body.llmCost).toBe(0);
    expect(rpcStatus.body.checks).toHaveLength(4);

    const rpcBrief = await rpc<HrRecruitingPipelineBriefResult>(
      'hr/recruiting/pipeline/brief',
      o.admin,
      { checksOnly: true, lang: 'en' },
    );
    expect(rpcBrief.status).toBe(200);
    expect(rpcBrief.body.llmCost).toBe(0);
    expect(rpcBrief.body.aiUsed).toBe(false);
    expect(rpcBrief.body.checks).toHaveLength(4);

    // F. Both strictly content-free Vy watches fire for owner/admin with exact deep links & zero PII.
    const adminWatches = await o.watches(o.admin);
    expect(adminWatches.map((w) => w.id).sort()).toEqual([...WATCH_IDS].sort());
    const slaWatch = adminWatches.find((w) => w.id === 'hr-recruiting-sla-bottleneck')!;
    const offerWatch = adminWatches.find((w) => w.id === 'hr-recruiting-offer-ready-to-hire')!;
    expect(slaWatch.href).toBe('/hr/recruiting?view=board&focus=bottleneck');
    expect(slaWatch.count).toBe(2); // cStalled + cOverdue
    expect(slaWatch.title).toEqual({
      key: 'hr.recruitingSlaBottleneck',
      params: { count: 2 },
    });
    expect(offerWatch.href).toBe('/hr/recruiting?view=board&stage=offer');
    expect(offerWatch.count).toBe(3); // cAccepted + cExpiring + cHired
    expect(offerWatch.severity).toBe('block');
    expect(offerWatch.title).toEqual({
      key: 'hr.recruitingOfferReadyToHire',
      params: { count: 3 },
    });
    const watchesJson = JSON.stringify(adminWatches);
    expect(watchesJson).not.toContain('Nguyen Thi Lan');
    expect(watchesJson).not.toContain('Backend Engineer');
    expect(watchesJson).not.toContain('31000000');
    expect(watchesJson).not.toMatch(FORBIDDEN_RECRUITING_CHATBOT_FRAMING_RE);

    // G. Resolving checks clears them cleanly:
    //    - Submit scorecard for cOverdue -> scorecard overdue clears to 0
    //    - Create employee_self_onboarding invite for cHired -> missing onboarding clears to 0
    await o.exec<HrScorecardWritten>(o.owner, 'hr.recruiting.scorecard.create', {
      candidateId: cOverdue.candidateId,
      interviewerUserId: o.owner,
      criteria: [
        { key: 'role_fit', label: 'Role Fit', score: 4 },
        { key: 'technical_skill', label: 'Technical Skill', score: 4 },
        { key: 'communication', label: 'Communication', score: 4 },
      ],
      recommendation: 'yes',
    });
    await o.exec<HrPreboardingInviteCreated>(o.admin, 'hr.preboarding.invite.create', {
      employeeId: hiredRes.employeeId,
      inviteKind: 'employee_self_onboarding',
      requestedFields: ['bankPayout'],
    });

    const afterFix = await o.runAiStatus(o.admin, {});
    const afterByCode = Object.fromEntries(afterFix.checks.map((c) => [c.code, c]));
    expect(afterByCode.recruiting_scorecard_overdue?.count).toBe(0);
    expect(afterByCode.recruiting_hired_missing_onboarding?.count).toBe(0);

    const watchesAfterFix = await o.watches(o.admin);
    expect(watchesAfterFix.find((w) => w.id === 'hr-recruiting-sla-bottleneck')?.count).toBe(1);
    expect(watchesAfterFix.find((w) => w.id === 'hr-recruiting-offer-ready-to-hire')?.count).toBe(2);

    // Zero vault unseals across all S46-2 reads, briefs, and watches.
    expect(openSpy).not.toHaveBeenCalled();
    expect(unwrapSpy).not.toHaveBeenCalled();
  });

  it('enforces strict owner/admin RBAC (member, L1 manager, viewer -> 403 & 0 watches), cross-org & le_scope isolation, and mid-call role/kill-switch fail-closed guards', async () => {
    const o = await setupOrg('rbac-scope');
    const otherOrg = await setupOrg('other-org');
    const { rpc } = makeHttp(o);

    const le2Id = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, is_default, created_by)
         VALUES ($1, 'Branch Two', 'branch', false, $2)
         RETURNING id`,
        [o.orgId, o.owner],
      )
    ).rows[0]!.id;

    // Make l1Manager a real department manager (member role) to prove L1 managers get 403 and 0 recruiting watches.
    const dept = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      legalEntityId: o.legalEntityId,
      name: 'Phong Kinh Doanh',
      code: 'SALES',
      payFunction: 'sales',
    });
    await o.exec(o.owner, 'hr.department.set_manager', {
      departmentId: dept.departmentId,
      managerUserId: o.l1Manager,
    });
    const l1Emp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      departmentId: dept.departmentId,
      displayName: 'L1 Manager Employee',
      userId: o.l1Manager,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '20000000',
      },
    });
    expect(l1Emp.employeeId).toBeTruthy();

    const opLe1 = await o.exec<HrOpeningWritten>(o.owner, 'hr.recruiting.opening.add', {
      legalEntityId: o.legalEntityId,
      departmentId: dept.departmentId,
      title: 'Sales Role LE1',
      contractType: 'fixed_term',
      region: 'I',
    });
    const opLe2 = await o.exec<HrOpeningWritten>(o.owner, 'hr.recruiting.opening.add', {
      legalEntityId: le2Id,
      title: 'Ops Role LE2',
      contractType: 'fixed_term',
      region: 'I',
    });

    // Seed stalled candidate in LE1 (append-only transition insert) and overdue scorecard candidate in LE2.
    const elevenDaysAgo = new Date(Date.now() - 11 * 86_400_000).toISOString();
    const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const cLe1Row = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_hr.candidate (
        org_id, legal_entity_id, opening_id, display_name, email, stage,
        source, matched_skills, created_by, created_at, updated_at
      )
      VALUES ($1, $2, $3, 'Candidate LE1 Stalled', 'le1@hr46s2.test', 'screening', 'direct', '{}', $4, $5, $6)
      RETURNING id`,
      [o.orgId, o.legalEntityId, opLe1.openingId, o.owner, elevenDaysAgo, tenDaysAgo],
    );
    const cLe1 = { candidateId: cLe1Row.rows[0]!.id };
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate_stage_transition (
        org_id, legal_entity_id, candidate_id, from_stage, to_stage, occurred_at, created_by
      )
      VALUES ($1, $2, $3, NULL, 'applied', $4, $6),
             ($1, $2, $3, 'applied', 'screening', $5, $6)`,
      [o.orgId, o.legalEntityId, cLe1.candidateId, elevenDaysAgo, tenDaysAgo, o.owner],
    );

    const cLe2 = await o.exec<HrCandidateWritten>(o.owner, 'hr.recruiting.candidate.add', {
      legalEntityId: le2Id,
      openingId: opLe2.openingId,
      displayName: 'Candidate LE2 Overdue',
      email: 'le2@hr46s2.test',
      source: 'direct',
    });
    await o.exec(o.owner, 'hr.recruiting.candidate.move_stage', {
      candidateId: cLe2.candidateId,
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
        cLe2.candidateId,
      ],
    );

    // 1. member, L1 manager, and viewer receive 403 FORBIDDEN on all S46-2 queries, RPCs, and 0 recruiting watches.
    for (const deniedId of [o.member, o.l1Manager, o.viewer]) {
      await expect(
        o.query(deniedId, 'hr.recruiting.pipeline.ai_status', {}),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        o.query(deniedId, 'hr.recruiting.pipeline.brief_read', {}),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        o.exec(
          deniedId,
          'hr.recruiting.pipeline.brief_audit',
          {
            lang: 'vi',
            aiOk: false,
            aiMode: 'off',
            checkCount: 4,
            flaggedCheckCount: 0,
            blockingCheckCount: 0,
          },
          asUser(deniedId),
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(o.runAiStatus(deniedId, {})).rejects.toMatchObject({
        code: 'FORBIDDEN',
        status: 403,
      });
      await expect(o.runBrief(deniedId, { checksOnly: true })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        status: 403,
      });

      const rpcStatus = await rpc('hr/recruiting/pipeline/aiStatus', deniedId, {});
      expect(rpcStatus.status).toBe(403);
      const rpcBrief = await rpc('hr/recruiting/pipeline/brief', deniedId, { checksOnly: true });
      expect(rpcBrief.status).toBe(403);

      // L1 manager, plain member, and viewer NEVER receive recruiting Vy watches.
      expect(await o.watches(deniedId)).toEqual([]);
    }

    // 2. le_scope isolation: admin scoped strictly to LE2 cannot read LE1 and sees only LE2 check/watch.
    await asScopedAdmin(o, le2Id, async (ctx) => {
      await expect(
        recruitingPipelineAiStatus.handler(ctx, { legalEntityId: o.legalEntityId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

      await expect(
        recruitingPipelineBriefRead.handler(ctx, {
          legalEntityId: o.legalEntityId,
          lang: 'vi',
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

      const le2Source = await recruitingPipelineBriefRead.handler(ctx, {
        legalEntityId: le2Id,
        lang: 'vi',
      });
      expect(le2Source.source.totalCounts.slaBottleneck).toBe(0);
      expect(le2Source.source.totalCounts.scorecardOverdue).toBe(1);

      const le2Watches = (await hrToday.handler(ctx, {})).filter((i) => WATCH_IDS.includes(i.id));
      expect(le2Watches.map((w) => w.id)).toEqual(['hr-recruiting-sla-bottleneck']);
      expect(le2Watches[0]!.count).toBe(1);
    });

    // 3. Cross-org isolation: otherOrg sees 0 checks flagged, 404 on o's openingId, and 0 watches.
    const otherStatus = await otherOrg.runAiStatus(otherOrg.owner, {});
    expect(otherStatus.checks.every((c) => c.count === 0)).toBe(true);
    await expect(
      otherOrg.runBrief(otherOrg.owner, { openingId: opLe1.openingId }),
    ).rejects.toMatchObject({ code: 'HR_OPENING_NOT_FOUND', status: 404 });
    expect(await otherOrg.watches(otherOrg.owner)).toEqual([]);

    // 4. Mid-call kill-switch activation falls back to `aiMode: 'off'` at `llmCost: 0`.
    const fakeMeter: AiMeter = { admit: async () => {}, record: async () => {} };
    let stopChecks = 0;
    const midKillReader: HrRecruitingPipelineAi['reader'] = {
      hrRecruitingPipelineBrief: async (briefInput, options) =>
        askRecruitingPipelineBrief(briefInput, {
          ...options,
          generate: async () =>
            metered('hr.recruiting_pipeline_brief', async () => ({
              output: {
                narrative: `As of ${briefInput.source.asOfDate}, C1 is stalled 10 days.`,
                highlights: ['C1 exceeded 7d SLA.'],
                priorities: ['Review C1 stage.'],
              },
              usage: { inputTokens: 80, outputTokens: 40 },
            })),
        }),
    };
    const midKillResult = await o.runBrief(
      o.admin,
      { lang: 'en', withAi: true },
      midKillReader,
      {
        isAiStopped: async () => {
          stopChecks += 1;
          // Allow admit + post-admit checks, then flip kill switch before final return check.
          return stopChecks >= 3;
        },
      },
      fakeMeter,
    );
    expect(midKillResult.aiUsed).toBe(false);
    expect(midKillResult.aiMode).toBe('off');
    expect(midKillResult.llmCost).toBe(0);

    // 5. Mid-call role demotion (`admin -> member`) fails closed with 403 FORBIDDEN.
    const demotingReader: HrRecruitingPipelineAi['reader'] = {
      hrRecruitingPipelineBrief: async (briefInput, options) =>
        askRecruitingPipelineBrief(briefInput, {
          ...options,
          generate: async () =>
            metered('hr.recruiting_pipeline_brief', async () => {
              await adminPool.query(
                `UPDATE ludy_kernel.tenant_member
                   SET role = 'member'
                 WHERE org_id = $1 AND user_id = $2`,
                [o.orgId, o.admin],
              );
              return {
                output: {
                  narrative: `As of ${briefInput.source.asOfDate}, C1 is stalled 10 days.`,
                  highlights: ['C1 exceeded 7d SLA.'],
                  priorities: ['Review C1 stage.'],
                },
                usage: { inputTokens: 80, outputTokens: 40 },
              };
            }),
        }),
    };
    await expect(
      o.runBrief(o.admin, { lang: 'en', withAi: true }, demotingReader, {}, fakeMeter),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });

  it('supports Global Mode (US/USD/America/New_York) org timezone offer expiry and zero VN statutory wording', async () => {
    const o = await setupOrg('global-us', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });

    const opening = await o.exec<HrOpeningWritten>(o.owner, 'hr.recruiting.opening.add', {
      title: 'US Staff Engineer',
      departmentName: 'Engineering',
      contractType: 'indefinite',
      region: 'I',
    });
    const cand = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: opening.openingId,
      displayName: 'Alex Morgan',
      email: 'alex.morgan@global.test',
      source: 'direct',
    });
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: cand.candidateId,
      toStage: 'offer',
    });

    // At 2026-07-16T02:00:00Z, Vietnam local date is 2026-07-16 while America/New_York is 2026-07-15.
    // An offer expiring on 2026-07-15 is STILL expiring today (day 0) in America/New_York,
    // whereas in Vietnam it would already be in the past!
    const offer = await o.exec<HrJobOfferWritten>(o.admin, 'hr.recruiting.offer.create', {
      candidateId: cand.candidateId,
      jobTitle: 'US Staff Engineer',
      departmentName: 'Engineering',
      contractType: 'indefinite',
      offeredBaseWage: '12000',
      allowancesWage: '0',
      probationMonths: 3,
      startOn: '2026-08-01',
      expiresOn: '2026-07-15',
    });
    await o.exec(o.owner, 'hr.recruiting.offer.approve', { offerId: offer.offerId });
    await o.exec(o.admin, 'hr.recruiting.offer.mark_status', {
      offerId: offer.offerId,
      status: 'sent',
    });

    const usWatches = await o.watches(o.admin, '2026-07-16T02:00:00Z');
    expect(usWatches.map((w) => w.id)).toEqual(['hr-recruiting-offer-ready-to-hire']);
    expect(usWatches[0]!.count).toBe(1);
    expect(usWatches[0]!.severity).toBe('block');

    const brief = zHrRecruitingPipelineBriefResult.parse(
      await o.runBrief(o.admin, { lang: 'en', checksOnly: true }),
    );
    expect(brief.orgContext.localizationPack).toBe('global');
    expect(brief.orgContext.isGlobalPack).toBe(true);
    expect(brief.orgContext.orgTimezone).toBe('America/New_York');
    expect(brief.orgContext.baseCurrency).toBe('USD');
    expect(brief.llmCost).toBe(0);
    const serialized = JSON.stringify(brief);
    expect(serialized).not.toMatch(GLOBAL_VN_RECRUITING_RE);
    expect(serialized).not.toMatch(FORBIDDEN_RECRUITING_CHATBOT_FRAMING_RE);
  });
});
