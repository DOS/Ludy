// SPDX-License-Identifier: AGPL-3.0-only
// Stage 9D (#6012 S9-4):
// 1) 1-time time-limited candidate interview slot picker (`ludy_hr.interview_booking_link`, SHA-256 token_hash only,
//    atomic single-use consumption under FOR UPDATE + advisory lock, role-only calendar title with zero candidate PII,
//    zero CAPTCHA, query-token refusal, HR app/entitlement gate, and PDPL erasure cancellation).
// 2) Deterministic returning-applicant detection across active `erased_at IS NULL` pool scoped to `(org_id, legal_entity_id)`,
//    strictly ignoring erased records (`erased_at IS NOT NULL`) and other legal entities / orgs.
// 3) Pseudonymized `hr.recruiting_brief` delta summary (`C1`) with AI off & AI on (`autoRejected: false`).
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrCandidateEraseResult,
  HrCandidateInterviewScheduled,
  HrCandidateReturningHistory,
  HrCandidateView,
  HrCandidateWritten,
  HrInterviewBookingLinkCancelled,
  HrInterviewBookingLinkCreated,
  HrInterviewBookingLinkItem,
  HrOpeningWritten,
  HrPublicInterviewBookingConfirmed,
  HrPublicInterviewBookingView,
  HrRecruitingBriefResult,
  HrScorecardWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  DomainError,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import type { AuthUser } from '../src/auth.ts';
import { ConcurrencyLimiter } from '../src/concurrency.ts';
import { loadConfig } from '../src/config.ts';
import type { ConversationReader } from '../src/conversations-ai.ts';
import { createHttpApp } from '../src/http.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const NOOP_STORE: BlobStore = {
  put: async () => 'gen-0',
  get: async () => new Uint8Array(),
  delete: async () => {},
};

function futureSlot(daysAhead: number, startHourUtc: number, durationMin = 45) {
  const base = new Date(Date.now() + daysAhead * 86_400_000);
  base.setUTCHours(startHourUtc, 0, 0, 0);
  const startIso = base.toISOString();
  const endIso = new Date(base.getTime() + durationMin * 60_000).toISOString();
  return { startIso, endIso };
}

