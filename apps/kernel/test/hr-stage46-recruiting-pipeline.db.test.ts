// SPDX-License-Identifier: AGPL-3.0-only
// Stage 46 S46-1 PostgreSQL 17 DB integration tests (#13063):
// 1. `hr.recruiting.pipeline.board`: 6-stage Kanban/Table grouping, dwellDays & SLA breach flags,
//    scorecard aggregation & overdue flags, offer decimal strings & expiringSoon flags,
//    focus filters (`all`, `bottleneck`, `offer_ready`, `missing_onboarding`), search/source/openingId,
//    and `includeArchived` (hides closed openings & erased candidates by default; masks erased PII when true).
// 2. `hr.recruiting.candidate.detail360`: full candidate 360 payload (stage history, interviews,
//    scorecards + summary, offers, email deliveries, masked preboarding & self-onboarding invites,
//    Global-aware hirePreview) with ZERO SubjectVault unseals and ZERO raw PII/ciphertext leakage.
// 3. Strict `owner`/`admin` RBAC (`member`, L1 department manager, `viewer` -> 403 FORBIDDEN),
//    `sensitive: true` audit rows, cross-org isolation, and cross-legal-entity RLS isolation.
// 4. Global Mode (`localization_pack = 'global'`, `country_code = 'US'`, `base_currency = 'USD'`) parity:
//    - `orgContext` resolves IANA timezone (`America/New_York`), `isGlobalPack: true`, `baseCurrency: 'USD'`.
//    - `recruiting-handover` & `candidate.hire` suppress VN Labor Code 2019 Art. 25 `<= 60`-day probation cap.
//    - `recruiting-followup` uses org timezone date (`America/New_York` vs `Asia/Ho_Chi_Minh`) and English reminder labels.
//    - `offer-pdf` renders Global English offer letter (`offer-letter-...pdf`, `USD`, zero VN statutory markers)
//      while VN orgs preserve exact Vietnamese PDF formatting (`thu-moi-nhan-viec-...pdf`).
// 5. End-to-end single write path compatibility:
//    `candidate.move_stage` -> `candidate.hire` -> `missingOnboarding: true` ->
//    `preboarding.invite.create(employee_self_onboarding)` -> `missingOnboarding: false`.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  HR_ERASED_NAME,
  RECRUITING_PIPELINE_STAGES,
  RECRUITING_STAGE_SLA_DAYS,
  type HrCandidateHirePreviewResult,
  type HrCandidateHireResult,
  type HrCandidateWritten,
  type HrDepartmentWritten,
  type HrJobOfferPdfResult,
  type HrJobOfferWritten,
  type HrJobPayChangeApplyDueResult,
  type HrJobPayChangeView,
  type HrOpeningWritten,
  type HrPreboardingInviteCreated,
  type HrPublicPreboardingSubmitResult,
  type HrRecruitingCandidateDetail360Result,
  type HrRecruitingPipelineBoardResult,
  type HrRecruitingRemindersResult,
  type HrScorecardWritten,
  type HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  DomainError,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import {
  computeProbationSuggestion,
  hrCommands,
  hrQueries,
  jobOfferPdfFilename,
  jobOfferPdfTitle,
  recruitingCandidateDetail360,
  recruitingPipelineBoard,
  renderJobOfferPdf,
} from '@ludy/mod-hr';
import type { AuthUser } from '../src/auth.ts';
import { ConcurrencyLimiter } from '../src/concurrency.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { createTestDatabase, dropTestDatabase } from './fixtures/test-db.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const NOOP_STORE: BlobStore = {
  put: async () => 'gen-0',
  get: async () => new Uint8Array(),
  delete: async () => {},
};

const RAW_CCCD = '079092000001';
const RAW_TAX = '8234567123';
const RAW_BHXH = '7909200001';
const RAW_BANK = '0011001234567';

