// SPDX-License-Identifier: AGPL-3.0-only
// Wave 18D Slice 1 (Refs #8655, #8654): Project Comms Quick Polls & Async Check-ins
// Real PostgreSQL 17 DB, RLS, authorization, CHECK constraint, and PDPL erasure tests.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  REDACTED_MARK,
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import type {
  PersonalDataErasure,
  PersonalDataResult,
  ProjectCommsChannelMutateResult,
  ProjectCommsCheckinCreateResult,
  ProjectCommsCheckinListResult,
  ProjectCommsMessageConvertToTaskResult,
  ProjectCommsMessageCreateResult,
  ProjectCommsMessageMutateResult,
  ProjectCommsPollCreateResult,
  ProjectCommsPollMutateResult,
  ProjectCommsThreadCreateResult,
  ProjectCommsThreadGetResult,
} from '@ludy/kernel-contract';
import { Runtime, type AgentActor } from '@ludy/kernel-runtime';
import { financeCommands } from '@ludy/mod-finance';
import {
  projectsCommands,
  projectsQueries,
  type ProjectCommsCheckinBlockerSummarySource,
} from '@ludy/mod-projects';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const ISSUER = 'ludy-auth';
const DAY = 24 * 60 * 60 * 1000;
const suite = ADMIN ? describe : describe.skip;