suite('HR Stage 9D 1-time interview slot picker & PDPL returning applicant (#6012)', () => {
  const dbName = `ludy_test_hr9d_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const person = (roleName: 'owner' | 'admin' | 'member' | 'viewer', displayName: string) =>
      upsertIdentity(createDb(pool), {
        issuer: 'hr9d',
        subject: `${roleName}-${tag}`,
        email: `${roleName}-${tag}@hr.test`,
        name: displayName,
      });
    const owner = await person('owner', 'Tran Chu Doanh Nghiep');
    const admin = await person('admin', 'Le Quan Tri HR');
    const member = await person('member', 'Pham Nhan Vien');
    const viewer = await person('viewer', 'Hoang Xem');
    const { orgId, slug } = await createOrg(rt, asUser(owner), `Cong ty Stage9D ${tag}`);
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
        [orgId, admin, member, viewer],
      ),
    );
    const exec = <O>(userId: string, name: string, input: unknown = {}, actor: UserActor = asUser(userId)) =>
      rt.execute<O>(name, input, { actor, orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });
    return { orgId, slug, owner, admin, member, viewer, exec, query };
  }

  function makeHttp(
    o: Awaited<ReturnType<typeof setupOrg>>,
    opts?: {
      entitled?: boolean;
      conversationReader?: ConversationReader;
    },
  ) {
    const nowS = Math.floor(Date.now() / 1000);
    const users = new Map<string, AuthUser>(
      [o.owner, o.admin, o.member, o.viewer].map((id) => [
        id,
        { userId: id, email: '', name: null, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: nowS },
      ]),
    );
    const app = createHttpApp({
      exports: new ConcurrencyLimiter({ total: 2, perKey: 2 }),
      config: loadConfig({
        DATABASE_URL: appUrl,
        AUTH_JWT_SECRET: 'test-only-jwt-secret-for-hr-stage9d-6012',
        AUTH_ISSUER: 'test-auth',
        WEB_DIST: '/nonexistent',
        EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      }),
      runtime: rt,
      store: NOOP_STORE,
      billing: {
        entitlements: async () => (opts?.entitled === false ? [] : ['full']),
      },
      authenticate: async (header) => {
        const token = String(header ?? '').replace('Bearer ', '');
        const user = users.get(token);
        if (!user) throw new DomainError('UNAUTHENTICATED', 401, 'unauthenticated');
        return user;
      },
      pool,
      aiEnabled: opts?.conversationReader !== undefined,
      ...(opts?.conversationReader ? { conversationReader: opts.conversationReader } : {}),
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

    const postPublicView = (body: unknown, query = '') =>
      app.request(`/api/hr/interview-booking/view${query}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    const postPublicBook = (body: unknown, query = '') =>
      app.request(`/api/hr/interview-booking/book${query}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    return { app, rpc, postPublicView, postPublicBook };
  }

  beforeAll(async () => {
    const rootDb = new pg.Client({ connectionString: ADMIN });
    await rootDb.connect();
    await rootDb.query(`CREATE DATABASE ${dbName}`);
    await rootDb.end();
    const url = new URL(ADMIN as string);
    url.pathname = `/${dbName}`;
    adminUrl = url.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const appConn = new URL(adminUrl);
    appConn.username = 'ludy_app';
    appConn.password = 'test-app-pw';
    appUrl = appConn.toString();
    const workerConn = new URL(adminUrl);
    workerConn.username = 'ludy_worker';
    workerConn.password = 'test-worker-pw';
    pool = createPool({ connectionString: appUrl, max: 6 });
    workerPool = createPool({ connectionString: workerConn.toString(), max: 4 });
    const allCommands = [...kernelCommands, ...crmCommands, ...hrCommands];
    const allQueries = [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...hrQueries];
    rt = new Runtime(createDb(pool), {
      manifests: TEST_MANIFESTS,
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register({
      commands: allCommands,
      queries: allQueries,
    });
    workerRt = new Runtime(createDb(workerPool), {
      manifests: TEST_MANIFESTS,
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register({
      commands: allCommands,
      queries: allQueries,
    });
  });

  afterAll(async () => {
    await workerPool?.end();
    await pool?.end();
    if (ADMIN) {
      const rootDb = new pg.Client({ connectionString: ADMIN });
      await rootDb.connect();
      await rootDb.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootDb.end();
    }
  });

  it('pins least-privilege EXECUTE grants on public_interview_booking_* RPCs to ludy_app only', async () => {
    const { rows } = await withAdmin((c) =>
      c.query<{ fn: string; app: boolean; tenant: boolean; worker: boolean; pub: boolean }>(
        `SELECT f AS fn,
                pg_catalog.has_function_privilege('ludy_app', f, 'EXECUTE') AS app,
                pg_catalog.has_function_privilege('ludy_tenant', f, 'EXECUTE') AS tenant,
                pg_catalog.has_function_privilege('ludy_worker', f, 'EXECUTE') AS worker,
                pg_catalog.has_function_privilege('public', f, 'EXECUTE') AS pub
           FROM pg_catalog.unnest(ARRAY[
             'ludy_hr.public_interview_booking_resolve(text)',
             'ludy_hr.public_interview_booking_view(text)',
             'ludy_hr.public_interview_booking_consume(text, timestamptz, timestamptz)'
           ]) AS f`,
      ),
    );
    expect(rows).toEqual([
      { fn: 'ludy_hr.public_interview_booking_resolve(text)', app: true, tenant: false, worker: false, pub: false },
      { fn: 'ludy_hr.public_interview_booking_view(text)', app: true, tenant: false, worker: false, pub: false },
      { fn: 'ludy_hr.public_interview_booking_consume(text, timestamptz, timestamptz)', app: true, tenant: false, worker: false, pub: false },
    ]);
  });

  it('supports 1-time expiring slot-picker links, atomic anti-double-booking, role-only calendar titles, and PDPL erasure cancellation', async () => {
    const o = await setupOrg();
    const { postPublicView, postPublicBook } = makeHttp(o);

    const opening = await o.exec<HrOpeningWritten>(o.owner, 'hr.recruiting.opening.add', {
      title: 'Ky su Phan mem Backend',
      requiredSkills: ['TypeScript', 'PostgreSQL'],
    });
    const cand = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: opening.openingId,
      displayName: 'Nguyen Van Secret Candidate',
      email: 'secret.cand@hr.test',
      phone: '0900000001',
    });

    const slots = [futureSlot(3, 2), futureSlot(3, 7), futureSlot(4, 2)];

    // Members and viewers are refused by RBAC.
    await expect(
      o.exec(o.member, 'hr.recruiting.interview_booking.create', {
        candidateId: cand.candidateId,
        interviewerUserId: o.owner,
        slots,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Create 1-time link.
    const created = await o.exec<HrInterviewBookingLinkCreated>(o.admin, 'hr.recruiting.interview_booking.create', {
      candidateId: cand.candidateId,
      interviewerUserId: o.owner,
      slots,
      expiresInHours: 48,
    });
    expect(created.path).toBe(`/-/interview#${created.token}`);
    expect(created.slots).toHaveLength(3);

    // Only SHA-256 token_hash is stored in DB; zero raw token in DB or audit_event.
    const dbCheck = await withAdmin(async (c) => {
      const linkRow = (
        await c.query<{ token_hash: string; status: string }>(
          `SELECT token_hash, status FROM ludy_hr.interview_booking_link WHERE org_id = $1 AND id = $2`,
          [o.orgId, created.linkId],
        )
      ).rows[0];
      const auditText = (
        await c.query<{ text: string }>(
          `SELECT audit_event::text AS text FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'hr.recruiting.interview_booking.create'`,
          [o.orgId],
        )
      ).rows[0]?.text;
      return { linkRow, auditText };
    });
    expect(dbCheck.linkRow?.token_hash).toBe(sha256Hex(created.token));
    expect(dbCheck.linkRow?.status).toBe('active');
    expect(dbCheck.auditText).not.toContain(created.token);
    expect(dbCheck.auditText).not.toContain(sha256Hex(created.token));

    // Query-param tokens are refused at the edge.
    const queryRefused = await postPublicView({ token: created.token }, `?token=${created.token}`);
    expect(queryRefused.status).toBe(400);

    // Unknown token returns opaque 404.
    const badView = await postPublicView({ token: 'A'.repeat(43) });
    expect(badView.status).toBe(404);

    // Valid token returns orgName, openingTitle, slots, and ZERO candidate or interviewer PII.
    const viewRes = await postPublicView({ token: created.token });
    expect(viewRes.status).toBe(200);
    expect(viewRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(viewRes.headers.get('cache-control')).toBe('no-store');
    const viewJson = (await viewRes.json()) as HrPublicInterviewBookingView;
    const viewRaw = JSON.stringify(viewJson);
    expect(viewJson.openingTitle).toBe('Ky su Phan mem Backend');
    expect(viewJson.slots).toHaveLength(3);
    expect(viewRaw).not.toContain('Nguyen Van Secret Candidate');
    expect(viewRaw).not.toContain('secret.cand@hr.test');
    expect(viewRaw).not.toContain('0900000001');
    expect(viewRaw).not.toContain('Tran Chu Doanh Nghiep');
    expect(viewRaw).not.toContain(o.orgId);

    // Concurrent race: 2 parallel POST /book requests for the same 1-time token -> exactly 1 succeeds, 1 fails!
    const chosen = slots[1]!;
    const [r1, r2] = await Promise.all([
      postPublicBook({ token: created.token, startsAt: chosen.startIso, endsAt: chosen.endIso }),
      postPublicBook({ token: created.token, startsAt: slots[2]!.startIso, endsAt: slots[2]!.endIso }),
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);
    const okRes = r1.status === 200 ? r1 : r2;
    const bookedBody = (await okRes.json()) as HrPublicInterviewBookingConfirmed;
    expect(bookedBody.openingTitle).toBe('Ky su Phan mem Backend');

    // Subsequent view returns opaque 404; subsequent book returns 409 already used.
    expect((await postPublicView({ token: created.token })).status).toBe(404);
    const replayBook = await postPublicBook({
      token: created.token,
      startsAt: chosen.startIso,
      endsAt: chosen.endIso,
    });
    expect(replayBook.status).toBe(409);

    // Candidate advanced to 'interview' and calendar event title has opening title only (ZERO candidate PII).
    const candAfter = await o.query<HrCandidateView>(o.admin, 'hr.recruiting.candidate.get', {
      candidateId: cand.candidateId,
    });
    expect(candAfter.stage).toBe('interview');
    expect(candAfter.interviewEventId).toBeTruthy();
    const calTitle = await withAdmin(
      async (c) =>
        (
          await c.query<{ title: string }>(
            `SELECT title FROM ludy_kernel.calendar_event WHERE org_id = $1 AND id = $2`,
            [o.orgId, candAfter.interviewEventId],
          )
        ).rows[0]?.title,
    );
    expect(calTitle).toBe('Phỏng vấn: Ky su Phan mem Backend');
    expect(calTitle).not.toContain('Nguyen Van Secret Candidate');

    // Audit event recorded without leaking raw token or candidate PII.
    const confirmAudit = await withAdmin(async (c) =>
      (
        await c.query<{ outcome: string; detail: Record<string, unknown> }>(
          `SELECT outcome, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'hr.recruiting.interview_booking.public_confirm'`,
          [o.orgId],
        )
      ).rows,
    );
    expect(confirmAudit).toHaveLength(1);
    expect(confirmAudit[0]?.outcome).toBe('ok');
    expect(JSON.stringify(confirmAudit[0]?.detail)).not.toContain(created.token);
    expect(JSON.stringify(confirmAudit[0]?.detail)).not.toContain('Nguyen Van Secret Candidate');

    // List links returns masked status 'booked' without token_hash.
    const listed = await o.query<HrInterviewBookingLinkItem[]>(o.admin, 'hr.recruiting.interview_booking.list', {
      candidateId: cand.candidateId,
    });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.status).toBe('booked');
    expect(listed[0]).not.toHaveProperty('tokenHash');

    // Create a second link, verify entitlement-off hides it, then cancel via PDPL erase.
    const slots2 = [futureSlot(5, 2), futureSlot(5, 7), futureSlot(6, 2)];
    const link2 = await o.exec<HrInterviewBookingLinkCreated>(o.admin, 'hr.recruiting.interview_booking.create', {
      candidateId: cand.candidateId,
      interviewerUserId: o.owner,
      slots: slots2,
    });
    const { postPublicView: viewDenied } = makeHttp(o, { entitled: false });
    expect((await viewDenied({ token: link2.token })).status).toBe(404);

    // Cancel link2 explicitly -> view returns 404.
    const cancelled = await o.exec<HrInterviewBookingLinkCancelled>(o.admin, 'hr.recruiting.interview_booking.cancel', {
      candidateId: cand.candidateId,
      linkId: link2.linkId,
    });
    expect(cancelled.status).toBe('cancelled');
    expect((await postPublicView({ token: link2.token })).status).toBe(404);

    // Create link3, reject candidate, and PDPL erase -> link3 is cancelled automatically and returns 404.
    const link3 = await o.exec<HrInterviewBookingLinkCreated>(o.admin, 'hr.recruiting.interview_booking.create', {
      candidateId: cand.candidateId,
      interviewerUserId: o.owner,
      slots: [futureSlot(7, 2), futureSlot(7, 7), futureSlot(8, 2)],
    });
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: cand.candidateId,
      toStage: 'rejected',
    });
    const erased = await o.exec<HrCandidateEraseResult>(
      o.owner,
      'hr.recruiting.candidate.erase',
      { candidateId: cand.candidateId },
      asMfa(o.owner),
    );
    expect(erased.erasedAt).toBeTruthy();
    expect((await postPublicView({ token: link3.token })).status).toBe(404);
  });

  it('cancels active interview booking links when an interview is scheduled manually (#6274)', async () => {
    const o = await setupOrg();
    const { postPublicView, postPublicBook } = makeHttp(o);

    const opening = await o.exec<HrOpeningWritten>(o.owner, 'hr.recruiting.opening.add', {
      title: 'Ky su QA',
    });
    const cand = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: opening.openingId,
      displayName: 'Nguyen Thi Ung Vien',
      email: 'qa.cand@hr.test',
    });
    const otherCand = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: opening.openingId,
      displayName: 'Tran Van Khac',
      email: 'other.cand@hr.test',
    });

    const link1Slots = [futureSlot(11, 2), futureSlot(11, 7), futureSlot(11, 9)];
    const link2Slots = [futureSlot(12, 2), futureSlot(12, 7), futureSlot(12, 9)];
    const otherSlots = [futureSlot(13, 2), futureSlot(13, 7), futureSlot(13, 9)];

    const link1 = await o.exec<HrInterviewBookingLinkCreated>(o.admin, 'hr.recruiting.interview_booking.create', {
      candidateId: cand.candidateId,
      interviewerUserId: o.owner,
      slots: link1Slots,
    });
    const link2 = await o.exec<HrInterviewBookingLinkCreated>(o.admin, 'hr.recruiting.interview_booking.create', {
      candidateId: cand.candidateId,
      interviewerUserId: o.owner,
      slots: link2Slots,
    });
    const otherLink = await o.exec<HrInterviewBookingLinkCreated>(o.admin, 'hr.recruiting.interview_booking.create', {
      candidateId: otherCand.candidateId,
      interviewerUserId: o.owner,
      slots: otherSlots,
    });
    const expiredLinkId = await withAdmin(async (c) => {
      const r = await c.query<{ id: string }>(
        `INSERT INTO ludy_hr.interview_booking_link (
           org_id,
           legal_entity_id,
           candidate_id,
           job_opening_id,
           interviewer_user_id,
           token_hash,
           slot_options,
           time_zone,
           expires_at,
           status,
           created_by
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'Asia/Ho_Chi_Minh', pg_catalog.now() - interval '1 hour', 'active', $8)
         RETURNING id`,
        [
          o.orgId,
          cand.legalEntityId,
          cand.candidateId,
          opening.openingId,
          o.owner,
          sha256Hex(randomBytes(32).toString('base64url')),
          JSON.stringify(link1Slots),
          o.admin,
        ],
      );
      return r.rows[0]!.id;
    });

    expect((await postPublicView({ token: link1.token })).status).toBe(200);

    // Manually schedule an interview for cand -> all active non-expired booking links for cand are cancelled atomically.
    const manualSlot = futureSlot(14, 3);
    const scheduled = await o.exec<HrCandidateInterviewScheduled>(o.admin, 'hr.recruiting.candidate.schedule_interview', {
      candidateId: cand.candidateId,
      interviewerUserId: o.owner,
      startsAt: manualSlot.startIso,
      endsAt: manualSlot.endIso,
    });
    expect(scheduled.candidateId).toBe(cand.candidateId);
    expect(scheduled.stage).toBe('interview');
    expect(scheduled.eventId).toBeTruthy();

    // DB rows for cand's non-expired active links are cancelled; expired link and otherCand's link remain untouched.
    const dbState = await withAdmin(async (c) => {
      const linkRows = (
        await c.query<{
          id: string;
          candidate_id: string;
          status: string;
          cancelled_at: Date | null;
          cancelled_by: string | null;
        }>(
          `SELECT id, candidate_id, status, cancelled_at, cancelled_by
             FROM ludy_hr.interview_booking_link
            WHERE org_id = $1 AND id = ANY($2::uuid[])`,
          [o.orgId, [link1.linkId, link2.linkId, expiredLinkId, otherLink.linkId]],
        )
      ).rows;
      const auditRow = (
        await c.query<{ detail: Record<string, unknown> }>(
          `SELECT detail
             FROM ludy_kernel.audit_event
            WHERE org_id = $1 AND command = 'hr.recruiting.candidate.schedule_interview'
            ORDER BY id DESC
            LIMIT 1`,
          [o.orgId],
        )
      ).rows[0];
      return { linkRows, auditRow };
    });

    const byId = new Map(dbState.linkRows.map((row) => [row.id, row]));
    for (const id of [link1.linkId, link2.linkId]) {
      const row = byId.get(id);
      expect(row?.status).toBe('cancelled');
      expect(row?.cancelled_at).not.toBeNull();
      expect(row?.cancelled_by).toBe(o.admin);
    }
    for (const untouchedId of [expiredLinkId, otherLink.linkId]) {
      const row = byId.get(untouchedId);
      expect(row?.status).toBe('active');
      expect(row?.cancelled_at).toBeNull();
      expect(row?.cancelled_by).toBeNull();
    }

    expect(dbState.auditRow?.detail?.cancelledBookingLinkCount).toBe(2);
    expect(dbState.auditRow?.detail?.cancelledBookingLinkIds).toHaveLength(2);
    expect(dbState.auditRow?.detail?.cancelledBookingLinkIds).toEqual(
      expect.arrayContaining([link1.linkId, link2.linkId]),
    );

    const listed = await o.query<HrInterviewBookingLinkItem[]>(o.admin, 'hr.recruiting.interview_booking.list', {
      candidateId: cand.candidateId,
    });
    expect(listed).toHaveLength(3);
    const listedById = new Map(listed.map((item) => [item.id, item]));
    expect(listedById.get(link1.linkId)?.status).toBe('cancelled');
    expect(listedById.get(link2.linkId)?.status).toBe('cancelled');
    expect(listedById.get(expiredLinkId)?.status).toBe('expired');

    // Public HTTP view/book and direct SQL RPCs reject the old tokens and do not overwrite the scheduled interview.
    expect((await postPublicView({ token: link1.token })).status).toBe(404);
    expect((await postPublicView({ token: link2.token })).status).toBe(404);
    expect(
      (
        await postPublicBook({
          token: link1.token,
          startsAt: link1Slots[0]!.startIso,
          endsAt: link1Slots[0]!.endIso,
        })
      ).status,
    ).toBe(404);

    const sqlViewRes = await pool.query<{ view: unknown }>(
      `SELECT ludy_hr.public_interview_booking_view($1) AS view`,
      [sha256Hex(link1.token)],
    );
    expect(sqlViewRes.rows[0]?.view).toBeNull();

    const sqlConsumeRes = await pool.query<{ out: { status: string } }>(
      `SELECT ludy_hr.public_interview_booking_consume($1, $2::timestamptz, $3::timestamptz) AS out`,
      [sha256Hex(link1.token), link1Slots[0]!.startIso, link1Slots[0]!.endIso],
    );
    expect(sqlConsumeRes.rows[0]?.out).toEqual({ status: 'not_found' });

    // Query calendar_event and candidate AFTER the failed public consume attempts to verify both remain unchanged.
    const candAfter = await o.query<HrCandidateView>(o.admin, 'hr.recruiting.candidate.get', {
      candidateId: cand.candidateId,
    });
    const eventRowAfter = await withAdmin(
      async (c) =>
        (
          await c.query<{ id: string; status: string; starts_at: Date; ends_at: Date }>(
            `SELECT id, status, starts_at, ends_at
               FROM ludy_kernel.calendar_event
              WHERE org_id = $1 AND id = $2`,
            [o.orgId, scheduled.eventId],
          )
        ).rows[0],
    );
    expect(candAfter.stage).toBe('interview');
    expect(candAfter.interviewEventId).toBe(scheduled.eventId);
    expect(candAfter.interviewStartsAt).toBe(scheduled.startsAt);
    expect(candAfter.interviewEndsAt).toBe(scheduled.endsAt);
    expect(eventRowAfter?.status).toBe('active');
    expect(eventRowAfter?.starts_at.toISOString()).toBe(scheduled.startsAt);
    expect(eventRowAfter?.ends_at.toISOString()).toBe(scheduled.endsAt);

    expect((await postPublicView({ token: otherLink.token })).status).toBe(200);
  });

  it('serializes concurrent CRM booking and HR 1-time interview slot confirmation on the same host calendar', async () => {
    const o = await setupOrg();
    const { app, postPublicBook } = makeHttp(o);
    await o.exec(
      o.owner,
      'kernel.calendar.hours.save',
      { timeZone: 'Asia/Ho_Chi_Minh', windows: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, start: 0, end: 1440 })) },
      asUser(o.owner),
    );
    await o.exec(
      o.owner,
      'crm.event_type.create',
      {
        slug: 'tu-van',
        title: 'Tu van 30p',
        description: null,
        durationMin: 30,
        bufferBeforeMin: 0,
        bufferAfterMin: 0,
        minNoticeMin: 0,
        horizonDays: 60,
        dailyLimit: null,
        locationKind: 'video',
        locationValue: null,
        hostUserId: o.owner,
      },
      asUser(o.owner),
    );

    const opening = await o.exec<HrOpeningWritten>(o.owner, 'hr.recruiting.opening.add', {
      title: 'Nhan vien Kinh doanh',
    });
    const cand = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: opening.openingId,
      displayName: 'Pham Concurrent Slot',
      email: 'concurrent.slot@hr.test',
    });

    const raceSlot = futureSlot(9, 4, 30);
    const link = await o.exec<HrInterviewBookingLinkCreated>(o.admin, 'hr.recruiting.interview_booking.create', {
      candidateId: cand.candidateId,
      interviewerUserId: o.owner,
      slots: [raceSlot, futureSlot(9, 8, 30), futureSlot(10, 4, 30)],
    });

    const crmReq = await app.request(`/api/booking/${o.slug}/tu-van`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        startsAt: raceSlot.startIso,
        name: 'Khach Hang CRM',
        email: 'crm.guest@example.test',
        phone: null,
        note: null,
        timeZone: 'Asia/Ho_Chi_Minh',
      }),
    });
    expect(crmReq.status).toBe(202);
    const crmBookingId = await withAdmin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_crm.booking WHERE org_id = $1 AND status = 'pending' ORDER BY created_at DESC LIMIT 1`,
            [o.orgId],
          )
        ).rows[0]!.id,
    );

    const [hrBookRes, crmConfirmRes] = await Promise.all([
      postPublicBook({ token: link.token, startsAt: raceSlot.startIso, endsAt: raceSlot.endIso }),
      workerRt.execute<{ status: string; refusal?: string }>(
        'crm.booking.confirm',
        { bookingId: crmBookingId },
        { actor: { type: 'system', component: 'crm.booking' }, orgId: o.orgId },
      ),
    ]);

    const hrWon = hrBookRes.status === 200;
    const crmWon = crmConfirmRes.status === 'confirmed';
    expect(hrWon !== crmWon).toBe(true);
    if (hrWon) {
      expect(crmConfirmRes).toMatchObject({ status: 'refused', refusal: 'taken' });
    } else {
      expect(hrBookRes.status).toBe(409);
    }

    const activeCount = await withAdmin(async (c) =>
      Number(
        (
          await c.query<{ n: string }>(
            `SELECT COUNT(*)::text AS n FROM ludy_kernel.calendar_event
             WHERE org_id = $1 AND user_id = $2 AND status = 'active'
               AND tstzrange(starts_at, ends_at) && tstzrange($3::timestamptz, $4::timestamptz)`,
            [o.orgId, o.owner, raceSlot.startIso, raceSlot.endIso],
          )
        ).rows[0]!.n,
      ),
    );
    expect(activeCount).toBe(1);
  });

  it('detects returning applicants across active PDPL pool within same legal entity, ignores erased/cross-entity/cross-org, and extends hr.recruiting_brief on C1', async () => {
    const o = await setupOrg();
    const otherOrg = await setupOrg();

    // Create a second legal entity in the same org to prove strict legal-entity isolation.
    const secondEntity = await withAdmin(async (c) => {
      const r = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, tax_code, is_default, created_by)
         VALUES ($1, 'Chi nhanh Hai', '0309998888', false, $2)
         RETURNING id`,
        [o.orgId, o.owner],
      );
      return r.rows[0]!.id;
    });

    const opening1 = await o.exec<HrOpeningWritten>(o.owner, 'hr.recruiting.opening.add', {
      title: 'Ke toan Tong hop',
      requiredSkills: ['MISA', 'Excel'],
    });
    const opening2 = await o.exec<HrOpeningWritten>(o.owner, 'hr.recruiting.opening.add', {
      title: 'Ke toan Truong',
      requiredSkills: ['MISA', 'Excel', 'Bao cao Tai chinh'],
    });
    const otherEntityOpening = await o.exec<HrOpeningWritten>(o.owner, 'hr.recruiting.opening.add', {
      legalEntityId: secondEntity,
      title: 'Ke toan Chi nhanh Hai',
    });
    const otherOrgOpening = await otherOrg.exec<HrOpeningWritten>(otherOrg.owner, 'hr.recruiting.opening.add', {
      title: 'Ke toan Org Khac',
    });

    // Prior application WITHOUT verified PDPL consent (pdpl_consented_at IS NULL, erased_at IS NULL) MUST NOT count as returning!
    await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: opening1.openingId,
      displayName: 'Le Thi Hoa Unconsented',
      email: 'HOA.LE@Example.com',
      phone: '0901 234 567',
      yearsExperience: 2,
      notes: 'Ghi chu khong co dong y PDPL.',
    });

    // Prior application WITH verified PDPL consent in same org + default entity with a scorecard.
    const prevCand = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: opening1.openingId,
      displayName: 'Le Thi Hoa',
      email: 'HOA.LE@Example.com',
      phone: '0901 234 567',
      yearsExperience: 3,
      matchedSkills: ['Excel'],
      notes: 'Ung vien tung phong van ky truoc, can bo sung Bao cao Tai chinh.',
      pdplConsent: true,
    });
    await o.exec<HrScorecardWritten>(o.admin, 'hr.recruiting.scorecard.create', {
      candidateId: prevCand.candidateId,
      criteria: [
        { key: 'skill', label: 'Chuyen mon', score: 4 },
        { key: 'comm', label: 'Giao tiep', score: 5 },
        { key: 'fit', label: 'Phu hop', score: 4 },
      ],
      recommendation: 'yes',
      notes: 'Nen xem xet neu ung tuyen lai sau khi co kinh nghiem MISA.',
    });

    // Same email/phone in DIFFERENT legal entity and DIFFERENT org must NOT appear in returning pool.
    await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      legalEntityId: secondEntity,
      openingId: otherEntityOpening.openingId,
      displayName: 'Le Thi Hoa Entity 2',
      email: 'hoa.le@example.com',
      phone: '+84901234567',
      pdplConsent: true,
    });
    await otherOrg.exec<HrCandidateWritten>(otherOrg.admin, 'hr.recruiting.candidate.add', {
      openingId: otherOrgOpening.openingId,
      displayName: 'Le Thi Hoa Other Org',
      email: 'hoa.le@example.com',
      phone: '+84901234567',
      pdplConsent: true,
    });

    // Current returning application using +84 format, lowercase email, and verified PDPL consent.
    const curCand = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: opening2.openingId,
      displayName: 'Le Thi Hoa',
      email: 'hoa.le@example.com',
      phone: '+84 901 234 567',
      yearsExperience: 5,
      matchedSkills: ['Excel', 'MISA', 'Bao cao Tai chinh'],
      pdplConsent: true,
    });

    const [prevView, curView] = await Promise.all([
      o.query<HrCandidateView>(o.admin, 'hr.recruiting.candidate.get', {
        candidateId: prevCand.candidateId,
      }),
      o.query<HrCandidateView>(o.admin, 'hr.recruiting.candidate.get', {
        candidateId: curCand.candidateId,
      }),
    ]);
    expect(prevView.returningCount).toBe(0);
    expect(curView.returningCount).toBe(1);

    const history = await o.query<HrCandidateReturningHistory>(o.admin, 'hr.recruiting.candidate.returning_history', {
      candidateId: curCand.candidateId,
    });
    expect(history.returningCount).toBe(1);
    expect(history.previousApplications).toHaveLength(1);
    expect(history.previousApplications[0]).toMatchObject({
      candidateId: prevCand.candidateId,
      openingTitle: 'Ke toan Tong hop',
      scorecardCount: 1,
      latestRecommendation: 'yes',
      averageScore: '4.33',
      matchedBy: 'both',
    });

    // 1) Ly hr.recruiting_brief with AI OFF: deterministic delta summary, autoRejected: false.
    const { rpc: rpcOff } = makeHttp(o);
    const briefOff = await rpcOff<HrRecruitingBriefResult>('hr/recruiting/brief', o.admin, {
      candidateId: curCand.candidateId,
      lang: 'vi',
    });
    expect(briefOff.status).toBe(200);
    expect(briefOff.body.ai).toEqual({ ok: false, reason: 'off' });
    expect(briefOff.body.autoRejected).toBe(false);
    expect(briefOff.body.returningDelta).toMatchObject({
      previousApplicationsCount: 1,
      previousOpeningTitle: 'Ke toan Tong hop',
      experienceDeltaYears: 2,
      previousScorecardCount: 1,
      previousAverageScore: '4.33',
      newSkills: ['MISA', 'Bao cao Tai chinh'],
    });
    expect(briefOff.body.returningDelta?.deltaSummary).toContain('C1');

    // 2) Ly hr.recruiting_brief with AI ON: pseudonymized C1 + prior PII in forbidden, never auto-rejects.
    const briefSpy = vi.fn(async (input: Record<string, unknown>, opts?: { forbidden?: readonly string[] }) => {
      expect(opts?.forbidden).toEqual(expect.arrayContaining(['Le Thi Hoa', 'hoa.le@example.com']));
      expect(JSON.stringify(input)).not.toContain('Le Thi Hoa');
      expect(JSON.stringify(input)).not.toContain('hoa.le@example.com');
      expect(JSON.stringify(input)).not.toContain('0901234567');
      return {
        readiness: briefOff.body.readiness,
        summary: 'C1 phu hop 3/3 ky nang cho vi tri Ke toan Truong voi 5 nam kinh nghiem.',
        strengths: ['Da bo sung MISA va Bao cao Tai chinh so voi ky truoc.'],
        risks: [],
        interviewQuestions: ['Cau hoi 1?', 'Cau hoi 2?', 'Cau hoi 3?'],
        returningDelta: {
          ...briefOff.body.returningDelta!,
          deltaSummary: 'So voi ky truoc tai Ke toan Tong hop, C1 da tang 2 nam kinh nghiem va bo sung MISA.',
        },
        autoRejected: false as const,
        ai: { ok: true as const, reason: 'ok' as const },
      };
    });
    const { rpc: rpcOn } = makeHttp(o, {
      conversationReader: {
        intents: vi.fn(),
        rank: vi.fn(),
        rankCompanies: vi.fn(),
        recruitingBrief: briefSpy as unknown as NonNullable<ConversationReader['recruitingBrief']>,
      },
    });
    const briefOn = await rpcOn<HrRecruitingBriefResult>('hr/recruiting/brief', o.admin, {
      candidateId: curCand.candidateId,
      lang: 'vi',
      includeNotes: true,
    });
    expect(briefOn.status).toBe(200);
    expect(briefOn.body.ai).toEqual({ ok: true, reason: 'ok' });
    expect(briefOn.body.autoRejected).toBe(false);
    expect(briefOn.body.returningDelta?.deltaSummary).toContain('C1');

    // Erase the prior candidate (reject then PDPL erase) -> returning indicator drops strictly to 0!
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: prevCand.candidateId,
      toStage: 'rejected',
    });
    await o.exec(
      o.owner,
      'hr.recruiting.candidate.erase',
      { candidateId: prevCand.candidateId },
      asMfa(o.owner),
    );

    const curAfterErase = await o.query<HrCandidateView>(o.admin, 'hr.recruiting.candidate.get', {
      candidateId: curCand.candidateId,
    });
    expect(curAfterErase.returningCount).toBe(0);
    const historyAfterErase = await o.query<HrCandidateReturningHistory>(
      o.admin,
      'hr.recruiting.candidate.returning_history',
      { candidateId: curCand.candidateId },
    );
    expect(historyAfterErase.returningCount).toBe(0);
    expect(historyAfterErase.previousApplications).toEqual([]);
  });
});
