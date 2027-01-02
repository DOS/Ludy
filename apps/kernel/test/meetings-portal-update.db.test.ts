// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 & RPC orchestrator tests for Client Portal status update drafts from linked published project meetings (#6674, Round 4 #932).
// Verifies:
//   - Published minutes + decisions + accepted items (excluding draft, raw transcript, notes, suggested items, contact_in_title items)
//   - Private project RLS isolation, projects module off, revoked/expired link exclusion, viewer refusal, text_retention_date expiry
//   - Optional Vy rewrite with DraftBudget ticket.refund() on model throw, abort, refusal, empty output, or meter exhaustion
//   - Saving via projects.portal.update.save_draft creates status = 'draft' only and never auto-publishes
//   - A draft made from a meeting (sourceMeetingId) loses its text when that meeting is deleted, a hand-made draft and a published update stay, and a cleared draft is not published until rewritten (#7196)
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError, InboxReader, type AiUsage } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  MeetingPortalUpdateSource,
  ProjectPortalLinkMutateResult,
  ProjectPortalUpdateMutateResult,
  TranscriptRedactCandidates,
} from '@ludy/kernel-contract';
import { DomainError, Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  draftMeetingPortalUpdateWithVy,
  enrichMeetingPortalUpdateSource,
  meetingPortalUpdateAi,
} from '../src/meeting-portal-update-ai.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'test.meetings-portal-update' };

const tokenSha256 = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