suite('projects wave 18D slice 1 comms quick polls & async check-ins (#8655)', () => {
  const dbName = `ludy_test_proj_comms_18d_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let workerUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function newPerson(tag: string) {
    const subject = randomUUID();
    const email = `${tag}-${randomUUID().slice(0, 8)}@comms-18d.test`;
    const userId = await upsertIdentity(db, { issuer: ISSUER, subject, email, name: `User ${tag}` });
    return { subject, email, userId };
  }

  const exec = <T>(userId: string, orgId: string, command: string, input: unknown, idempotencyKey = randomUUID()) =>
    rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey });

  const query = <T>(userId: string, orgId: string, name: string, input: unknown = {}) =>
    rt.query<T>(name, input, { actor: asUser(userId), orgId });

  async function inviteUser(
    ownerUserId: string,
    orgId: string,
    email: string,
    userId: string,
    role: 'admin' | 'member' | 'viewer' = 'member',
  ) {
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email, role },
      { actor: asMfa(ownerUserId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless('kernel.member.invite.accept', { token: inv.acceptPath.split('#')[1] }, { actor: asUser(userId) });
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
    const wUrl = new URL(adminUrl);
    wUrl.username = 'ludy_worker';
    wUrl.password = 'test-worker-pw';
    workerUrl = wUrl.toString();

    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createPool({ connectionString: workerUrl, max: 2 });
    db = createDb(pool);

    const rtOpts = { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' as const };
    rt = new Runtime(db, rtOpts).register({
      commands: [...kernelCommands, ...projectsCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...projectsCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('supports poll create (zero-setup & existing thread), single/multi-choice voting, close/reopen auth, and rejects invalid states', async () => {
    const owner = await newPerson('poll-owner');
    const manager = await newPerson('poll-manager');
    const memberA = await newPerson('poll-member-a');
    const memberB = await newPerson('poll-member-b');
    const org = await createOrg(rt, asUser(owner.userId), 'Poll Org');
    await inviteUser(owner.userId, org.orgId, manager.email, manager.userId, 'member');
    await inviteUser(owner.userId, org.orgId, memberA.email, memberA.userId, 'member');
    await inviteUser(owner.userId, org.orgId, memberB.email, memberB.userId, 'member');

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Du an Binh chon',
      ownerUserId: manager.userId,
    });

    // Reject PII / unsafe characters / 6+ digits inside option IDs
    await expect(
      exec(memberA.userId, org.orgId, 'projects.comms.poll.create', {
        projectId,
        question: 'ID không hợp lệ',
        options: [
          { id: 'user@example.com', label: 'A' },
          { id: 'opt-2', label: 'B' },
        ],
      }),
    ).rejects.toThrow();

    await expect(
      exec(memberA.userId, org.orgId, 'projects.comms.poll.create', {
        projectId,
        question: 'ID chứa số điện thoại',
        options: [
          { id: 'phone-0901234567', label: 'A' },
          { id: 'opt-2', label: 'B' },
        ],
      }),
    ).rejects.toThrow();

    // 1. Zero-setup poll create (omits channelId & threadId -> auto-creates #chung and thread)
    const created1 = await exec<ProjectCommsPollCreateResult>(memberA.userId, org.orgId, 'projects.comms.poll.create', {
      projectId,
      question: 'Chốt giờ họp sprint sáng thứ 2?',
      options: [{ label: '09:00' }, { label: '10:00' }, { id: 'noon', label: '11:30' }],
    });
    expect(created1.channelSlug).toBe('chung');
    expect(created1.poll).toEqual({
      allowMultiple: false,
      options: [
        { id: 'opt-1', voterIds: [] },
        { id: 'opt-2', voterIds: [] },
        { id: 'noon', voterIds: [] },
      ],
      closedAt: null,
      closedBy: null,
    });

    const initialDetail = await query<ProjectCommsThreadGetResult>(memberA.userId, org.orgId, 'projects.comms.thread.get', {
      projectId,
      threadId: created1.threadId,
    });
    expect(initialDetail.thread.title).toBe('Chốt giờ họp sprint sáng thứ 2?');
    expect(initialDetail.thread.messageCount).toBe(1);
    const createdMsg1 = initialDetail.messages.find((m) => m.id === created1.messageId);
    expect(createdMsg1?.scheduledFor).toBeNull();
    expect(createdMsg1?.publishedAt).toBeNull();
    expect(createdMsg1?.checkin).toBeNull();
    expect(createdMsg1?.poll).toEqual({
      question: 'Chốt giờ họp sprint sáng thứ 2?',
      allowMultiple: false,
      options: [
        { id: 'opt-1', label: '09:00', voterIds: [] },
        { id: 'opt-2', label: '10:00', voterIds: [] },
        { id: 'noon', label: '11:30', voterIds: [] },
      ],
      closedAt: null,
      closedBy: null,
    });
    expect(createdMsg1?.body).toContain('Chốt giờ họp sprint sáng thứ 2?');
    expect(createdMsg1?.body).toContain('11:30');

    // Duplicate option labels rejected
    await expect(
      exec(memberA.userId, org.orgId, 'projects.comms.poll.create', {
        projectId,
        question: 'Trùng lựa chọn',
        options: [{ label: 'Sáng' }, { label: 'sáng' }],
      }),
    ).rejects.toMatchObject({ code: 'COMMS_POLL_OPTION_DUPLICATE', status: 422 });

    // Non-delete message.update is rejected on structured poll messages
    await expect(
      exec(memberA.userId, org.orgId, 'projects.comms.message.update', {
        projectId,
        threadId: created1.threadId,
        messageId: created1.messageId,
        body: 'Sửa trực tiếp nội dung bình chọn',
      }),
    ).rejects.toMatchObject({ code: 'COMMS_STRUCTURED_MESSAGE_IMMUTABLE', status: 409 });

    // Single-choice voting: vote -> switch -> clear -> reject multi -> reject unknown
    const v1 = await exec<ProjectCommsPollMutateResult>(memberA.userId, org.orgId, 'projects.comms.poll.vote', {
      projectId,
      threadId: created1.threadId,
      messageId: created1.messageId,
      optionIds: ['opt-1', 'opt-1'],
    });
    expect(v1.poll.options.map((o) => o.voterIds)).toEqual([[memberA.userId], [], []]);

    // Switch choice atomically removes previous vote
    const v2 = await exec<ProjectCommsPollMutateResult>(memberA.userId, org.orgId, 'projects.comms.poll.vote', {
      projectId,
      threadId: created1.threadId,
      messageId: created1.messageId,
      optionIds: ['noon'],
    });
    expect(v2.poll.options.map((o) => o.voterIds)).toEqual([[], [], [memberA.userId]]);

    // Reject selecting > 1 option on single-choice poll
    await expect(
      exec(memberB.userId, org.orgId, 'projects.comms.poll.vote', {
        projectId,
        threadId: created1.threadId,
        messageId: created1.messageId,
        optionIds: ['opt-1', 'opt-2'],
      }),
    ).rejects.toMatchObject({ code: 'COMMS_POLL_SINGLE_CHOICE', status: 422 });

    // Reject unknown option ID
    await expect(
      exec(memberB.userId, org.orgId, 'projects.comms.poll.vote', {
        projectId,
        threadId: created1.threadId,
        messageId: created1.messageId,
        optionIds: ['missing-opt'],
      }),
    ).rejects.toMatchObject({ code: 'COMMS_POLL_OPTION_NOT_FOUND', status: 422 });

    // Clear vote with empty array
    const vCleared = await exec<ProjectCommsPollMutateResult>(memberA.userId, org.orgId, 'projects.comms.poll.vote', {
      projectId,
      threadId: created1.threadId,
      messageId: created1.messageId,
      optionIds: [],
    });
    expect(vCleared.poll.options.map((o) => o.voterIds)).toEqual([[], [], []]);

    // 2. Multi-choice poll inside existing thread
    const created2 = await exec<ProjectCommsPollCreateResult>(memberA.userId, org.orgId, 'projects.comms.poll.create', {
      projectId,
      threadId: created1.threadId,
      question: 'Chọn các khung giờ bạn rảnh?',
      options: [{ label: 'Thứ 3' }, { label: 'Thứ 4' }, { label: 'Thứ 5' }],
      allowMultiple: true,
    });
    expect(created2.threadId).toBe(created1.threadId);

    const multiVote = await exec<ProjectCommsPollMutateResult>(memberB.userId, org.orgId, 'projects.comms.poll.vote', {
      projectId,
      threadId: created1.threadId,
      messageId: created2.messageId,
      optionIds: ['opt-1', 'opt-3'],
    });
    expect(multiVote.poll.options.map((o) => o.voterIds)).toEqual([[memberB.userId], [], [memberB.userId]]);

    // 3. Close / reopen authorization: unrelated memberB gets 403, author (memberA) & project manager & org owner succeed
    await expect(
      exec(memberB.userId, org.orgId, 'projects.comms.poll.close', {
        projectId,
        threadId: created1.threadId,
        messageId: created1.messageId,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Author closes poll -> voting rejected
    const closedByAuthor = await exec<ProjectCommsPollMutateResult>(memberA.userId, org.orgId, 'projects.comms.poll.close', {
      projectId,
      threadId: created1.threadId,
      messageId: created1.messageId,
    });
    expect(closedByAuthor.poll.closedAt).not.toBeNull();
    expect(closedByAuthor.poll.closedBy).toBe(memberA.userId);

    await expect(
      exec(memberB.userId, org.orgId, 'projects.comms.poll.vote', {
        projectId,
        threadId: created1.threadId,
        messageId: created1.messageId,
        optionIds: ['opt-2'],
      }),
    ).rejects.toMatchObject({ code: 'COMMS_POLL_CLOSED', status: 409 });

    // Project manager (member role with project.owner_user_id === manager.userId) can reopen
    const reopenedByManager = await exec<ProjectCommsPollMutateResult>(
      manager.userId,
      org.orgId,
      'projects.comms.poll.close',
      {
        projectId,
        threadId: created1.threadId,
        messageId: created1.messageId,
        closed: false,
      },
    );
    expect(reopenedByManager.poll.closedAt).toBeNull();
    expect(reopenedByManager.poll.closedBy).toBeNull();

    // Org owner can close again
    const closedByOwner = await exec<ProjectCommsPollMutateResult>(owner.userId, org.orgId, 'projects.comms.poll.close', {
      projectId,
      threadId: created1.threadId,
      messageId: created1.messageId,
      closed: true,
    });
    expect(closedByOwner.poll.closedBy).toBe(owner.userId);

    // 4. Reject vote on non-poll regular message and on deleted poll message
    const plainMsg = await exec<ProjectCommsMessageCreateResult>(memberA.userId, org.orgId, 'projects.comms.message.create', {
      projectId,
      threadId: created1.threadId,
      body: 'Tin nhắn thường không phải bình chọn',
    });
    await expect(
      exec(memberA.userId, org.orgId, 'projects.comms.poll.vote', {
        projectId,
        threadId: created1.threadId,
        messageId: plainMsg.message.id,
        optionIds: ['opt-1'],
      }),
    ).rejects.toMatchObject({ code: 'COMMS_POLL_NOT_FOUND', status: 409 });

    await exec<ProjectCommsMessageMutateResult>(memberA.userId, org.orgId, 'projects.comms.message.update', {
      projectId,
      threadId: created1.threadId,
      messageId: created2.messageId,
      delete: true,
    });
    await expect(
      exec(memberB.userId, org.orgId, 'projects.comms.poll.vote', {
        projectId,
        threadId: created1.threadId,
        messageId: created2.messageId,
        optionIds: ['opt-1'],
      }),
    ).rejects.toMatchObject({ code: 'COMMS_MESSAGE_DELETED', status: 409 });

    // thread.get exposes poll on active message and null on deleted message
    const detail = await query<ProjectCommsThreadGetResult>(memberA.userId, org.orgId, 'projects.comms.thread.get', {
      projectId,
      threadId: created1.threadId,
    });
    expect(detail.thread.messageCount).toBe(3);
    const m1 = detail.messages.find((m) => m.id === created1.messageId);
    const m2 = detail.messages.find((m) => m.id === created2.messageId);
    expect(m1?.poll?.question).toBe('Chốt giờ họp sprint sáng thứ 2?');
    expect(m2?.poll).toBeNull();

    // DB CHECK constraint enforces poll/checkin mutual exclusion
    await withAdmin(async (c) => {
      await expect(
        c.query(
          `UPDATE ludy_projects.project_comms_message
              SET checkin = '{"cadence":"daily","periodKey":"2026-12-13","mood":"on_track","doneText":"x","nextText":"","blockerText":""}'::jsonb
            WHERE org_id = $1 AND id = $2`,
          [org.orgId, created1.messageId],
        ),
      ).rejects.toThrow(/project_comms_message_structured_exclusive_check/);
    });
  });

  it('supports async check-ins create (auto-thread reuse & explicit thread), list filters/summary, and bounded blocker_summary_source', async () => {
    const owner = await newPerson('checkin-owner');
    const member = await newPerson('checkin-member');
    const org = await createOrg(rt, asUser(owner.userId), 'Checkin Org');
    await inviteUser(owner.userId, org.orgId, member.email, member.userId, 'member');

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Du an Checkin',
    });

    // Reject all-empty check-in
    await expect(
      exec(member.userId, org.orgId, 'projects.comms.checkin.create', {
        projectId,
        cadence: 'daily',
        periodKey: '2026-12-13',
        mood: 'on_track',
        doneText: '   ',
        nextText: '',
        blockerText: '  ',
      }),
    ).rejects.toMatchObject({ code: 'COMMS_CHECKIN_EMPTY', status: 422 });

    // Reject cadence/periodKey mismatch and impossible calendar date
    await expect(
      exec(member.userId, org.orgId, 'projects.comms.checkin.create', {
        projectId,
        cadence: 'daily',
        periodKey: '2026-W50',
        mood: 'on_track',
        doneText: 'Xong việc',
        nextText: '',
        blockerText: '',
      }),
    ).rejects.toMatchObject({ code: 'COMMS_CHECKIN_PERIOD_INVALID', status: 422 });

    await expect(
      exec(member.userId, org.orgId, 'projects.comms.checkin.create', {
        projectId,
        cadence: 'daily',
        periodKey: '2026-02-30',
        mood: 'on_track',
        doneText: 'Xong việc',
        nextText: '',
        blockerText: '',
      }),
    ).rejects.toMatchObject({ code: 'COMMS_CHECKIN_PERIOD_INVALID', status: 422 });

    // Zero-setup auto-thread creation and reuse for same cadence + periodKey
    const ci1 = await exec<ProjectCommsCheckinCreateResult>(owner.userId, org.orgId, 'projects.comms.checkin.create', {
      projectId,
      cadence: 'weekly',
      periodKey: '2026-W50',
      mood: 'on_track',
      doneText: 'Hoàn tất thiết kế API bình chọn',
      nextText: 'Triển khai giao diện UI',
      blockerText: '',
    });
    expect(ci1.channelSlug).toBe('chung');
    expect(ci1.cadence).toBe('weekly');
    expect(ci1.periodKey).toBe('2026-W50');
    expect(ci1.mood).toBe('on_track');

    const ci2 = await exec<ProjectCommsCheckinCreateResult>(member.userId, org.orgId, 'projects.comms.checkin.create', {
      projectId,
      cadence: 'weekly',
      periodKey: '2026-W50',
      mood: 'blocked',
      doneText: 'Đã viết test phân quyền',
      nextText: 'Kiểm thử tải',
      blockerText: 'Chờ khóa API từ đối tác thanh toán',
    });
    expect(ci2.threadId).toBe(ci1.threadId);

    const checkinThreadDetail = await query<ProjectCommsThreadGetResult>(
      owner.userId,
      org.orgId,
      'projects.comms.thread.get',
      { projectId, threadId: ci1.threadId },
    );
    expect(checkinThreadDetail.thread.title).toBe('Check-in tuần 2026-W50');
    expect(checkinThreadDetail.thread.messageCount).toBe(2);
    expect(checkinThreadDetail.messages.find((m) => m.id === ci1.messageId)?.checkin).toEqual({
      cadence: 'weekly',
      periodKey: '2026-W50',
      mood: 'on_track',
      doneText: 'Hoàn tất thiết kế API bình chọn',
      nextText: 'Triển khai giao diện UI',
      blockerText: '',
    });

    // Non-delete message.update is rejected on check-in messages
    await expect(
      exec(owner.userId, org.orgId, 'projects.comms.message.update', {
        projectId,
        threadId: ci1.threadId,
        messageId: ci1.messageId,
        body: 'Ghi đè nội dung check-in',
      }),
    ).rejects.toMatchObject({ code: 'COMMS_STRUCTURED_MESSAGE_IMMUTABLE', status: 409 });

    // Custom channel + explicit thread daily check-in
    const chDev = await exec<ProjectCommsChannelMutateResult>(owner.userId, org.orgId, 'projects.comms.channel.create', {
      projectId,
      name: 'Kỹ thuật',
      slug: 'ky-thuat',
    });
    const customThread = await exec<ProjectCommsThreadCreateResult>(owner.userId, org.orgId, 'projects.comms.thread.create', {
      projectId,
      channelId: chDev.channel.id,
      title: 'Standup kỹ thuật',
      body: 'Khởi tạo luồng standup',
    });
    const ci3 = await exec<ProjectCommsCheckinCreateResult>(member.userId, org.orgId, 'projects.comms.checkin.create', {
      projectId,
      threadId: customThread.thread.id,
      cadence: 'daily',
      periodKey: '2026-12-13',
      mood: 'need_help',
      doneText: 'Sửa lỗi migration',
      nextText: 'Chạy CI',
      blockerText: 'Cần review câu truy vấn chậm',
    });
    expect(ci3.threadId).toBe(customThread.thread.id);

    // Old check-in backdated 20 days to verify sinceDays window
    const ciOld = await exec<ProjectCommsCheckinCreateResult>(owner.userId, org.orgId, 'projects.comms.checkin.create', {
      projectId,
      cadence: 'daily',
      periodKey: '2026-11-20',
      mood: 'on_track',
      doneText: 'Báo cáo cũ',
      nextText: '',
      blockerText: '',
    });
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        'UPDATE ludy_projects.project_comms_message SET created_at = $1 WHERE org_id = $2 AND id = $3',
        [new Date(Date.now() - 20 * DAY), org.orgId, ciOld.messageId],
      );
      await c.query('COMMIT');
    });

    // Default sinceDays = 14 excludes the 20-day-old check-in
    const listDefault = await query<ProjectCommsCheckinListResult>(owner.userId, org.orgId, 'projects.comms.checkin.list', {
      projectId,
    });
    expect(listDefault.summary).toEqual({
      total: 3,
      onTrackCount: 1,
      needHelpCount: 1,
      blockedCount: 1,
    });
    expect(listDefault.items.map((i) => i.messageId)).not.toContain(ciOld.messageId);

    // Filter by cadence, mood, onlyWithBlockers, channelId, and wider sinceDays
    const listBlocked = await query<ProjectCommsCheckinListResult>(owner.userId, org.orgId, 'projects.comms.checkin.list', {
      projectId,
      cadence: 'weekly',
      mood: 'blocked',
      onlyWithBlockers: true,
    });
    expect(listBlocked.items).toHaveLength(1);
    expect(listBlocked.items[0]?.messageId).toBe(ci2.messageId);
    expect(listBlocked.items[0]?.channelSlug).toBe('chung');
    expect(listBlocked.summary).toEqual({ total: 1, onTrackCount: 0, needHelpCount: 0, blockedCount: 1 });

    const listOnlyBlockers = await query<ProjectCommsCheckinListResult>(
      owner.userId,
      org.orgId,
      'projects.comms.checkin.list',
      { projectId, onlyWithBlockers: true },
    );
    expect(listOnlyBlockers.items).toHaveLength(2);

    const listWide = await query<ProjectCommsCheckinListResult>(owner.userId, org.orgId, 'projects.comms.checkin.list', {
      projectId,
      sinceDays: 30,
      limit: 2,
    });
    expect(listWide.items).toHaveLength(2);
    expect(listWide.summary.total).toBe(4);

    // blocker_summary_source respects sinceDays, channelId, and excludes old/deleted check-ins
    const sourceAll = await query<ProjectCommsCheckinBlockerSummarySource>(
      member.userId,
      org.orgId,
      'projects.comms.checkin.blocker_summary_source',
      { projectId, sinceDays: 7 },
    );
    expect(sourceAll.projectName).toBe('Du an Checkin');
    expect(sourceAll.sinceDays).toBe(7);
    expect(sourceAll.checkins).toHaveLength(3);

    const sourceDev = await query<ProjectCommsCheckinBlockerSummarySource>(
      member.userId,
      org.orgId,
      'projects.comms.checkin.blocker_summary_source',
      { projectId, channelId: chDev.channel.id, sinceDays: 7 },
    );
    expect(sourceDev.checkins).toHaveLength(1);
    expect(sourceDev.checkins[0]?.messageId).toBe(ci3.messageId);
    expect(sourceDev.checkins[0]?.blockerText).toBe('Cần review câu truy vấn chậm');
  });

  it('enforces viewer, private-project, cross-org, and agent RLS isolation', async () => {
    const ownerA = await newPerson('iso-owner-a');
    const viewerA = await newPerson('iso-viewer-a');
    const outsiderA = await newPerson('iso-outsider-a');
    const ownerB = await newPerson('iso-owner-b');

    const orgA = await createOrg(rt, asUser(ownerA.userId), 'Iso Org A');
    const orgB = await createOrg(rt, asUser(ownerB.userId), 'Iso Org B');
    await inviteUser(ownerA.userId, orgA.orgId, viewerA.email, viewerA.userId, 'viewer');
    await inviteUser(ownerA.userId, orgA.orgId, outsiderA.email, outsiderA.userId, 'member');

    const { projectId: orgProjId } = await exec<{ projectId: string }>(ownerA.userId, orgA.orgId, 'projects.project.create', {
      name: 'Du an Cong khai',
      visibility: 'org',
    });
    const { projectId: privProjId } = await exec<{ projectId: string }>(ownerA.userId, orgA.orgId, 'projects.project.create', {
      name: 'Du an Rieng tu',
      visibility: 'private',
    });

    const orgPoll = await exec<ProjectCommsPollCreateResult>(ownerA.userId, orgA.orgId, 'projects.comms.poll.create', {
      projectId: orgProjId,
      question: 'Bình chọn công khai',
      options: [{ label: 'Có' }, { label: 'Không' }],
    });
    const privPoll = await exec<ProjectCommsPollCreateResult>(ownerA.userId, orgA.orgId, 'projects.comms.poll.create', {
      projectId: privProjId,
      question: 'Bình chọn riêng tư',
      options: [{ label: 'A' }, { label: 'B' }],
    });
    await exec<ProjectCommsCheckinCreateResult>(ownerA.userId, orgA.orgId, 'projects.comms.checkin.create', {
      projectId: privProjId,
      cadence: 'daily',
      periodKey: '2026-12-13',
      mood: 'blocked',
      doneText: 'Việc mật',
      nextText: '',
      blockerText: 'Vướng mật',
    });

    // Viewer can read org project check-ins but cannot create or vote
    const viewerList = await query<ProjectCommsCheckinListResult>(viewerA.userId, orgA.orgId, 'projects.comms.checkin.list', {
      projectId: orgProjId,
    });
    expect(viewerList.items).toEqual([]);

    await expect(
      exec(viewerA.userId, orgA.orgId, 'projects.comms.poll.create', {
        projectId: orgProjId,
        question: 'Viewer tạo',
        options: [{ label: '1' }, { label: '2' }],
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(
      exec(viewerA.userId, orgA.orgId, 'projects.comms.poll.vote', {
        projectId: orgProjId,
        threadId: orgPoll.threadId,
        messageId: orgPoll.messageId,
        optionIds: ['opt-1'],
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(
      exec(viewerA.userId, orgA.orgId, 'projects.comms.checkin.create', {
        projectId: orgProjId,
        cadence: 'daily',
        periodKey: '2026-12-13',
        mood: 'on_track',
        doneText: 'Viewer checkin',
        nextText: '',
        blockerText: '',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Non-member of private project cannot read or vote
    await expect(
      query(outsiderA.userId, orgA.orgId, 'projects.comms.checkin.list', { projectId: privProjId }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    await expect(
      query(outsiderA.userId, orgA.orgId, 'projects.comms.checkin.blocker_summary_source', { projectId: privProjId }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    await expect(
      exec(outsiderA.userId, orgA.orgId, 'projects.comms.poll.vote', {
        projectId: privProjId,
        threadId: privPoll.threadId,
        messageId: privPoll.messageId,
        optionIds: ['opt-1'],
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    // Cross-org isolation: Org B owner cannot read or vote on Org A
    await expect(
      query(ownerB.userId, orgB.orgId, 'projects.comms.checkin.list', { projectId: orgProjId }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    await expect(
      exec(ownerB.userId, orgB.orgId, 'projects.comms.poll.vote', {
        projectId: orgProjId,
        threadId: orgPoll.threadId,
        messageId: orgPoll.messageId,
        optionIds: ['opt-1'],
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    // Agent role cannot read project_comms_message via RLS or query
    const installed = await rt.execute<{ agentId: string; positionId: string }>(
      'kernel.agent.template.install',
      { templateKey: 'finance.chief_accountant', displayName: 'Comms RLS Bot' },
      { actor: asMfa(ownerA.userId), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await exec(ownerA.userId, orgA.orgId, 'kernel.task.create', {
      title: 'Wake agent for comms RLS check',
      assigneePositionId: installed.positionId,
    });
    const started = await workerRt.execute<{ runId: string | null }>(
      'kernel.agent.run.start',
      { agentId: installed.agentId },
      { actor: { type: 'system', component: 'test' }, orgId: orgA.orgId },
    );
    const agentActor: AgentActor = { type: 'agent', agentId: installed.agentId, runId: started.runId as string };

    await expect(
      rt.query('projects.comms.checkin.list', { projectId: orgProjId }, { actor: agentActor, orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const workerClient = new pg.Client({ connectionString: workerUrl });
    await workerClient.connect();
    try {
      await workerClient.query('BEGIN');
      await workerClient.query('SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)', [
        orgA.orgId,
        agentActor.agentId,
        agentActor.runId,
      ]);
      const { rows } = await workerClient.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM ludy_projects.project_comms_message WHERE org_id = $1',
        [orgA.orgId],
      );
      expect(rows[0]?.n).toBe(0);
      await workerClient.query('ROLLBACK');
    } finally {
      await workerClient.end();
    }
  });

  it('finds and redacts PII inside poll, checkin, body, and cached idempotency responses via PDPL while preserving JSON structure', async () => {
    const owner = await newPerson('pdpl-18d-owner');
    const member = await newPerson('pdpl-18d-member');
    const org = await createOrg(rt, asUser(owner.userId), 'PDPL 18D Org');
    await inviteUser(owner.userId, org.orgId, member.email, member.userId, 'member');

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Du an PDPL 18D',
    });

    const piiEmail = 'khach-hang-18d@example.vn';

    // Create poll with PII in question & one option label, vote, close, and react
    const kPollCreate = randomUUID();
    const pollRes = await exec<ProjectCommsPollCreateResult>(
      member.userId,
      org.orgId,
      'projects.comms.poll.create',
      {
        projectId,
        question: `Có gửi báo giá cho ${piiEmail} hôm nay không?`,
        options: [
          { id: 'send-now', label: `Gửi ngay cho ${piiEmail}` },
          { id: 'wait', label: 'Đợi sang tuần sau' },
        ],
        allowMultiple: true,
      },
      kPollCreate,
    );
    const kPollVote = randomUUID();
    await exec<ProjectCommsPollMutateResult>(
      owner.userId,
      org.orgId,
      'projects.comms.poll.vote',
      {
        projectId,
        threadId: pollRes.threadId,
        messageId: pollRes.messageId,
        optionIds: ['send-now'],
      },
      kPollVote,
    );
    const kPollClose = randomUUID();
    const closedPoll = await exec<ProjectCommsPollMutateResult>(
      member.userId,
      org.orgId,
      'projects.comms.poll.close',
      {
        projectId,
        threadId: pollRes.threadId,
        messageId: pollRes.messageId,
        closed: true,
      },
      kPollClose,
    );
    const kPollReact = randomUUID();
    await exec<ProjectCommsMessageMutateResult>(
      owner.userId,
      org.orgId,
      'projects.comms.message.react',
      {
        projectId,
        threadId: pollRes.threadId,
        messageId: pollRes.messageId,
        emoji: '👍',
      },
      kPollReact,
    );

    // Create check-in with PII across doneText, nextText, and blockerText, and convert to task
    const kCheckinCreate = randomUUID();
    const checkinRes = await exec<ProjectCommsCheckinCreateResult>(
      member.userId,
      org.orgId,
      'projects.comms.checkin.create',
      {
        projectId,
        cadence: 'weekly',
        periodKey: '2026-W50',
        mood: 'blocked',
        doneText: `Đã gọi điện cho ${piiEmail}`,
        nextText: `Gửi hợp đồng cho ${piiEmail}`,
        blockerText: `Chờ phản hồi từ ${piiEmail}`,
      },
      kCheckinCreate,
    );
    const kCheckinConvert = randomUUID();
    await exec<ProjectCommsMessageConvertToTaskResult>(
      member.userId,
      org.orgId,
      'projects.comms.message.convert_to_task',
      {
        projectId,
        threadId: checkinRes.threadId,
        messageId: checkinRes.messageId,
        title: `Xử lý vướng mắc cho ${piiEmail}`,
      },
      kCheckinConvert,
    );

    // PDPL find locates poll, checkin, and body matches
    const found = await rt.execute<PersonalDataResult>(
      'kernel.personal_data.find',
      { value: piiEmail },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    expect(
      found.matches.some(
        (m) => m.column === 'ludy_projects.project_comms_message.poll' && m.rowId === pollRes.messageId,
      ),
    ).toBe(true);
    expect(
      found.matches.some(
        (m) => m.column === 'ludy_projects.project_comms_message.checkin' && m.rowId === checkinRes.messageId,
      ),
    ).toBe(true);
    expect(
      found.matches.some(
        (m) => m.column === 'ludy_projects.project_comms_message.body' && m.rowId === pollRes.messageId,
      ),
    ).toBe(true);
    expect(
      found.matches.some(
        (m) => m.column === 'ludy_projects.project_comms_message.body' && m.rowId === checkinRes.messageId,
      ),
    ).toBe(true);

    // PDPL erase redacts poll, checkin, and body
    const erased = await rt.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: piiEmail },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(erased.erased.find((e) => e.column === 'ludy_projects.project_comms_message.poll')?.rows).toBe(1);
    expect(erased.erased.find((e) => e.column === 'ludy_projects.project_comms_message.checkin')?.rows).toBe(1);
    expect(erased.erased.find((e) => e.column === 'ludy_projects.project_comms_message.body')?.rows).toBe(2);

    // Verify poll JSON structure and non-PII metadata preserved
    const pollThread = await query<ProjectCommsThreadGetResult>(owner.userId, org.orgId, 'projects.comms.thread.get', {
      projectId,
      threadId: pollRes.threadId,
    });
    const redactedPollMsg = pollThread.messages.find((m) => m.id === pollRes.messageId);
    expect(redactedPollMsg?.body).not.toContain(piiEmail);
    expect(redactedPollMsg?.body).toContain(REDACTED_MARK);
    expect(redactedPollMsg?.poll).toEqual({
      question: expect.stringContaining(REDACTED_MARK),
      allowMultiple: true,
      options: [
        { id: 'send-now', label: expect.stringContaining(REDACTED_MARK), voterIds: [owner.userId] },
        { id: 'wait', label: 'Đợi sang tuần sau', voterIds: [] },
      ],
      closedAt: closedPoll.poll.closedAt,
      closedBy: member.userId,
    });
    expect(redactedPollMsg?.poll?.question).not.toContain(piiEmail);
    expect(redactedPollMsg?.poll?.options[0]?.label).not.toContain(piiEmail);

    // Verify check-in JSON structure and non-PII metadata preserved
    const checkinsAfter = await query<ProjectCommsCheckinListResult>(
      owner.userId,
      org.orgId,
      'projects.comms.checkin.list',
      { projectId },
    );
    const redactedCheckin = checkinsAfter.items.find((i) => i.messageId === checkinRes.messageId);
    expect(redactedCheckin?.checkin.cadence).toBe('weekly');
    expect(redactedCheckin?.checkin.periodKey).toBe('2026-W50');
    expect(redactedCheckin?.checkin.mood).toBe('blocked');
    expect(redactedCheckin?.checkin.doneText).toContain(REDACTED_MARK);
    expect(redactedCheckin?.checkin.doneText).not.toContain(piiEmail);
    expect(redactedCheckin?.checkin.nextText).toContain(REDACTED_MARK);
    expect(redactedCheckin?.checkin.nextText).not.toContain(piiEmail);
    expect(redactedCheckin?.checkin.blockerText).toContain(REDACTED_MARK);
    expect(redactedCheckin?.checkin.blockerText).not.toContain(piiEmail);

    // Zero PII across every cached ludy_kernel.idempotency_key.response
    await withAdmin(async (c) => {
      const { rows } = await c.query<{ key: string; command: string; response: Record<string, unknown> }>(
        'SELECT key, command, response FROM ludy_kernel.idempotency_key WHERE org_id = $1 AND key = ANY($2::text[])',
        [org.orgId, [kPollCreate, kPollVote, kPollClose, kPollReact, kCheckinCreate, kCheckinConvert]],
      );
      expect(rows).toHaveLength(6);
      for (const row of rows) {
        expect(JSON.stringify(row.response), `${row.command} cached response still contains PII`).not.toContain(piiEmail);
      }
    });

    // Re-running PDPL find reports zero remaining matches
    const foundAfter = await rt.execute<PersonalDataResult>(
      'kernel.personal_data.find',
      { value: piiEmail },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    expect(foundAfter.matches).toEqual([]);
  });
});
