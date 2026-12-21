// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL DB tests for wake-driven Dy pre-meeting brief drafts & configurable quiet-customer threshold (#9751):
// - Configurable quiet_customer_days (7..90, default 60, owner/admin only, member/viewer 403) driving
//   crm.quiet_customers.list, crm.wake.facts, and pre-meeting brief quiet-customer risk flags;
// - Wake-driven staging for upcoming confirmed bookings AND org-visible CRM-linked meetings (15m..24h window);
// - Out-of-tx execution, idempotency (second sweep makes 0 LLM calls), zero-cost gating (cancelled/out-of-window/erased skipped);
// - Metered AI words (`origin: 'ai'`, `tainted: true`) and deterministic AI-off / refusal / budget fallback (`origin: 'fallback'`, `tainted: false`);
// - Meeting visibility boundary (attendees-only never staged; downgraded org -> attendees hidden & blocked from non-readers);
// - Cross-org tenancy isolation, 1-click acknowledge/dismiss lifecycle, viewer 403, expiry sweep, PDPL erasure, and org_purge.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError, type AiMeter, type InboxReader } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  Deal,
  EngageWakeCrm,
  PreMeetingBriefDecideOutput,
  PreMeetingBriefListOutput,
  QuietCustomerSetting,
  QuietCustomersList,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { sweepPreMeetingBriefs, sweepPreMeetingBriefsExpired } from '../src/crm-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('wake-driven Dy pre-meeting brief drafts and configurable quiet-customer threshold (#9751)', () => {
  const dbName = `ludy_test_pre_brief_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let rt: Runtime;
  let worker: Runtime;
  let workerDb: Db;
  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  const rows = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return (await c.query<T>(text, params)).rows;
    } finally {
      await c.end();
    }
  };

  async function makeOrg(label: string) {
    const db = createDb(pools[0] as pg.Pool);
    const uid = (tag: string) =>
      upsertIdentity(db, {
        issuer: 'test',
        subject: randomUUID(),
        email: `${tag}-${label}-${randomUUID().slice(0, 8)}@brief.test`,
        name: null,
      });
    const owner = (await uid('owner')) as string;
    const admin = (await uid('admin')) as string;
    const member = (await uid('member')) as string;
    const otherMember = (await uid('other')) as string;
    const viewer = (await uid('viewer')) as string;
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${label}`);
    await rows(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES
        ($1, $2, 'admin'),
        ($1, $3, 'member'),
        ($1, $4, 'member'),
        ($1, $5, 'viewer')`,
      [orgId, admin, member, otherMember, viewer],
    );
    await rt.execute('crm.pipeline.setup', {}, { actor: asUser(owner), orgId });
    const wonStage = (await rows<{ id: string }>("SELECT id FROM ludy_crm.pipeline_stage WHERE org_id = $1 AND kind = 'won' LIMIT 1", [orgId]))[0]!.id;

    const createParty = async (name: string, email: string | null, opts: { kind?: 'person' | 'organization'; erased?: boolean } = {}) => {
      const id = (
        await rows<{ id: string }>(
          `INSERT INTO ludy_kernel.party (org_id, name, kind, email, erased_at)
           VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [orgId, name, opts.kind ?? 'organization', email, opts.erased ? new Date() : null],
        )
      )[0]!.id;
      return id;
    };

    const createEventType = async (hostUserId: string, title = 'Tư vấn giải pháp') => {
      const id = randomUUID();
      await rows(
        `INSERT INTO ludy_crm.event_type (org_id, id, slug, title, duration_min, host_user_id, created_by, updated_by)
         VALUES ($1, $2, $3, $4, 30, $5, $5, $5)`,
        [orgId, id, `et-${id.slice(0, 8)}`, title, hostUserId],
      );
      return id;
    };

    const createBooking = async (
      eventTypeId: string,
      partyId: string,
      startsAt: Date,
      opts: { dealId?: string | null; status?: 'confirmed' | 'cancelled'; partyUnverified?: boolean } = {},
    ) => {
      const id = randomUUID();
      const calendarEventId = randomUUID();
      const endsAt = new Date(startsAt.getTime() + 30 * 60_000);
      await rows(
        `INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, starts_at, ends_at, time_zone, title, created_by)
         VALUES ($1, $2, $3, $4, $5, 'Asia/Ho_Chi_Minh', 'Lịch hẹn khách hàng', $3)`,
        [orgId, calendarEventId, owner, startsAt, endsAt],
      );
      const status = opts.status ?? 'confirmed';
      await rows(
        `INSERT INTO ludy_crm.booking (
           org_id, id, event_type_id, calendar_event_id, starts_at, ends_at, status, cancelled_at, party_id, party_unverified, deal_id,
           visitor_name, email, time_zone, request_token_sha256
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'Khách hàng', 'khach@example.test', 'Asia/Ho_Chi_Minh', $12)`,
        [
          orgId,
          id,
          eventTypeId,
          calendarEventId,
          startsAt,
          endsAt,
          status,
          status === 'cancelled' ? new Date() : null,
          partyId,
          opts.partyUnverified ?? false,
          opts.dealId ?? null,
          randomBytes(32),
        ],
      );
      return id;
    };

    const createMeeting = async (
      recorderUserId: string,
      visibility: 'org' | 'attendees',
      startedAt: Date,
      opts: { partyId?: string | null; dealId?: string | null; endedAt?: Date | null; title?: string } = {},
    ) => {
      const id = randomUUID();
      const retainAudio = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
      const retainText = new Date(Date.now() + 365 * 86_400_000).toISOString().slice(0, 10);
      await rows(
        `INSERT INTO ludy_meetings.meeting (
           org_id, id, title, language, started_at, ended_at, recorder_user_id, visibility, status,
           consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version,
           audio_retention_date, text_retention_date
         )
         VALUES ($1, $2, $3, 'vi', $4, $5, $6, $7, 'ready', 'in_invite', $6, now(), '2026-11-v1', $8, $9)`,
        [orgId, id, opts.title ?? 'Cuộc họp khách hàng', startedAt, opts.endedAt ?? null, recorderUserId, visibility, retainAudio, retainText],
      );
      if (opts.partyId) {
        await rows(
          `INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, party_id, created_by)
           VALUES ($1, $2, $3, $4)`,
          [orgId, id, opts.partyId, recorderUserId],
        );
      }
      if (opts.dealId) {
        await rows(
          `INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, deal_id, created_by)
           VALUES ($1, $2, $3, $4)`,
          [orgId, id, opts.dealId, recorderUserId],
        );
      }
      return id;
    };

    return { orgId, owner, admin, member, otherMember, viewer, wonStage, createParty, createEventType, createBooking, createMeeting };
  }

  beforeAll(async () => {
    const base = new URL(ADMIN as string);
    const superClient = new pg.Client({ connectionString: ADMIN });
    await superClient.connect();
    try {
      await superClient.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await superClient.end();
    }
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app', ludy_worker: 'test-worker' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker';

    const appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    const workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
    pools.push(appPool, workerPool);
    const appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    const commands = [...kernelCommands, ...crmCommands, ...meetingsCommands];
    const queries = [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...meetingsQueries];
    rt = new Runtime(appDb, { manifests: TEST_MANIFESTS });
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS });
    for (const r of [rt, worker]) {
      r.register({ commands, queries });
    }
  }, 120_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    const superClient = new pg.Client({ connectionString: ADMIN });
    await superClient.connect();
    try {
      await superClient.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [dbName]);
      await superClient.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await superClient.end();
    }
  });

  it('persists org-admin quiet_customer_days (7..90, default 60) and immediately drives quiet_customers.list and crm.wake.facts', async () => {
    const o = await makeOrg('quiet-cfg');
    // Default 60 with zero setup
    expect(await rt.query<QuietCustomerSetting>('crm.quiet_customer_setting.get', {}, { actor: asUser(o.viewer), orgId: o.orgId })).toEqual({
      quietCustomerDays: 60,
      isDefault: true,
    });

    // Member and viewer refused (403); out-of-range rejected (422 VALIDATION)
    await expect(rt.execute('crm.quiet_customer_setting.set', { quietCustomerDays: 14 }, { actor: asUser(o.member), orgId: o.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(rt.execute('crm.quiet_customer_setting.set', { quietCustomerDays: 14 }, { actor: asUser(o.viewer), orgId: o.orgId })).rejects.toMatchObject({ status: 403 });
    for (const bad of [6, 91, 14.5]) {
      await expect(rt.execute('crm.quiet_customer_setting.set', { quietCustomerDays: bad }, { actor: asUser(o.admin), orgId: o.orgId })).rejects.toMatchObject({ code: 'VALIDATION' });
    }

    // Seed a won-deal customer quiet for 20 days with a repliable email thread
    const emailChan = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, chat_state, connected_by)
       VALUES ($1, $2, 'email', 'inbox', 'Email', 'active', 'off', $3)`,
      [o.orgId, emailChan, o.owner],
    );
    const partyId = await o.createParty('Công ty Quiet 20d', 'quiet20@example.test');
    const deal = await rt.execute<Deal>('crm.deal.create', { partyId, title: 'Gói bảo trì năm', amount: '15000000', expectedClose: null }, { actor: asUser(o.owner), orgId: o.orgId });
    await rows(`UPDATE ludy_crm.deal SET stage_id = $3, closed_at = now() - interval '20 days' WHERE org_id = $1 AND id = $2`, [o.orgId, deal.id, o.wonStage]);
    const identityId = randomUUID();
    const convId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id) VALUES ($1, $2, 'email', 'quiet20@example.test')`,
      [o.orgId, identityId],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, sender_unverified, opened_at, last_message_at)
       VALUES ($1, $2, $3, 'email', 'thread-q20', $4, $5, false, now() - interval '25 days', now() - interval '20 days')`,
      [o.orgId, convId, emailChan, identityId, partyId],
    );

    // At default 60 days, 20-day quiet customer is NOT listed
    const before = await rt.query<QuietCustomersList>('crm.quiet_customers.list', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(before.thresholdDays).toBe(60);
    expect(before.items).toHaveLength(0);

    // Admin sets threshold to 14 days -> immediately appears in quiet_customers.list AND crm.wake.facts
    const updated = await rt.execute<QuietCustomerSetting>('crm.quiet_customer_setting.set', { quietCustomerDays: 14 }, { actor: asUser(o.admin), orgId: o.orgId });
    expect(updated).toEqual({ quietCustomerDays: 14, isDefault: false });

    const after = await rt.query<QuietCustomersList>('crm.quiet_customers.list', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(after.thresholdDays).toBe(14);
    expect(after.items).toHaveLength(1);
    expect(after.items[0]).toMatchObject({ partyId, dealId: deal.id });
    expect(after.items[0]!.daysQuiet).toBeGreaterThanOrEqual(20);

    const wake = await rt.query<EngageWakeCrm>('crm.wake.facts', { offset: 0 }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(wake.quietCustomers.map((q) => q.partyId)).toContain(partyId);
  });

  it('stages booking and org-visible meeting briefs with AI-off fallback, quiet-customer risk, idempotency, visibility, erased-party refusal, and tenancy', async () => {
    const a = await makeOrg('brief-a');
    const b = await makeOrg('brief-b');
    await rt.execute('crm.quiet_customer_setting.set', { quietCustomerDays: 10 }, { actor: asUser(a.owner), orgId: a.orgId });

    // 1. Booking linked to open deal with 15-day-old party activity (triggers quiet alert under 10-day threshold)
    const p1 = await a.createParty('Công ty Ánh Dương', 'anhduong@example.test', { kind: 'person' });
    const d1 = await rt.execute<Deal>('crm.deal.create', { partyId: p1, title: 'Triển khai ERP', amount: '50000000', expectedClose: '2026-12-30' }, { actor: asUser(a.owner), orgId: a.orgId });
    await rows(
      `UPDATE ludy_kernel.activity SET occurred_at = now() - interval '15 days' WHERE org_id = $1 AND record_id = $2`,
      [a.orgId, p1],
    );
    const etMember = await a.createEventType(a.member, 'Demo sản phẩm');
    const in4Hours = new Date(Date.now() + 4 * 3_600_000);
    const booking1 = await a.createBooking(etMember, p1, in4Hours, { dealId: d1.id });

    // 2. Cancelled booking + out-of-window (>24h) booking + erased-party booking -> MUST be skipped (zero cost)
    await a.createBooking(etMember, p1, new Date(Date.now() + 5 * 3_600_000), { dealId: d1.id, status: 'cancelled' });
    await a.createBooking(etMember, p1, new Date(Date.now() + 30 * 3_600_000), { dealId: d1.id });
    const pErased = await a.createParty('Người Đã Xóa', null, { kind: 'person', erased: true });
    await a.createBooking(etMember, pErased, new Date(Date.now() + 3 * 3_600_000));

    // 3. Upcoming org-visible meeting linked to a deal vs attendees-only private meeting (MUST NEVER be staged!)
    const p2 = await a.createParty('Công ty Bình Minh', 'binhminh@example.test');
    const d2 = await rt.execute<Deal>('crm.deal.create', { partyId: p2, title: 'Hợp đồng tư vấn', amount: '25000000', expectedClose: null }, { actor: asUser(a.owner), orgId: a.orgId });
    const orgMeeting = await a.createMeeting(a.member, 'org', new Date(Date.now() + 6 * 3_600_000), { partyId: p2, dealId: d2.id, title: 'Họp chốt phương án' });
    const privateMeeting = await a.createMeeting(a.member, 'attendees', new Date(Date.now() + 6 * 3_600_000), { partyId: p2, dealId: d2.id, title: 'Họp riêng nội bộ' });

    // Default opt-in gate (#6512): before owner enables booking_prep_on, sweepPreMeetingBriefs makes 0 AI calls and stages 0 briefs
    let optOutAiCalls = 0;
    const optOutReader: Pick<InboxReader, 'meetingBrief'> = {
      meetingBrief: async () => {
        optOutAiCalls += 1;
        return { kind: 'brief', brief: { summary: 'Should never run while booking_prep_on is off.', points: ['P1', 'P2'] } };
      },
    };
    const optOutMeter = { budget: async () => ({ ok: true }), record: async () => {} } as unknown as AiMeter;
    const passOptOut = await sweepPreMeetingBriefs({ runtime: worker, workerDb, reader: optOutReader, meter: optOutMeter });
    expect(passOptOut.staged).toBe(0);
    expect(optOutAiCalls).toBe(0);

    // Owner opts into booking_prep_on -> worker stages briefs for booking1 and orgMeeting ONLY (never privateMeeting, cancelled, >18h/>24h, erased)
    await rt.execute('crm.booking_prep.set_enabled', { enabled: true }, { actor: asUser(a.owner), orgId: a.orgId });

    // Pass 1: AI OFF (reader: null) -> stages deterministic fallback briefs for booking1 and orgMeeting ONLY
    const pass1 = await sweepPreMeetingBriefs({ runtime: worker, workerDb, reader: null, meter: null });
    expect(pass1.staged).toBe(2);

    const listOwner = await rt.query<PreMeetingBriefListOutput>('crm.pre_meeting_brief.list', {}, { actor: asUser(a.owner), orgId: a.orgId });
    expect(listOwner.items).toHaveLength(2);
    const bBrief = listOwner.items.find((i) => i.targetKind === 'booking' && i.targetId === booking1)!;
    const mBrief = listOwner.items.find((i) => i.targetKind === 'meeting' && i.targetId === orgMeeting)!;
    expect(bBrief).toBeDefined();
    expect(bBrief.origin).toBe('fallback');
    expect(bBrief.tainted).toBe(false);
    expect(bBrief.quietThresholdDays).toBe(10);
    expect(bBrief.quietDays).toBeGreaterThanOrEqual(15);
    expect(bBrief.facts.quietCustomerAlert).toEqual({ daysQuiet: bBrief.quietDays, thresholdDays: 10 });
    expect(mBrief).toBeDefined();
    expect(mBrief.origin).toBe('fallback');
    expect(listOwner.items.some((i) => i.targetId === privateMeeting)).toBe(false);

    // Booking scope isolation: otherMember (not host of etMember) does NOT see booking1 brief, only orgMeeting brief
    const listOther = await rt.query<PreMeetingBriefListOutput>('crm.pre_meeting_brief.list', {}, { actor: asUser(a.otherMember), orgId: a.orgId });
    expect(listOther.items.map((i) => i.targetId)).toEqual([orgMeeting]);

    // Tenancy isolation: Org B sees 0 briefs and gets 404 when trying to acknowledge Org A's brief
    const listOrgB = await rt.query<PreMeetingBriefListOutput>('crm.pre_meeting_brief.list', {}, { actor: asUser(b.owner), orgId: b.orgId });
    expect(listOrgB.items).toHaveLength(0);
    await expect(
      rt.execute('crm.pre_meeting_brief.acknowledge', { briefId: bBrief.id }, { actor: asUser(b.owner), orgId: b.orgId }),
    ).rejects.toMatchObject({ status: 404 });

    // Meeting visibility downgrade: switching orgMeeting -> 'attendees' hides it from otherMember AND blocks acknowledge/dismiss!
    await rows(`UPDATE ludy_meetings.meeting SET visibility = 'attendees' WHERE org_id = $1 AND id = $2`, [a.orgId, orgMeeting]);
    const listOtherAfterDowngrade = await rt.query<PreMeetingBriefListOutput>('crm.pre_meeting_brief.list', {}, { actor: asUser(a.otherMember), orgId: a.orgId });
    expect(listOtherAfterDowngrade.items).toHaveLength(0);
    await expect(
      rt.execute('crm.pre_meeting_brief.dismiss', { briefId: mBrief.id }, { actor: asUser(a.otherMember), orgId: a.orgId }),
    ).rejects.toMatchObject({ status: 404 });
    // Recorder (`a.member`) still sees and can acknowledge their own private meeting brief
    const ackMeeting = await rt.execute<PreMeetingBriefDecideOutput>(
      'crm.pre_meeting_brief.acknowledge',
      { briefId: mBrief.id },
      { actor: asUser(a.member), orgId: a.orgId },
    );
    expect(ackMeeting.status).toBe('acknowledged');

    // Viewer cannot acknowledge/dismiss (403); member (host) can dismiss booking1 brief; second decide -> 409
    await expect(
      rt.execute('crm.pre_meeting_brief.acknowledge', { briefId: bBrief.id }, { actor: asUser(a.viewer), orgId: a.orgId }),
    ).rejects.toMatchObject({ status: 403 });
    const disBooking = await rt.execute<PreMeetingBriefDecideOutput>(
      'crm.pre_meeting_brief.dismiss',
      { briefId: bBrief.id },
      { actor: asUser(a.member), orgId: a.orgId },
    );
    expect(disBooking.status).toBe('dismissed');
    await expect(
      rt.execute('crm.pre_meeting_brief.acknowledge', { briefId: bBrief.id }, { actor: asUser(a.owner), orgId: a.orgId }),
    ).rejects.toMatchObject({ status: 409 });

    // Idempotency: second sweep with AI reader enabled MUST make 0 LLM calls and stage 0 new briefs
    let aiCalls = 0;
    const reader: Pick<InboxReader, 'meetingBrief'> = {
      meetingBrief: async () => {
        aiCalls += 1;
        return { kind: 'brief', brief: { summary: 'Dy tóm tắt cuộc họp với khách hàng.', points: ['Điểm 1 cần hỏi', 'Điểm 2 cần chốt'] } };
      },
    };
    const meter: AiMeter = {
      budget: async () => ({ ok: true }),
      record: async () => {},
    } as unknown as AiMeter;
    const pass2 = await sweepPreMeetingBriefs({ runtime: worker, workerDb, reader, meter });
    expect(pass2.staged).toBe(0);
    expect(aiCalls).toBe(0);
  });

  it('enriches briefs with metered AI words, reuses booking_prep without double calls, handles reschedule, scrubs decided/expired rows, and enforces worker-only definers + PDPL erase', async () => {
    const o = await makeOrg('brief-ai');
    await rt.execute('crm.booking_prep.set_enabled', { enabled: true }, { actor: asUser(o.owner), orgId: o.orgId });
    const pAi = await o.createParty('Nguyễn Minh Trí', 'minhtri@example.test', { kind: 'person' });
    const dAi = await rt.execute<Deal>('crm.deal.create', { partyId: pAi, title: 'Gói phần mềm kế toán', amount: '36000000', expectedClose: '2026-12-28' }, { actor: asUser(o.owner), orgId: o.orgId });
    const et = await o.createEventType(o.owner, 'Họp triển khai');
    const bAi = await aBooking(o, et, pAi, dAi.id, 3);
    const bBudget = await aBooking(o, et, pAi, dAi.id, 5);
    const bReused = await aBooking(o, et, pAi, dAi.id, 7);
    // Simulate sweepBookingPrep (#6512) having already stored AI words for bReused -> sweepPreMeetingBriefs MUST reuse without calling reader.meetingBrief!
    await rows(
      `UPDATE ludy_crm.booking
          SET prep_starts_at = starts_at,
              prep_at = now(),
              prep_state = 'ai',
              prep_summary = 'Bản tóm tắt đã tạo sẵn từ booking_prep.',
              prep_points = '["Điểm tái sử dụng 1","Điểm tái sử dụng 2"]'::jsonb
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, bReused],
    );

    let callIndex = 0;
    const reader: Pick<InboxReader, 'meetingBrief'> = {
      meetingBrief: async () => {
        callIndex += 1;
        if (callIndex === 1) {
          return {
            kind: 'brief',
            brief: {
              summary: 'Dy đã tổng hợp cơ hội Gói phần mềm kế toán của Nguyễn Minh Trí trước buổi họp.',
              points: ['Xác nhận phạm vi triển khai phần mềm', 'Chốt tiến độ bàn giao cuối tháng'],
            },
          };
        }
        throw new AiBudgetExhaustedError('module', 'budget exhausted');
      },
    };
    const meter = { budget: async () => ({ ok: true }), record: async () => {} } as unknown as AiMeter;

    const swept = await sweepPreMeetingBriefs({ runtime: worker, workerDb, reader, meter });
    expect(swept.staged).toBe(3);
    // Strictly 2 model calls (bAi + bBudget); bReused reused booking.prep_* with 0 extra LLM calls
    expect(callIndex).toBe(2);

    const listed = await rt.query<PreMeetingBriefListOutput>('crm.pre_meeting_brief.list', {}, { actor: asUser(o.owner), orgId: o.orgId });
    const aiRow = listed.items.find((i) => i.targetId === bAi)!;
    const fallbackRow = listed.items.find((i) => i.targetId === bBudget)!;
    const reusedRow = listed.items.find((i) => i.targetId === bReused)!;
    expect(aiRow.origin).toBe('ai');
    expect(aiRow.tainted).toBe(true);
    expect(fallbackRow.origin).toBe('fallback');
    expect(fallbackRow.tainted).toBe(false);
    expect(reusedRow.origin).toBe('ai');
    expect(reusedRow.summary).toBe('Bản tóm tắt đã tạo sẵn từ booking_prep.');

    // Reschedule bReused -> old pending brief is immediately hidden from list; next sweep stages new brief & expires superseded pending row
    const movedStartsAt = new Date(Date.now() + 9 * 3_600_000);
    await rows(`UPDATE ludy_crm.booking SET starts_at = $3, ends_at = $4 WHERE org_id = $1 AND id = $2`, [
      o.orgId,
      bReused,
      movedStartsAt,
      new Date(movedStartsAt.getTime() + 1_800_000),
    ]);
    const listAfterMove = await rt.query<PreMeetingBriefListOutput>('crm.pre_meeting_brief.list', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(listAfterMove.items.some((i) => i.id === reusedRow.id)).toBe(false);
    const sweptMoved = await sweepPreMeetingBriefs({ runtime: worker, workerDb, reader: null, meter: null });
    expect(sweptMoved.staged).toBe(1);
    const oldReusedState = (await rows<{ status: string; summary: string }>('SELECT status, summary FROM ludy_crm.pre_meeting_brief WHERE org_id = $1 AND id = $2', [o.orgId, reusedRow.id]))[0]!;
    expect(oldReusedState).toEqual({ status: 'expired', summary: '[đã hết hạn]' });

    // Acknowledge the new moved brief, then age target_starts_at past +1 day -> expire sweep scrubs text while keeping status/decided_by
    const listMoved = await rt.query<PreMeetingBriefListOutput>('crm.pre_meeting_brief.list', { bookingId: bReused }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(listMoved.items).toHaveLength(1);
    const newReusedId = listMoved.items[0]!.id;
    await rt.execute('crm.pre_meeting_brief.acknowledge', { briefId: newReusedId }, { actor: asUser(o.owner), orgId: o.orgId });
    await rows(
      `UPDATE ludy_crm.pre_meeting_brief SET target_starts_at = now() - interval '2 days' WHERE org_id = $1 AND id = $2`,
      [o.orgId, newReusedId],
    );

    // Turn booking_prep_on OFF before cleanup sweep -> cleanup MUST still expire pending rows AND scrub post-meeting decided rows!
    await rt.execute('crm.booking_prep.set_enabled', { enabled: false }, { actor: asUser(o.owner), orgId: o.orgId });

    // Expiry sweep scrubs overdue pending brief text (status = 'expired') AND post-meeting decided brief text (status kept)
    await rows(`UPDATE ludy_crm.pre_meeting_brief SET expires_at = now() - interval '1 hour' WHERE org_id = $1 AND id = $2`, [o.orgId, fallbackRow.id]);
    const expired = await sweepPreMeetingBriefsExpired({ runtime: worker, workerDb });
    expect(expired.expired).toBeGreaterThanOrEqual(2);
    const expRow = (await rows<{ status: string; summary: string }>('SELECT status, summary FROM ludy_crm.pre_meeting_brief WHERE org_id = $1 AND id = $2', [o.orgId, fallbackRow.id]))[0]!;
    expect(expRow).toEqual({ status: 'expired', summary: '[đã hết hạn]' });
    const scrubbedDecided = (await rows<{ status: string; summary: string; decided_by: string | null; facts: unknown }>(
      'SELECT status, summary, decided_by, facts FROM ludy_crm.pre_meeting_brief WHERE org_id = $1 AND id = $2',
      [o.orgId, newReusedId],
    ))[0]!;
    expect(scrubbedDecided).toEqual({ status: 'acknowledged', summary: '[đã xóa]', decided_by: o.owner, facts: {} });

    // Worker-only definers strictly refuse ludy_app
    const appPool = pools[0] as pg.Pool;
    const nowIso = new Date().toISOString();
    await expect(appPool.query('SELECT * FROM ludy_crm.pre_meeting_brief_booking_orgs($1::timestamptz, $1::timestamptz, NULL, 10)', [nowIso])).rejects.toThrow();
    await expect(appPool.query('SELECT * FROM ludy_crm.pre_meeting_brief_expired_orgs($1::timestamptz, NULL, 10)', [nowIso])).rejects.toThrow();
    await expect(appPool.query('SELECT * FROM ludy_meetings.pre_meeting_brief_orgs($1::timestamptz, $1::timestamptz, NULL, 10)', [nowIso])).rejects.toThrow();
    await expect(appPool.query('SELECT * FROM ludy_meetings.pre_meeting_brief_upcoming($1::uuid, $2::timestamptz, $2::timestamptz, 10)', [o.orgId, nowIso])).rejects.toThrow();

    // PDPL erasure of person scrubs remaining pending brief and dismisses it
    await rt.execute(
      'kernel.personal_data.erase',
      { value: 'minhtri@example.test' },
      { actor: { type: 'user', userId: o.owner, aal: 'aal2', sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) }, orgId: o.orgId },
    );
    const erasedRow = (await rows<{ status: string; summary: string; facts: unknown }>('SELECT status, summary, facts FROM ludy_crm.pre_meeting_brief WHERE org_id = $1 AND id = $2', [o.orgId, aiRow.id]))[0]!;
    expect(erasedRow.status).toBe('dismissed');
    expect(erasedRow.summary).toBe('[đã xóa]');
    expect(erasedRow.facts).toEqual({});
  });

  async function aBooking(
    o: Awaited<ReturnType<typeof makeOrg>>,
    eventTypeId: string,
    partyId: string,
    dealId: string,
    hoursAhead: number,
  ) {
    return o.createBooking(eventTypeId, partyId, new Date(Date.now() + hoursAhead * 3_600_000), { dealId });
  }
});
