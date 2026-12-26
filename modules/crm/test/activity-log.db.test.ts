// SPDX-License-Identifier: AGPL-3.0-only
// Database tests for CRM manual meetings, phone/Zalo calls, deal-scoped notes, and unified deal timeline (#9550):
// - Runtime.execute() create/update/delete, atomic kernel.task.create next step, stale-deal reminder closing;
// - Strict deal-scoped isolation (notes on Deal A stay off Deal B of the same contact);
// - Unified chronological crm.deal.timeline merging manual logs, AI meetings, bookings (host scope), conversations, quotes, orders, and deal events + filters + keyset cursor;
// - Role access, creator-only edit/delete for members, viewer read-only, erased-party guards, zero-PII audit, and cross-org isolation (SQL RLS & privilege invariants live in test/invariant/).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { CrmActivityItem, CrmDealTimeline, CrmPartyActivityPage, Deal, PersonalDataErasure, PersonalDataResult } from '@ludy/kernel-contract';
import { Runtime, defineQuery } from '@ludy/kernel-runtime';
import { crmCommands, crmManifest, crmQueries } from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('crm.activity & crm.deal.timeline on PostgreSQL (#9550)', () => {
  const dbName = `ludy_test_crm_activity_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const identity = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@activity.test`,
      name: `User ${name}`,
    });

  async function org() {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Activity Org ${randomUUID().slice(0, 6)}`);
    const adminUser = await identity('admin');
    const memberA = await identity('memberA');
    const memberB = await identity('memberB');
    const viewer = await identity('viewer');
    await adminPool.query(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')",
      [orgId, adminUser, memberA, memberB, viewer],
    );
    return { orgId, owner, adminUser, memberA, memberB, viewer };
  }

  type OrgCtx = Awaited<ReturnType<typeof org>>;

  const exec = <T>(o: OrgCtx, name: string, input: unknown, user = o.owner) =>
    rt.execute<T>(name, input, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });

  const createParty = async (o: OrgCtx, name: string) => {
    const res = await exec<{ partyId: string }>(o, 'kernel.party.create', { kind: 'person', name, phone: '0909123456' });
    return res.partyId;
  };

  beforeAll(async () => {
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    appPool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(appPool);
    rt = new Runtime(db, { manifests: [kernelManifest.tables, crmManifest.tables] }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  }, 60_000);

  afterAll(async () => {
    if (!ADMIN) return;
    await appPool?.end();
    await adminPool?.end();
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('logs manual meetings, calls, and deal notes, isolates notes per deal, creates linked tasks atomically, and enforces soft-delete & roles', async () => {
    const orgA = await org();
    const orgB = await org();
    const partyId = await createParty(orgA, 'Nguyễn Văn Khách');

    const dealA = await exec<Deal>(
      orgA,
      'crm.deal.create',
      { partyId, title: 'Hợp đồng A', amount: '12000000', expectedClose: null },
      orgA.memberA,
    );
    const dealB = await exec<Deal>(
      orgA,
      'crm.deal.create',
      { partyId, title: 'Hợp đồng B', amount: '24000000', expectedClose: null },
      orgA.memberA,
    );

    // Seed open no_activity on dealA and past_close on dealB (deal_next_step_open_uq allows one open reminder per deal).
    await adminPool.query(
      "INSERT INTO ludy_crm.deal_next_step (org_id, deal_id, reason, since_on) VALUES ($1, $2, 'no_activity', '2026-11-01'), ($1, $3, 'past_close', '2026-11-02')",
      [orgA.orgId, dealA.id, dealB.id],
    );

    const createdMeeting = await exec<CrmActivityItem>(
      orgA,
      'crm.activity.create',
      {
        partyId,
        dealId: dealA.id,
        kind: 'meeting',
        channel: 'in_person',
        title: 'Gặp trực tiếp chốt phạm vi',
        occurredAt: '2026-12-10T09:00:00+07:00',
        durationMin: 60,
        attendees: [{ name: 'Chị Lan', role: 'Kế toán trưởng' }],
        outcome: 'completed',
        summary: 'Đã thống nhất phạm vi triển khai giai đoạn 1.',
        nextStepText: 'Gửi phụ lục chi tiết trước thứ 6',
        nextStepDueOn: '2026-12-18',
        createNextStepTask: true,
      },
      orgA.memberA,
    );
    expect(createdMeeting.kind).toBe('meeting');
    expect(createdMeeting.channel).toBe('in_person');
    expect(createdMeeting.durationMin).toBe(60);
    expect(createdMeeting.attendees).toEqual([{ name: 'Chị Lan', role: 'Kế toán trưởng' }]);
    expect(createdMeeting.linkedTaskId).toBeTruthy();

    // Task was persisted in ludy_kernel.task in the same transaction.
    const { rows: taskRows } = await adminPool.query<{ id: string; title: string; due: Date | null }>(
      'SELECT id, title, due FROM ludy_kernel.task WHERE org_id = $1 AND id = $2',
      [orgA.orgId, createdMeeting.linkedTaskId],
    );
    expect(taskRows).toHaveLength(1);
    expect(taskRows[0]!.title).toBe('Gửi phụ lục chi tiết trước thứ 6');
    expect(taskRows[0]!.due).not.toBeNull();

    // Stale-deal no_activity reminder on dealA closed automatically while past_close on dealB stayed untouched.
    const { rows: stepRows } = await adminPool.query<{ reason: string; status: string; closed_reason: string | null }>(
      'SELECT reason, status, closed_reason FROM ludy_crm.deal_next_step WHERE org_id = $1 AND deal_id = $2 ORDER BY reason',
      [orgA.orgId, dealA.id],
    );
    expect(stepRows).toEqual([{ reason: 'no_activity', status: 'closed', closed_reason: 'deal_edited' }]);

    // Deal-scoped note on Deal A must stay strictly out of Deal B's timeline even though they share partyId.
    const dealANote = await exec<CrmActivityItem>(
      orgA,
      'crm.activity.create',
      {
        partyId,
        dealId: dealA.id,
        kind: 'note',
        title: 'Ghi chú riêng cho Hợp đồng A',
        occurredAt: '2026-12-11T10:00:00+07:00',
        summary: 'Không được rò rỉ sang Hợp đồng B.',
      },
      orgA.memberA,
    );

    const contactCall = await exec<CrmActivityItem>(
      orgA,
      'crm.activity.create',
      {
        partyId,
        kind: 'call',
        channel: 'zalo',
        title: 'Gọi Zalo hỏi thăm nhu cầu',
        occurredAt: '2026-12-12T14:00:00+07:00',
        outcome: 'follow_up_needed',
        summary: 'Khách hẹn tuần sau trao đổi lại.',
      },
      orgA.memberB,
    );

    const timelineA = await rt.query<CrmDealTimeline>('crm.deal.timeline', { dealId: dealA.id, filter: 'all' }, { actor: asUser(orgA.memberA), orgId: orgA.orgId });
    expect(timelineA.items.filter((i) => i.source === 'activity').map((i) => i.id)).toEqual([dealANote.id, createdMeeting.id]);

    const timelineB = await rt.query<CrmDealTimeline>('crm.deal.timeline', { dealId: dealB.id, filter: 'all' }, { actor: asUser(orgA.memberA), orgId: orgA.orgId });
    expect(timelineB.items.filter((i) => i.source === 'activity')).toEqual([]);

    // Contact-level list sees all 3 activities (with dealTitle populated for deal-scoped items).
    const partyList = await rt.query<CrmPartyActivityPage>('crm.party.activity_list', { partyId }, { actor: asUser(orgA.viewer), orgId: orgA.orgId });
    expect(partyList.items.map((i) => i.id)).toEqual([contactCall.id, dealANote.id, createdMeeting.id]);
    expect(partyList.items.every((i) => !i.canEdit && !i.canDelete)).toBe(true);

    // Creator (memberA) can update; peer (memberB) is refused; owner/admin can update & delete; viewer is refused.
    await expect(
      exec(orgA, 'crm.activity.update', { activityId: dealANote.id, title: 'Bị sửa trái phép' }, orgA.memberB),
    ).rejects.toMatchObject({ code: 'ACTIVITY_FORBIDDEN', status: 403 });
    await expect(
      exec(orgA, 'crm.activity.delete', { activityId: dealANote.id }, orgA.memberB),
    ).rejects.toMatchObject({ code: 'ACTIVITY_FORBIDDEN', status: 403 });
    await expect(
      exec(orgA, 'crm.activity.create', { partyId, kind: 'note', title: 'Viewer bị chặn' }, orgA.viewer),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const updated = await exec<CrmActivityItem>(
      orgA,
      'crm.activity.update',
      { activityId: dealANote.id, summary: 'Nội dung đã chỉnh bởi người tạo.' },
      orgA.memberA,
    );
    expect(updated.summary).toBe('Nội dung đã chỉnh bởi người tạo.');

    // Duplicate task link refused cleanly.
    await expect(
      exec(orgA, 'crm.activity.update', { activityId: createdMeeting.id, nextStepText: 'Bước mới', createNextStepTask: true }, orgA.owner),
    ).rejects.toMatchObject({ code: 'ACTIVITY_TASK_ALREADY_LINKED', status: 409 });

    // Stale deal updated_at advances on activity log while past_close reminders stay open.
    const oldTs = '2026-10-01T00:00:00.000Z';
    await adminPool.query('UPDATE ludy_crm.deal SET updated_at = $3 WHERE org_id = $1 AND id = $2', [orgA.orgId, dealB.id, oldTs]);
    await exec<CrmActivityItem>(orgA, 'crm.activity.create', { partyId, dealId: dealB.id, kind: 'call', title: 'Cập nhật lịch deal B' }, orgA.memberA);
    const { rows: dealBUpdatedRows } = await adminPool.query<{ updated_at: Date }>('SELECT updated_at FROM ludy_crm.deal WHERE org_id = $1 AND id = $2', [orgA.orgId, dealB.id]);
    expect(dealBUpdatedRows[0]!.updated_at.getTime()).toBeGreaterThan(new Date(oldTs).getTime());
    const { rows: dealBStepRows } = await adminPool.query<{ reason: string; status: string; closed_reason: string | null }>(
      'SELECT reason, status, closed_reason FROM ludy_crm.deal_next_step WHERE org_id = $1 AND deal_id = $2',
      [orgA.orgId, dealB.id],
    );
    expect(dealBStepRows).toEqual([{ reason: 'past_close', status: 'open', closed_reason: null }]);

    // Soft-delete the extra dealB call before checking contact list parity.
    const dealBTimeline = await rt.query<CrmDealTimeline>('crm.deal.timeline', { dealId: dealB.id, filter: 'meetings_calls' }, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    await exec(orgA, 'crm.activity.delete', { activityId: dealBTimeline.items[0]!.id }, orgA.owner);

    // Cross-org isolation on reads & writes.
    await expect(
      rt.query('crm.deal.timeline', { dealId: dealA.id, filter: 'all' }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ code: 'DEAL_NOT_FOUND', status: 404 });
    await expect(
      exec(orgB, 'crm.activity.update', { activityId: dealANote.id, title: 'Cross-org tamper' }, orgB.owner),
    ).rejects.toMatchObject({ code: 'ACTIVITY_NOT_FOUND', status: 404 });

    // Soft-delete hides row from timeline and contact list, while row stays in DB with DELETE revoked.
    await exec(orgA, 'crm.activity.delete', { activityId: contactCall.id }, orgA.adminUser);
    const afterDelete = await rt.query<CrmPartyActivityPage>('crm.party.activity_list', { partyId }, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    expect(afterDelete.items.map((i) => i.id)).toEqual([dealANote.id, createdMeeting.id]);

    const { rows: dbRows } = await adminPool.query<{ deleted_at: Date | null }>(
      'SELECT deleted_at FROM ludy_crm.activity_log WHERE org_id = $1 AND id = $2',
      [orgA.orgId, contactCall.id],
    );
    expect(dbRows[0]?.deleted_at).not.toBeNull();

    // Zero-PII check on audit_event rows written by crm.activity.* commands.
    const { rows: audits } = await adminPool.query<{ detail: Record<string, unknown> }>(
      "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command LIKE 'crm.activity.%'",
      [orgA.orgId],
    );
    const serializedAudit = JSON.stringify(audits);
    expect(serializedAudit).not.toContain('Gặp trực tiếp chốt phạm vi');
    expect(serializedAudit).not.toContain('Nội dung đã chỉnh');
    expect(serializedAudit).not.toContain('Chị Lan');
  });

  it('enforces deal-party match, erased-party guards, booking host scope, filters, and cursor pagination in crm.deal.timeline', async () => {
    const o = await org();
    const party1 = await createParty(o, 'Công ty Một');
    const party2 = await createParty(o, 'Công ty Hai');
    const deal = await exec<Deal>(o, 'crm.deal.create', { partyId: party1, title: 'Cơ hội Hợp nhất', amount: '50000000', expectedClose: null });

    await expect(
      exec(o, 'crm.activity.create', { partyId: party2, dealId: deal.id, kind: 'note', title: 'Sai khách hàng' }),
    ).rejects.toMatchObject({ code: 'ACTIVITY_DEAL_PARTY_MISMATCH', status: 422 });

    // Seed a quote on the deal, a booking hosted by owner (memberA is not host), and a conversation on party1.
    const quote = await exec<{ id: string }>(o, 'crm.quote.save', {
      dealId: deal.id,
      validUntil: '2030-12-31',
      lines: [{ kind: 'item', description: 'Gói tư vấn', unit: 'gói', quantity: '1', unitPrice: '50000000', discountPercent: '0', vatRate: '10%' }],
    });
    expect(quote.id).toBeTruthy();

    const eventTypeId = randomUUID();
    const calEventId = randomUUID();
    const bookingId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_crm.event_type (org_id, id, slug, title, duration_min, host_user_id, created_by) VALUES ($1, $2, $3, 'Tư vấn 1:1', 30, $4, $4)`,
      [o.orgId, eventTypeId, `slug-${eventTypeId.slice(0, 8)}`, o.owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, starts_at, ends_at, time_zone, kind, created_by) VALUES ($1, $2, $3, '2026-12-20T03:00:00Z', '2026-12-20T03:30:00Z', 'Asia/Ho_Chi_Minh', 'booking', $3)`,
      [o.orgId, calEventId, o.owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_crm.booking (org_id, id, event_type_id, calendar_event_id, starts_at, ends_at, status, visitor_name, time_zone, party_id, deal_id) VALUES ($1, $2, $3, $4, '2026-12-20T03:00:00Z', '2026-12-20T03:30:00Z', 'confirmed', 'Khách lịch hẹn', 'Asia/Ho_Chi_Minh', $5, $6)`,
      [o.orgId, bookingId, eventTypeId, calEventId, party1, deal.id],
    );

    const a1 = await exec<CrmActivityItem>(o, 'crm.activity.create', {
      partyId: party1,
      dealId: deal.id,
      kind: 'call',
      channel: 'phone',
      title: 'Gọi xác nhận lịch',
      occurredAt: '2026-12-21T03:00:00Z',
    });
    const a2 = await exec<CrmActivityItem>(o, 'crm.activity.create', {
      partyId: party1,
      dealId: deal.id,
      kind: 'note',
      title: 'Ghi chú nội bộ deal',
      occurredAt: '2026-12-22T03:00:00Z',
    });

    // Runtime with mocked meetings.link.by_target verifies AI meetings merge + viewer exclusion without crash.
    const meetingsRt = new Runtime(db, { manifests: [kernelManifest.tables, crmManifest.tables] }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [
        ...kernelQueries({ inboundDomain: null }),
        ...crmQueries,
        defineQuery({
          name: 'meetings.link.by_target',
          input: z.strictObject({ kind: z.string(), targetId: z.uuid(), limit: z.number().optional(), keyset: z.unknown().optional(), onlyOpenItems: z.boolean().optional() }),
          access: ['owner', 'admin', 'member'],
          handler: async (_ctx, queryInput) =>
            queryInput.targetId === deal.id
              ? [
                  {
                    linkId: '01900000-0000-7000-8000-000000000099',
                    meetingId: '01900000-0000-7000-8000-000000000098',
                    title: 'Họp demo sản phẩm AI',
                    startedAt: '2026-12-19T03:00:00.000Z',
                    status: 'ready',
                    visibility: 'org',
                    recorderUserId: o.owner,
                    decisions: 2,
                    openItems: 1,
                  },
                ]
              : [],
        }),
      ],
    });

    const ownerAll = await meetingsRt.query<CrmDealTimeline>('crm.deal.timeline', { dealId: deal.id, filter: 'all' }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(ownerAll.items.some((i) => i.source === 'booking')).toBe(true);
    expect(ownerAll.items.some((i) => i.source === 'ai_meeting')).toBe(true);
    expect(ownerAll.items.some((i) => i.source === 'quote')).toBe(true);
    expect(ownerAll.items.some((i) => i.source === 'deal_event')).toBe(true);
    // Strict descending chronological ordering.
    for (let i = 1; i < ownerAll.items.length; i += 1) {
      expect(ownerAll.items[i]!.at <= ownerAll.items[i - 1]!.at).toBe(true);
    }

    // Member who does NOT host the booking sees no booking item; viewer sees neither bookings nor AI meetings without 403 error.
    const memberBookings = await meetingsRt.query<CrmDealTimeline>('crm.deal.timeline', { dealId: deal.id, filter: 'bookings' }, { actor: asUser(o.memberA), orgId: o.orgId });
    expect(memberBookings.items).toEqual([]);
    const viewerAll = await meetingsRt.query<CrmDealTimeline>('crm.deal.timeline', { dealId: deal.id, filter: 'all' }, { actor: asUser(o.viewer), orgId: o.orgId });
    expect(viewerAll.items.some((i) => i.source === 'booking' || i.source === 'ai_meeting')).toBe(false);

    // Filter checks + deterministic pagination.
    const notesOnly = await meetingsRt.query<CrmDealTimeline>('crm.deal.timeline', { dealId: deal.id, filter: 'notes' }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(notesOnly.items.map((i) => i.id)).toEqual([a2.id]);

    const callsOnly = await meetingsRt.query<CrmDealTimeline>('crm.deal.timeline', { dealId: deal.id, filter: 'meetings_calls' }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(callsOnly.items.map((i) => i.id)).toEqual([a1.id, '01900000-0000-7000-8000-000000000099']);

    const segmentedCalls = await meetingsRt.query<CrmDealTimeline>('crm.deal.timeline', { dealId: deal.id, filter: 'calls' }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(segmentedCalls.items.map((i) => i.id)).toEqual([a1.id]);

    const segmentedMeetings = await meetingsRt.query<CrmDealTimeline>('crm.deal.timeline', { dealId: deal.id, filter: 'meetings' }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(segmentedMeetings.items.some((i) => i.source === 'booking')).toBe(true);
    expect(segmentedMeetings.items.some((i) => i.source === 'ai_meeting')).toBe(true);
    expect(segmentedMeetings.items.some((i) => i.source === 'activity' && i.activity.kind === 'call')).toBe(false);

    const segmentedTasks = await meetingsRt.query<CrmDealTimeline>('crm.deal.timeline', { dealId: deal.id, filter: 'tasks' }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(segmentedTasks.items.some((i) => i.source === 'ai_meeting')).toBe(true);
    expect(segmentedTasks.items.some((i) => i.id === a2.id)).toBe(false);

    const segmentedEvents = await meetingsRt.query<CrmDealTimeline>('crm.deal.timeline', { dealId: deal.id, filter: 'events' }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(segmentedEvents.items.some((i) => i.source === 'quote')).toBe(true);
    expect(segmentedEvents.items.some((i) => i.source === 'deal_event')).toBe(true);
    expect(segmentedEvents.items.some((i) => i.source === 'activity')).toBe(false);

    const segmentedEmails = await meetingsRt.query<CrmDealTimeline>('crm.deal.timeline', { dealId: deal.id, filter: 'emails' }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(segmentedEmails.items).toEqual([]);
    const segmentedConversations = await meetingsRt.query<CrmDealTimeline>('crm.deal.timeline', { dealId: deal.id, filter: 'conversations' }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(segmentedConversations.items).toEqual([]);

    const quotesChatsOnly = await meetingsRt.query<CrmDealTimeline>('crm.deal.timeline', { dealId: deal.id, filter: 'quotes_chats' }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(quotesChatsOnly.items.some((i) => i.source === 'quote')).toBe(true);
    expect(quotesChatsOnly.items.some((i) => i.source === 'deal_event')).toBe(false);

    const page1 = await meetingsRt.query<CrmDealTimeline>('crm.deal.timeline', { dealId: deal.id, filter: 'all', limit: 2 }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(page1.items).toHaveLength(2);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = await meetingsRt.query<CrmDealTimeline>('crm.deal.timeline', { dealId: deal.id, filter: 'all', limit: 20, cursor: page1.nextCursor }, { actor: asUser(o.owner), orgId: o.orgId });
    const combinedIds = [...page1.items, ...page2.items].map((i) => `${i.source}:${i.id}`);
    expect(new Set(combinedIds).size).toBe(ownerAll.items.length);

    // Same-millisecond ties (>15 rows) page deterministically without gaps.
    const tieDeal = await exec<Deal>(o, 'crm.deal.create', { partyId: party2, title: 'Deal 18 dòng trùng giờ', amount: '1000000', expectedClose: null });
    const tieTs = '2026-12-23T09:00:00.000Z';
    const createdTieIds: string[] = [];
    for (let i = 0; i < 18; i += 1) {
      const item = await exec<CrmActivityItem>(o, 'crm.activity.create', {
        partyId: party2,
        dealId: tieDeal.id,
        kind: 'note',
        title: `Ghi chú tie ${i + 1}`,
        occurredAt: tieTs,
      });
      createdTieIds.push(item.id);
    }
    const tiePage1 = await meetingsRt.query<CrmPartyActivityPage>('crm.party.activity_list', { partyId: party2, limit: 10 }, { actor: asUser(o.owner), orgId: o.orgId });
    const tiePage2 = await meetingsRt.query<CrmPartyActivityPage>(
      'crm.party.activity_list',
      { partyId: party2, limit: 10, cursor: tiePage1.nextCursor },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const pagedTieIds = [...tiePage1.items, ...tiePage2.items].map((i) => i.id);
    expect(pagedTieIds).toHaveLength(18);
    expect(new Set(pagedTieIds)).toEqual(new Set(createdTieIds));
    expect(tiePage2.nextCursor).toBeNull();

    // Sub-millisecond microsecond ties page without skipping items in the same millisecond.
    const usDeal = await exec<Deal>(o, 'crm.deal.create', { partyId: party2, title: 'Deal phân trang microsecond', amount: '1000000', expectedClose: null });
    const usFirst = await exec<CrmActivityItem>(o, 'crm.activity.create', {
      partyId: party2,
      dealId: usDeal.id,
      kind: 'note',
      title: 'Ghi chú .500500',
    });
    const usSecond = await exec<CrmActivityItem>(o, 'crm.activity.create', {
      partyId: party2,
      dealId: usDeal.id,
      kind: 'note',
      title: 'Ghi chú .500300',
    });
    await adminPool.query("UPDATE ludy_crm.activity_log SET occurred_at = '2026-12-24T09:00:00.500500Z' WHERE org_id = $1 AND id = $2", [o.orgId, usFirst.id]);
    await adminPool.query("UPDATE ludy_crm.activity_log SET occurred_at = '2026-12-24T09:00:00.500300Z' WHERE org_id = $1 AND id = $2", [o.orgId, usSecond.id]);
    const usPage1 = await meetingsRt.query<CrmDealTimeline>('crm.deal.timeline', { dealId: usDeal.id, filter: 'notes', limit: 1 }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(usPage1.items.map((i) => i.id)).toEqual([usFirst.id]);
    expect(usPage1.nextCursor).not.toBeNull();
    const usPage2 = await meetingsRt.query<CrmDealTimeline>('crm.deal.timeline', { dealId: usDeal.id, filter: 'notes', limit: 1, cursor: usPage1.nextCursor }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(usPage2.items.map((i) => i.id)).toEqual([usSecond.id]);

    // >100 deal_next_step milestones page past the historical 100-row limit without truncation.
    const stepDeal = await exec<Deal>(o, 'crm.deal.create', { partyId: party2, title: 'Deal 110 mốc next step', amount: '1000000', expectedClose: null });
    await adminPool.query(
      `INSERT INTO ludy_crm.deal_next_step (org_id, deal_id, reason, since_on, raised_at, status, resolved_at, closed_reason)
       SELECT $1, $2, 'no_activity', DATE '2026-12-01', TIMESTAMP WITH TIME ZONE '2026-12-01T01:00:00Z' + (g * interval '1 minute'), 'closed', TIMESTAMP WITH TIME ZONE '2026-12-02T01:00:00Z' + (g * interval '1 minute'), 'deal_edited'
       FROM generate_series(1, 55) AS g`,
      [o.orgId, stepDeal.id],
    );
    const collectedStepEventIds = new Set<string>();
    let stepCursor: CrmDealTimeline['nextCursor'] = null;
    for (let p = 0; p < 5; p += 1) {
      const stepPage: CrmDealTimeline = await meetingsRt.query<CrmDealTimeline>('crm.deal.timeline', { dealId: stepDeal.id, filter: 'all', limit: 40, cursor: stepCursor }, { actor: asUser(o.owner), orgId: o.orgId });
      for (const item of stepPage.items) collectedStepEventIds.add(item.id);
      if (!stepPage.nextCursor) break;
      stepCursor = stepPage.nextCursor;
    }
    expect(collectedStepEventIds.size).toBe(111);

    // Deal contact reassignment: deal retains existing deal activities and allows editing them, while erased-party filter still hides erased owners.
    const unlinkedParty1Act = await exec<CrmActivityItem>(o, 'crm.activity.create', {
      partyId: party1,
      kind: 'note',
      title: 'Ghi chú chưa gắn cơ hội',
      occurredAt: '2026-12-18T03:00:00Z',
    });
    const fetchedDealBeforeTransfer = await meetingsRt.query<Deal>('crm.deal.get', { dealId: deal.id }, { actor: asUser(o.owner), orgId: o.orgId });
    await exec<Deal>(
      o,
      'crm.deal.update',
      {
        dealId: deal.id,
        partyId: party2,
        title: fetchedDealBeforeTransfer.title,
        amount: fetchedDealBeforeTransfer.amount,
        expectedClose: fetchedDealBeforeTransfer.expectedClose,
        ownerUserId: fetchedDealBeforeTransfer.ownerUserId,
        version: fetchedDealBeforeTransfer.version,
      },
      o.owner,
    );
    const dealAfterTransfer = await meetingsRt.query<CrmDealTimeline>('crm.deal.timeline', { dealId: deal.id, filter: 'all' }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(dealAfterTransfer.items.some((i) => i.source === 'activity' && i.id === a1.id)).toBe(true);
    const editedAfterTransfer = await exec<CrmActivityItem>(o, 'crm.activity.update', { activityId: a1.id, title: 'Cập nhật sau khi đổi liên hệ deal' }, o.owner);
    expect(editedAfterTransfer.title).toBe('Cập nhật sau khi đổi liên hệ deal');
    await expect(
      exec(o, 'crm.activity.update', { activityId: unlinkedParty1Act.id, dealId: deal.id }, o.owner),
    ).rejects.toMatchObject({ code: 'ACTIVITY_DEAL_PARTY_MISMATCH', status: 422 });
    const party1LogsAfterTransfer = await meetingsRt.query<CrmPartyActivityPage>('crm.party.activity_list', { partyId: party1 }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(party1LogsAfterTransfer.items.some((i) => i.id === a1.id)).toBe(true);

    // Merged duplicate party support: surviving keeper reads merged contact's activity, and creates on merged contact redirect to keeper.
    const dupContact = await createParty(o, 'Liên hệ Trùng');
    const preMergeAct = await exec<CrmActivityItem>(o, 'crm.activity.create', {
      partyId: dupContact,
      kind: 'call',
      title: 'Cuộc gọi trước khi gộp trùng',
      occurredAt: '2026-12-17T04:00:00Z',
    });
    await adminPool.query('UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2', [o.orgId, dupContact, party2]);
    const keeperLogs = await meetingsRt.query<CrmPartyActivityPage>('crm.party.activity_list', { partyId: party2 }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(keeperLogs.items.some((i) => i.id === preMergeAct.id)).toBe(true);
    const redirectedAct = await exec<CrmActivityItem>(o, 'crm.activity.create', {
      partyId: dupContact,
      kind: 'note',
      title: 'Ghi chú qua ID trùng chuyển về liên hệ chính',
    });
    expect(redirectedAct.partyId).toBe(party2);

    // Erased-party guard: refuses new activity logs and hides erased party's manual activities on both contact list and deal timeline.
    await adminPool.query('UPDATE ludy_kernel.party SET erased_at = now() WHERE org_id = $1 AND id = $2', [o.orgId, party1]);
    await expect(
      exec(o, 'crm.activity.create', { partyId: party1, kind: 'note', title: 'Sau khi xóa PDPL' }),
    ).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });
    await expect(
      exec(o, 'crm.activity.update', { activityId: a1.id, title: 'Sửa sau xóa PDPL' }),
    ).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });

    const erasedList = await meetingsRt.query<CrmPartyActivityPage>('crm.party.activity_list', { partyId: party1 }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(erasedList.items).toEqual([]);
    const dealAfterEraseParty1 = await meetingsRt.query<CrmDealTimeline>('crm.deal.timeline', { dealId: deal.id, filter: 'all' }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(dealAfterEraseParty1.items.some((i) => i.source === 'activity' && i.activity.partyId === party1)).toBe(false);
  });

  type ByTargetCall = { limit?: number | undefined; keyset?: { before?: { at: string; linkId: string } | undefined } | undefined; onlyOpenItems?: boolean | undefined };

  it('asks the source for the meetings with an open item under the tasks filter, so one small page finds the open meeting behind 1,200 without one (#12260), and does not under the other filters', async () => {
    const o = await org();
    const party = await createParty(o, 'Công ty Ba');
    const deal = await exec<Deal>(o, 'crm.deal.create', { partyId: party, title: 'Cơ hội nhiều họp', amount: '10000000', expectedClose: null });
    const hex = (n: number): string => n.toString(16).padStart(12, '0');
    const at = (n: number): string => new Date(Date.UTC(2030, 5, 1, 12, 0, 0) - n * 60_000).toISOString().replace('Z', '000Z');
    // 1,200 linked meetings, newest first; only the oldest has an open item.
    const all = Array.from({ length: 1200 }, (_, n) => ({ linkId: `01900000-0000-7000-8000-${hex(n)}`, sortAt: at(n), openItems: n === 1199 ? 1 : 0 }));
    const rowOf = (r: { linkId: string; sortAt: string; openItems: number }, n: number) => ({ linkId: r.linkId, meetingId: `01900000-0000-7000-8001-${hex(n)}`, title: r.openItems > 0 ? 'Họp có việc mở' : `Họp ${n}`, startedAt: r.sortAt, sortAt: r.sortAt, status: 'ready', visibility: 'org', recorderUserId: o.owner, decisions: 0, openItems: r.openItems });
    const calls: ByTargetCall[] = [];
    const source = defineQuery({
      name: 'meetings.link.by_target',
      input: z.strictObject({ kind: z.string(), targetId: z.uuid(), limit: z.number().optional(), keyset: z.strictObject({ before: z.strictObject({ at: z.string(), linkId: z.string() }).optional() }).optional(), onlyOpenItems: z.boolean().optional() }),
      access: ['owner', 'admin', 'member'],
      handler: async (_ctx, queryInput) => {
        calls.push({ limit: queryInput.limit, keyset: queryInput.keyset, onlyOpenItems: queryInput.onlyOpenItems });
        const before = queryInput.keyset?.before;
        return all
          .map((r, n) => ({ r, n }))
          .filter(({ r }) => (before === undefined ? true : r.sortAt < before.at || (r.sortAt === before.at && r.linkId < before.linkId)) && (queryInput.onlyOpenItems !== true || r.openItems > 0))
          .slice(0, queryInput.limit ?? 50)
          .map(({ r, n }) => rowOf(r, n));
      },
    });
    const rt = new Runtime(db, { manifests: [kernelManifest.tables, crmManifest.tables] }).register({ commands: [...kernelCommands, ...crmCommands], queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, source] });
    const tasks = await rt.query<CrmDealTimeline>('crm.deal.timeline', { dealId: deal.id, filter: 'tasks', limit: 1 }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(tasks.items.filter((i) => i.source === 'ai_meeting').map((i) => (i.source === 'ai_meeting' ? i.title : ''))).toEqual(['Họp có việc mở']);
    // One call, a page of limit + 1, with the flag: the 1,199 meetings without an open item are never read.
    expect(calls).toEqual([{ limit: 2, keyset: {}, onlyOpenItems: true }]);
    calls.length = 0;
    await rt.query<CrmDealTimeline>('crm.deal.timeline', { dealId: deal.id, filter: 'all', limit: 1 }, { actor: asUser(o.owner), orgId: o.orgId });
    // The other filters do not send the flag, so their answer is unchanged.
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ limit: 2, keyset: {} });
    // `toEqual` ignores a key that is undefined, so the absence of the flag is pinned on its own: not true, not false.
    expect(calls[0]!.onlyOpenItems).toBeUndefined();
  });

  it('still finds a meeting with an open item behind pages of 50 when the source answers without applying the flag (a guard for an answer that ignored it, #9579)', async () => {
    const o = await org();
    const party = await createParty(o, 'Công ty Ba');
    const deal = await exec<Deal>(o, 'crm.deal.create', { partyId: party, title: 'Cơ hội nhiều họp', amount: '10000000', expectedClose: null });
    const hex = (n: number): string => n.toString(16).padStart(12, '0');
    const at = (n: number): string => new Date(Date.UTC(2030, 5, 1, 12, 0, 0) - n * 60_000).toISOString().replace('Z', '000Z');
    const row = (n: number, openItems: number) => ({
      linkId: `01900000-0000-7000-8000-${hex(n)}`,
      meetingId: `01900000-0000-7000-8001-${hex(n)}`,
      title: openItems > 0 ? 'Họp có việc mở' : `Họp ${n}`,
      startedAt: at(n),
      sortAt: at(n),
      status: 'ready',
      visibility: 'org',
      recorderUserId: o.owner,
      decisions: 0,
      openItems,
    });
    const first = Array.from({ length: 50 }, (_, n) => row(n, 0));
    const calls: ByTargetCall[] = [];
    const rt = new Runtime(db, { manifests: [kernelManifest.tables, crmManifest.tables] }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [
        ...kernelQueries({ inboundDomain: null }),
        ...crmQueries,
        defineQuery({
          name: 'meetings.link.by_target',
          input: z.strictObject({ kind: z.string(), targetId: z.uuid(), limit: z.number().optional(), keyset: z.strictObject({ before: z.strictObject({ at: z.string(), linkId: z.string() }).optional() }).optional(), onlyOpenItems: z.boolean().optional() }),
          access: ['owner', 'admin', 'member'],
          handler: async (_ctx, queryInput) => {
            calls.push({ limit: queryInput.limit, keyset: queryInput.keyset });
            return queryInput.keyset?.before === undefined ? first : [row(50, 1)];
          },
        }),
      ],
    });
    const page = await rt.query<CrmDealTimeline>('crm.deal.timeline', { dealId: deal.id, filter: 'tasks', limit: 1 }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(page.items.filter((i) => i.source === 'ai_meeting').map((i) => (i.source === 'ai_meeting' ? i.title : ''))).toEqual(['Họp có việc mở']);
    // The first answer (50 rows, no open item) is dropped by the guard, and the page below its last row has the match.
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ limit: 2, keyset: { before: { at: at(49), linkId: first[49]!.linkId } } });
  });

  it('finds and erases/redacts linked-person, soft-deleted, and free-text activity PII under kernel.personal_data.*', async () => {
    const o = await org();
    const personPhone = '0912345678';
    const personEmail = `pdpl-${randomUUID().slice(0, 6)}@crm.test`;
    const subjectParty = await exec<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Trần Cá Nhân PDPL',
      phone: personPhone,
      email: personEmail,
    });
    const otherParty = await createParty(o, 'Công ty Bên Thứ Ba');

    // Linked person activity (plus linked follow-up task with no probe text) + soft-deleted linked activity with attendee PII.
    const linkedActivity = await exec<CrmActivityItem>(o, 'crm.activity.create', {
      partyId: subjectParty.partyId,
      kind: 'meeting',
      title: 'Trao đổi hợp đồng cá nhân',
      attendees: [{ name: 'Trần Cá Nhân', role: 'Khách hàng' }],
      summary: 'Khách xác nhận nhu cầu dịch vụ.',
      nextStepText: 'Gửi hợp đồng bản mềm',
      createNextStepTask: true,
    });
    expect(linkedActivity.linkedTaskId).toBeTruthy();
    const softDeletedLinked = await exec<CrmActivityItem>(o, 'crm.activity.create', {
      partyId: subjectParty.partyId,
      kind: 'call',
      title: `Cuộc gọi đã xóa mềm của ${personEmail}`,
      summary: `Số liên hệ ${personPhone}`,
    });
    await exec(o, 'crm.activity.delete', { activityId: softDeletedLinked.id }, o.owner);

    // Non-linked org activity quoting the person's phone & email across title, attendees, summary, and next_step_text.
    const mentioningActivity = await exec<CrmActivityItem>(o, 'crm.activity.create', {
      partyId: otherParty,
      kind: 'note',
      title: `Nhắc lại sđt ${personPhone}`,
      attendees: [{ name: personEmail, role: `Liên hệ ${personPhone}` }],
      summary: `Email khách: ${personEmail} hoặc gọi ${personPhone}`,
      nextStepText: `Nhắn ${personEmail} trước 17h`,
    });

    const foundByPhone = await exec<PersonalDataResult>(o, 'kernel.personal_data.find', { value: personPhone }, o.owner);
    expect(foundByPhone.matches.some((m) => m.column === 'ludy_crm.activity_log.title' && m.rowId === linkedActivity.id)).toBe(true);
    expect(foundByPhone.matches.some((m) => m.column === 'ludy_kernel.task.title' && m.rowId === linkedActivity.linkedTaskId)).toBe(true);
    expect(foundByPhone.matches.some((m) => m.column === 'ludy_crm.activity_log.summary' && m.rowId === mentioningActivity.id)).toBe(true);

    const erasePhone = await exec<PersonalDataErasure>(o, 'kernel.personal_data.erase', { value: personPhone }, o.owner);
    expect(erasePhone.erased.some((e) => e.column === 'ludy_crm.activity_log.title' && e.rows >= 2)).toBe(true);
    expect(erasePhone.erased.some((e) => e.column === 'ludy_kernel.task.title' && e.rows >= 1)).toBe(true);
    const eraseEmail = await exec<PersonalDataErasure>(o, 'kernel.personal_data.erase', { value: personEmail }, o.owner);
    expect(eraseEmail.erased.some((e) => e.column === 'ludy_crm.activity_log.next_step_text' && e.rows >= 1)).toBe(true);

    const { rows: scrubbedRows } = await adminPool.query<{ id: string; title: string; attendees: unknown; summary: string; next_step_text: string | null }>(
      'SELECT id, title, attendees, summary, next_step_text FROM ludy_crm.activity_log WHERE org_id = $1 AND id = ANY($2::uuid[])',
      [o.orgId, [linkedActivity.id, softDeletedLinked.id, mentioningActivity.id]],
    );
    const byId = new Map(scrubbedRows.map((r) => [r.id, r]));
    expect(byId.get(linkedActivity.id)).toMatchObject({ title: '[đã xóa]', attendees: [], summary: '', next_step_text: null });
    expect(byId.get(softDeletedLinked.id)).toMatchObject({ title: '[đã xóa]', attendees: [], summary: '', next_step_text: null });
    const redacted = byId.get(mentioningActivity.id)!;
    expect(JSON.stringify(redacted)).not.toContain(personPhone);
    expect(JSON.stringify(redacted)).not.toContain(personEmail);

    const { rows: scrubbedTaskRows } = await adminPool.query<{ title: string; description: string | null }>(
      'SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 AND id = $2',
      [o.orgId, linkedActivity.linkedTaskId],
    );
    expect(scrubbedTaskRows[0]).toEqual({ title: '[đã xóa]', description: null });

    const afterPhone = await exec<PersonalDataResult>(o, 'kernel.personal_data.find', { value: personPhone }, o.owner);
    expect(afterPhone.matches.some((m) => m.column.startsWith('ludy_crm.activity_log.'))).toBe(false);
    expect(afterPhone.matches.some((m) => m.rowId === linkedActivity.linkedTaskId)).toBe(false);
    const afterEmail = await exec<PersonalDataResult>(o, 'kernel.personal_data.find', { value: personEmail }, o.owner);
    expect(afterEmail.matches.some((m) => m.column.startsWith('ludy_crm.activity_log.'))).toBe(false);
  });
});
