// SPDX-License-Identifier: AGPL-3.0-only
// Stage 22 (S22-1, #8389): VN SME JD templates, recruiting interview/scorecard/offer follow-up queue,
// cross-LE scoping, and PDPL-safe link-only Zalo OA / Telegram / Slack reminders DB tests.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  HR_CHAT_SUMMARY_META_KEYS,
  HR_SME_JD_ROLE_KEYS,
  vietnamToday,
  type HrJobOfferWritten,
  type HrOpeningWritten,
  type HrRecruitingFollowUpQueueView,
  type HrRecruitingRemindersResult,
  type HrSelfChatLinkState,
  type HrSmeJdTemplatesResult,
  type HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  type CommandContext,
  type QueryContext,
  type UserActor,
} from '@ludy/kernel-runtime';
import { addCalendarDaysIso } from '@ludy/l10n-vn';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { type HrChatJobDeps } from '../src/hr-chat-job.ts';
import {
  HrChatSaveBudget,
  HrChatTestBudget,
  saveHrChatChannel,
  type HrChatDeps,
} from '../src/hr-chat-save.ts';
import { runHrChatSweep } from '../src/hr-chat-sweep.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// Synthetic test-only fixtures built from parts so secret scanners stay quiet.
const TG_TOKEN = ['123456789', 'AAFakeTelegramTokenForStage22TestOnly'].join(':');
const ZALO_OA_TOKEN = ['zaloOaTestToken', 'Stage22Only', '000111222'].join('_');
const ZALO_USER_ID = '9876543210987654321';
const SLACK_PATH = ['services', 'T0000000A', 'B0000000B', 'stage22testsecretxyz'].join('/');
const SLACK_URL = `https://hooks.slack.com/${SLACK_PATH}`;

