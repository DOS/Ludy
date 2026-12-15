// SPDX-License-Identifier: AGPL-3.0-only
// Bounded bulk triage commands (`kernel.conversation.bulk_resolve`, `kernel.conversation.bulk_assign`) and
// `kernel.conversation.get` saved-reply CRM merge context (#9086) on real PostgreSQL 17:
// - enforces 50-UUID limit, unique IDs, and strict input schemas;
// - enforces viewer refusal (403), direct read/write ACLs, channel_access scoping, and org-member assignee checks;
// - prevents cross-tenant or unauthorized existence leakage by mapping missing, foreign, RLS-hidden, and read-only direct threads identically to `not_allowed`;
// - writes metadata-only audit events with zero message text or customer PII;
// - populates non-erased company, verified confirmed future booking (scoped by role), and latest open deal title in `savedReplyContext`.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  CONVERSATION_BULK_MAX,
  type ConversationBulkResult,
  type ConversationDetail,
  type ConversationEvent,
  type PipelineStage,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'conversations' };
const DIRECT_WRITE = 'kernel.conversation.direct.write';

suite('inbox bulk triage and saved-reply merge context (#9086)', () => {
  const dbName = `ludy_test_conv_bulk_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let worker: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const urlFor = (user: string, password: string) => {
    const u = new URL(adminUrl);
    u.username = user;
    u.password = password;
    return u.toString();
  };
  async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => withClient(adminUrl, async (c) => (await c.query<T>(text, params)).rows);
  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@bulk.test`, name: null }) as Promise<string>;

  type Org = { orgId: string; owner: string; admin: string; memberNoDesk: string; desk: string; viewer: string; chA: string; chB: string };
  async function setupOrg(): Promise<Org> {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const [admin, memberNoDesk, desk, viewer] = [await person('admin'), await person('member'), await person('desk'), await person('viewer')];
    await rows(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')",
      [orgId, admin, memberNoDesk, desk, viewer],
    );
    await rows("INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, granted_by) VALUES ($1, $2, 'desk.agent', $3)", [orgId, desk, owner]);
    const chA = randomUUID();
    const chB = randomUUID();
    await rows(
      "INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'sandbox', $3, 'Kênh A', $5), ($1, $4, 'sandbox', $6, 'Kênh B', $5)",
      [orgId, chA, `acct-${randomUUID().slice(0, 8)}`, chB, owner, `acct-${randomUUID().slice(0, 8)}`],
    );
    return { orgId, owner, admin, memberNoDesk, desk, viewer, chA, chB };
  }

  let tick = 0;
  const event = (
    kind: ConversationEvent['kind'],
    threadId: string,
    text: string,
    opts: { direction?: 'in' | 'out'; contactName?: string; contactId?: string } = {},
  ): ConversationEvent => ({
    kind,
    threadId,
    ...(kind === 'comment_thread' ? { postId: 'post-1' } : {}),
    messageId: `m-${threadId}-${tick++}`,
    direction: opts.direction ?? 'in',
    contact: { id: opts.contactId ?? `u-${threadId}`, name: opts.contactName ?? `Khách ${threadId}` },
    text,
    at: new Date(Date.now() - 300_000 + tick * 1000).toISOString(),
  });
  const ingest = (orgId: string, connectionId: string, events: ConversationEvent[]) =>
    worker.execute('kernel.conversation.ingest', { connectionId, events }, { actor: SYSTEM, orgId });
  const threadOf = async (orgId: string, external: string) =>
    ((await rows<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = $2', [orgId, external]))[0] as { id: string }).id;
  const exec = <T>(orgId: string, user: string, command: string, input: unknown) => rt.execute<T>(command, input, { actor: asUser(user), orgId });
  const query = <T>(orgId: string, user: string, command: string, input: unknown) => rt.query<T>(command, input, { actor: asUser(user), orgId });

  beforeAll(async () => {
    await withClient(ADMIN as string, async (c) => void (await c.query(`CREATE DATABASE ${dbName}`)));
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    pool = createPool({ connectionString: urlFor('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: urlFor('ludy_worker', 'test-worker-pw'), max: 2 });
    db = createDb(pool);
    const registered = {
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registered);
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    await withClient(ADMIN, async (c) => void (await c.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`)));
  });

  describe('bulk_resolve & bulk_assign security, isolation, limits, and metadata audit', () => {
    it('enforces the 50-thread bound, unique IDs, viewer denial, and up to 50 bulk transitions with metadata-only audit', async () => {
      const o = await setupOrg();
      const canaryText = 'Tin nhắn mật khách hàng CANARY_9086';
      const batchEvents = Array.from({ length: 50 }, (_, i) =>
        event('comment_thread', `b-${i}`, `${canaryText} ${i}`, { contactName: `Tên Khách CANARY_9086 ${i}` }),
      );
      await ingest(o.orgId, o.chA, batchEvents);
      const ids = await Promise.all(Array.from({ length: 50 }, (_, i) => threadOf(o.orgId, `b-${i}`)));

      // Mark one thread as outbound-last (`pending`) and ensure reopen distinguishes `'pending'` vs `'new'`.
      await ingest(o.orgId, o.chA, [event('comment_thread', 'b-0', 'Shop đã trả lời CANARY_9086', { direction: 'out', contactId: 'u-b-0' })]);

      // Exceeding 50 unique UUIDs or passing duplicates (including mixed-case duplicates) fails Zod validation cleanly.
      await expect(
        exec(o.orgId, o.owner, 'kernel.conversation.bulk_resolve', { conversationIds: [...ids, randomUUID()], action: 'resolve' }),
      ).rejects.toThrow();
      await expect(
        exec(o.orgId, o.owner, 'kernel.conversation.bulk_resolve', { conversationIds: [ids[0], ids[0]], action: 'resolve' }),
      ).rejects.toThrow();
      await expect(
        exec(o.orgId, o.owner, 'kernel.conversation.bulk_resolve', { conversationIds: [ids[0]!.toUpperCase(), ids[0]!.toLowerCase()], action: 'resolve' }),
      ).rejects.toThrow();
      await expect(
        exec(o.orgId, o.owner, 'kernel.conversation.bulk_assign', { conversationIds: [ids[0], ids[0]], assigneeUserId: null }),
      ).rejects.toThrow();

      // Uppercase UUID input normalizes cleanly to match PostgreSQL lowercase UUIDs on bulk_assign + unchanged skip.
      expect(
        await exec<ConversationBulkResult>(o.orgId, o.owner, 'kernel.conversation.bulk_assign', {
          conversationIds: [ids[0]!.toUpperCase()],
          assigneeUserId: o.owner.toUpperCase(),
        }),
      ).toEqual({ done: [ids[0]], skipped: [] });
      expect(
        await exec<ConversationBulkResult>(o.orgId, o.owner, 'kernel.conversation.bulk_assign', {
          conversationIds: [ids[0]!.toUpperCase()],
          assigneeUserId: o.owner.toUpperCase(),
        }),
      ).toEqual({ done: [], skipped: [{ conversationId: ids[0], reason: 'unchanged' }] });

      // Viewer role is refused with 403 FORBIDDEN for both bulk_resolve and bulk_assign.
      await expect(exec(o.orgId, o.viewer, 'kernel.conversation.bulk_resolve', { conversationIds: [ids[0]!], action: 'resolve' })).rejects.toMatchObject({
        status: 403,
      });
      await expect(exec(o.orgId, o.viewer, 'kernel.conversation.bulk_assign', { conversationIds: [ids[0]!], assigneeUserId: o.owner })).rejects.toMatchObject({
        status: 403,
      });

      // Resolve all 50 threads in one command, then repeat (idempotent `'unchanged'`), then reopen all 50.
      expect(ids).toHaveLength(CONVERSATION_BULK_MAX);
      const resolved = await exec<ConversationBulkResult>(o.orgId, o.owner, 'kernel.conversation.bulk_resolve', {
        conversationIds: ids,
        action: 'resolve',
      });
      expect(resolved.done).toEqual(ids);
      expect(resolved.skipped).toEqual([]);

      const resolvedRepeat = await exec<ConversationBulkResult>(o.orgId, o.owner, 'kernel.conversation.bulk_resolve', {
        conversationIds: ids.slice(0, 5),
        action: 'resolve',
      });
      expect(resolvedRepeat.done).toEqual([]);
      expect(resolvedRepeat.skipped).toEqual(ids.slice(0, 5).map((conversationId) => ({ conversationId, reason: 'unchanged' })));

      const reopened = await exec<ConversationBulkResult>(o.orgId, o.owner, 'kernel.conversation.bulk_resolve', {
        conversationIds: ids,
        action: 'reopen',
      });
      expect(reopened.done).toEqual(ids);
      const afterReopen = await rows<{ id: string; status: string; resolved_at: Date | null; resolved_by: string | null }>(
        'SELECT id, status, resolved_at, resolved_by FROM ludy_kernel.conversation WHERE org_id = $1 AND id = ANY($2::uuid[])',
        [o.orgId, [ids[0], ids[1]]],
      );
      const byId = Object.fromEntries(afterReopen.map((r) => [r.id, r]));
      expect(byId[ids[0]!]).toMatchObject({ status: 'pending', resolved_at: null, resolved_by: null });
      expect(byId[ids[1]!]).toMatchObject({ status: 'new', resolved_at: null, resolved_by: null });

      // Metadata-only audit: IDs and counts present, zero customer message text or display names.
      const audits = await rows<{ command: string; detail: Record<string, unknown> }>(
        "SELECT command, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.conversation.bulk_resolve' AND outcome = 'ok' ORDER BY id",
        [o.orgId],
      );
      expect(audits).toHaveLength(3);
      expect(audits[0]?.detail).toMatchObject({ action: 'resolve', done: 50, skipped_items: [] });
      expect(audits[1]?.detail).toMatchObject({
        action: 'resolve',
        done: 0,
        skipped_items: ids.slice(0, 5).map((conversationId) => ({ conversation_id: conversationId, skip_code: 'unchanged' })),
      });
      expect(JSON.stringify(audits)).not.toContain('CANARY_9086');
    });

    it('prevents cross-tenant existence leakage and enforces direct ACL + channel_access on bulk_resolve and bulk_assign', async () => {
      const orgA = await setupOrg();
      const orgB = await setupOrg();

      await ingest(orgA.orgId, orgA.chA, [
        event('comment_thread', 'ca-1', 'Bình luận kênh A'),
        event('direct', 'da-1', 'Tin riêng bí mật A'),
        event('direct', 'da-resolved', 'Tin riêng đã xong A'),
      ]);
      await ingest(orgA.orgId, orgA.chB, [event('comment_thread', 'cb-1', 'Bình luận kênh B')]);
      await ingest(orgB.orgId, orgB.chA, [event('comment_thread', 'ob-1', 'Hội thoại org khác')]);

      const commentA = await threadOf(orgA.orgId, 'ca-1');
      const directA = await threadOf(orgA.orgId, 'da-1');
      const directResolvedA = await threadOf(orgA.orgId, 'da-resolved');
      const commentB = await threadOf(orgA.orgId, 'cb-1');
      const foreignThread = await threadOf(orgB.orgId, 'ob-1');
      const nonexistentId = randomUUID();

      await exec(orgA.orgId, orgA.owner, 'kernel.conversation.resolve', { conversationId: directResolvedA });

      // 1. Member without desk.agent gets identical `not_allowed` for hidden direct thread, resolved direct thread, cross-tenant thread, and random UUID.
      const resNoDesk = await exec<ConversationBulkResult>(orgA.orgId, orgA.memberNoDesk, 'kernel.conversation.bulk_resolve', {
        conversationIds: [commentA, directA, directResolvedA, foreignThread, nonexistentId],
        action: 'resolve',
      });
      expect(resNoDesk.done).toEqual([commentA]);
      expect(resNoDesk.skipped).toEqual([
        { conversationId: directA, reason: 'not_allowed' },
        { conversationId: directResolvedA, reason: 'not_allowed' },
        { conversationId: foreignThread, reason: 'not_allowed' },
        { conversationId: nonexistentId, reason: 'not_allowed' },
      ]);
      // Cross-tenant row was never modified.
      expect((await rows<{ status: string }>('SELECT status FROM ludy_kernel.conversation WHERE id = $1', [foreignThread]))[0]?.status).toBe('new');

      // 2. Member holding direct.read WITHOUT direct.write also gets `not_allowed` for direct threads (never leaking `unchanged`).
      await rows("DELETE FROM ludy_kernel.role_permission WHERE role_key = 'desk.agent' AND permission = $1", [DIRECT_WRITE]);
      try {
        const resReadOnly = await exec<ConversationBulkResult>(orgA.orgId, orgA.desk, 'kernel.conversation.bulk_resolve', {
          conversationIds: [directA, directResolvedA, commentB],
          action: 'resolve',
        });
        expect(resReadOnly.done).toEqual([commentB]);
        expect(resReadOnly.skipped).toEqual([
          { conversationId: directA, reason: 'not_allowed' },
          { conversationId: directResolvedA, reason: 'not_allowed' },
        ]);

        const assignReadOnly = await exec<ConversationBulkResult>(orgA.orgId, orgA.desk, 'kernel.conversation.bulk_assign', {
          conversationIds: [directA, commentB],
          assigneeUserId: orgA.owner,
        });
        expect(assignReadOnly.done).toEqual([commentB]);
        expect(assignReadOnly.skipped).toEqual([{ conversationId: directA, reason: 'not_allowed' }]);
      } finally {
        await rows("INSERT INTO ludy_kernel.role_permission (role_key, permission) VALUES ('desk.agent', $1) ON CONFLICT DO NOTHING", [DIRECT_WRITE]);
      }

      // 3. Reopen comments for assignment tests; restrict `memberNoDesk` to chA via channel_access.
      await exec(orgA.orgId, orgA.owner, 'kernel.conversation.bulk_resolve', { conversationIds: [commentA, commentB], action: 'reopen' });
      await rows('INSERT INTO ludy_kernel.channel_access (org_id, user_id, channel_connection_id, created_by) VALUES ($1, $2, $3, $4)', [
        orgA.orgId,
        orgA.memberNoDesk,
        orgA.chA,
        orgA.owner,
      ]);
      const restrictedRes = await exec<ConversationBulkResult>(orgA.orgId, orgA.memberNoDesk, 'kernel.conversation.bulk_resolve', {
        conversationIds: [commentA, commentB],
        action: 'resolve',
      });
      expect(restrictedRes).toEqual({
        done: [commentA],
        skipped: [{ conversationId: commentB, reason: 'not_allowed' }],
      });

      // 4. bulk_assign: assigning to viewer or user outside org fails loudly with ASSIGNEE_NOT_ALLOWED (422).
      await expect(
        exec(orgA.orgId, orgA.owner, 'kernel.conversation.bulk_assign', { conversationIds: [commentA], assigneeUserId: orgA.viewer }),
      ).rejects.toMatchObject({ code: 'ASSIGNEE_NOT_ALLOWED', status: 422 });
      await expect(
        exec(orgA.orgId, orgA.owner, 'kernel.conversation.bulk_assign', { conversationIds: [commentA], assigneeUserId: orgB.owner }),
      ).rejects.toMatchObject({ code: 'ASSIGNEE_NOT_ALLOWED', status: 422 });

      // Assigning `memberNoDesk` (lacks desk.agent & restricted to chA) onto [commentA, commentB, directA, foreignThread]:
      // foreignThread stays `not_allowed`; commentB & directA get `assignee_not_allowed`; commentA is assigned!
      const partialAssign = await exec<ConversationBulkResult>(orgA.orgId, orgA.owner, 'kernel.conversation.bulk_assign', {
        conversationIds: [commentA, commentB, directA, foreignThread],
        assigneeUserId: orgA.memberNoDesk,
      });
      expect(partialAssign).toEqual({
        done: [commentA],
        skipped: [
          { conversationId: commentB, reason: 'assignee_not_allowed' },
          { conversationId: directA, reason: 'assignee_not_allowed' },
          { conversationId: foreignThread, reason: 'not_allowed' },
        ],
      });

      // Assigning again yields `unchanged`; unassigning clears `assignee_user_id` cleanly.
      expect(
        await exec<ConversationBulkResult>(orgA.orgId, orgA.owner, 'kernel.conversation.bulk_assign', {
          conversationIds: [commentA],
          assigneeUserId: orgA.memberNoDesk,
        }),
      ).toEqual({ done: [], skipped: [{ conversationId: commentA, reason: 'unchanged' }] });

      expect(
        await exec<ConversationBulkResult>(orgA.orgId, orgA.owner, 'kernel.conversation.bulk_assign', {
          conversationIds: [commentA, directA],
          assigneeUserId: orgA.desk,
        }),
      ).toEqual({ done: [commentA, directA], skipped: [] });

      expect(
        await exec<ConversationBulkResult>(orgA.orgId, orgA.owner, 'kernel.conversation.bulk_assign', {
          conversationIds: [commentA, directA],
          assigneeUserId: null,
        }),
      ).toEqual({ done: [commentA, directA], skipped: [] });
      expect(
        await rows<{ assignee_user_id: string | null }>('SELECT assignee_user_id FROM ludy_kernel.conversation WHERE id = ANY($1::uuid[])', [
          [commentA, directA],
        ]),
      ).toEqual([{ assignee_user_id: null }, { assignee_user_id: null }]);

      const assignAudit = await rows<{ detail: Record<string, unknown> }>(
        "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.conversation.bulk_assign' AND outcome = 'ok' ORDER BY id DESC LIMIT 1",
        [orgA.orgId],
      );
      expect(assignAudit[0]?.detail).toMatchObject({ assigned: false, done: 2, skipped_items: [] });
    });
  });

  describe('kernel.conversation.get savedReplyContext (#9086)', () => {
    it('returns linked company, next confirmed verified booking scoped by role, and latest open deal title with CRM-off and unlinked fallbacks', async () => {
      const o = await setupOrg();
      await ingest(o.orgId, o.chA, [
        event('comment_thread', 'sr-unlinked', 'Hỏi thông tin', { contactName: 'Khách tự do' }),
        event('comment_thread', 'sr-person', 'Cho xem báo giá', { contactName: 'Chị Hoa' }),
        event('comment_thread', 'sr-org', 'Hỏi hợp đồng', { contactName: 'Đại diện ABC' }),
      ]);
      const unlinkedId = await threadOf(o.orgId, 'sr-unlinked');
      const personThreadId = await threadOf(o.orgId, 'sr-person');
      const orgThreadId = await threadOf(o.orgId, 'sr-org');

      // 1. Unlinked thread returns nulls across savedReplyContext.
      const unlinkedDetail = await query<ConversationDetail>(o.orgId, o.owner, 'kernel.conversation.get', { conversationId: unlinkedId });
      expect(unlinkedDetail.savedReplyContext).toEqual({ companyName: null, nextBookingAt: null, openDealTitle: null });

      // 2. Link person + company + duplicate/open deals + bookings (past, unverified, and future bookings hosted by different staff).
      const companyRes = await exec<{ partyId: string }>(o.orgId, o.owner, 'kernel.party.create', { kind: 'organization', name: 'Công ty An Khang' });
      const personRes = await exec<{ partyId: string; version: number }>(o.orgId, o.owner, 'kernel.party.create', { kind: 'person', name: 'Chị Hoa' });
      await exec(o.orgId, o.owner, 'kernel.party.set_company', {
        partyId: personRes.partyId,
        companyId: companyRes.partyId,
        version: personRes.version,
      });
      await exec(o.orgId, o.owner, 'kernel.conversation.link_contact', { conversationId: personThreadId, partyId: personRes.partyId });
      await exec(o.orgId, o.owner, 'kernel.conversation.link_contact', { conversationId: orgThreadId, partyId: companyRes.partyId });

      const stages = await exec<PipelineStage[]>(o.orgId, o.owner, 'crm.pipeline.setup', {});
      const openStage = stages.find((s) => s.kind === 'open')!;
      const wonStage = stages.find((s) => s.kind === 'won')!;
      const wonDeal = await exec<{ id: string; version: number }>(o.orgId, o.owner, 'crm.deal.create', {
        partyId: personRes.partyId,
        title: 'Cơ hội đã thắng',
        amount: '10000000',
        expectedClose: null,
        stageId: openStage.id,
      });
      await exec(o.orgId, o.owner, 'crm.deal.move', {
        dealId: wonDeal.id,
        version: wonDeal.version,
        stageId: wonStage.id,
      });
      const olderDeal = await exec<{ id: string }>(o.orgId, o.owner, 'crm.deal.create', {
        partyId: personRes.partyId,
        title: 'Cơ hội cũ hơn',
        amount: '5000000',
        expectedClose: null,
        stageId: openStage.id,
      });
      const newerDeal = await exec<{ id: string }>(o.orgId, o.owner, 'crm.deal.create', {
        partyId: personRes.partyId,
        title: 'Gói ERP Q1',
        amount: '25000000',
        expectedClose: null,
        stageId: openStage.id,
      });
      await rows('UPDATE ludy_crm.deal SET updated_at = now() - interval \'2 hours\' WHERE org_id = $1 AND id = $2', [o.orgId, olderDeal.id]);
      await rows('UPDATE ludy_crm.deal SET updated_at = now() WHERE org_id = $1 AND id = $2', [o.orgId, newerDeal.id]);

      const ownerTypeId = (
        await rows<{ id: string }>(
          "INSERT INTO ludy_crm.event_type (org_id, slug, title, duration_min, host_user_id, created_by) VALUES ($1, $2, 'Tư vấn Owner', 30, $3, $3) RETURNING id",
          [o.orgId, `owner-type-${randomUUID().slice(0, 6)}`, o.owner],
        )
      )[0]!.id;
      const memberTypeId = (
        await rows<{ id: string }>(
          "INSERT INTO ludy_crm.event_type (org_id, slug, title, duration_min, host_user_id, created_by) VALUES ($1, $2, 'Tư vấn Nhân viên', 30, $3, $4) RETURNING id",
          [o.orgId, `member-type-${randomUUID().slice(0, 6)}`, o.memberNoDesk, o.owner],
        )
      )[0]!.id;

      const addBooking = async (typeId: string, calHost: string, startsSql: string, endsSql: string, opts: { status?: string; unverified?: boolean } = {}) => {
        const isCancelled = opts.status === 'cancelled';
        const calId = (
          await rows<{ id: string }>(
            `INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, kind, status, cancelled_at, created_by)
             VALUES ($1, $2, ${startsSql}, ${endsSql}, 'Asia/Ho_Chi_Minh', 'booking', $3, ${isCancelled ? 'now()' : 'NULL'}, $2) RETURNING id`,
            [o.orgId, calHost, isCancelled ? 'cancelled' : 'active'],
          )
        )[0]!.id;
        await rows(
          `INSERT INTO ludy_crm.booking (org_id, event_type_id, calendar_event_id, starts_at, ends_at, status, cancelled_at, party_id, party_unverified, visitor_name, time_zone)
           VALUES ($1, $2, $3, ${startsSql}, ${endsSql}, $4, ${isCancelled ? 'now()' : 'NULL'}, $5, $6, 'Chị Hoa', 'Asia/Ho_Chi_Minh')`,
          [o.orgId, typeId, calId, opts.status ?? 'confirmed', personRes.partyId, opts.unverified ?? false],
        );
      };

      // Past / unverified / cancelled earlier future bookings must all be ignored.
      await addBooking(ownerTypeId, o.owner, "now() - interval '1 day'", "now() - interval '23 hours'");
      await addBooking(ownerTypeId, o.owner, "now() + interval '1 day'", "now() + interval '1 day 30 minutes'", { unverified: true });
      await addBooking(ownerTypeId, o.owner, "now() + interval '2 days'", "now() + interval '2 days 30 minutes'", { status: 'cancelled' });
      // Valid earliest owner-hosted booking (+3 days) vs member-hosted booking (+5 days).
      await addBooking(ownerTypeId, o.owner, "now() + interval '3 days'", "now() + interval '3 days 30 minutes'");
      await addBooking(memberTypeId, o.memberNoDesk, "now() + interval '5 days'", "now() + interval '5 days 30 minutes'");

      const ownerDetail = await query<ConversationDetail>(o.orgId, o.owner, 'kernel.conversation.get', { conversationId: personThreadId });
      expect(ownerDetail.savedReplyContext?.companyName).toBe('Công ty An Khang');
      expect(ownerDetail.savedReplyContext?.openDealTitle).toBe('Gói ERP Q1');
      expect(ownerDetail.savedReplyContext?.nextBookingAt).not.toBeNull();
      const ownerDiffDays = (Date.parse(ownerDetail.savedReplyContext!.nextBookingAt!) - Date.now()) / 86_400_000;
      expect(ownerDiffDays).toBeGreaterThan(2.5);
      expect(ownerDiffDays).toBeLessThan(3.5);

      // Member only sees their own hosted booking (+5 days), never owner's +3d booking; viewer sees no booking time.
      const memberDetail = await query<ConversationDetail>(o.orgId, o.memberNoDesk, 'kernel.conversation.get', { conversationId: personThreadId });
      expect(memberDetail.savedReplyContext?.companyName).toBe('Công ty An Khang');
      expect(memberDetail.savedReplyContext?.openDealTitle).toBe('Gói ERP Q1');
      const memberDiffDays = (Date.parse(memberDetail.savedReplyContext!.nextBookingAt!) - Date.now()) / 86_400_000;
      expect(memberDiffDays).toBeGreaterThan(4.5);
      expect(memberDiffDays).toBeLessThan(5.5);

      const viewerDetail = await query<ConversationDetail>(o.orgId, o.viewer, 'kernel.conversation.get', { conversationId: personThreadId });
      expect(viewerDetail.savedReplyContext).toEqual({
        companyName: 'Công ty An Khang',
        nextBookingAt: null,
        openDealTitle: 'Gói ERP Q1',
      });

      // Organization contact directly exposes its own name as `companyName`.
      const orgDetail = await query<ConversationDetail>(o.orgId, o.owner, 'kernel.conversation.get', { conversationId: orgThreadId });
      expect(orgDetail.savedReplyContext).toEqual({
        companyName: 'Công ty An Khang',
        nextBookingAt: null,
        openDealTitle: null,
      });

      // With CRM app disabled via kernel.org.set_app, companyName stays while deal/booking drop to null cleanly.
      await exec(o.orgId, o.owner, 'kernel.org.set_app', { module: 'crm', enabled: false });
      const crmOffDetail = await query<ConversationDetail>(o.orgId, o.owner, 'kernel.conversation.get', { conversationId: personThreadId });
      expect(crmOffDetail.savedReplyContext).toEqual({
        companyName: 'Công ty An Khang',
        nextBookingAt: null,
        openDealTitle: null,
      });
    });
  });
});