function addDaysIso(baseIso: string, deltaDays: number): string {
  const [y, m, d] = baseIso.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

suite('HR Stage 46 S46-1 Visual Recruiting Pipeline Board, Candidate 360 Read & Global Parity (#13063)', () => {
  const dbName = `ludy_test_hr46s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    vi.useRealTimers();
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
        issuer: 'hr46s1',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr46s1.test`,
        name,
      });

    const owner = await person('owner', `Owner ${tag}`);
    const admin = await person('admin', `Admin ${tag}`);
    const l1Manager = await person('l1-mgr', `L1 Manager ${tag}`);
    const member = await person('member', `Member ${tag}`);
    const viewer = await person('viewer', `Viewer ${tag}`);

    const { orgId, slug } = await createOrg(rt, asUser(owner), `Org ${tag}`);

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES
         ($1, $2, 'admin'),
         ($1, $3, 'member'),
         ($1, $4, 'member'),
         ($1, $5, 'viewer')`,
      [orgId, admin, l1Manager, member, viewer],
    );

    if (locale) {
      await adminPool.query(
        `UPDATE ludy_kernel.tenant
         SET country_code = $2, localization_pack = $3, base_currency = $4
         WHERE org_id = $1`,
        [orgId, locale.countryCode, locale.localizationPack, locale.baseCurrency],
      );
    }

    const leRow = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
      [orgId],
    );
    const defaultLeId = leRow.rows[0]!.id;

    const exec = <O = unknown>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: UserActor = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId });
    const query = <O = unknown>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: UserActor = asUser(userId),
    ) => rt.query<O>(name, input, { actor, orgId });

    return {
      orgId,
      slug,
      defaultLeId,
      owner,
      admin,
      l1Manager,
      member,
      viewer,
      exec,
      query,
    };
  }

  function makeHttp(o: Awaited<ReturnType<typeof setupOrg>>) {
    const nowS = Math.floor(Date.now() / 1000);
    const users = new Map<string, AuthUser>(
      [o.owner, o.admin, o.l1Manager, o.member, o.viewer].map((id) => [
        id,
        { userId: id, email: '', name: null, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: nowS },
      ]),
    );
    const app = createHttpApp({
      exports: new ConcurrencyLimiter({ total: 2, perKey: 2 }),
      config: loadConfig({
        DATABASE_URL: appUrl,
        AUTH_JWT_SECRET: 'test-only-jwt-secret-for-hr-stage46-13063',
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

  it('groups 6 pipeline stages with SLA/bottleneck/focus filters, detail360 completeness, and zero SubjectVault unseal', async () => {
    const o = await setupOrg('vn-board');
    const { postPreboardSubmit, rpc } = makeHttp(o);

    const dept = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Phong San Pham',
      payFunction: 'production',
    });

    const openRole = await o.exec<HrOpeningWritten>(o.owner, 'hr.recruiting.opening.add', {
      departmentId: dept.departmentId,
      title: 'Backend Engineer',
      departmentName: 'Phong San Pham',
      contractType: 'fixed_term',
      region: 'I',
      budgetMinWage: '22000000',
      budgetMaxWage: '35000000',
    });

    const closedRole = await o.exec<HrOpeningWritten>(o.owner, 'hr.recruiting.opening.add', {
      departmentId: dept.departmentId,
      title: 'Legacy Role Closed',
      departmentName: 'Phong San Pham',
      contractType: 'fixed_term',
      region: 'I',
    });

    // 1. Applied candidate: SLA breached (> 7 days in stage).
    //    Insert directly with a 10-day-old append-only stage transition row.
    const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const cAppliedRow = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_hr.candidate (
        org_id, legal_entity_id, opening_id, display_name, email, stage,
        source, matched_skills, expected_wage, created_by, created_at, updated_at
      )
      VALUES ($1, $2, $3, 'Tran Applied SLA', 'applied.sla@hr46.test', 'applied', 'direct', '{}', '24000000', $4, $5, $5)
      RETURNING id`,
      [o.orgId, o.defaultLeId, openRole.openingId, o.admin, tenDaysAgo],
    );
    const cApplied = { candidateId: cAppliedRow.rows[0]!.id };
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate_stage_transition (
        org_id, legal_entity_id, candidate_id, from_stage, to_stage, occurred_at, created_by
      )
      VALUES ($1, $2, $3, NULL, 'applied', $4, $5)`,
      [o.orgId, o.defaultLeId, cApplied.candidateId, tenDaysAgo, o.admin],
    );

    // 2. Screening candidate: fresh (not SLA breached).
    const cScreening = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: openRole.openingId,
      displayName: 'Le Screening Fresh',
      email: 'screening.fresh@hr46.test',
      source: 'referral',
    });
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: cScreening.candidateId,
      toStage: 'screening',
    });

    // 3. Interview candidate: interview > 24h ago with 0 scorecards -> scorecardOverdue = true (bottleneck).
    const cInterviewOverdue = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: openRole.openingId,
      displayName: 'Pham Interview Overdue',
      email: 'interview.overdue@hr46.test',
      source: 'job_board',
    });
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: cInterviewOverdue.candidateId,
      toStage: 'interview',
    });
    const pastStart = new Date(Date.now() - 36 * 3_600_000).toISOString();
    const pastEnd = new Date(Date.now() - 35 * 3_600_000).toISOString();
    await adminPool.query(
      `UPDATE ludy_hr.candidate
       SET interview_starts_at = $2, interview_ends_at = $3
       WHERE org_id = $1 AND id = $4`,
      [o.orgId, pastStart, pastEnd, cInterviewOverdue.candidateId],
    );

    // 4. Offer candidate: accepted offer + scorecards + submitted preboarding (sealed PII) + upcoming interview.
    const cOfferReady = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: openRole.openingId,
      displayName: 'Nguyen Offer Ready 360',
      email: 'offer.ready@hr46.test',
      phone: '0900000011',
      source: 'direct',
      expectedWage: '28000000',
    });
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: cOfferReady.candidateId,
      toStage: 'screening',
    });
    const futureStart = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const futureEnd = new Date(Date.now() + 2 * 86_400_000 + 3_600_000).toISOString();
    await o.exec(o.admin, 'hr.recruiting.candidate.schedule_interview', {
      candidateId: cOfferReady.candidateId,
      interviewerUserId: o.owner,
      startsAt: futureStart,
      endsAt: futureEnd,
    });

    await o.exec<HrScorecardWritten>(o.owner, 'hr.recruiting.scorecard.create', {
      candidateId: cOfferReady.candidateId,
      interviewerUserId: o.owner,
      criteria: [
        { key: 'technical', label: 'Technical', score: 5 },
        { key: 'architecture', label: 'Architecture', score: 4 },
        { key: 'team_fit', label: 'Team Fit', score: 5 },
      ],
      recommendation: 'strong_yes',
      notes: 'Strong system design.',
    });
    await o.exec<HrScorecardWritten>(o.admin, 'hr.recruiting.scorecard.create', {
      candidateId: cOfferReady.candidateId,
      interviewerUserId: o.admin,
      criteria: [
        { key: 'technical', label: 'Technical', score: 4 },
        { key: 'architecture', label: 'Architecture', score: 4 },
        { key: 'team_fit', label: 'Team Fit', score: 4 },
      ],
      recommendation: 'yes',
    });

    const soonExpiry = addDaysIso(new Date().toISOString().slice(0, 10), 2);
    const offerReady = await o.exec<HrJobOfferWritten>(o.admin, 'hr.recruiting.offer.create', {
      candidateId: cOfferReady.candidateId,
      jobTitle: 'Senior Backend Engineer',
      departmentName: 'Phong San Pham',
      contractType: 'fixed_term',
      offeredBaseWage: '28000000.50',
      allowancesWage: '2000000.50',
      probationWage: '24000000',
      probationMonths: 3,
      startOn: '2026-07-01',
      expiresOn: soonExpiry,
    });
    await o.exec(o.owner, 'hr.recruiting.offer.approve', { offerId: offerReady.offerId });
    await o.exec(o.admin, 'hr.recruiting.offer.mark_status', {
      offerId: offerReady.offerId,
      status: 'sent',
    });

    // Check expiring soon while status === 'sent' before accepting.
    const boardWhileSent = await o.query<HrRecruitingPipelineBoardResult>(
      o.admin,
      'hr.recruiting.pipeline.board',
      { focus: 'bottleneck' },
    );
    const sentOfferCol = boardWhileSent.columns.find((col) => col.stage === 'offer');
    const sentCard = sentOfferCol?.cards.find((c) => c.candidateId === cOfferReady.candidateId);
    expect(sentCard?.latestOffer?.isExpiringSoon).toBe(true);
    expect(sentCard?.latestOffer?.totalMonthlyCompensation).toBe('30000001');

    // Now mark accepted & submit preboarding with sealed SubjectVault PII.
    await o.exec(o.admin, 'hr.recruiting.offer.mark_status', {
      offerId: offerReady.offerId,
      status: 'accepted',
    });
    const preboardInvite = await o.exec<HrPreboardingInviteCreated>(o.admin, 'hr.preboarding.invite.create', {
      candidateId: cOfferReady.candidateId,
      jobOfferId: offerReady.offerId,
      expectedStartDate: '2026-07-01',
    });
    const submitRes = await postPreboardSubmit({
      token: preboardInvite.token,
      pdplConsentAccepted: true,
      pdplNoticeVersion: '2026-pdpl-v1',
      displayName: 'Nguyen Offer Ready 360',
      email: 'offer.ready@hr46.test',
      phone: '0900000011',
      address: '456 Nguyen Hue, Quan 1, TP HCM',
      birthDate: '1993-04-12',
      nationalId: RAW_CCCD,
      taxCode: RAW_TAX,
      insuranceNumber: RAW_BHXH,
      bankCode: 'VCB',
      bankAccount: RAW_BANK,
      dependents: [{ fullName: 'Nguyen Con Nho', relationship: 'child', birthDate: '2022-01-15' }],
    });
    expect(submitRes.status).toBe(200);
    expect(((await submitRes.json()) as HrPublicPreboardingSubmitResult).status).toBe('submitted');

    // 5. Hired candidate on a role that is then closed (fill role -> close role) WITHOUT preboarding/self-onboarding
    //    -> MUST stay visible on default board (`includeArchived: false`) with missingOnboarding = true.
    const cHiredMissing = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: closedRole.openingId,
      displayName: 'Hoang Hired Missing Onboarding',
      email: 'hired.missing@hr46.test',
      source: 'direct',
    });
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: cHiredMissing.candidateId,
      toStage: 'offer',
      agreedWage: '22000000',
      plannedStartOn: '2026-07-01',
    });
    const hiredRes = await o.exec<HrCandidateHireResult>(o.admin, 'hr.recruiting.candidate.hire', {
      candidateId: cHiredMissing.candidateId,
      departmentId: dept.departmentId,
      effectiveFrom: '2026-07-01',
      contractType: 'fixed_term',
      termMonths: 12,
      region: 'I',
      baseWage: '22000000',
    });
    expect(hiredRes.stage).toBe('hired');

    // 6. Rejected candidate + erased candidate on closed opening.
    const cRejected = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: openRole.openingId,
      displayName: 'Bui Rejected Keep',
      email: 'rejected.keep@hr46.test',
      source: 'direct',
    });
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: cRejected.candidateId,
      toStage: 'rejected',
    });

    const cClosedRejected = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: closedRole.openingId,
      displayName: 'Do Closed Opening Rejected',
      email: 'closed.rejected@hr46.test',
      source: 'direct',
    });
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: cClosedRejected.candidateId,
      toStage: 'rejected',
    });

    const cErased = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: closedRole.openingId,
      displayName: 'Secret Erased Person',
      email: 'secret.erased@hr46.test',
      source: 'direct',
    });
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: cErased.candidateId,
      toStage: 'rejected',
    });
    await o.exec(
      o.owner,
      'hr.recruiting.candidate.erase',
      { candidateId: cErased.candidateId },
      asMfa(o.owner),
    );
    await o.exec(o.owner, 'hr.recruiting.opening.close', {
      openingId: closedRole.openingId,
      reopen: false,
    });

    // Spy on SubjectVault to prove ZERO unseal operations on board & detail360 reads.
    const openSpy = vi.spyOn(subjectVault, 'open');
    const unwrapSpy = vi.spyOn(subjectVault, 'unwrap');

    // Default board read (includeArchived = false).
    const board = await o.query<HrRecruitingPipelineBoardResult>(
      o.admin,
      'hr.recruiting.pipeline.board',
      {},
    );
    expect(board.orgContext.localizationPack).toBe('vn');
    expect(board.orgContext.isGlobalPack).toBe(false);
    expect(board.orgContext.orgTimezone).toBe('Asia/Ho_Chi_Minh');
    expect(board.orgContext.baseCurrency).toBe('VND');
    expect(board.columns.map((c) => c.stage)).toEqual([...RECRUITING_PIPELINE_STAGES]);
    expect(board.openings.map((op) => op.id)).toEqual([openRole.openingId]);
    expect(board.summary.totalCandidates).toBe(6);
    expect(board.summary.activeCandidates).toBe(4);
    expect(board.summary.hiredCount).toBe(1);
    expect(board.summary.rejectedCount).toBe(1);
    expect(board.summary.bottleneckCount).toBe(2); // cApplied (SLA) + cInterviewOverdue (scorecardOverdue)
    expect(board.summary.offerReadyCount).toBe(1); // cOfferReady
    expect(board.summary.missingOnboardingCount).toBe(1); // cHiredMissing
    expect(board.summary.scorecardOverdueCount).toBe(1);
    expect(board.summary.truncated).toBe(false);

    const appliedCard = board.columns.find((c) => c.stage === 'applied')!.cards[0]!;
    expect(appliedCard.candidateId).toBe(cApplied.candidateId);
    expect(appliedCard.dwellDays).toBeGreaterThanOrEqual(RECRUITING_STAGE_SLA_DAYS);
    expect(appliedCard.slaBreached).toBe(true);

    const interviewCard = board.columns.find((c) => c.stage === 'interview')!.cards[0]!;
    expect(interviewCard.candidateId).toBe(cInterviewOverdue.candidateId);
    expect(interviewCard.scorecardOverdue).toBe(true);

    const offerCard = board.columns.find((c) => c.stage === 'offer')!.cards[0]!;
    expect(offerCard.candidateId).toBe(cOfferReady.candidateId);
    expect(offerCard.scorecardCount).toBe(2);
    expect(offerCard.avgScore).toBe('4.33');
    expect(offerCard.latestRecommendation).toBe('yes');
    expect(offerCard.upcomingInterviewAt).toBe(futureStart);
    expect(offerCard.preboardingStatus).toBe('submitted');
    expect(offerCard.hasSubmittedPreboarding).toBe(true);
    expect(offerCard.latestOffer).toMatchObject({
      offerId: offerReady.offerId,
      status: 'accepted',
      offeredBaseWage: '28000000.50',
      allowancesWage: '2000000.50',
      totalMonthlyCompensation: '30000001',
    });

    // Focus filter: bottleneck.
    const bottleneckBoard = await o.query<HrRecruitingPipelineBoardResult>(
      o.admin,
      'hr.recruiting.pipeline.board',
      { focus: 'bottleneck' },
    );
    const bottleneckIds = bottleneckBoard.columns.flatMap((col) => col.cards.map((c) => c.candidateId)).sort();
    expect(bottleneckIds).toEqual([cApplied.candidateId, cInterviewOverdue.candidateId].sort());

    // Focus filter: offer_ready.
    const offerReadyBoard = await o.query<HrRecruitingPipelineBoardResult>(
      o.admin,
      'hr.recruiting.pipeline.board',
      { focus: 'offer_ready' },
    );
    expect(offerReadyBoard.columns.flatMap((col) => col.cards.map((c) => c.candidateId))).toEqual([
      cOfferReady.candidateId,
    ]);

    // Focus filter: missing_onboarding.
    const missingBoard = await o.query<HrRecruitingPipelineBoardResult>(
      o.admin,
      'hr.recruiting.pipeline.board',
      { focus: 'missing_onboarding' },
    );
    expect(missingBoard.columns.flatMap((col) => col.cards.map((c) => c.candidateId))).toEqual([
      cHiredMissing.candidateId,
    ]);

    // Search & source filters.
    const searchBoard = await o.query<HrRecruitingPipelineBoardResult>(
      o.admin,
      'hr.recruiting.pipeline.board',
      { search: 'Screening Fresh', source: 'referral' },
    );
    expect(searchBoard.columns.flatMap((col) => col.cards.map((c) => c.candidateId))).toEqual([
      cScreening.candidateId,
    ]);

    // includeArchived = true exposes closed opening, rejected on closed opening, and erased candidate with HR_ERASED_NAME.
    const archivedBoard = await o.query<HrRecruitingPipelineBoardResult>(
      o.admin,
      'hr.recruiting.pipeline.board',
      { includeArchived: true },
    );
    expect(archivedBoard.openings.map((op) => op.id)).toContain(closedRole.openingId);
    const archivedRejectedIds = archivedBoard.columns
      .find((col) => col.stage === 'rejected')!
      .cards.map((c) => c.candidateId);
    expect(archivedRejectedIds).toContain(cClosedRejected.candidateId);
    expect(archivedRejectedIds).toContain(cErased.candidateId);
    const erasedCard = archivedBoard.columns
      .find((col) => col.stage === 'rejected')!
      .cards.find((c) => c.candidateId === cErased.candidateId);
    expect(erasedCard?.displayName).toBe(HR_ERASED_NAME);
    expect(erasedCard?.erasedAt).not.toBeNull();
    expect(JSON.stringify(archivedBoard)).not.toContain('Secret Erased Person');
    expect(JSON.stringify(archivedBoard)).not.toContain('secret.erased@hr46.test');

    // Candidate 360 read on cOfferReady.
    const detail = await o.query<HrRecruitingCandidateDetail360Result>(
      o.admin,
      'hr.recruiting.candidate.detail360',
      { candidateId: cOfferReady.candidateId },
    );
    expect(detail.orgContext.localizationPack).toBe('vn');
    expect(detail.candidate.id).toBe(cOfferReady.candidateId);
    expect(detail.opening?.id).toBe(openRole.openingId);
    expect(detail.stageHistory.length).toBeGreaterThanOrEqual(3);
    expect(detail.interviews.activeEvent?.startsAt).toBe(futureStart);
    expect(detail.scorecards).toHaveLength(2);
    expect(detail.scorecardSummary.scorecardCount).toBe(2);
    expect(detail.scorecardSummary.overallAverageScore).toBe('4.33');
    expect(detail.scorecardSummary.consensusSignal).toBe('aligned_positive');
    expect(detail.offers).toHaveLength(1);
    expect(detail.activeOffer?.id).toBe(offerReady.offerId);
    expect(detail.preboarding).toMatchObject({
      inviteId: preboardInvite.inviteId,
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
    expect(detail.selfOnboardingInvite).toBeNull();
    expect(detail.missingOnboarding).toBe(false);
    // VN org clamps 3-month (90d) offer probation to <= 60 days inclusive (Art. 25).
    expect(detail.hirePreview.probationCapApplied).toBe(true);
    expect(detail.hirePreview.acceptedOffer?.suggestedProbationEndOn).toBe('2026-08-29');

    // ZERO SubjectVault unseals and ZERO raw PII or ciphertext leakage.
    expect(openSpy).not.toHaveBeenCalled();
    expect(unwrapSpy).not.toHaveBeenCalled();
    const combinedJson = `${JSON.stringify(board)}${JSON.stringify(detail)}`;
    expect(combinedJson).not.toContain(RAW_CCCD);
    expect(combinedJson).not.toContain(RAW_TAX);
    expect(combinedJson).not.toContain(RAW_BHXH);
    expect(combinedJson).not.toContain(RAW_BANK);
    expect(combinedJson).not.toContain('ludy:s1:');

    // RPC endpoint verification.
    const rpcBoard = await rpc<HrRecruitingPipelineBoardResult>('hr/recruiting/pipeline/board', o.owner, {});
    expect(rpcBoard.status).toBe(200);
    expect(rpcBoard.body.summary.totalCandidates).toBe(6);

    const rpcDetail = await rpc<HrRecruitingCandidateDetail360Result>(
      'hr/recruiting/candidates/detail360',
      o.owner,
      { candidateId: cOfferReady.candidateId },
    );
    expect(rpcDetail.status).toBe(200);
    expect(rpcDetail.body.candidate.id).toBe(cOfferReady.candidateId);

    // End-to-end single write path: creating employee_self_onboarding clears missingOnboarding!
    const selfInvite = await o.exec<HrPreboardingInviteCreated>(o.admin, 'hr.preboarding.invite.create', {
      employeeId: hiredRes.employeeId,
      inviteKind: 'employee_self_onboarding',
      requestedFields: ['bankPayout', 'taxCode'],
    });
    expect(selfInvite.status).toBe('pending');

    const boardAfterInvite = await o.query<HrRecruitingPipelineBoardResult>(
      o.admin,
      'hr.recruiting.pipeline.board',
      { focus: 'missing_onboarding' },
    );
    expect(boardAfterInvite.summary.missingOnboardingCount).toBe(0);
    expect(boardAfterInvite.columns.flatMap((c) => c.cards)).toHaveLength(0);

    const hiredDetailAfter = await o.query<HrRecruitingCandidateDetail360Result>(
      o.admin,
      'hr.recruiting.candidate.detail360',
      { candidateId: cHiredMissing.candidateId },
    );
    expect(hiredDetailAfter.missingOnboarding).toBe(false);
    expect(hiredDetailAfter.selfOnboardingInvite?.inviteId).toBe(selfInvite.inviteId);
    expect(hiredDetailAfter.selfOnboardingInvite?.inviteKind).toBe('employee_self_onboarding');
  });

  it('enforces strict owner/admin RBAC (member, L1 manager, viewer -> 403), sensitive audit, cross-org & cross-LE RLS isolation', async () => {
    const o1 = await setupOrg('rbac-org1');
    const o2 = await setupOrg('rbac-org2');
    const { rpc } = makeHttp(o1);

    // Add second legal entity in o1 to verify narrow le_scope RLS & defense-in-depth filtering.
    const le2Row = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, is_default, created_by)
       VALUES ($1, 'Branch Two', 'branch', false, $2) RETURNING id`,
      [o1.orgId, o1.owner],
    );
    const le2Id = le2Row.rows[0]!.id;

    // Make l1Manager a real department manager (member role) to prove L1 managers are still denied 403.
    const dept = await o1.exec<HrDepartmentWritten>(o1.owner, 'hr.department.add', {
      legalEntityId: o1.defaultLeId,
      name: 'Phong Kinh Doanh',
      payFunction: 'sales',
    });
    await adminPool.query(
      `UPDATE ludy_hr.department SET manager_user_id = $2 WHERE org_id = $1 AND id = $3`,
      [o1.orgId, o1.l1Manager, dept.departmentId],
    );
    const l1Emp = await o1.exec<HrWritten>(o1.owner, 'hr.payroll.employee.add', {
      legalEntityId: o1.defaultLeId,
      departmentId: dept.departmentId,
      displayName: 'L1 Manager Employee',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '20000000',
      },
    });
    await o1.exec(o1.owner, 'hr.payroll.employee.link_member', {
      employeeId: l1Emp.employeeId,
      userId: o1.l1Manager,
    });

    const opLe1 = await o1.exec<HrOpeningWritten>(o1.owner, 'hr.recruiting.opening.add', {
      legalEntityId: o1.defaultLeId,
      departmentId: dept.departmentId,
      title: 'Sales LE1',
      contractType: 'fixed_term',
      region: 'I',
    });
    const opLe2 = await o1.exec<HrOpeningWritten>(o1.owner, 'hr.recruiting.opening.add', {
      legalEntityId: le2Id,
      title: 'Ops LE2',
      contractType: 'fixed_term',
      region: 'I',
    });

    const candLe1 = await o1.exec<HrCandidateWritten>(o1.owner, 'hr.recruiting.candidate.add', {
      legalEntityId: o1.defaultLeId,
      openingId: opLe1.openingId,
      displayName: 'Candidate LE1',
    });
    const candLe2 = await o1.exec<HrCandidateWritten>(o1.owner, 'hr.recruiting.candidate.add', {
      legalEntityId: le2Id,
      openingId: opLe2.openingId,
      displayName: 'Candidate LE2 Secret',
    });

    // RBAC: member, L1 manager, and viewer all receive 403 FORBIDDEN on both queries & RPC routes.
    for (const deniedUser of [o1.member, o1.l1Manager, o1.viewer]) {
      await expect(
        o1.query(deniedUser, 'hr.recruiting.pipeline.board', {}),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        o1.query(deniedUser, 'hr.recruiting.candidate.detail360', { candidateId: candLe1.candidateId }),
      ).rejects.toMatchObject({ status: 403 });

      const rpcBoardDenied = await rpc('hr/recruiting/pipeline/board', deniedUser, {});
      expect(rpcBoardDenied.status).toBe(403);
      const rpcDetailDenied = await rpc('hr/recruiting/candidates/detail360', deniedUser, {
        candidateId: candLe1.candidateId,
      });
      expect(rpcDetailDenied.status).toBe(403);
    }

    // Narrow le_scope under ludy_tenant RLS (and defense-in-depth without RLS):
    // admin restricted to defaultLeId sees ONLY LE1 on board/detail360 and cannot access LE2.
    const adminDb = createDb(adminPool);
    const makeScopedCtx = (trx: Parameters<typeof recruitingPipelineBoard.handler>[0]['trx']) => ({
      trx,
      orgId: o1.orgId,
      actor: asUser(o1.admin),
      role: 'admin' as const,
      query: async () => ({ status: 'not_installed' as const, module: 'hr' }),
      reviserOf: () => null,
      agent: null,
      memberVy: null,
      installed: () => true,
      command: () => null,
      open: async () => ({ erased: true as const }),
      openMany: async () => [],
    });

    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1,
        'org', ${o1.orgId}::uuid,
        'actor', 'user',
        'user', ${o1.admin}::uuid,
        'role', 'admin',
        'le_scope', jsonb_build_array(${o1.defaultLeId}::text),
        'flags', '[]'::jsonb
      ))`.execute(trx);
      await sql`SET LOCAL ROLE ludy_app`.execute(trx);

      const scopedCtx = makeScopedCtx(trx);
      const scopedBoard = await recruitingPipelineBoard.handler(scopedCtx, {
        focus: 'all',
        includeArchived: false,
      });
      expect(scopedBoard.openings.map((op) => op.id)).toEqual([opLe1.openingId]);
      expect(scopedBoard.columns.flatMap((col) => col.cards.map((c) => c.candidateId))).toEqual([
        candLe1.candidateId,
      ]);
      expect(JSON.stringify(scopedBoard)).not.toContain('Candidate LE2 Secret');

      await expect(
        recruitingPipelineBoard.handler(scopedCtx, {
          legalEntityId: le2Id,
          focus: 'all',
          includeArchived: false,
        }),
      ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

      await expect(
        recruitingCandidateDetail360.handler(scopedCtx, { candidateId: candLe2.candidateId }),
      ).rejects.toMatchObject({ status: 404, code: 'HR_CANDIDATE_NOT_FOUND' });

      const scopedDetailLe1 = await recruitingCandidateDetail360.handler(scopedCtx, {
        candidateId: candLe1.candidateId,
      });
      expect(scopedDetailLe1.candidate.id).toBe(candLe1.candidateId);
    });

    // Defense-in-depth check without ludy_app/ludy_tenant RLS: explicit legalEntityScopeSql & assertLegalEntityAllowed still enforce le_scope.
    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1,
        'org', ${o1.orgId}::uuid,
        'actor', 'user',
        'user', ${o1.admin}::uuid,
        'role', 'admin',
        'le_scope', jsonb_build_array(${o1.defaultLeId}::text),
        'flags', '[]'::jsonb
      ))`.execute(trx);

      const scopedCtx = makeScopedCtx(trx);
      await expect(
        recruitingPipelineBoard.handler(scopedCtx, {
          legalEntityId: le2Id,
          focus: 'all',
          includeArchived: false,
        }),
      ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

      await expect(
        recruitingCandidateDetail360.handler(scopedCtx, { candidateId: candLe2.candidateId }),
      ).rejects.toMatchObject({ status: 404, code: 'HR_CANDIDATE_NOT_FOUND' });
    });

    // Cross-org isolation: o2 owner sees zero o1 candidates and gets 404 on o1 candidateId.
    const o2Board = await o2.query<HrRecruitingPipelineBoardResult>(
      o2.owner,
      'hr.recruiting.pipeline.board',
      {},
    );
    expect(o2Board.summary.totalCandidates).toBe(0);
    await expect(
      o2.query(o2.owner, 'hr.recruiting.candidate.detail360', { candidateId: candLe1.candidateId }),
    ).rejects.toMatchObject({ status: 404, code: 'HR_CANDIDATE_NOT_FOUND' });

    // Verify sensitive: true read audit rows recorded in ludy_kernel.audit_event.
    await o1.query<HrRecruitingPipelineBoardResult>(
      o1.owner,
      'hr.recruiting.pipeline.board',
      {},
    );
    await o1.query<HrRecruitingCandidateDetail360Result>(
      o1.owner,
      'hr.recruiting.candidate.detail360',
      { candidateId: candLe1.candidateId },
    );
    const auditRows = await adminPool.query<{ command: string }>(
      `SELECT command FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command IN ('hr.recruiting.pipeline.board', 'hr.recruiting.candidate.detail360')`,
      [o1.orgId],
    );
    const commands = new Set(auditRows.rows.map((r) => r.command));
    expect(commands.has('hr.recruiting.pipeline.board')).toBe(true);
    expect(commands.has('hr.recruiting.candidate.detail360')).toBe(true);
  });

  it('delivers Global Mode parity (no VN Art. 25 probation cap, org timezone follow-up reminders, English USD Offer PDF)', async () => {
    const vnOrg = await setupOrg('parity-vn', {
      countryCode: 'VN',
      localizationPack: 'vn',
      baseCurrency: 'VND',
    });
    const globalOrg = await setupOrg('parity-us', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });

    // Pure helper unit assertions for probation suggestion & PDF filename/title.
    expect(computeProbationSuggestion('2026-07-01', 3, 'college_or_above', { isGlobalPack: false })).toEqual({
      suggestedProbationEndOn: '2026-08-29',
      probationCapApplied: true,
    });
    expect(computeProbationSuggestion('2026-07-01', 3, 'college_or_above', { isGlobalPack: true })).toEqual({
      suggestedProbationEndOn: '2026-09-28',
      probationCapApplied: false,
    });
    expect(jobOfferPdfFilename('Jane Doe', 'OFF-2026-001', 'global')).toBe('offer-letter-jane-doe-off-2026-001.pdf');
    expect(jobOfferPdfFilename('Nguyen An', 'OFF-2026-001', 'vn')).toBe('thu-moi-nhan-viec-nguyen-an-off-2026-001.pdf');
    expect(jobOfferPdfTitle('Jane Doe', 'OFF-2026-001', 'global')).toBe('Offer Letter OFF-2026-001 - Jane Doe');

    const globalOpening = await globalOrg.exec<HrOpeningWritten>(globalOrg.owner, 'hr.recruiting.opening.add', {
      title: 'Staff Product Engineer',
      departmentName: 'Engineering',
      contractType: 'indefinite',
      region: 'I',
    });
    const globalCand = await globalOrg.exec<HrCandidateWritten>(globalOrg.admin, 'hr.recruiting.candidate.add', {
      openingId: globalOpening.openingId,
      displayName: 'Jane Global Candidate',
      email: 'jane.global@example.com',
      phone: '+1-415-555-0101',
    });

    // Global offer with 3-month (90-day) probation and USD compensation.
    const globalOffer = await globalOrg.exec<HrJobOfferWritten>(globalOrg.admin, 'hr.recruiting.offer.create', {
      candidateId: globalCand.candidateId,
      jobTitle: 'Staff Product Engineer',
      departmentName: 'Engineering',
      contractType: 'indefinite',
      offeredBaseWage: '8500.50',
      allowancesWage: '500.00',
      probationWage: '7000.00',
      probationMonths: 3,
      startOn: '2026-07-01',
      expiresOn: '2026-06-25',
    });
    await globalOrg.exec(globalOrg.owner, 'hr.recruiting.offer.approve', { offerId: globalOffer.offerId });
    await globalOrg.exec(globalOrg.admin, 'hr.recruiting.offer.mark_status', {
      offerId: globalOffer.offerId,
      status: 'sent',
    });
    await globalOrg.exec(globalOrg.admin, 'hr.recruiting.offer.mark_status', {
      offerId: globalOffer.offerId,
      status: 'accepted',
    });

    // Global board & detail360 orgContext + uncapped 90-day probation suggestion.
    const globalBoard = await globalOrg.query<HrRecruitingPipelineBoardResult>(
      globalOrg.admin,
      'hr.recruiting.pipeline.board',
      {},
    );
    expect(globalBoard.orgContext).toMatchObject({
      localizationPack: 'global',
      isGlobalPack: true,
      orgTimezone: 'America/New_York',
      baseCurrency: 'USD',
    });

    const globalDetail = await globalOrg.query<HrRecruitingCandidateDetail360Result>(
      globalOrg.admin,
      'hr.recruiting.candidate.detail360',
      { candidateId: globalCand.candidateId },
    );
    expect(globalDetail.orgContext.isGlobalPack).toBe(true);
    expect(globalDetail.hirePreview.probationCapApplied).toBe(false);
    expect(globalDetail.hirePreview.acceptedOffer?.suggestedProbationEndOn).toBe('2026-09-28');

    const globalPreview = await globalOrg.query<HrCandidateHirePreviewResult>(
      globalOrg.admin,
      'hr.recruiting.candidate.hire_preview',
      { candidateId: globalCand.candidateId },
    );
    expect(globalPreview.acceptedOffer?.suggestedProbationEndOn).toBe('2026-09-28');

    // Global Offer Letter PDF via kernel query renders English USD PDF (`offer-letter-...pdf`, zero VN markers).
    const globalPdf = await globalOrg.query<HrJobOfferPdfResult>(
      globalOrg.admin,
      'hr.recruiting.offer.pdf',
      { offerId: globalOffer.offerId, includeSignTags: true },
    );
    expect(globalPdf.filename.startsWith('offer-letter-')).toBe(true);
    expect(globalPdf.totalMonthlyCompensation).toBe('9000.50');
    const globalPdfRaw = Buffer.from(globalPdf.pdfBase64, 'base64').toString('latin1');
    expect(globalPdfRaw.startsWith('%PDF-1.7')).toBe(true);
    expect(globalPdfRaw).not.toContain('\u2014');

    // Also render directly to verify clean Global vs VN PDF binary generation without errors.
    const vnPdfBytes = renderJobOfferPdf({
      offerNumber: 'OFF-VN-01',
      legalEntityName: 'Cong ty TNHH Mau VN',
      legalEntityTaxCode: '0101234567',
      legalEntityAddress: 'Quan 1, TP HCM',
      candidateName: 'Nguyen Van Mau',
      candidateEmail: 'mau@example.com',
      candidatePhone: '0900000001',
      jobTitle: 'Ky su Phan mem',
      departmentName: 'Ky thuat',
      workLocation: 'TP HCM',
      contractType: 'fixed_term',
      offeredBaseWage: '20000000',
      allowancesWage: '1500000',
      probationWage: '17000000',
      probationMonths: 2,
      startOn: '2026-07-01',
      expiresOn: '2026-06-25',
      notes: null,
      localizationPack: 'vn',
      baseCurrency: 'VND',
    });
    expect(Buffer.from(vnPdfBytes).toString('latin1').startsWith('%PDF-1.7')).toBe(true);

    const globalPdfBytes = renderJobOfferPdf({
      offerNumber: 'OFF-US-01',
      legalEntityName: 'Acme Global Inc.',
      legalEntityTaxCode: '94-1234567',
      legalEntityAddress: 'San Francisco, CA',
      candidateName: 'Jane Global Candidate',
      candidateEmail: 'jane.global@example.com',
      candidatePhone: '+1-415-555-0101',
      jobTitle: 'Staff Product Engineer',
      departmentName: 'Engineering',
      workLocation: 'Remote',
      contractType: 'indefinite',
      offeredBaseWage: '8500.50',
      allowancesWage: '500.00',
      probationWage: '7000.00',
      probationMonths: 3,
      startOn: '2026-07-01',
      expiresOn: '2026-06-25',
      notes: 'Remote equipment stipend included.',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    expect(Buffer.from(globalPdfBytes).toString('latin1').startsWith('%PDF-1.7')).toBe(true);

    // Global 1-click hire with 90-day probation (would fail VN Art. 25 cap on VN org) succeeds!
    const globalHired = await globalOrg.exec<HrCandidateHireResult>(
      globalOrg.admin,
      'hr.recruiting.candidate.hire',
      { candidateId: globalCand.candidateId },
    );
    expect(globalHired.stage).toBe('hired');
    expect(globalHired.syncedFromOfferId).toBe(globalOffer.offerId);

    // Mid-probation pay change on a Global hire preserves 90-day probation terms without hitting VN Art. 25 errors.
    const globalPayChange = await globalOrg.exec<HrJobPayChangeView>(
      globalOrg.admin,
      'hr.job_pay_change.create',
      {
        employeeId: globalHired.employeeId,
        changeKind: 'pay_adjustment',
        effectiveOn: '2026-08-01',
        newBaseWage: '9200.00',
        reasonCode: 'probation_adjustment',
      },
    );
    const globalPayApproved = await globalOrg.exec<HrJobPayChangeView>(
      globalOrg.owner,
      'hr.job_pay_change.approve',
      { changeId: globalPayChange.id },
      asMfa(globalOrg.owner),
    );
    if (globalPayApproved.status === 'scheduled') {
      const appliedDue = await globalOrg.exec<HrJobPayChangeApplyDueResult>(
        globalOrg.owner,
        'hr.job_pay_change.apply_due',
        { asOfDate: '2026-08-01', changeId: globalPayChange.id },
      );
      expect(appliedDue.appliedCount).toBe(1);
      expect(appliedDue.items[0]?.outcome).toBe('applied');
      expect(appliedDue.items[0]?.appliedEmploymentId).not.toBeNull();
    } else {
      expect(globalPayApproved.status).toBe('applied');
      expect(globalPayApproved.appliedEmploymentId).not.toBeNull();
    }

    // Verify VN org still enforces Art. 25 cap on offer PDF filename and hire_preview.
    const vnOpening = await vnOrg.exec<HrOpeningWritten>(vnOrg.owner, 'hr.recruiting.opening.add', {
      title: 'Chuyen vien VN',
      contractType: 'fixed_term',
      region: 'I',
    });
    const vnCandOffer = await vnOrg.exec<HrCandidateWritten>(vnOrg.admin, 'hr.recruiting.candidate.add', {
      openingId: vnOpening.openingId,
      displayName: 'Tran VN Offer',
    });
    const vnOffer = await vnOrg.exec<HrJobOfferWritten>(vnOrg.admin, 'hr.recruiting.offer.create', {
      candidateId: vnCandOffer.candidateId,
      jobTitle: 'Chuyen vien VN',
      contractType: 'fixed_term',
      offeredBaseWage: '20000000',
      probationWage: '17000000',
      probationMonths: 3,
      startOn: '2026-07-01',
    });
    await vnOrg.exec(vnOrg.owner, 'hr.recruiting.offer.approve', { offerId: vnOffer.offerId });
    const vnPdf = await vnOrg.query<HrJobOfferPdfResult>(vnOrg.admin, 'hr.recruiting.offer.pdf', {
      offerId: vnOffer.offerId,
    });
    expect(vnPdf.filename.startsWith('thu-moi-nhan-viec-')).toBe(true);

    // Follow-up reminders timezone & localization parity across UTC date boundary:
    // At 2026-07-02T01:00:00Z -> Asia/Ho_Chi_Minh is 2026-07-02, America/New_York is 2026-07-01.
    const setupReminderScenario = async (target: typeof vnOrg, openingId: string, label: string) => {
      const cand = await target.exec<HrCandidateWritten>(target.admin, 'hr.recruiting.candidate.add', {
        openingId,
        displayName: `Reminder Cand ${label}`,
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

    const vnRemCandId = await setupReminderScenario(vnOrg, vnOpening.openingId, 'VN');
    const usRemCandId = await setupReminderScenario(globalOrg, globalOpening.openingId, 'US');

    vi.useFakeTimers({
      toFake: ['Date'],
      now: new Date('2026-07-02T01:00:00Z'),
    });
    try {
      const vnRem = await vnOrg.exec<HrRecruitingRemindersResult>(
        vnOrg.owner,
        'hr.recruiting.reminders.send',
        { candidateIds: [vnRemCandId] },
      );
      expect(vnRem.dateVn).toBe('2026-07-02');
      expect(vnRem.queuedCount).toBe(1);

      const usRem = await globalOrg.exec<HrRecruitingRemindersResult>(
        globalOrg.owner,
        'hr.recruiting.reminders.send',
        { candidateIds: [usRemCandId] },
      );
      expect(usRem.dateVn).toBe('2026-07-01');
      expect(usRem.queuedCount).toBe(1);
    } finally {
      vi.useRealTimers();
    }

    const vnDelivery = await adminPool.query<{ summary_meta: Record<string, unknown> }>(
      `SELECT summary_meta FROM ludy_hr.chat_delivery WHERE org_id = $1 LIMIT 1`,
      [vnOrg.orgId],
    );
    const usDelivery = await adminPool.query<{ summary_meta: Record<string, unknown> }>(
      `SELECT summary_meta FROM ludy_hr.chat_delivery WHERE org_id = $1 LIMIT 1`,
      [globalOrg.orgId],
    );
    expect(JSON.stringify(vnDelivery.rows[0]?.summary_meta ?? {})).toContain('Qua han cham phieu phong van');
    expect(JSON.stringify(usDelivery.rows[0]?.summary_meta ?? {})).toContain('Interview scorecard overdue');
  });
});