suite('HR Stage 22 recruiting follow-up queue, VN SME JD templates & PDPL reminders (#8389)', () => {
  const dbName = `ludy_test_hr22a_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let runtime: Runtime;
  let worker: Runtime;

  let orgId = '';
  let orgSlug = '';
  let legalEntityId = '';
  let legalEntityBId = '';
  let otherOrgId = '';
  let otherEntityId = '';
  let deptAId = '';
  let deptBId = '';
  let openingAId = '';
  let openingBId = '';

  const USER_KEYS = ['owner', 'scopedAdmin', 'mgrZalo', 'mgrNoOptIn', 'member', 'viewer', 'otherOwner'] as const;
  type UserKey = (typeof USER_KEYS)[number];
  const users: Record<UserKey, string> = {
    owner: '',
    scopedAdmin: '',
    mgrZalo: '',
    mgrNoOptIn: '',
    member: '',
    viewer: '',
    otherOwner: '',
  };

  const vaultKey = parseVaultKey(randomBytes(32).toString('base64'));
  const vault = new CredentialVault([vaultKey]);
  const subjectVault = new SubjectVault(vault.deriveKeys(SUBJECT_WRAP_INFO));

  const asUser = (who: UserKey): UserActor => ({
    type: 'user',
    userId: users[who],
    aal: 'aal1',
    sessionId: randomUUID(),
  });
  const exec = <O = unknown>(
    who: UserKey,
    name: string,
    input: unknown = {},
    targetOrg = orgId,
    actor: UserActor = asUser(who),
  ) => runtime.execute<O>(name, input, { actor, orgId: targetOrg });
  const query = <O = unknown>(who: UserKey, name: string, input: unknown = {}, targetOrg = orgId) =>
    runtime.query<O>(name, input, { actor: asUser(who), orgId: targetOrg });

  const tgRequests: Array<{ url: string; body: string }> = [];
  const zaloRequests: Array<{ url: string; body: string }> = [];
  const slackRequests: Array<{ url: string; body: string }> = [];

  const mockTelegramFetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const body = String(init?.body ?? '');
    tgRequests.push({ url: input, body });
    if (input.endsWith('/getMe')) {
      return new Response(
        JSON.stringify({ ok: true, result: { id: 1, is_bot: true, username: 'ludy_hr22_bot' } }),
        { status: 200 },
      );
    }
    if (input.endsWith('/getChat')) {
      return new Response(
        JSON.stringify({ ok: true, result: { id: -1001234567890, type: 'supergroup', title: 'HR Recruiting' } }),
        { status: 200 },
      );
    }
    if (input.endsWith('/getChatMember')) {
      return new Response(
        JSON.stringify({
          ok: true,
          result: { status: 'administrator', can_post_messages: true, can_send_messages: true },
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 221 } }), { status: 200 });
  };

  const mockZaloFetch = async (input: string, init?: RequestInit): Promise<Response> => {
    zaloRequests.push({ url: input, body: String(init?.body ?? '') });
    return new Response(
      JSON.stringify({ error: 0, message: 'Success', data: { message_id: 'zalo-22-1' } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const mockSlackFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    slackRequests.push({ url, body: String(init?.body ?? '') });
    return new Response('ok', { status: 200 });
  };

  const apiDeps = (): HrChatDeps => ({
    runtime,
    broker: vault,
    publicUrl: 'https://app.ludy.test',
    fetch: mockTelegramFetch,
    saves: new HrChatSaveBudget(1000),
    tests: new HrChatTestBudget(1000),
  });

  const jobDeps = (): HrChatJobDeps => ({
    runtime: worker,
    broker: vault,
    publicUrl: 'https://app.ludy.test',
    telegramFetch: mockTelegramFetch,
    zaloFetch: mockZaloFetch,
    slackFetch: mockSlackFetch as typeof fetch,
  });

  async function linkManagerEmployee(userId: string, name: string, departmentId: string, leId: string) {
    const created = await exec<HrWritten>('owner', 'hr.payroll.employee.add', {
      legalEntityId: leId,
      departmentId,
      displayName: name,
      employment: {
        effectiveFrom: addCalendarDaysIso(vietnamToday(), -400)!,
        contractType: 'indefinite',
        region: 'I',
        baseWage: '22000000',
        payFunction: 'admin',
      },
    });
    await exec('owner', 'hr.payroll.employee.link_member', {
      employeeId: created.employeeId,
      userId,
    });
  }

  async function insertCandidateRow(args: {
    legalEntityId: string;
    openingId: string | null;
    displayName: string;
    email?: string;
    phone?: string;
    stage: 'applied' | 'screening' | 'interview' | 'offer' | 'hired' | 'rejected';
    interviewStartsAt?: Date | null;
    interviewEndsAt?: Date | null;
    notes?: string | null;
    expectedWage?: string | null;
    agreedWage?: string | null;
    erasedAt?: Date | null;
  }): Promise<string> {
    const res = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_hr.candidate (
        org_id, legal_entity_id, opening_id, display_name, email, phone, stage,
        source, matched_skills, expected_wage, agreed_wage, notes,
        interview_starts_at, interview_ends_at, erased_at, created_by
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'direct', '{}', $8, $9, $10, $11, $12, $13, $14)
      RETURNING id`,
      [
        orgId,
        args.legalEntityId,
        args.openingId,
        args.displayName,
        args.email ?? null,
        args.phone ?? null,
        args.stage,
        args.expectedWage ?? null,
        args.agreedWage ?? null,
        args.notes ?? null,
        args.interviewStartsAt ?? null,
        args.interviewEndsAt ?? null,
        args.erasedAt ?? null,
        users.owner,
      ],
    );
    return res.rows[0]!.id;
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(adminPool, appPool, workerPool);
    workerDb = createDb(workerPool);

    const defs = {
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    };
    runtime = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register(defs);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS, subjectVault }).register(defs);

    for (const key of USER_KEYS) {
      users[key] = await upsertIdentity(createDb(appPool), {
        issuer: 'hr22',
        subject: key,
        email: `${key}@hr22.test`,
        name: `User ${key}`,
      });
    }

    const createdOrg = await createOrg(runtime, asUser('owner'), 'Cong ty Stage 22');
    orgId = createdOrg.orgId;
    orgSlug = createdOrg.slug;

    const otherOrg = await createOrg(runtime, asUser('otherOwner'), 'Cong ty Khac 22');
    otherOrgId = otherOrg.orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'admin'), ($1, $4, 'admin'), ($1, $5, 'member'), ($1, $6, 'viewer')`,
      [orgId, users.scopedAdmin, users.mgrZalo, users.mgrNoOptIn, users.member, users.viewer],
    );

    const leRowA = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`,
      [orgId],
    );
    legalEntityId = leRowA.rows[0]!.id;

    const leRowB = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, is_default, created_by)
       VALUES ($1, 'Chi nhanh B', 'branch', false, $2) RETURNING id`,
      [orgId, users.owner],
    );
    legalEntityBId = leRowB.rows[0]!.id;

    await adminPool.query(
      `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
       VALUES
         ($1, $2, 'external_accountant', $3, $5),
         ($1, $4, 'external_accountant', $6, $5)`,
      [orgId, users.scopedAdmin, legalEntityId, users.mgrNoOptIn, users.owner, legalEntityBId],
    );

    const otherLe = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`,
      [otherOrgId],
    );
    otherEntityId = otherLe.rows[0]!.id;

    const dA = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_hr.department (org_id, legal_entity_id, name, manager_user_id)
       VALUES ($1, $2, 'Phong Ke toan', $3) RETURNING id`,
      [orgId, legalEntityId, users.mgrZalo],
    );
    deptAId = dA.rows[0]!.id;

    const dB = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_hr.department (org_id, legal_entity_id, name, manager_user_id)
       VALUES ($1, $2, 'Phong Van hanh', $3) RETURNING id`,
      [orgId, legalEntityBId, users.mgrNoOptIn],
    );
    deptBId = dB.rows[0]!.id;

    await linkManagerEmployee(users.mgrZalo, 'Tran Quan Ly Zalo', deptAId, legalEntityId);
    await linkManagerEmployee(users.mgrNoOptIn, 'Le Quan Ly Chua Link', deptBId, legalEntityBId);
    await linkManagerEmployee(users.member, 'Pham Nhan Vien Member', deptAId, legalEntityId);

    const opA = await exec<HrOpeningWritten>('owner', 'hr.recruiting.opening.add', {
      legalEntityId,
      departmentId: deptAId,
      title: 'Ke toan tong hop',
      departmentName: 'Phong Ke toan',
      contractType: 'fixed_term',
      region: 'I',
      payFunction: 'admin',
      budgetMinWage: '12000000',
      budgetMaxWage: '20000000',
      requiredSkills: ['MISA', 'Excel'],
    });
    openingAId = opA.openingId;

    const opB = await exec<HrOpeningWritten>('owner', 'hr.recruiting.opening.add', {
      legalEntityId: legalEntityBId,
      departmentId: deptBId,
      title: 'Quan ly cua hang',
      departmentName: 'Phong Van hanh',
      contractType: 'fixed_term',
      region: 'I',
      payFunction: 'sales',
      budgetMinWage: '8500000',
      budgetMaxWage: '15000000',
      requiredSkills: ['POS', 'Quan ly ca'],
    });
    openingBId = opB.openingId;
  }, 300_000);

  beforeEach(async () => {
    tgRequests.length = 0;
    zaloRequests.length = 0;
    slackRequests.length = 0;
    await adminPool.query('DELETE FROM ludy_hr.chat_delivery WHERE org_id = $1', [orgId]);
    await adminPool.query('DELETE FROM ludy_hr.member_chat_link WHERE org_id = $1', [orgId]);
    await adminPool.query('DELETE FROM ludy_hr.chat_channel WHERE org_id = $1', [orgId]);
    await adminPool.query('DELETE FROM ludy_hr.preboarding_invite WHERE org_id = $1', [orgId]);
    await adminPool.query('DELETE FROM ludy_hr.job_offer WHERE org_id = $1', [orgId]);
    await adminPool.query('DELETE FROM ludy_hr.interview_scorecard WHERE org_id = $1', [orgId]);
    await adminPool.query('DELETE FROM ludy_hr.candidate_stage_transition WHERE org_id = $1', [orgId]);
    await adminPool.query('DELETE FROM ludy_hr.candidate WHERE org_id = $1', [orgId]);
  });

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('serves all 6 VN SME JD templates with decimal wages and bilingual criteria', async () => {
    const res = await query<HrSmeJdTemplatesResult>('owner', 'hr.recruiting.jd_templates', {});
    expect(res.templates).toHaveLength(6);
    expect(res.templates.map((t) => t.roleKey)).toEqual([...HR_SME_JD_ROLE_KEYS]);
    for (const tpl of res.templates) {
      expect(tpl.vi.evaluationCriteria.length).toBeGreaterThanOrEqual(3);
      expect(tpl.vi.evaluationCriteria.length).toBeLessThanOrEqual(4);
      expect(tpl.en.evaluationCriteria.length).toBeGreaterThanOrEqual(3);
      expect(tpl.en.evaluationCriteria.length).toBeLessThanOrEqual(4);
      expect(tpl.suggestedMinWage).toMatch(/^\d+(\.\d{1,2})?$/);
      expect(tpl.suggestedMaxWage).toMatch(/^\d+(\.\d{1,2})?$/);
      expect(JSON.stringify(tpl)).not.toMatch(/[\u2013\u2014]/);
    }
  });

  it('evaluates interview_upcoming, scorecard_overdue, and offer_ready_to_hire milestones and excludes erased/hired/scored', async () => {
    const now = Date.now();
    const hour = 3_600_000;

    // 1. interview_upcoming: interview in +12h
    const candUpcoming = await insertCandidateRow({
      legalEntityId,
      openingId: openingAId,
      displayName: 'Nguyen Upcoming',
      stage: 'interview',
      interviewStartsAt: new Date(now + 12 * hour),
      interviewEndsAt: new Date(now + 13 * hour),
    });

    // 2. scorecard_overdue: interview 30h ago, 0 scorecards
    const candOverdue = await insertCandidateRow({
      legalEntityId,
      openingId: openingAId,
      displayName: 'Tran Scorecard Overdue',
      stage: 'interview',
      interviewStartsAt: new Date(now - 30 * hour),
      interviewEndsAt: new Date(now - 29 * hour),
    });

    // 3. Interview 30h ago WITH scorecard -> excluded!
    const candScored = await insertCandidateRow({
      legalEntityId,
      openingId: openingAId,
      displayName: 'Le Already Scored',
      stage: 'interview',
      interviewStartsAt: new Date(now - 30 * hour),
      interviewEndsAt: new Date(now - 29 * hour),
    });
    await exec('owner', 'hr.recruiting.scorecard.create', {
      candidateId: candScored,
      criteria: [
        { key: 'role_fit', label: 'Role fit', score: 4 },
        { key: 'technical', label: 'Technical', score: 4 },
        { key: 'teamwork', label: 'Teamwork', score: 5 },
      ],
      recommendation: 'yes',
    });

    // 4. Interview 5h ago (< 24h) -> not overdue yet, not upcoming -> excluded!
    await insertCandidateRow({
      legalEntityId,
      openingId: openingAId,
      displayName: 'Pham Recent Interview',
      stage: 'interview',
      interviewStartsAt: new Date(now - 5 * hour),
      interviewEndsAt: new Date(now - 4 * hour),
    });

    // 5. offer_ready_to_hire via accepted job_offer
    const candAcceptedOffer = await insertCandidateRow({
      legalEntityId,
      openingId: openingAId,
      displayName: 'Hoang Accepted Offer',
      stage: 'offer',
      expectedWage: '15000000',
      agreedWage: '16000000',
    });
    const createdOffer = await exec<HrJobOfferWritten>('owner', 'hr.recruiting.offer.create', {
      candidateId: candAcceptedOffer,
      jobTitle: 'Ke toan tong hop',
      contractType: 'fixed_term',
      offeredBaseWage: '16000000',
      startOn: addCalendarDaysIso(vietnamToday(), 7)!,
    });
    await exec('owner', 'hr.recruiting.offer.approve', { offerId: createdOffer.offerId });
    await exec('owner', 'hr.recruiting.offer.mark_status', {
      offerId: createdOffer.offerId,
      status: 'sent',
    });
    await exec('owner', 'hr.recruiting.offer.mark_status', {
      offerId: createdOffer.offerId,
      status: 'accepted',
    });

    // 6. offer_ready_to_hire via submitted preboarding_invite
    const candPreboarding = await insertCandidateRow({
      legalEntityId: legalEntityBId,
      openingId: openingBId,
      displayName: 'Vu Submitted Preboarding',
      stage: 'offer',
    });
    await adminPool.query(
      `INSERT INTO ludy_hr.preboarding_invite (
        org_id, legal_entity_id, candidate_id, token_hash, status, expires_at, submitted_at, created_by
      )
      VALUES ($1, $2, $3, $4, 'submitted', NOW() + interval '7 days', NOW() - interval '2 hours', $5)`,
      [orgId, legalEntityBId, candPreboarding, 'a'.repeat(64), users.owner],
    );

    // 7. Erased candidate with upcoming interview -> excluded!
    await insertCandidateRow({
      legalEntityId,
      openingId: openingAId,
      displayName: 'Da Xoa PDPL',
      stage: 'interview',
      interviewStartsAt: new Date(now + 8 * hour),
      interviewEndsAt: new Date(now + 9 * hour),
      erasedAt: new Date(),
    });

    const queue = await query<HrRecruitingFollowUpQueueView>('owner', 'hr.recruiting.follow_up_queue', {
      horizonDays: 3,
    });
    expect(queue.totalPending).toBe(4);
    expect(queue.scorecardOverdueCount).toBe(1);
    expect(queue.offerReadyToHireCount).toBe(2);
    expect(queue.interviewUpcomingCount).toBe(1);
    expect(queue.items.map((i) => i.candidateId)).toEqual([
      candOverdue,
      candPreboarding,
      candAcceptedOffer,
      candUpcoming,
    ]);
    expect(queue.items[0]!.milestone).toBe('scorecard_overdue');
    expect(queue.items[1]!.milestone).toBe('offer_ready_to_hire');
    expect(queue.items[1]!.hasSubmittedPreboarding).toBe(true);
    expect(queue.items[2]!.milestone).toBe('offer_ready_to_hire');
    expect(queue.items[2]!.hasAcceptedOffer).toBe(true);
    expect(queue.items[3]!.milestone).toBe('interview_upcoming');

    // Milestone filter preserves summary counts while filtering items
    const onlyUpcoming = await query<HrRecruitingFollowUpQueueView>('owner', 'hr.recruiting.follow_up_queue', {
      milestone: 'interview_upcoming',
      horizonDays: 3,
    });
    expect(onlyUpcoming.totalPending).toBe(4);
    expect(onlyUpcoming.items.map((i) => i.candidateId)).toEqual([candUpcoming]);

    // Adding a scorecard clears candOverdue from scorecard_overdue
    await exec('owner', 'hr.recruiting.scorecard.create', {
      candidateId: candOverdue,
      criteria: [
        { key: 'role_fit', label: 'Role fit', score: 5 },
        { key: 'technical', label: 'Technical', score: 4 },
        { key: 'teamwork', label: 'Teamwork', score: 4 },
      ],
      recommendation: 'strong_yes',
    });
    const afterScorecard = await query<HrRecruitingFollowUpQueueView>('owner', 'hr.recruiting.follow_up_queue', {
      horizonDays: 3,
    });
    expect(afterScorecard.scorecardOverdueCount).toBe(0);
    expect(afterScorecard.items.map((i) => i.candidateId)).not.toContain(candOverdue);
  });

  it('dispatches PDPL zero-PII reminders to Zalo OA / Slack / Telegram, deduplicates idempotently, and delivers via worker sweep', async () => {
    const now = Date.now();
    const hour = 3_600_000;
    const today = vietnamToday();

    const candZalo = await insertCandidateRow({
      legalEntityId,
      openingId: openingAId,
      displayName: 'Nguyen Salary 25000000 Ref 000123456789',
      email: 'secret.candidate@example.com',
      phone: '0000000678',
      notes: 'Secret CV interview notes 25000000 VND',
      agreedWage: '25000000',
      stage: 'interview',
      interviewStartsAt: new Date(now - 36 * hour),
      interviewEndsAt: new Date(now - 35 * hour),
    });

    const candFallback = await insertCandidateRow({
      legalEntityId: legalEntityBId,
      openingId: openingBId,
      displayName: 'Tran Fallback 19999999',
      email: 'fallback.secret@example.com',
      phone: '0000000321',
      stage: 'interview',
      interviewStartsAt: new Date(now + 10 * hour),
      interviewEndsAt: new Date(now + 11 * hour),
    });

    const zaloCh = await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug, actor: asUser('owner'), role: 'owner' },
      { kind: 'zalo_oa', label: 'HR Zalo OA', oaAccessToken: ZALO_OA_TOKEN },
    );
    await exec<HrSelfChatLinkState>('mgrZalo', 'hr.self.chat_link.save', {
      channelId: zaloCh.id,
      externalChatId: ZALO_USER_ID,
      consentAccepted: true,
    });

    const queueBefore = await query<HrRecruitingFollowUpQueueView>('owner', 'hr.recruiting.follow_up_queue', {});
    expect(queueBefore.adminChannelReady).toBe(false);
    expect(queueBefore.items.find((i) => i.candidateId === candZalo)?.hasManagerChatOptIn).toBe(true);
    expect(queueBefore.items.find((i) => i.candidateId === candFallback)?.hasManagerChatOptIn).toBe(false);

    // Dry run queues nothing
    const dryRes = await exec<HrRecruitingRemindersResult>('owner', 'hr.recruiting.reminders.send', {
      dryRun: true,
    });
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.candidatesCount).toBe(2);
    expect(dryRes.queuedCount).toBe(0);
    expect(dryRes.skippedNoChannelCount).toBe(1);

    // Live send: candZalo -> Zalo OA manager; candFallback -> skippedNoChannel
    const firstSend = await exec<HrRecruitingRemindersResult>('owner', 'hr.recruiting.reminders.send', {});
    expect(firstSend.queuedCount).toBe(1);
    expect(firstSend.deduplicatedCount).toBe(0);
    expect(firstSend.skippedNoChannelCount).toBe(1);

    // Add org Slack fallback: dryRun reports existing candZalo as deduplicated without queuing, then live send queues candFallback
    await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug, actor: asUser('owner'), role: 'owner' },
      { kind: 'slack', label: 'HR Slack', webhookUrl: SLACK_URL },
    );
    const dryAfterFirst = await exec<HrRecruitingRemindersResult>('owner', 'hr.recruiting.reminders.send', {
      dryRun: true,
    });
    expect(dryAfterFirst.queuedCount).toBe(0);
    expect(dryAfterFirst.deduplicatedCount).toBe(1);
    expect(dryAfterFirst.skippedNoChannelCount).toBe(0);
    expect(dryAfterFirst.items.find((i) => i.candidateId === candZalo)?.deduplicated).toBe(true);
    expect(dryAfterFirst.items.find((i) => i.candidateId === candFallback)?.deduplicated).toBe(false);

    const secondSend = await exec<HrRecruitingRemindersResult>('owner', 'hr.recruiting.reminders.send', {});
    expect(secondSend.queuedCount).toBe(1);
    expect(secondSend.deduplicatedCount).toBe(1);
    expect(secondSend.skippedNoChannelCount).toBe(0);

    // Third send deduplicates both
    const thirdSend = await exec<HrRecruitingRemindersResult>('owner', 'hr.recruiting.reminders.send', {});
    expect(thirdSend.queuedCount).toBe(0);
    expect(thirdSend.deduplicatedCount).toBe(2);

    // Verify DB rows: strict HR_CHAT_SUMMARY_META_KEYS, zero PII, exact dedupe_key & deep_link_path
    const deliveries = await adminPool.query<{
      recipient_user_id: string | null;
      kind: string;
      dedupe_key: string;
      deep_link_path: string;
      summary_meta: Record<string, unknown>;
    }>(
      `SELECT recipient_user_id, kind, dedupe_key, deep_link_path, summary_meta
       FROM ludy_hr.chat_delivery
       WHERE org_id = $1 AND kind = 'recruiting_follow_up_reminder'
       ORDER BY created_at ASC`,
      [orgId],
    );
    expect(deliveries.rows).toHaveLength(2);

    const allowedKeys = new Set<string>(HR_CHAT_SUMMARY_META_KEYS);
    for (const row of deliveries.rows) {
      expect(Object.keys(row.summary_meta).every((k) => allowedKeys.has(k))).toBe(true);
      const rawJson = JSON.stringify(row.summary_meta);
      expect(rawJson).not.toContain('Nguyen Salary');
      expect(rawJson).not.toContain('25000000');
      expect(rawJson).not.toContain('000123456789');
      expect(rawJson).not.toContain('secret.candidate@example.com');
      expect(rawJson).not.toContain('0000000678');
      expect(rawJson).not.toContain('Secret CV');
      expect(rawJson).not.toContain('Tran Fallback');
      expect(rawJson).not.toContain('19999999');
    }

    const zaloDelivery = deliveries.rows.find((d) => d.recipient_user_id === users.mgrZalo)!;
    expect(zaloDelivery.dedupe_key).toBe(`rec_rem:${candZalo}:scorecard_overdue:${today}`);
    expect(zaloDelivery.deep_link_path).toBe(`/${orgSlug}/hr/recruiting?candidateId=${candZalo}`);

    const slackDelivery = deliveries.rows.find((d) => d.recipient_user_id === null)!;
    expect(slackDelivery.dedupe_key).toBe(`rec_rem:${candFallback}:interview_upcoming:${today}`);
    expect(slackDelivery.deep_link_path).toBe(`/${orgSlug}/hr/recruiting?candidateId=${candFallback}`);

    // Audit event must contain zero candidate PII
    const auditRes = await adminPool.query<{ detail: unknown }>(
      `SELECT detail FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command = 'hr.recruiting.reminders.send'
       ORDER BY occurred_at DESC LIMIT 1`,
      [orgId],
    );
    const auditJson = JSON.stringify(auditRes.rows[0]?.detail ?? {});
    expect(auditJson).not.toContain('Nguyen Salary');
    expect(auditJson).not.toContain('000123456789');
    expect(auditJson).not.toContain('25000000');

    // Worker sweep delivers both Zalo OA and Slack link-only messages
    const swept = await runHrChatSweep({ ...jobDeps(), workerDb });
    expect(swept.sent).toBe(2);
    expect(zaloRequests).toHaveLength(1);
    expect(slackRequests).toHaveLength(1);
    expect(zaloRequests[0]!.body).toContain(candZalo);
    expect(zaloRequests[0]!.body).not.toContain('25000000');
    expect(slackRequests[0]!.body).toContain(candFallback);
    expect(slackRequests[0]!.body).not.toContain('19999999');

    // Verify Telegram opt-in manager delivery too
    const tgCh = await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug, actor: asUser('owner'), role: 'owner' },
      { kind: 'telegram', label: 'HR Telegram', botToken: TG_TOKEN, chatId: '-1001234567890' },
    );
    await exec<HrSelfChatLinkState>('mgrNoOptIn', 'hr.self.chat_link.save', {
      channelId: tgCh.id,
      externalChatId: '555666777',
      consentAccepted: true,
    });
    const candTgReady = await insertCandidateRow({
      legalEntityId: legalEntityBId,
      openingId: openingBId,
      displayName: 'Pham Telegram Offer',
      stage: 'offer',
    });
    await adminPool.query(
      `INSERT INTO ludy_hr.preboarding_invite (
        org_id, legal_entity_id, candidate_id, token_hash, status, expires_at, submitted_at, created_by
      )
      VALUES ($1, $2, $3, $4, 'submitted', NOW() + interval '7 days', NOW() - interval '1 hour', $5)`,
      [orgId, legalEntityBId, candTgReady, 'b'.repeat(64), users.owner],
    );
    const tgSend = await exec<HrRecruitingRemindersResult>('owner', 'hr.recruiting.reminders.send', {
      candidateIds: [candTgReady],
    });
    expect(tgSend.queuedCount).toBe(1);
    tgRequests.length = 0;
    const tgSwept = await runHrChatSweep({ ...jobDeps(), workerDb });
    expect(tgSwept.sent).toBe(1);
    const tgSent = tgRequests.filter((r) => r.url.endsWith('/sendMessage'));
    expect(tgSent).toHaveLength(1);
    expect(tgSent[0]!.body).toContain(candTgReady);
    expect(tgSent[0]!.body).toContain('555666777');
    expect(tgSent[0]!.body).not.toContain('Pham Telegram Offer');
  });

  it('enforces cross-tenant 404, legal-entity scope 403/filtering, and blocks member/viewer with 403', async () => {
    const now = Date.now();
    const hour = 3_600_000;
    const candA = await insertCandidateRow({
      legalEntityId,
      openingId: openingAId,
      displayName: 'Ung vien LE A',
      stage: 'interview',
      interviewStartsAt: new Date(now + 6 * hour),
      interviewEndsAt: new Date(now + 7 * hour),
    });
    await insertCandidateRow({
      legalEntityId: legalEntityBId,
      openingId: openingBId,
      displayName: 'Ung vien LE B',
      stage: 'interview',
      interviewStartsAt: new Date(now + 6 * hour),
      interviewEndsAt: new Date(now + 7 * hour),
    });

    await expect(query('member', 'hr.recruiting.jd_templates', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(query('viewer', 'hr.recruiting.jd_templates', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(query('member', 'hr.recruiting.follow_up_queue', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(query('viewer', 'hr.recruiting.follow_up_queue', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(exec('member', 'hr.recruiting.reminders.send', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(exec('viewer', 'hr.recruiting.reminders.send', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(
      query('owner', 'hr.recruiting.follow_up_queue', { legalEntityId: otherEntityId }),
    ).rejects.toMatchObject({ code: 'HR_LEGAL_ENTITY_NOT_FOUND', status: 404 });
    await expect(
      exec('owner', 'hr.recruiting.reminders.send', { legalEntityId: otherEntityId }),
    ).rejects.toMatchObject({ code: 'HR_LEGAL_ENTITY_NOT_FOUND', status: 404 });

    const followUpQueueDef = hrQueries.find((q) => q.name === 'hr.recruiting.follow_up_queue')!;
    const remindersSendDef = hrCommands.find((c) => c.name === 'hr.recruiting.reminders.send')!;
    const adminDb = createDb(adminPool);
    const makeQueryCtx = (trx: QueryContext['trx']): QueryContext => ({
      trx,
      orgId,
      actor: asUser('scopedAdmin'),
      role: 'admin',
      query: async () => ({ status: 'not_installed' as const, module: 'hr' }),
      reviserOf: () => null,
      agent: null,
      memberVy: null,
      installed: () => true,
      command: () => null,
      open: async () => ({ erased: true as const }),
      openMany: async () => [],
    });
    const makeCommandCtx = (trx: CommandContext['trx']): CommandContext => ({
      ...makeQueryCtx(trx),
      commandId: randomUUID(),
      proposalId: null,
      now: new Date(),
      build: 'test',
      emit: async () => randomUUID(),
      activity: async () => undefined,
      audit: () => undefined,
      permissionEntity: () => undefined,
      seal: async (_ref, _place, value) => value,
      resealSubject: async (_from, _to, items) => items.map((i) => i.sealed),
      subjectHash: async () => '0'.repeat(64),
      keyedHash: () => '0'.repeat(64),
      keyedHashKeyId: () => 'test-key',
      run: async <O>() => undefined as O,
      tryRun: async <O>() => ({ status: 'ok' as const, value: undefined as O }),
      numbering: {
        allocate: async () => {
          throw new Error('unexpected allocate');
        },
        void: async () => {
          throw new Error('unexpected void');
        },
      },
    });

    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1,
        'org', ${orgId}::uuid,
        'actor', 'user',
        'user', ${users.scopedAdmin}::uuid,
        'role', 'admin',
        'le_scope', jsonb_build_array(${legalEntityId}::text),
        'flags', '[]'::jsonb
      ))`.execute(trx);
      await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);

      const scopedQueue = (await followUpQueueDef.handler(
        makeQueryCtx(trx),
        {},
      )) as HrRecruitingFollowUpQueueView;
      expect(scopedQueue.items.map((i) => i.candidateId)).toEqual([candA]);
      await expect(
        followUpQueueDef.handler(makeQueryCtx(trx), { legalEntityId: legalEntityBId }),
      ).rejects.toMatchObject({ code: 'HR_LEGAL_ENTITY_NOT_FOUND', status: 404 });
    });

    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1,
        'org', ${orgId}::uuid,
        'actor', 'user',
        'user', ${users.scopedAdmin}::uuid,
        'role', 'admin',
        'le_scope', jsonb_build_array(${legalEntityId}::text),
        'flags', '[]'::jsonb
      ))`.execute(trx);

      await expect(
        followUpQueueDef.handler(makeQueryCtx(trx), { legalEntityId: legalEntityBId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        remindersSendDef.handler(makeCommandCtx(trx), { legalEntityId: legalEntityBId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    });
  });

  it('blocks cross-entity personal manager channel routing and falls back to admin channel for plain-member managers', async () => {
    const now = Date.now();
    const hour = 3_600_000;
    const today = vietnamToday();

    const zaloCh = await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug, actor: asUser('owner'), role: 'owner' },
      { kind: 'zalo_oa', label: 'Cross-LE Zalo OA', oaAccessToken: ZALO_OA_TOKEN },
    );

    // mgrNoOptIn is an admin scoped strictly to Entity B via role_assignment (no access to Entity A).
    await exec<HrSelfChatLinkState>('mgrNoOptIn', 'hr.self.chat_link.save', {
      channelId: zaloCh.id,
      externalChatId: ZALO_USER_ID,
      consentAccepted: true,
    });
    // users.member is a plain 'member' in Entity A with a linked Zalo OA channel, who cannot open hr.recruiting.candidate.get.
    await exec<HrSelfChatLinkState>('member', 'hr.self.chat_link.save', {
      channelId: zaloCh.id,
      externalChatId: `${ZALO_USER_ID}1`,
      consentAccepted: true,
    });

    const crossDeptRes = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_hr.department (org_id, legal_entity_id, name, manager_user_id)
       VALUES ($1, $2, 'Phong Cheo LE 22', $3) RETURNING id`,
      [orgId, legalEntityId, users.mgrNoOptIn],
    );
    const crossDeptId = crossDeptRes.rows[0]!.id;
    const crossOpening = await exec<HrOpeningWritten>('owner', 'hr.recruiting.opening.add', {
      legalEntityId,
      departmentId: crossDeptId,
      title: 'Vi tri Cheo LE',
      contractType: 'fixed_term',
      region: 'I',
      payFunction: 'admin',
      requiredSkills: ['Excel'],
    });
    const candInEntityA = await insertCandidateRow({
      legalEntityId,
      openingId: crossOpening.openingId,
      displayName: 'Ung vien Entity A',
      stage: 'interview',
      interviewStartsAt: new Date(now - 30 * hour),
      interviewEndsAt: new Date(now - 29 * hour),
    });

    const memberDeptRes = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_hr.department (org_id, legal_entity_id, name, manager_user_id)
       VALUES ($1, $2, 'Phong Member LE A', $3) RETURNING id`,
      [orgId, legalEntityId, users.member],
    );
    const memberDeptId = memberDeptRes.rows[0]!.id;
    const memberOpening = await exec<HrOpeningWritten>('owner', 'hr.recruiting.opening.add', {
      legalEntityId,
      departmentId: memberDeptId,
      title: 'Vi tri Member Manager',
      contractType: 'fixed_term',
      region: 'I',
      payFunction: 'admin',
      requiredSkills: ['Excel'],
    });
    const candMemberMgr = await insertCandidateRow({
      legalEntityId,
      openingId: memberOpening.openingId,
      displayName: 'Ung vien Member Dept',
      stage: 'interview',
      interviewStartsAt: new Date(now - 30 * hour),
      interviewEndsAt: new Date(now - 29 * hour),
    });

    try {
      const queue = await query<HrRecruitingFollowUpQueueView>('owner', 'hr.recruiting.follow_up_queue', {
        legalEntityId,
      });
      const entry = queue.items.find((i) => i.candidateId === candInEntityA)!;
      expect(entry.managerUserId).toBe(users.mgrNoOptIn);
      expect(entry.hasManagerChatOptIn).toBe(false);

      const memberEntry = queue.items.find((i) => i.candidateId === candMemberMgr)!;
      expect(memberEntry.managerUserId).toBe(users.member);
      expect(memberEntry.hasManagerChatOptIn).toBe(false);

      const blockedSend = await exec<HrRecruitingRemindersResult>('owner', 'hr.recruiting.reminders.send', {
        candidateIds: [candInEntityA, candMemberMgr],
      });
      expect(blockedSend.queuedCount).toBe(0);
      expect(blockedSend.skippedNoChannelCount).toBe(2);

      await saveHrChatChannel(
        apiDeps(),
        { orgId, orgSlug, actor: asUser('owner'), role: 'owner' },
        { kind: 'slack', label: 'HR Slack Fallback', webhookUrl: SLACK_URL },
      );
      const fallbackSend = await exec<HrRecruitingRemindersResult>('owner', 'hr.recruiting.reminders.send', {
        candidateIds: [candInEntityA, candMemberMgr],
      });
      expect(fallbackSend.queuedCount).toBe(2);

      const deliveries = await adminPool.query<{ dedupe_key: string; recipient_user_id: string | null }>(
        `SELECT dedupe_key, recipient_user_id FROM ludy_hr.chat_delivery
         WHERE org_id = $1 AND dedupe_key = ANY($2)
         ORDER BY dedupe_key ASC`,
        [
          orgId,
          [
            `rec_rem:${candInEntityA}:scorecard_overdue:${today}`,
            `rec_rem:${candMemberMgr}:scorecard_overdue:${today}`,
          ],
        ],
      );
      expect(deliveries.rows).toHaveLength(2);
      expect(deliveries.rows.every((r) => r.recipient_user_id === null)).toBe(true);
    } finally {
      await adminPool.query(`DELETE FROM ludy_hr.candidate WHERE org_id = $1 AND id = ANY($2)`, [
        orgId,
        [candInEntityA, candMemberMgr],
      ]);
      await adminPool.query(`DELETE FROM ludy_hr.job_opening WHERE org_id = $1 AND id = ANY($2)`, [
        orgId,
        [crossOpening.openingId, memberOpening.openingId],
      ]);
      await adminPool.query(`DELETE FROM ludy_hr.department WHERE org_id = $1 AND id = ANY($2)`, [
        orgId,
        [crossDeptId, memberDeptId],
      ]);
    }
  });

  it('advances past already-queued same-day items when eligible backlog exceeds 100 candidates', async () => {
    const now = Date.now();
    const hour = 3_600_000;
    await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug, actor: asUser('owner'), role: 'owner' },
      { kind: 'slack', label: 'HR Slack Backlog', webhookUrl: SLACK_URL },
    );

    await adminPool.query(
      `INSERT INTO ludy_hr.candidate (
         org_id, legal_entity_id, opening_id, display_name, stage,
         source, matched_skills, interview_starts_at, interview_ends_at, created_by
       )
       SELECT
         $1, $2, $3,
         'Backlog Ung Vien ' || pg_catalog.lpad(gs::text, 3, '0'),
         'interview', 'direct', '{}',
         $4::timestamptz, $5::timestamptz, $6
       FROM pg_catalog.generate_series(1, 102) AS gs`,
      [orgId, legalEntityId, openingAId, new Date(now + 8 * hour), new Date(now + 9 * hour), users.owner],
    );

    const queue = await query<HrRecruitingFollowUpQueueView>('owner', 'hr.recruiting.follow_up_queue', {});
    expect(queue.totalPending).toBe(102);
    expect(queue.items).toHaveLength(100);

    const firstBatch = await exec<HrRecruitingRemindersResult>('owner', 'hr.recruiting.reminders.send', {});
    expect(firstBatch.candidatesCount).toBe(102);
    expect(firstBatch.queuedCount).toBe(100);
    expect(firstBatch.deduplicatedCount).toBe(0);
    expect(firstBatch.skippedNoChannelCount).toBe(0);
    expect(firstBatch.items).toHaveLength(102);

    const secondBatch = await exec<HrRecruitingRemindersResult>('owner', 'hr.recruiting.reminders.send', {});
    expect(secondBatch.candidatesCount).toBe(102);
    expect(secondBatch.queuedCount).toBe(2);
    expect(secondBatch.deduplicatedCount).toBe(100);
    expect(secondBatch.skippedNoChannelCount).toBe(0);

    const thirdBatch = await exec<HrRecruitingRemindersResult>('owner', 'hr.recruiting.reminders.send', {});
    expect(thirdBatch.candidatesCount).toBe(102);
    expect(thirdBatch.queuedCount).toBe(0);
    expect(thirdBatch.deduplicatedCount).toBe(102);

    const delivered = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM ludy_hr.chat_delivery WHERE org_id = $1 AND kind = 'recruiting_follow_up_reminder'`,
      [orgId],
    );
    expect(Number(delivered.rows[0]!.cnt)).toBe(102);
  });
});