suite('Client Portal status update draft from linked published meetings (#6674)', () => {
  const dbName = `ludy_test_meet_portal_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let appDb: ReturnType<typeof createDb>;
  let runtime: Runtime;
  let worker: Runtime;
  let noProjectsRuntime: Runtime;
  const users: Record<string, string> = {};

  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const exec = <O = unknown>(who: string, name: string, input: unknown) =>
    runtime.execute<O>(name, input, { actor: asUser(who), orgId, idempotencyKey: randomUUID() });
  const ask = <O = unknown>(who: string, name: string, input: unknown) =>
    runtime.query<O>(name, input, { actor: asUser(who), orgId });
  const refuses = (promise: Promise<unknown>) =>
    promise.then(() => null, (err: unknown) => (err as { code?: string }).code ?? 'ERR');

  // Publishes a draft as its writer last saw it (#7242): `expectedUpdatedAt` is required, so the test names the draft's current version, read the way the portal panel's list does.
  const publishUpdate = async <O = unknown>(who: string, updateId: string) => {
    const seen = (await sqlAdmin<{ updated_at: Date }>('SELECT updated_at FROM ludy_projects.portal_update WHERE org_id = $1 AND id = $2', [orgId, updateId])).rows[0]!.updated_at;
    return exec<O>(who, 'projects.portal.update.publish', { updateId, expectedUpdatedAt: seen.toISOString() });
  };

  async function sqlAdmin<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    params: unknown[] = [],
  ): Promise<pg.QueryResult<R>> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await c.query<R>(text, params);
    } finally {
      await c.end();
    }
  }

  async function createPortalLink(who: string, projectId: string, label: string, expiresInDays = 30) {
    const token = randomBytes(32).toString('base64url');
    return exec<ProjectPortalLinkMutateResult>(who, 'projects.portal.link.create', {
      projectId,
      label,
      expiresInDays,
      tokenHash: tokenSha256(token),
    });
  }

  async function seedMeeting(opts: {
    title: string;
    recorder?: string;
    visibility?: 'org' | 'attendees';
    retentionExpr?: string;
  }): Promise<string> {
    const id = randomUUID();
    const recorderId = users[opts.recorder ?? 'member']!;
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting
         (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES
         ($1, $2, $3, 'vi', '2026-10-15T03:00:00Z', '2026-10-15T03:30:00Z', 1800, $4, $5, 'ready', 'told_at_start', $4, now(), '1.0', current_date + 20, ${opts.retentionExpr ?? 'current_date + 365'})`,
      [orgId, id, opts.title, recorderId, opts.visibility ?? 'org'],
    );
    return id;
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

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    const appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    const workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
    pools.push(appPool, workerPool);
    const db = createDb(appPool);
    appDb = db;

    const registry = {
      commands: [...kernelCommands, ...meetingsCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries, ...projectsQueries],
    };
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registry);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registry);
    noProjectsRuntime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    });

    for (const key of ['owner', 'member', 'otherMember', 'viewer']) {
      users[key] = await upsertIdentity(db, {
        issuer: 'meet-portal',
        subject: key,
        email: `${key}@meet-portal.test`,
        name: `User ${key}`,
      });
    }

    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Portal Họp')).orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES
         ($1, $2, 'member'),
         ($1, $3, 'member'),
         ($1, $4, 'viewer')`,
      [orgId, users.member, users.otherMember, users.viewer],
    );
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('returns deterministic draft from published minutes + accepted items only, excluding drafts, transcript, notes, suggested, and contact_in_title items', async () => {
    const proj = await exec<{ projectId: string }>('member', 'projects.project.create', {
      name: 'Website Acme',
      visibility: 'org',
    });
    const liveLink = await createPortalLink('member', proj.projectId, 'Cổng chính Acme');
    const revokedLink = await createPortalLink('member', proj.projectId, 'Liên kết đã thu hồi');
    await exec('member', 'projects.portal.link.revoke', { portalLinkId: revokedLink.link.id });
    const expiredLink = await createPortalLink('member', proj.projectId, 'Liên kết hết hạn');
    await sqlAdmin(
      `UPDATE ludy_projects.portal_link SET expires_at = now() - interval '1 hour' WHERE org_id = $1 AND id = $2`,
      [orgId, expiredLink.link.id],
    );

    const meetingId = await seedMeeting({ title: 'Nghiệm thu giao diện tuần 1' });
    await exec('member', 'meetings.link.add', { meetingId, kind: 'project', targetId: proj.projectId });

    // Seed draft + published summary, notes, transcript, and action items (accepted, suggested, contact_in_title).
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_result (org_id, id, meeting_id, summary, decisions, feature, stage, tainted) VALUES
         ($1, $2, $3, 'BI-MAT-DRAFT-SUMMARY', '["BI-MAT-DRAFT-DECISION"]'::jsonb, 'manual', 'draft', false),
         ($1, $4, $3, 'Nhóm đã thống nhất giao diện trang chủ cho khách.', '["Chốt giao diện trang chủ"]'::jsonb, 'manual', 'published', false)`,
      [orgId, randomUUID(), meetingId, randomUUID()],
    );
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_note (org_id, id, meeting_id, body) VALUES ($1, $2, $3, 'GHI-CHU-NOI-BO-SECRET')`,
      [orgId, randomUUID(), meetingId],
    );
    await sqlAdmin(
      `INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage)
       VALUES ($1, $2, $3, 0, 10, 'S1', 'TRANSCRIPT-NOI-BO-SECRET', 'published')`,
      [orgId, randomUUID(), meetingId],
    );
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, when_drafted, when_parsed, transcript_seconds, stage, status, flags, tainted) VALUES
         ($1, $2, $3, 'Hoàn thiện màn hình thanh toán QR', 'An', '20/10', '2026-10-20', 10, 'published', 'accepted', '[]'::jsonb, false),
         ($1, $4, $3, 'CHUA-DUYET-SUGGESTED-ITEM', 'An', '21/10', '2026-10-21', 20, 'published', 'suggested', '[]'::jsonb, false),
         ($1, $5, $3, 'Gọi 0912345678 chốt giá nội bộ', 'An', '22/10', '2026-10-22', 30, 'published', 'accepted', '["contact_in_title"]'::jsonb, false),
         ($1, $6, $3, 'BI-MAT-DRAFT-ITEM', 'An', '23/10', '2026-10-23', 40, 'draft', 'accepted', '[]'::jsonb, false),
         ($1, $7, $3, 'Gửi báo giá cho ceo@acme.example', 'An', '24/10', '2026-10-24', 50, 'published', 'accepted', '[]'::jsonb, false)`,
      [orgId, randomUUID(), meetingId, randomUUID(), randomUUID(), randomUUID(), randomUUID()],
    );

    const source = await ask<MeetingPortalUpdateSource>('member', 'meetings.portal_update.source', { meetingId });
    expect(source.hasPublishedMinutes).toBe(true);
    expect(source.projects).toEqual([
      {
        projectId: proj.projectId,
        projectName: 'Website Acme',
        links: [{ portalLinkId: liveLink.link.id, label: 'Cổng chính Acme' }],
      },
    ]);
    expect(source.defaultDraft).not.toBeNull();
    expect(source.defaultDraft?.title).toContain('Nghiệm thu giao diện tuần 1');
    // The free-text summary is internal talk and is not copied into the customer text; the person is told (#7194).
    // The unflagged contact-bearing action item (ceo@acme.example) held by the server guard counts toward leftOut.lines (#13352).
    expect(source.defaultDraft?.bodyMd).not.toContain('Nhóm đã thống nhất giao diện trang chủ cho khách.');
    expect(source.defaultDraft?.leftOut).toEqual({ summary: true, lines: 1 });
    expect(source.defaultDraft?.bodyMd).toContain('Chốt giao diện trang chủ');
    expect(source.defaultDraft?.bodyMd).toContain('Hoàn thiện màn hình thanh toán QR');

    const serialized = JSON.stringify(source);
    for (const secret of [
      'BI-MAT-DRAFT',
      'GHI-CHU-NOI-BO-SECRET',
      'TRANSCRIPT-NOI-BO-SECRET',
      'CHUA-DUYET-SUGGESTED-ITEM',
      '0912345678',
      // An item written before a rule change has an empty stored flag; the rule of today still leaves it out (#8989).
      'ceo@acme.example',
      'Liên kết đã thu hồi',
      'Liên kết hết hạn',
    ]) {
      expect(serialized).not.toContain(secret);
    }

    // Viewer is refused.
    expect(await refuses(ask('viewer', 'meetings.portal_update.source', { meetingId }))).toBe('FORBIDDEN');

    // Other member who did not create the portal link cannot manage it -> excluded cleanly.
    const otherSource = await ask<MeetingPortalUpdateSource>('otherMember', 'meetings.portal_update.source', { meetingId });
    expect(otherSource.projects).toEqual([]);

    // Projects module off fails closed cleanly (no projects exposed).
    const offSource = await noProjectsRuntime.query<MeetingPortalUpdateSource>(
      'meetings.portal_update.source',
      { meetingId },
      { actor: asUser('member'), orgId },
    );
    expect(offSource.projects).toEqual([]);

    // Saving via existing projects.portal.update.save_draft saves status = 'draft' and NEVER auto-publishes.
    const saved = await exec<ProjectPortalUpdateMutateResult>('member', 'projects.portal.update.save_draft', {
      portalLinkId: liveLink.link.id,
      title: source.defaultDraft!.title,
      bodyMd: source.defaultDraft!.bodyMd,
      aiAssisted: false,
    });
    expect(saved.update.status).toBe('draft');
    expect(saved.update.publishedAt).toBeNull();
    expect(saved.update.aiAssisted).toBe(false);
  });

  it('excludes private projects of other members and fails closed on expired text_retention_date', async () => {
    const privateProj = await exec<{ projectId: string }>('owner', 'projects.project.create', {
      name: 'Dự án Mật của Owner',
      visibility: 'private',
    });
    await createPortalLink('owner', privateProj.projectId, 'Cổng riêng');

    const meetingId = await seedMeeting({ title: 'Họp công khai', recorder: 'member' });
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_result (org_id, id, meeting_id, summary, decisions, feature, stage, tainted)
       VALUES ($1, $2, $3, 'Tóm tắt đã chia sẻ', '[]'::jsonb, 'manual', 'published', false)`,
      [orgId, randomUUID(), meetingId],
    );
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, project_id, created_by) VALUES ($1, $2, $3, $4)`,
      [orgId, meetingId, privateProj.projectId, users.owner],
    );

    const memberSource = await ask<MeetingPortalUpdateSource>('member', 'meetings.portal_update.source', { meetingId });
    expect(memberSource.projects).toEqual([]);
    expect(JSON.stringify(memberSource)).not.toContain('Dự án Mật của Owner');

    const expiredMeetingId = await seedMeeting({
      title: 'Họp đã hết hạn giữ chữ',
      recorder: 'member',
      retentionExpr: 'current_date - 1',
    });
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_result (org_id, id, meeting_id, summary, decisions, feature, stage, tainted)
       VALUES ($1, $2, $3, 'Đã hết hạn', '[]'::jsonb, 'manual', 'published', false)`,
      [orgId, randomUUID(), expiredMeetingId],
    );
    expect(await refuses(ask('member', 'meetings.portal_update.source', { meetingId: expiredMeetingId }))).toBe(
      'MEETING_NOT_FOUND',
    );
  });

  it('supports optional Vy rewrite and unconditionally refunds DraftBudget ticket on throw, abort, refusal, or empty output', async () => {
    const proj = await exec<{ projectId: string }>('member', 'projects.project.create', {
      name: 'Dự án Vy Portal',
      visibility: 'org',
    });
    const link = await createPortalLink('member', proj.projectId, 'Cổng Vy');
    const meetingId = await seedMeeting({ title: 'Họp bàn giao Vy', recorder: 'member' });
    await exec('member', 'meetings.link.add', { meetingId, kind: 'project', targetId: proj.projectId });
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_result (org_id, id, meeting_id, summary, decisions, feature, stage, tainted)
       VALUES ($1, $2, $3, 'Hoàn tất thiết kế và chốt lịch triển khai.', '["Chốt lịch triển khai"]'::jsonb, 'manual', 'published', false)`,
      [orgId, randomUUID(), meetingId],
    );

    const rawSource = await ask<MeetingPortalUpdateSource>('member', 'meetings.portal_update.source', { meetingId });
    const price = { inputPerMTok: '1.00', outputPerMTok: '2.00' };
    const cfg = { baseURL: 'http://127.0.0.1:0/v1', apiKey: 'test', model: 'test-model' };
    const zeroUsage: AiUsage = { inputTokens: 100, outputTokens: 40 };

    // AI off -> off, no call, deterministic draft still present.
    const offAi = meetingPortalUpdateAi(null, new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 }), price);
    const enrichedOff = enrichMeetingPortalUpdateSource(offAi, rawSource);
    expect(enrichedOff.ai).toEqual({ enabled: false, reason: 'off', estimate: null });
    expect(
      await draftMeetingPortalUpdateWithVy(offAi, orgId, users.member!, enrichedOff, { portalLinkId: link.link.id }),
    ).toEqual({ ai: 'off', title: null, bodyMd: null, tainted: true });

    // Single-slot per-user/minute budget: failed, aborted, refused, and empty responses MUST refund so the next call succeeds!
    const strictBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 10 });
    const failingReader = new InboxReader(cfg, {
      meetingPortalUpdateDraft: async () => {
        throw new Error('upstream timeout');
      },
    });
    const failAi = meetingPortalUpdateAi(failingReader, strictBudget, price);
    const enrichedOn = enrichMeetingPortalUpdateSource(failAi, rawSource);
    expect(enrichedOn.ai.enabled).toBe(true);
    expect(enrichedOn.ai.estimate?.cost).not.toBeNull();

    expect(
      await draftMeetingPortalUpdateWithVy(failAi, orgId, users.member!, enrichedOn, { portalLinkId: link.link.id }),
    ).toEqual({ ai: 'failed', title: null, bodyMd: null, tainted: true });

    const abortingReader = new InboxReader(cfg, {
      meetingPortalUpdateDraft: async () => {
        throw new DOMException('Aborted', 'AbortError');
      },
    });
    expect(
      await draftMeetingPortalUpdateWithVy(
        meetingPortalUpdateAi(abortingReader, strictBudget, price),
        orgId,
        users.member!,
        enrichedOn,
        { portalLinkId: link.link.id },
      ),
    ).toEqual({ ai: 'failed', title: null, bodyMd: null, tainted: true });

    const refusedReader = new InboxReader(cfg, {
      meetingPortalUpdateDraft: async () => ({
        output: { title: 'Cập nhật', bodyMd: 'Truy cập https://evil.example.com ngay.' },
        usage: zeroUsage,
      }),
    });
    expect(
      await draftMeetingPortalUpdateWithVy(
        meetingPortalUpdateAi(refusedReader, strictBudget, price),
        orgId,
        users.member!,
        enrichedOn,
        { portalLinkId: link.link.id },
      ),
    ).toEqual({ ai: 'refused', title: null, bodyMd: null, tainted: true });

    const emptyReader = new InboxReader(cfg, {
      meetingPortalUpdateDraft: async () => ({ output: null, usage: zeroUsage }),
    });
    expect(
      await draftMeetingPortalUpdateWithVy(
        meetingPortalUpdateAi(emptyReader, strictBudget, price),
        orgId,
        users.member!,
        enrichedOn,
        { portalLinkId: link.link.id },
      ),
    ).toEqual({ ai: 'empty', title: null, bodyMd: null, tainted: true });

    const budgetThrowReader = new InboxReader(cfg, {
      meetingPortalUpdateDraft: async () => {
        throw new AiBudgetExhaustedError('org', '2027-01-01T00:00:00Z');
      },
    });
    expect(
      await draftMeetingPortalUpdateWithVy(
        meetingPortalUpdateAi(budgetThrowReader, strictBudget, price),
        orgId,
        users.member!,
        enrichedOn,
        { portalLinkId: link.link.id },
      ),
    ).toEqual({ ai: 'budget', title: null, bodyMd: null, tainted: true });

    // Because all prior failures refunded the 1-per-minute ticket, the clean call NOW succeeds!
    const okReader = new InboxReader(cfg, {
      meetingPortalUpdateDraft: async () => ({
        output: {
          title: 'Cập nhật tiến độ Dự án Vy Portal (15/10/2026)',
          bodyMd: 'Nhóm đã hoàn tất thiết kế và thống nhất quyết định cho lịch triển khai tiếp theo.',
        },
        usage: zeroUsage,
      }),
    });
    const ok = await draftMeetingPortalUpdateWithVy(
      meetingPortalUpdateAi(okReader, strictBudget, price),
      orgId,
      users.member!,
      enrichedOn,
      { portalLinkId: link.link.id },
    );
    expect(ok).toEqual({
      ai: 'used',
      title: 'Cập nhật tiến độ Dự án Vy Portal (15/10/2026)',
      bodyMd: 'Nhóm đã hoàn tất thiết kế và thống nhất quyết định cho lịch triển khai tiếp theo.',
      tainted: true,
    });

    // Subsequent call within the same minute IS now rate-limited ('busy').
    expect(
      await draftMeetingPortalUpdateWithVy(
        meetingPortalUpdateAi(okReader, strictBudget, price),
        orgId,
        users.member!,
        enrichedOn,
        { portalLinkId: link.link.id },
      ),
    ).toEqual({ ai: 'busy', title: null, bodyMd: null, tainted: true });
  });
  it('a draft made from a meeting goes with the meeting: its text is replaced, a hand-made draft and a published update stay, and a cleared draft is refused until a person rewrites it (#7196)', async () => {
    const MARK = '[đã xóa]';
    const proj = await exec<{ projectId: string }>('member', 'projects.project.create', { name: 'Dự án Xóa Họp', visibility: 'org' });
    const link = await createPortalLink('member', proj.projectId, 'Cổng xóa họp');
    const meetingId = await seedMeeting({ title: 'Họp sẽ bị xóa' });
    const otherMeetingId = await seedMeeting({ title: 'Họp giữ lại' });
    const save = (extra: Record<string, unknown>) =>
      exec<ProjectPortalUpdateMutateResult>('member', 'projects.portal.update.save_draft', {
        portalLinkId: link.link.id,
        title: 'Cập nhật CANARY-HOP-XOA',
        bodyMd: 'Nội dung CANARY-HOP-XOA lấy từ cuộc họp.',
        aiAssisted: true,
        ...extra,
      });

    const fromMeeting = await save({ sourceMeetingId: meetingId });
    const byHand = await save({ title: 'Bản nháp tự soạn', bodyMd: 'Tự soạn, không từ cuộc họp.', aiAssisted: false });
    const fromOther = await save({ sourceMeetingId: otherMeetingId });
    const second = await save({ sourceMeetingId: meetingId });
    const published = await save({ sourceMeetingId: meetingId });
    await publishUpdate('member', published.update.id);

    const rows = async () =>
      (
        await sqlAdmin<{ id: string; title: string; body_md: string; status: string; source_meeting_id: string | null }>(
          `SELECT id, title, body_md, status, source_meeting_id FROM ludy_projects.portal_update WHERE org_id = $1 ORDER BY created_at, id`,
          [orgId],
        )
      ).rows.filter((r) => [fromMeeting, second, byHand, fromOther, published].some((u) => u.update.id === r.id));
    const byId = (list: Awaited<ReturnType<typeof rows>>, id: string) => list.find((r) => r.id === id)!;

    const before = await rows();
    expect(byId(before, fromMeeting.update.id).source_meeting_id).toBe(meetingId);
    expect(byId(before, byHand.update.id).source_meeting_id).toBeNull();

    // The recorder deletes the meeting: only the draft made from it loses its text.
    await exec('member', 'meetings.meeting.delete', { meetingId });
    const after = await rows();
    expect(byId(after, fromMeeting.update.id)).toMatchObject({ title: MARK, body_md: MARK, status: 'draft' });
    expect(byId(after, byHand.update.id)).toMatchObject({ title: 'Bản nháp tự soạn', body_md: 'Tự soạn, không từ cuộc họp.', status: 'draft' });
    expect(byId(after, fromOther.update.id).body_md).toContain('CANARY-HOP-XOA');
    // A published update is the team's own statement to its customer: it stays as it was.
    expect(byId(after, published.update.id)).toMatchObject({ status: 'published' });
    expect(byId(after, published.update.id).body_md).toContain('CANARY-HOP-XOA');

    // The cleared draft is not published; the others still can be.
    expect(await refuses(publishUpdate('member', fromMeeting.update.id))).toBe('PORTAL_UPDATE_SOURCE_GONE');
    await publishUpdate('member', byHand.update.id);

    // A person who writes the text again can publish it: the text is theirs.
    await exec('member', 'projects.portal.update.save_draft', {
      portalLinkId: link.link.id,
      updateId: fromMeeting.update.id,
      title: 'Cập nhật viết lại',
      bodyMd: 'Nội dung viết lại bởi người dùng.',
      aiAssisted: false,
    });
    const republished = await publishUpdate<ProjectPortalUpdateMutateResult>('member', fromMeeting.update.id);
    expect(republished.update.status).toBe('published');
    // The rewritten text is the person's own: it is no longer linked to the deleted meeting.
    expect(byId(await rows(), fromMeeting.update.id).source_meeting_id).toBeNull();

    // A person who saves a cleared draft with a new body but leaves the mark in the title owns the text too (it is unlinked), and publish still refuses the mark until the title is written again.
    await exec('member', 'projects.portal.update.save_draft', { portalLinkId: link.link.id, updateId: second.update.id, title: MARK, bodyMd: 'Nội dung mới do người dùng viết.', aiAssisted: false });
    expect(byId(await rows(), second.update.id).source_meeting_id).toBeNull();
    expect(await refuses(publishUpdate('member', second.update.id))).toBe('PORTAL_UPDATE_SOURCE_GONE');

    // A person who types the mark into one field of a draft whose meeting is still there keeps the meeting's text in the other: the draft stays linked, however often it is saved (review of #7199).
    const live = await save({ sourceMeetingId: otherMeetingId });
    for (let pass = 0; pass < 2; pass += 1) {
      await exec('member', 'projects.portal.update.save_draft', { portalLinkId: link.link.id, updateId: live.update.id, title: MARK, bodyMd: 'Nội dung CANARY-HOP-XOA lấy từ cuộc họp.', aiAssisted: true });
      const linked = await sqlAdmin<{ source_meeting_id: string | null }>('SELECT source_meeting_id FROM ludy_projects.portal_update WHERE org_id = $1 AND id = $2', [orgId, live.update.id]);
      expect(linked.rows[0]?.source_meeting_id).toBe(otherMeetingId);
    }
  });

  it('a draft cannot be linked to a meeting its writer cannot read: a deleted meeting, another member\'s private meeting and an unknown id are refused, an own or org-wide meeting is accepted (#7203)', async () => {
    const proj = await exec<{ projectId: string }>('member', 'projects.project.create', { name: 'Dự án Liên kết Họp', visibility: 'org' });
    const link = await createPortalLink('member', proj.projectId, 'Cổng liên kết họp');
    const save = (sourceMeetingId: string) =>
      exec<ProjectPortalUpdateMutateResult>('member', 'projects.portal.update.save_draft', {
        portalLinkId: link.link.id,
        title: 'Cập nhật CANARY-LIEN-KET',
        bodyMd: 'Nội dung CANARY-LIEN-KET lấy từ cuộc họp.',
        aiAssisted: true,
        sourceMeetingId,
      });
    const own = await seedMeeting({ title: 'Họp của tôi' });
    const orgWide = await seedMeeting({ title: 'Họp cả công ty', recorder: 'otherMember', visibility: 'org' });
    const privateOfOther = await seedMeeting({ title: 'Họp riêng của người khác', recorder: 'otherMember', visibility: 'attendees' });
    const gone = await seedMeeting({ title: 'Họp sắp xóa' });

    expect((await save(own)).update.status).toBe('draft');
    expect((await save(orgWide)).update.status).toBe('draft');

    // A meeting the writer cannot read, or that does not exist, is refused as the meeting is: the same answer for each, nothing saved.
    const count = async () =>
      Number(
        (await sqlAdmin<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_projects.portal_update WHERE org_id = $1 AND portal_link_id = $2`, [orgId, link.link.id])).rows[0]?.n ?? '0',
      );
    const before = await count();
    expect(await refuses(save(privateOfOther))).toBe('MEETING_NOT_FOUND');
    expect(await refuses(save(randomUUID()))).toBe('MEETING_NOT_FOUND');
    // A draft made after its meeting was deleted would keep its text for good: the save is refused.
    await exec('member', 'meetings.meeting.delete', { meetingId: gone });
    expect(await refuses(save(gone))).toBe('MEETING_NOT_FOUND');
    expect(await count()).toBe(before);
  });

  it('a draft whose source meeting is gone or unreadable is not published, whatever the order of the save and the delete; a hand-made draft, a readable source and a published update are unaffected (#7286)', async () => {
    const proj = await exec<{ projectId: string }>('member', 'projects.project.create', { name: 'Dự án Xuất bản Họp', visibility: 'org' });
    const link = await createPortalLink('member', proj.projectId, 'Cổng xuất bản họp');
    const save = (extra: Record<string, unknown> = {}) =>
      exec<ProjectPortalUpdateMutateResult>('member', 'projects.portal.update.save_draft', {
        portalLinkId: link.link.id,
        title: 'Cập nhật CANARY-XUAT-BAN',
        bodyMd: 'Nội dung CANARY-XUAT-BAN.',
        aiAssisted: false,
        ...extra,
      });
    const publish = (who: string, updateId: string) => publishUpdate<ProjectPortalUpdateMutateResult>(who, updateId);
    const status = async (updateId: string) =>
      (await sqlAdmin<{ status: string }>(`SELECT status FROM ludy_projects.portal_update WHERE org_id = $1 AND id = $2`, [orgId, updateId])).rows[0]?.status;
    const link2 = async (updateId: string, meetingId: string) =>
      sqlAdmin(`UPDATE ludy_projects.portal_update SET source_meeting_id = $3 WHERE org_id = $1 AND id = $2`, [orgId, updateId, meetingId]);

    const live = await seedMeeting({ title: 'Họp còn nguyên' });
    const privateOfOther = await seedMeeting({ title: 'Họp riêng của người khác', recorder: 'otherMember', visibility: 'attendees' });

    // A draft made from a readable meeting is published; a hand-made one is too.
    const fromLive = await save({ sourceMeetingId: live });
    expect((await publish('member', fromLive.update.id)).update.status).toBe('published');
    const byHand = await save();
    expect((await publish('member', byHand.update.id)).update.status).toBe('published');

    // The save raced a delete and kept its text: here the draft is linked, by hand, to a meeting that is not there (the state the race leaves). It is refused, and stays a draft with its text.
    const raced = await save({ sourceMeetingId: live });
    await link2(raced.update.id, randomUUID());
    expect(await refuses(publish('member', raced.update.id))).toBe('PORTAL_UPDATE_SOURCE_GONE');
    expect(await status(raced.update.id)).toBe('draft');
    // Saving it again, with the same text or a rewritten one, keeps its link and it is still refused (#7593: a rewrite no longer unlinks, only a cleared draft does).
    const racedLinked = (await sqlAdmin<{ source_meeting_id: string | null }>(`SELECT source_meeting_id FROM ludy_projects.portal_update WHERE org_id = $1 AND id = $2`, [orgId, raced.update.id])).rows[0]?.source_meeting_id;
    expect(racedLinked).not.toBeNull();
    await save({ updateId: raced.update.id });
    expect(await refuses(publish('member', raced.update.id))).toBe('PORTAL_UPDATE_SOURCE_GONE');
    await save({ updateId: raced.update.id, bodyMd: 'Nội dung CANARY-XUAT-BAN viết lại.' });
    expect((await sqlAdmin<{ source_meeting_id: string | null }>(`SELECT source_meeting_id FROM ludy_projects.portal_update WHERE org_id = $1 AND id = $2`, [orgId, raced.update.id])).rows[0]?.source_meeting_id).toBe(racedLinked);
    expect(await refuses(publish('member', raced.update.id))).toBe('PORTAL_UPDATE_SOURCE_GONE');
    expect(await status(raced.update.id)).toBe('draft');

    // The recorder deletes the meeting through the command after the save: the clear marks the draft, and the publish is refused as before.
    const doomed = await seedMeeting({ title: 'Họp sẽ bị xóa sau khi lưu' });
    const afterDelete = await save({ sourceMeetingId: doomed });
    await exec('member', 'meetings.meeting.delete', { meetingId: doomed });
    expect(await refuses(publish('member', afterDelete.update.id))).toBe('PORTAL_UPDATE_SOURCE_GONE');

    // A publisher who cannot read the source (another member's private meeting) is refused as for a deleted one: the meeting's own answer does not tell them apart.
    const unreadable = await save({ sourceMeetingId: live });
    await link2(unreadable.update.id, privateOfOther);
    expect(await refuses(publish('member', unreadable.update.id))).toBe('PORTAL_UPDATE_SOURCE_GONE');
    expect(await status(unreadable.update.id)).toBe('draft');
    // A draft whose source is still readable keeps its link when its text is changed (it still goes with its meeting).
    const kept = await save({ sourceMeetingId: live });
    await save({ updateId: kept.update.id, bodyMd: 'Nội dung CANARY-XUAT-BAN đã sửa.' });
    expect((await sqlAdmin<{ source_meeting_id: string | null }>(`SELECT source_meeting_id FROM ludy_projects.portal_update WHERE org_id = $1 AND id = $2`, [orgId, kept.update.id])).rows[0]?.source_meeting_id).toBe(live);

    // An update already published is returned as it is, even when its meeting is gone later: a retried publish stays harmless.
    await link2(fromLive.update.id, randomUUID());
    expect((await publish('member', fromLive.update.id)).update.status).toBe('published');
  });

  // #7593 (option B, approved by the Meetings PO standing in for the Projects PO): a rewrite never unlinks a draft made from a meeting, so the draft still goes with the meeting when the recorder deletes it, whoever rewrote it.
  it('a rewrite of a draft made from a private meeting keeps its link: the writer who cannot read the meeting cannot publish it, the recorder can, and the meeting\'s delete still clears its text; the Meetings app being off keeps the link too; clearing still unlinks (#7593)', async () => {
    const MARK = '[đã xóa]';
    const proj = await exec<{ projectId: string }>('member', 'projects.project.create', { name: 'Dự án Giữ Liên Kết', visibility: 'org' });
    const link = await createPortalLink('member', proj.projectId, 'Cổng giữ liên kết');
    const linkOf = async (updateId: string) =>
      (await sqlAdmin<{ source_meeting_id: string | null; title: string; body_md: string; status: string }>(`SELECT source_meeting_id, title, body_md, status FROM ludy_projects.portal_update WHERE org_id = $1 AND id = $2`, [orgId, updateId])).rows[0]!;
    // The recorder (the owner) writes a draft from their own attendees-only meeting; the link's creator ('member') cannot read that meeting.
    const draftFromPrivate = async (title: string) => {
      const meetingId = await seedMeeting({ title, recorder: 'owner', visibility: 'attendees' });
      const made = await exec<ProjectPortalUpdateMutateResult>('owner', 'projects.portal.update.save_draft', {
        portalLinkId: link.link.id,
        title: 'Cập nhật CANARY-GIU-LIEN-KET',
        bodyMd: 'Nội dung CANARY-GIU-LIEN-KET từ họp riêng.',
        aiAssisted: false,
        sourceMeetingId: meetingId,
      });
      return { meetingId, updateId: made.update.id };
    };
    const rewrite = (who: string, updateId: string, extra: Record<string, unknown> = {}) =>
      exec<ProjectPortalUpdateMutateResult>(who, 'projects.portal.update.save_draft', {
        portalLinkId: link.link.id,
        updateId,
        title: 'Tiêu đề do người viết sửa',
        bodyMd: 'Nội dung CANARY-GIU-LIEN-KET.',
        aiAssisted: false,
        ...extra,
      });
    const publish = (who: string, updateId: string) => publishUpdate<ProjectPortalUpdateMutateResult>(who, updateId);

    // 1. A writer who cannot read the meeting rewrites the title: the link stays; their publish is refused as it is today; the recorder's publish succeeds.
    const one = await draftFromPrivate('Họp riêng một');
    await rewrite('member', one.updateId);
    expect((await linkOf(one.updateId)).source_meeting_id).toBe(one.meetingId);
    expect(await refuses(publish('member', one.updateId))).toBe('PORTAL_UPDATE_SOURCE_GONE');
    expect((await linkOf(one.updateId)).status).toBe('draft');
    expect((await publish('owner', one.updateId)).update.status).toBe('published');

    // 2. The recorder deletes the meeting after that rewrite: the draft's text is cleared, the erasure guarantee holds.
    const two = await draftFromPrivate('Họp riêng hai');
    await rewrite('member', two.updateId);
    await exec('owner', 'meetings.meeting.delete', { meetingId: two.meetingId });
    expect(await linkOf(two.updateId)).toMatchObject({ title: MARK, body_md: MARK, status: 'draft' });

    // 3. Rewriting while the Meetings app is off keeps the link too (the meeting's answer is not_installed); publish refuses as today.
    const three = await draftFromPrivate('Họp riêng ba');
    await exec('owner', 'kernel.org.set_app', { module: 'meetings', enabled: false });
    try {
      await rewrite('member', three.updateId);
      expect((await linkOf(three.updateId)).source_meeting_id).toBe(three.meetingId);
      expect(await refuses(publish('member', three.updateId))).toBe('PORTAL_UPDATE_SOURCE_GONE');
    } finally {
      await exec('owner', 'kernel.org.set_app', { module: 'meetings', enabled: true });
    }

    // 4. Clearing the draft still unlinks it: a cleared draft (the mark in title and body) that is saved again is the saver's own.
    const four = await draftFromPrivate('Họp riêng bốn');
    await exec('owner', 'meetings.meeting.delete', { meetingId: four.meetingId });
    expect(await linkOf(four.updateId)).toMatchObject({ title: MARK, body_md: MARK });
    await rewrite('member', four.updateId, { title: 'Viết lại hoàn toàn', bodyMd: 'Nội dung mới của người viết.' });
    expect((await linkOf(four.updateId)).source_meeting_id).toBeNull();
    expect((await publish('member', four.updateId)).update.status).toBe('published');
  });
  it('clears meeting-linked portal drafts on owner delete, transcript redaction, text retention shred, and shred replay (#7598)', async () => {
    const MARK = '[đã xóa]';
    const proj = await exec<{ projectId: string }>('member', 'projects.project.create', {
      name: 'Dự án Dọn Bản Nháp',
      visibility: 'org',
    });
    const link = await createPortalLink('member', proj.projectId, 'Cổng dọn bản nháp');

    const saveDraft = (meetingId: string, label: string) =>
      exec<ProjectPortalUpdateMutateResult>('member', 'projects.portal.update.save_draft', {
        portalLinkId: link.link.id,
        title: `Tiêu đề CANARY-${label}`,
        bodyMd: `Nội dung CANARY-${label} lấy từ cuộc họp.`,
        aiAssisted: true,
        sourceMeetingId: meetingId,
      });

    const draftRow = async (updateId: string, targetOrg = orgId) =>
      (
        await sqlAdmin<{
          id: string;
          title: string;
          body_md: string;
          status: string;
          source_meeting_id: string | null;
          created_by: string;
        }>(
          `SELECT id, title, body_md, status, source_meeting_id, created_by
             FROM ludy_projects.portal_update
            WHERE org_id = $1 AND id = $2`,
          [targetOrg, updateId],
        )
      ).rows[0];

    // a) Owner compliance delete of a meeting recorded by member.
    const ownerDelMeeting = await seedMeeting({ title: 'Họp bị owner xóa', recorder: 'member' });
    const ownerDelDraft = await saveDraft(ownerDelMeeting, 'OWNER-DEL');
    await runtime.execute(
      'meetings.meeting.owner_delete',
      { meetingId: ownerDelMeeting },
      { actor: { ...asUser('owner'), aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) }, orgId, idempotencyKey: randomUUID() },
    );
    expect(await draftRow(ownerDelDraft.update.id)).toEqual({
      id: ownerDelDraft.update.id,
      title: MARK,
      body_md: MARK,
      status: 'draft',
      source_meeting_id: ownerDelMeeting,
      created_by: users.member,
    });

    // b) Transcript segment redaction by the recorder.
    const redactMeeting = await seedMeeting({ title: 'Họp bị che đoạn ghi', recorder: 'member' });
    await sqlAdmin(
      `INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage)
       VALUES ($1, $2, $3, 0, 10, 'S1', 'Gọi 0987 654 321 để chốt tiến độ.', 'draft')`,
      [orgId, randomUUID(), redactMeeting],
    );
    const redactDraft = await saveDraft(redactMeeting, 'REDACT');
    const scan = await ask<TranscriptRedactCandidates>('member', 'meetings.transcript.redact_candidates', {
      meetingId: redactMeeting,
    });
    expect(scan.candidates.length).toBeGreaterThanOrEqual(1);
    await exec('member', 'meetings.transcript.redact', {
      meetingId: redactMeeting,
      confirmed: true,
      items: scan.candidates.map((c) => ({
        surface: c.surface,
        targetId: c.targetId,
        decisionIndex: c.decisionIndex,
        kind: c.kind,
        startPos: c.startPos,
        version: c.version,
      })),
    });
    expect(await draftRow(redactDraft.update.id)).toEqual({
      id: redactDraft.update.id,
      title: MARK,
      body_md: MARK,
      status: 'draft',
      source_meeting_id: redactMeeting,
      created_by: users.member,
    });

    // c) Text retention shred by the worker (ludy_worker + SYSTEM actor).
    const shredMeeting = await seedMeeting({ title: 'Họp hết hạn lưu chữ', recorder: 'member' });
    const shredDraft = await saveDraft(shredMeeting, 'SHRED');
    await sqlAdmin(
      'UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 1 WHERE org_id = $1 AND id = $2',
      [orgId, shredMeeting],
    );
    expect(
      await worker.execute('meetings.retention.shred', { meetingId: shredMeeting, kind: 'text' }, { actor: SYSTEM, orgId }),
    ).toMatchObject({ applied: true });
    expect(await draftRow(shredDraft.update.id)).toEqual({
      id: shredDraft.update.id,
      title: MARK,
      body_md: MARK,
      status: 'draft',
      source_meeting_id: shredMeeting,
      created_by: users.member,
    });

    // d) Archive shred replay by the worker (ludy_worker + SYSTEM actor).
    const replayMeeting = await seedMeeting({ title: 'Họp chạy lại shred', recorder: 'member' });
    const replayDraft = await saveDraft(replayMeeting, 'REPLAY');
    expect(
      await worker.execute('meetings.shred.replay', { meetingId: replayMeeting }, { actor: SYSTEM, orgId }),
    ).toMatchObject({ deleted: true });
    expect(await draftRow(replayDraft.update.id)).toEqual({
      id: replayDraft.update.id,
      title: MARK,
      body_md: MARK,
      status: 'draft',
      source_meeting_id: replayMeeting,
      created_by: users.member,
    });
  });

  it('clears a private-project draft when a non-member recorder deletes the meeting and leaves foreign-org drafts with the same source_meeting_id untouched (#7598)', async () => {
    const MARK = '[đã xóa]';
    const draftRow = async (updateId: string, targetOrg = orgId) =>
      (
        await sqlAdmin<{
          id: string;
          title: string;
          body_md: string;
          status: string;
          source_meeting_id: string | null;
          created_by: string;
        }>(
          `SELECT id, title, body_md, status, source_meeting_id, created_by
             FROM ludy_projects.portal_update
            WHERE org_id = $1 AND id = $2`,
          [targetOrg, updateId],
        )
      ).rows[0];

    // e) Private-project draft cleared by a non-member recorder via SECURITY DEFINER meeting_copies_clear.
    const privateProj = await exec<{ projectId: string }>('owner', 'projects.project.create', {
      name: 'Dự án Riêng Tư Xóa Nháp',
      visibility: 'private',
    });
    const privateLink = await createPortalLink('owner', privateProj.projectId, 'Cổng riêng tư owner');
    const orgVisibleMeeting = await seedMeeting({
      title: 'Họp công khai do member ghi',
      recorder: 'member',
      visibility: 'org',
    });
    const privateDraft = await exec<ProjectPortalUpdateMutateResult>('owner', 'projects.portal.update.save_draft', {
      portalLinkId: privateLink.link.id,
      title: 'Bản nháp riêng CANARY-PRIVATE',
      bodyMd: 'Nội dung riêng CANARY-PRIVATE từ cuộc họp.',
      aiAssisted: false,
      sourceMeetingId: orgVisibleMeeting,
    });
    await exec('member', 'meetings.meeting.delete', { meetingId: orgVisibleMeeting });
    expect(await draftRow(privateDraft.update.id)).toEqual({
      id: privateDraft.update.id,
      title: MARK,
      body_md: MARK,
      status: 'draft',
      source_meeting_id: orgVisibleMeeting,
      created_by: users.owner,
    });

    // f) Foreign-org same-source_meeting_id isolation.
    const org1Proj = await exec<{ projectId: string }>('member', 'projects.project.create', {
      name: 'Dự án Cách Ly Org1',
      visibility: 'org',
    });
    const org1Link = await createPortalLink('member', org1Proj.projectId, 'Cổng cách ly org1');
    const sharedMeetingId = await seedMeeting({ title: 'Họp org1 trùng UUID', recorder: 'member', visibility: 'org' });
    const org1Draft = await exec<ProjectPortalUpdateMutateResult>('member', 'projects.portal.update.save_draft', {
      portalLinkId: org1Link.link.id,
      title: 'Bản nháp org1 CANARY-ORG1',
      bodyMd: 'Nội dung org1 CANARY-ORG1.',
      aiAssisted: false,
      sourceMeetingId: sharedMeetingId,
    });

    const org2Id = (await createOrg(runtime, asUser('owner'), 'Công ty Ngoại Lai Portal')).orgId;
    try {
      const org2Proj = await runtime.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Dự án Ngoại Lai', visibility: 'org' },
        { actor: asUser('owner'), orgId: org2Id, idempotencyKey: randomUUID() },
      );
      const org2Link = await runtime.execute<ProjectPortalLinkMutateResult>(
        'projects.portal.link.create',
        {
          projectId: org2Proj.projectId,
          label: 'Cổng ngoại lai',
          expiresInDays: 30,
          tokenHash: tokenSha256(randomBytes(32).toString('base64url')),
        },
        { actor: asUser('owner'), orgId: org2Id, idempotencyKey: randomUUID() },
      );
      await sqlAdmin(
        `INSERT INTO ludy_meetings.meeting
           (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
         VALUES
           ($1, $2, 'Họp org2 cùng UUID', 'vi', '2026-10-15T03:00:00Z', '2026-10-15T03:30:00Z', 1800, $3, 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
        [org2Id, sharedMeetingId, users.owner],
      );
      const org2Draft = await runtime.execute<ProjectPortalUpdateMutateResult>(
        'projects.portal.update.save_draft',
        {
          portalLinkId: org2Link.link.id,
          title: 'Bản nháp org2 CANARY-ORG2',
          bodyMd: 'Nội dung org2 CANARY-ORG2 phải còn nguyên.',
          aiAssisted: false,
          sourceMeetingId: sharedMeetingId,
        },
        { actor: asUser('owner'), orgId: org2Id, idempotencyKey: randomUUID() },
      );

      await exec('member', 'meetings.meeting.delete', { meetingId: sharedMeetingId });

      expect(await draftRow(org1Draft.update.id, orgId)).toEqual({
        id: org1Draft.update.id,
        title: MARK,
        body_md: MARK,
        status: 'draft',
        source_meeting_id: sharedMeetingId,
        created_by: users.member,
      });
      expect(await draftRow(org2Draft.update.id, org2Id)).toEqual({
        id: org2Draft.update.id,
        title: 'Bản nháp org2 CANARY-ORG2',
        body_md: 'Nội dung org2 CANARY-ORG2 phải còn nguyên.',
        status: 'draft',
        source_meeting_id: sharedMeetingId,
        created_by: users.owner,
      });
    } finally {
      await sqlAdmin('DELETE FROM ludy_projects.portal_update WHERE org_id = $1', [org2Id]);
      await sqlAdmin('DELETE FROM ludy_projects.portal_link WHERE org_id = $1', [org2Id]);
      await sqlAdmin('DELETE FROM ludy_projects.project WHERE org_id = $1', [org2Id]);
      await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = $1', [org2Id]);
    }
  });

  it('fails closed on revoked vy.use with ai.reason = paused and 0 model calls while keeping deterministic AI-off draft (#10258)', async () => {
    const proj = await exec<{ projectId: string }>('member', 'projects.project.create', {
      name: 'Dự án Gate Vy Portal',
      visibility: 'org',
    });
    const link = await createPortalLink('member', proj.projectId, 'Cổng Gate Vy');
    const meetingId = await seedMeeting({ title: 'Họp kiểm tra vy.use', recorder: 'member' });
    const unpublishedMeetingId = await seedMeeting({ title: 'Họp chưa xuất bản vy.use', recorder: 'member' });
    await exec('member', 'meetings.link.add', { meetingId, kind: 'project', targetId: proj.projectId });
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_result (org_id, id, meeting_id, summary, decisions, feature, stage, tainted)
       VALUES ($1, $2, $3, 'Tóm tắt công việc đã xong.', '["Chốt kế hoạch triển khai"]'::jsonb, 'manual', 'published', false)`,
      [orgId, randomUUID(), meetingId],
    );

    const allowedBefore = await ask<MeetingPortalUpdateSource>('member', 'meetings.portal_update.source', { meetingId });
    expect(allowedBefore.ai).toEqual({ enabled: true, reason: null, estimate: null });

    await exec('owner', 'kernel.member.permission.set', {
      userId: users.member,
      permission: 'vy.use',
      allowed: false,
    });
    try {
      const revokedSource = await ask<MeetingPortalUpdateSource>('member', 'meetings.portal_update.source', {
        meetingId,
      });
      expect(revokedSource.hasPublishedMinutes).toBe(true);
      expect(revokedSource.ai).toEqual({ enabled: false, reason: 'paused', estimate: null });
      expect(revokedSource.defaultDraft).not.toBeNull();
      expect(revokedSource.defaultDraft?.bodyMd).toContain('Chốt kế hoạch triển khai');

      const unpublishedSource = await ask<MeetingPortalUpdateSource>('member', 'meetings.portal_update.source', {
        meetingId: unpublishedMeetingId,
      });
      expect(unpublishedSource.hasPublishedMinutes).toBe(false);
      expect(unpublishedSource.ai).toEqual({ enabled: false, reason: 'paused', estimate: null });

      let modelCalls = 0;
      const cfg = { baseURL: 'http://127.0.0.1:0/v1', apiKey: 'test', model: 'test-model' };
      const spyReader = new InboxReader(cfg, {
        meetingPortalUpdateDraft: async () => {
          modelCalls += 1;
          return {
            output: { title: 'Should not run', bodyMd: 'Should not run' },
            usage: { inputTokens: 10, outputTokens: 10 },
          };
        },
      });
      const ai = meetingPortalUpdateAi(spyReader, new DraftBudget({ perUserPerMinute: 5, perOrgPerMinute: 10 }), {
        inputPerMTok: '1.00',
        outputPerMTok: '2.00',
      });
      const enriched = enrichMeetingPortalUpdateSource(ai, revokedSource);
      expect(enriched.ai).toEqual({ enabled: false, reason: 'paused', estimate: null });
      expect(
        await draftMeetingPortalUpdateWithVy(ai, orgId, users.member!, enriched, { portalLinkId: link.link.id }),
      ).toEqual({ ai: 'paused', title: null, bodyMd: null, tainted: true });
      expect(modelCalls).toBe(0);
    } finally {
      await exec('owner', 'kernel.member.permission.set', {
        userId: users.member,
        permission: 'vy.use',
        allowed: null,
      });
    }
  });

  it('clamps oversized decisions and surrogate-pair strings safely without ZodError and filters trailing contacts past UTF-16 index 300 (#10258)', async () => {
    const proj = await exec<{ projectId: string }>('member', 'projects.project.create', {
      name: 'Dự án Emoji',
      visibility: 'org',
    });
    const link = await createPortalLink('member', proj.projectId, 'Cổng Emoji');
    // Valid Postgres rows (code-point lengths within SQL CHECK bounds) whose UTF-16 code unit lengths exceed Zod maxes.
    const emojiProjectName = `p${'🚀'.repeat(120)}`;
    const emojiLinkLabel = `l${'🔗'.repeat(70)}`;
    await sqlAdmin(
      `UPDATE ludy_projects.project SET name = $3 WHERE org_id = $1 AND id = $2`,
      [orgId, proj.projectId, emojiProjectName],
    );
    await sqlAdmin(
      `UPDATE ludy_projects.portal_link SET label = $3 WHERE org_id = $1 AND id = $2`,
      [orgId, link.link.id, emojiLinkLabel],
    );

    const emojiMeetingTitle = `m${'😀'.repeat(160)}`;
    const meetingId = await seedMeeting({ title: emojiMeetingTitle, recorder: 'member' });
    await exec('member', 'meetings.link.add', { meetingId, kind: 'project', targetId: proj.projectId });

    const longSummary = `s${'😀'.repeat(4100)}`;
    const longAsciiDecision = 'd'.repeat(650);
    const longEmojiDecision = `y${'🚀'.repeat(260)}`;
    // 10 decisions (1 ASCII + 9 emoji) also push raw deterministic bodyMd past 4000 UTF-16 code units while staying under 4000 code points.
    const rawDecisions = [longAsciiDecision, ...Array.from({ length: 9 }, () => longEmojiDecision)];
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_result (org_id, id, meeting_id, summary, decisions, feature, stage, tainted)
       VALUES ($1, $2, $3, $4, $5::jsonb, 'manual', 'published', false)`,
      [orgId, randomUUID(), meetingId, longSummary, JSON.stringify(rawDecisions)],
    );

    const cleanEmojiItem = `a${'🎯'.repeat(160)}`;
    const trailingPhoneItem = `${'🎯'.repeat(155)} gọi 0912345678`;
    const trailingEmailItem = `${'🎯'.repeat(155)} gửi ceo@acme.example`;
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, when_drafted, when_parsed, transcript_seconds, stage, status, flags, tainted) VALUES
         ($1, $2, $3, $4, 'An', '20/10', '2026-10-20', 10, 'published', 'accepted', '[]'::jsonb, false),
         ($1, $5, $3, $6, 'An', '21/10', '2026-10-21', 20, 'published', 'accepted', '[]'::jsonb, false),
         ($1, $7, $3, $8, 'An', '22/10', '2026-10-22', 30, 'published', 'accepted', '[]'::jsonb, false)`,
      [orgId, randomUUID(), meetingId, cleanEmojiItem, randomUUID(), trailingPhoneItem, randomUUID(), trailingEmailItem],
    );

    const source = await ask<MeetingPortalUpdateSource>('member', 'meetings.portal_update.source', { meetingId });
    expect(source.hasPublishedMinutes).toBe(true);
    expect(source.minutes).not.toBeNull();
    expect(source.defaultDraft).not.toBeNull();

    // Leading ASCII char places a high surrogate right at the UTF-16 cut boundary, verifying surrogate-safe clamping.
    expect(source.minutes!.title.length).toBe(299);
    expect(hasLoneSurrogate(source.minutes!.title)).toBe(false);
    expect(source.minutes!.summary.length).toBe(7999);
    expect(hasLoneSurrogate(source.minutes!.summary)).toBe(false);
    expect(source.minutes!.decisions).toHaveLength(10);
    expect(source.minutes!.decisions[0]!.length).toBe(500);
    expect(source.minutes!.decisions[1]!.length).toBe(499);
    expect(hasLoneSurrogate(source.minutes!.decisions[1]!)).toBe(false);

    // Only the clean item survives; both items with trailing contact details past UTF-16 index 300 are excluded before truncation.
    expect(source.minutes!.items).toHaveLength(1);
    expect(source.minutes!.items[0]!.title.length).toBe(299);
    expect(hasLoneSurrogate(source.minutes!.items[0]!.title)).toBe(false);

    expect(source.projects).toHaveLength(1);
    expect(source.projects[0]!.projectName.length).toBe(199);
    expect(hasLoneSurrogate(source.projects[0]!.projectName)).toBe(false);
    expect(source.projects[0]!.links).toHaveLength(1);
    expect(source.projects[0]!.links[0]!.label.length).toBe(119);
    expect(hasLoneSurrogate(source.projects[0]!.links[0]!.label)).toBe(false);

    expect(source.defaultDraft!.title.length).toBeLessThanOrEqual(200);
    expect(hasLoneSurrogate(source.defaultDraft!.title)).toBe(false);
    expect(source.defaultDraft!.bodyMd.length).toBeGreaterThanOrEqual(3998);
    expect(source.defaultDraft!.bodyMd.length).toBeLessThanOrEqual(4000);
    expect(hasLoneSurrogate(source.defaultDraft!.bodyMd)).toBe(false);

    const serialized = JSON.stringify(source);
    expect(serialized).not.toContain('0912345678');
    expect(serialized).not.toContain('ceo@acme.example');
  });

  it('does not starve clean accepted action items behind 16+ contact-bearing or blank rows (#10258)', async () => {
    const meetingId = await seedMeeting({ title: 'Họp kiểm tra giới hạn đầu việc', recorder: 'member' });
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_result (org_id, id, meeting_id, summary, decisions, feature, stage, tainted)
       VALUES ($1, $2, $3, 'Tóm tắt họp đầu việc', '[]'::jsonb, 'manual', 'published', false)`,
      [orgId, randomUUID(), meetingId],
    );

    for (let i = 1; i <= 16; i += 1) {
      await sqlAdmin(
        `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, when_drafted, transcript_seconds, stage, status, flags, tainted)
         VALUES ($1, $2, $3, $4, 'An', '', $5, 'published', 'accepted', '[]'::jsonb, false)`,
        [orgId, randomUUID(), meetingId, `Gọi 0912345678 chốt mục nội bộ ${i}`, i],
      );
    }
    for (let i = 17; i <= 18; i += 1) {
      await sqlAdmin(
        `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, when_drafted, transcript_seconds, stage, status, flags, tainted)
         VALUES ($1, $2, $3, '   ', 'An', '', $4, 'published', 'accepted', '[]'::jsonb, false)`,
        [orgId, randomUUID(), meetingId, i],
      );
    }
    for (let i = 1; i <= 17; i += 1) {
      await sqlAdmin(
        `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, when_drafted, transcript_seconds, stage, status, flags, tainted)
         VALUES ($1, $2, $3, $4, 'An', '', $5, 'published', 'accepted', '[]'::jsonb, false)`,
        [orgId, randomUUID(), meetingId, `Hạng mục sạch số ${i}`, 100 + i],
      );
    }

    const source = await ask<MeetingPortalUpdateSource>('member', 'meetings.portal_update.source', { meetingId });
    expect(source.minutes?.items).toHaveLength(15);
    expect(source.minutes?.items[0]?.title).toBe('Hạng mục sạch số 1');
    expect(source.minutes?.items[14]?.title).toBe('Hạng mục sạch số 15');
    // 16 unflagged contact-bearing items were held by the server guard and clamped to MEETING_PORTAL_UPDATE_ITEMS_MAX (15) (#13352).
    expect(source.defaultDraft?.leftOut).toEqual({ summary: true, lines: 15 });
    expect(JSON.stringify(source)).not.toContain('0912345678');

    // A meeting with no published meeting_result whose only published+accepted item is held by the server guard still reports hasPublishedMinutes and the withheld count (#13352).
    const heldOnlyMeetingId = await seedMeeting({ title: 'Họp chỉ có việc bị giữ', recorder: 'member' });
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, when_drafted, transcript_seconds, stage, status, flags, tainted)
       VALUES ($1, $2, $3, 'Gửi hợp đồng cho sales@acme.example', 'An', '', 1, 'published', 'accepted', '[]'::jsonb, false)`,
      [orgId, randomUUID(), heldOnlyMeetingId],
    );
    const heldOnlySource = await ask<MeetingPortalUpdateSource>('member', 'meetings.portal_update.source', {
      meetingId: heldOnlyMeetingId,
    });
    expect(heldOnlySource.hasPublishedMinutes).toBe(true);
    expect(heldOnlySource.minutes?.items).toEqual([]);
    expect(heldOnlySource.defaultDraft?.bodyMd).toBe('');
    expect(heldOnlySource.defaultDraft?.leftOut).toEqual({ summary: false, lines: 1 });
    expect(JSON.stringify(heldOnlySource)).not.toContain('sales@acme.example');
  });

  it('does not starve eligible portal projects behind 10+ archived, no-link, or private linked projects (#10258)', async () => {
    const meetingId = await seedMeeting({ title: 'Họp nhiều dự án liên kết', recorder: 'member' });
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_result (org_id, id, meeting_id, summary, decisions, feature, stage, tainted)
       VALUES ($1, $2, $3, 'Tóm tắt họp nhiều dự án', '["Chốt tiến độ"]'::jsonb, 'manual', 'published', false)`,
      [orgId, randomUUID(), meetingId],
    );

    let seq = 0;
    const linkProject = async (projectId: string, createdBy: string) => {
      seq += 1;
      await sqlAdmin(
        `INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, project_id, created_by, created_at)
         VALUES ($1, $2, $3, $4, now() - interval '1 hour' + ($5::int * interval '1 second'))`,
        [orgId, meetingId, projectId, createdBy, seq],
      );
    };

    // Temporarily lift the 1-project-per-meeting unique index in this isolated test DB to exercise multi-project loop pagination.
    await sqlAdmin('DROP INDEX IF EXISTS ludy_meetings.meeting_link_project_uq');
    try {
      // 4 projects with no portal links.
      for (let i = 1; i <= 4; i += 1) {
        const p = await exec<{ projectId: string }>('member', 'projects.project.create', {
          name: `Dự án không cổng ${i}`,
          visibility: 'org',
        });
        await linkProject(p.projectId, users.member!);
      }
      // 4 archived projects with portal links (!canWrite).
      for (let i = 1; i <= 4; i += 1) {
        const p = await exec<{ projectId: string }>('member', 'projects.project.create', {
          name: `Dự án lưu trữ ${i}`,
          visibility: 'org',
        });
        await createPortalLink('member', p.projectId, `Cổng lưu trữ ${i}`);
        await exec('member', 'projects.project.archive', { projectId: p.projectId });
        await linkProject(p.projectId, users.member!);
      }
      // 4 private projects owned by owner (unreadable by member).
      for (let i = 1; i <= 4; i += 1) {
        const p = await exec<{ projectId: string }>('owner', 'projects.project.create', {
          name: `Dự án riêng tư ${i}`,
          visibility: 'private',
        });
        await createPortalLink('owner', p.projectId, `Cổng riêng tư ${i}`);
        await linkProject(p.projectId, users.owner!);
      }

      // 11 eligible active projects with live manageable portal links; cap must return the first 10.
      const eligibleIds: string[] = [];
      for (let i = 1; i <= 11; i += 1) {
        const p = await exec<{ projectId: string }>('member', 'projects.project.create', {
          name: `Dự án đủ điều kiện ${i}`,
          visibility: 'org',
        });
        await createPortalLink('member', p.projectId, `Cổng hợp lệ ${i}`);
        await linkProject(p.projectId, users.member!);
        eligibleIds.push(p.projectId);
      }

      const source = await ask<MeetingPortalUpdateSource>('member', 'meetings.portal_update.source', { meetingId });
      expect(source.projects).toHaveLength(10);
      expect(source.projects.map((p) => p.projectId)).toEqual(eligibleIds.slice(0, 10));
    } finally {
      await sqlAdmin('DELETE FROM ludy_meetings.meeting_link WHERE org_id = $1 AND meeting_id = $2', [orgId, meetingId]);
      await sqlAdmin(
        'CREATE UNIQUE INDEX IF NOT EXISTS meeting_link_project_uq ON ludy_meetings.meeting_link (org_id, meeting_id) WHERE project_id IS NOT NULL',
      );
    }
  });

  it('skips projects.project.get for ineligible projects and breaks immediately on MODULE_OFF or uninstalled projects (#10258)', async () => {
    const noLinkProj = await exec<{ projectId: string }>('member', 'projects.project.create', {
      name: 'Dự án bỏ qua không cổng',
      visibility: 'org',
    });
    const archivedProj = await exec<{ projectId: string }>('member', 'projects.project.create', {
      name: 'Dự án bỏ qua lưu trữ',
      visibility: 'org',
    });
    await createPortalLink('member', archivedProj.projectId, 'Cổng lưu trữ bỏ qua');
    await exec('member', 'projects.project.archive', { projectId: archivedProj.projectId });

    const eligibleProj = await exec<{ projectId: string }>('member', 'projects.project.create', {
      name: 'Dự án hợp lệ duy nhất',
      visibility: 'org',
    });
    await createPortalLink('member', eligibleProj.projectId, 'Cổng hợp lệ duy nhất');

    const meetingId = await seedMeeting({ title: 'Họp kiểm tra short-circuit', recorder: 'member' });
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_result (org_id, id, meeting_id, summary, decisions, feature, stage, tainted)
       VALUES ($1, $2, $3, 'Tóm tắt short-circuit', '["Chốt short-circuit"]'::jsonb, 'manual', 'published', false)`,
      [orgId, randomUUID(), meetingId],
    );
    const orderedIds = [noLinkProj.projectId, archivedProj.projectId, eligibleProj.projectId];
    const wrapProjectQuery = (
      q: (typeof projectsQueries)[number],
      handler: (typeof projectsQueries)[number]['handler'],
    ): (typeof projectsQueries)[number] => ({ ...q, handler });

    await sqlAdmin('DROP INDEX IF EXISTS ludy_meetings.meeting_link_project_uq');
    try {
      for (let i = 0; i < orderedIds.length; i += 1) {
        await sqlAdmin(
          `INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, project_id, created_by, created_at)
           VALUES ($1, $2, $3, $4, now() - interval '1 hour' + ($5::int * interval '1 second'))`,
          [orgId, meetingId, orderedIds[i], users.member, i + 1],
        );
      }

      // 1. Verify projects.project.get is skipped for no-link and !canWrite (archived) projects.
      const linkListCalls: string[] = [];
      const projectGetCalls: string[] = [];
      const spyRuntime = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...meetingsCommands, ...projectsCommands],
        queries: [
          ...kernelQueries({ inboundDomain: null }),
          ...meetingsQueries,
          ...projectsQueries.map((q) => {
            if (q.name === 'projects.portal.link.list') {
              return wrapProjectQuery(q, (ctx, input, sink) => {
                linkListCalls.push((input as { projectId: string }).projectId);
                return q.handler(ctx, input, sink);
              });
            }
            if (q.name === 'projects.project.get') {
              return wrapProjectQuery(q, (ctx, input, sink) => {
                projectGetCalls.push((input as { id: string }).id);
                return q.handler(ctx, input, sink);
              });
            }
            return q;
          }),
        ],
      });
      const spySource = await spyRuntime.query<MeetingPortalUpdateSource>(
        'meetings.portal_update.source',
        { meetingId },
        { actor: asUser('member'), orgId },
      );
      expect(spySource.projects.map((p) => p.projectId)).toEqual([eligibleProj.projectId]);
      expect(linkListCalls).toEqual(orderedIds);
      expect(projectGetCalls).toEqual([eligibleProj.projectId]);

      // 2. Verify MODULE_OFF breaks out of the loop on the very first linked project with 0 project.get calls.
      let moduleOffListCalls = 0;
      let moduleOffGetCalls = 0;
      const moduleOffSpyRuntime = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...meetingsCommands, ...projectsCommands],
        queries: [
          ...kernelQueries({ inboundDomain: null }),
          ...meetingsQueries,
          ...projectsQueries.map((q) => {
            if (q.name === 'projects.portal.link.list') {
              return wrapProjectQuery(q, async () => {
                moduleOffListCalls += 1;
                throw new DomainError('MODULE_OFF', 404, 'projects disabled');
              });
            }
            if (q.name === 'projects.project.get') {
              return wrapProjectQuery(q, async () => {
                moduleOffGetCalls += 1;
                throw new DomainError('MODULE_OFF', 404, 'projects disabled');
              });
            }
            return q;
          }),
        ],
      });
      const moduleOffSpySource = await moduleOffSpyRuntime.query<MeetingPortalUpdateSource>(
        'meetings.portal_update.source',
        { meetingId },
        { actor: asUser('member'), orgId },
      );
      expect(moduleOffSpySource.projects).toEqual([]);
      expect(moduleOffListCalls).toBe(1);
      expect(moduleOffGetCalls).toBe(0);

      // 3. End-to-end org app-gate MODULE_OFF (projects disabled for org) and not_installed (noProjectsRuntime).
      await exec('owner', 'kernel.org.set_app', { module: 'projects', enabled: false });
      try {
        const disabledSource = await ask<MeetingPortalUpdateSource>('member', 'meetings.portal_update.source', {
          meetingId,
        });
        expect(disabledSource.hasPublishedMinutes).toBe(true);
        expect(disabledSource.projects).toEqual([]);
        expect(disabledSource.defaultDraft?.bodyMd).toContain('Chốt short-circuit');
      } finally {
        await exec('owner', 'kernel.org.set_app', { module: 'projects', enabled: true });
      }

      const notInstalledSource = await noProjectsRuntime.query<MeetingPortalUpdateSource>(
        'meetings.portal_update.source',
        { meetingId },
        { actor: asUser('member'), orgId },
      );
      expect(notInstalledSource.hasPublishedMinutes).toBe(true);
      expect(notInstalledSource.projects).toEqual([]);
    } finally {
      await sqlAdmin('DELETE FROM ludy_meetings.meeting_link WHERE org_id = $1 AND meeting_id = $2', [orgId, meetingId]);
      await sqlAdmin(
        'CREATE UNIQUE INDEX IF NOT EXISTS meeting_link_project_uq ON ludy_meetings.meeting_link (org_id, meeting_id) WHERE project_id IS NOT NULL',
      );
    }
  });
});
