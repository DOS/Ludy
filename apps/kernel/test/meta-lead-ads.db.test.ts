// SPDX-License-Identifier: AGPL-3.0-only
// Meta Lead Ads intake end-to-end on PostgreSQL 17 (issue #8175, plan docs/plan/conversations-channels.md section 4.8):
// signed leadgen webhook -> Graph fetch -> read-only kind=lead thread (sender_unverified=true, tainted message) ->
// deterministic contact match by phone/email or external party create -> first-stage CRM deal ->
// dedupe by leadgen_id -> no-reply guard & auto-draft skip -> zero answer PII in audit_event ->
// disconnect & DSR erase -> Home "Hôm nay" uncontacted leads count.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FacebookPagePublisher, type Fetch } from '@ludy/channel';
import { createDb, createPool, type Db } from '@ludy/db';
import { sql } from 'kysely';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  LEAD_DEAL_DEFAULT_TITLE,
  type ConversationDetail,
  type ConversationErased,
  type ConversationPersonalDataResult,
  type Deal,
  type TodayItem,
} from '@ludy/kernel-contract';
import { CredentialVault, DomainError, Runtime, type BlobStore } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { loadConfig } from '../src/config.ts';
import { runConversationIntake } from '../src/conversations-worker.ts';
import { FACEBOOK_SIGNATURE_HEADER, FACEBOOK_WEBHOOK_PATH } from '../src/facebook-webhook.ts';
import { createHttpApp } from '../src/http.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const APP_SECRET = 'a'.repeat(32);
const VERIFY_TOKEN = 'v'.repeat(28);
const SECRET_ANSWER = 'Nhu cau dat 50 hop qua tet cho cong ty ABC 0900000111';

function signHub(body: string, secret = APP_SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(new TextEncoder().encode(body)).digest('hex')}`;
}

suite('Meta Lead Ads intake on PostgreSQL (#8175)', () => {
  const dbName = `ludy_test_meta_lead_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let worker: Runtime;
  const broker = new CredentialVault([{ id: 'k1', key: randomBytes(32) }]);
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, mfaAt: new Date() });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function person(name: string) {
    return upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@meta-lead.test`, name: null });
  }

  function buildApp() {
    const config = loadConfig({
      DATABASE_URL: adminUrl,
      AUTH_JWT_SECRET: 'x'.repeat(32),
      AUTH_ISSUER: 'ludy-auth',
    });
    return createHttpApp({
      config,
      runtime: rt,
      store: {} as BlobStore,
      authenticate: async () => {
        throw new DomainError('UNAUTHENTICATED', 401, 'unauthenticated');
      },
      pool,
      aiEnabled: false,
      facebookWebhook: {
        appSecret: APP_SECRET,
        verifyToken: VERIFY_TOKEN,
      },
    });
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
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    const w = new URL(adminUrl);
    w.username = 'ludy_worker';
    w.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: w.toString(), max: 2 });
    workerDb = createDb(workerPool);
    const registered = {
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registered);
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('ingests a Meta Lead Ads submission, matches or creates contacts, opens a first-stage deal, enforces read-only, erases cleanly, and counts uncontacted leads on Home', async () => {
    const owner = await person('owner');
    const viewer = await person('viewer');
    const { orgId } = await createOrg(rt, asUser(owner), `Lead Org ${randomUUID().slice(0, 6)}`);
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')`, [orgId, viewer]);
    });

    const pageId = '100200300400999';
    const sealed = broker.seal(JSON.stringify({ accessToken: 'page-lead-token-123' }), {
      orgId,
      provider: 'facebook_page',
      externalAccountId: pageId,
    });
    const { connectionId } = await rt.execute<{ connectionId: string }>(
      'kernel.channel.connect',
      {
        provider: 'facebook_page',
        externalAccountId: pageId,
        displayName: 'Tiệm Quà Tết',
        scopes: ['pages_show_list', 'pages_read_engagement', 'pages_manage_metadata', 'leads_retrieval'],
        expiresAt: null,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(owner), orgId },
    );

    // Pre-existing contact for deterministic phone match (+84 vs 0900).
    const existingPhoneParty = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Trần Thị Cũ', phone: '0900 000 222', email: null },
      { actor: asUser(owner), orgId },
    );
    // Pre-existing contact for deterministic email match.
    const existingEmailParty = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Lê Văn Mail', phone: null, email: 'levanmail@example.test' },
      { actor: asUser(owner), orgId },
    );

    const leadDataById = new Map<string, Record<string, unknown>>([
      [
        '9001001',
        {
          id: '9001001',
          created_time: new Date(Date.now() - 120_000).toISOString(),
          form_id: '44001',
          form_name: 'Đăng ký báo giá hộp quà Tết',
          ad_id: '77001',
          ad_name: 'Quảng cáo Tết 2027',
          field_data: [
            { name: 'full_name', values: ['Nguyễn Khách Mới'] },
            { name: 'phone_number', values: ['+84 900 000 111'] },
            { name: 'email', values: ['khachmoi@example.test'] },
            { name: 'ghi_chu', values: [SECRET_ANSWER] },
          ],
        },
      ],
      [
        '9001002',
        {
          id: '9001002',
          created_time: new Date(Date.now() - 120_000).toISOString(),
          form_id: '44002',
          form_name: null,
          ad_id: '77002',
          ad_name: null,
          field_data: [
            { name: 'full_name', values: ['Người Trùng SĐT'] },
            { name: 'phone_number', values: ['+84900000222'] },
          ],
        },
      ],
      [
        '9001003',
        {
          id: '9001003',
          created_time: new Date(Date.now() - 120_000).toISOString(),
          form_id: '44003',
          form_name: 'Form Email Match',
          field_data: [
            { name: 'full_name', values: ['Người Trùng Email'] },
            { name: 'email', values: ['LEVANMAIL@EXAMPLE.TEST'] },
          ],
        },
      ],
    ]);

    const fetchedLeadIds: string[] = [];
    const fetchImpl: Fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const match = /\/(\d+)\?/.exec(url);
      const id = match?.[1] ?? '';
      fetchedLeadIds.push(id);
      const record = leadDataById.get(id);
      if (!record) return new Response(JSON.stringify({ error: { code: 100, message: 'Not found' } }), { status: 404 });
      return new Response(JSON.stringify(record), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const fbConversations = new FacebookPagePublisher({ appSecret: APP_SECRET }, fetchImpl).conversations!;
    const businessLookup = {
      broker,
      adapter: (provider: string) => (provider === 'facebook_page' ? fbConversations : undefined),
    };

    const app = buildApp();
    const nowSec = Math.floor(Date.now() / 1000);
    const sendLeadWebhook = async (leadgenId: string, formId: string) => {
      const body = JSON.stringify({
        object: 'page',
        entry: [
          {
            id: pageId,
            time: nowSec,
            changes: [{ field: 'leadgen', value: { leadgen_id: leadgenId, page_id: pageId, form_id: formId, created_time: nowSec - 10 } }],
          },
        ],
      });
      return app.request(FACEBOOK_WEBHOOK_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [FACEBOOK_SIGNATURE_HEADER]: signHub(body) },
        body,
      });
    };

    // 1. New lead creates read-only thread, new external party, and first-stage deal.
    const res1 = await sendLeadWebhook('9001001', '44001');
    expect(res1.status).toBe(200);
    const intake1 = await runConversationIntake({ workerDb, runtime: worker, businessLookup, log: () => {} });
    expect(intake1).toEqual({ stored: 1, dropped: 0 });
    expect(fetchedLeadIds).toEqual(['9001001']);

    // Duplicate delivery creates nothing new and does not re-fetch Graph.
    const dupRes = await sendLeadWebhook('9001001', '44001');
    expect(dupRes.status).toBe(200);
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.conversation_inbound_pending (provider, body) VALUES ('facebook_page', $1)`,
        [
          Buffer.from(
            JSON.stringify({
              object: 'page',
              entry: [{ id: pageId, time: nowSec, changes: [{ field: 'leadgen', value: { leadgen_id: '9001001', page_id: pageId, form_id: '44001', created_time: nowSec - 10 } }] }],
            }),
          ),
        ],
      );
    });
    const intakeDup = await runConversationIntake({ workerDb, runtime: worker, businessLookup, log: () => {} });
    expect(intakeDup).toEqual({ stored: 0, dropped: 0 });
    expect(fetchedLeadIds).toEqual(['9001001']);

    const list1 = await rt.query<{ items: Array<{ id: string; kind: string; contact: { partyId: string | null }; lead?: { formName: string | null; adName: string | null; formId: string | null } }> }>(
      'kernel.conversation.list',
      { kind: 'lead', status: 'new' },
      { actor: asUser(owner), orgId },
    );
    expect(list1.items).toHaveLength(1);
    const lead1Id = list1.items[0]!.id;
    const lead1PartyId = list1.items[0]!.contact.partyId!;
    expect(lead1PartyId).toBeTruthy();
    expect(list1.items[0]!.lead).toEqual({ formName: 'Đăng ký báo giá hộp quà Tết', adName: 'Quảng cáo Tết 2027', formId: '44001' });

    // Verify DB state: sender_unverified=true, message tainted=true, party source_trust='external', zero answer text in audit_event.
    const dbCheck = await admin(async (c) => {
      const conv = (await c.query<{ sender_unverified: boolean; kind: string }>('SELECT sender_unverified, kind FROM ludy_kernel.conversation WHERE id = $1', [lead1Id])).rows[0];
      const msg = (await c.query<{ tainted: boolean; body: string }>('SELECT tainted, body FROM ludy_kernel.conversation_message WHERE conversation_id = $1', [lead1Id])).rows[0];
      const party = (await c.query<{ source_trust: string; name: string }>('SELECT source_trust, name FROM ludy_kernel.party WHERE id = $1', [lead1PartyId])).rows[0];
      const leakedAudit = (await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND detail::text ILIKE $2`, [orgId, `%${SECRET_ANSWER.slice(0, 20)}%`])).rows[0];
      return { conv, msg, party, leakedAudit: Number(leakedAudit?.n ?? 0) };
    });
    const draftDue = (await sql<{ conversation_id: string }>`SELECT conversation_id FROM ludy_kernel.conversation_draft_due(50)`.execute(workerDb)).rows;
    expect(dbCheck.conv).toEqual({ sender_unverified: true, kind: 'lead' });
    expect(dbCheck.msg?.tainted).toBe(true);
    expect(dbCheck.msg?.body).toContain(SECRET_ANSWER);
    expect(dbCheck.party).toEqual({ source_trust: 'external', name: 'Nguyễn Khách Mới' });
    expect(dbCheck.leakedAudit).toBe(0);
    expect(draftDue.some((r) => r.conversation_id === lead1Id)).toBe(false);

    // First-stage deal was created with form name as title.
    const deals1 = await rt.query<Deal[]>('crm.party.deals', { partyId: lead1PartyId }, { actor: asUser(owner), orgId });
    expect(deals1).toHaveLength(1);
    expect(deals1[0]!.title).toBe('Đăng ký báo giá hộp quà Tết');

    // Read-only: reply and draft_request are refused cleanly; detail.reply says not_supported.
    const detail1 = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: lead1Id }, { actor: asUser(owner), orgId });
    expect(detail1.reply).toEqual({ allowed: false, reason: 'not_supported' });
    await expect(
      rt.execute('kernel.conversation.reply', { conversationId: lead1Id, body: 'Chao ban', lastSeenSeq: 1 }, { actor: asUser(owner), orgId }),
    ).rejects.toMatchObject({ code: 'REPLY_NOT_SUPPORTED', status: 409 });
    await expect(
      rt.execute('kernel.conversation.draft_request', { conversationId: lead1Id }, { actor: asUser(owner), orgId }),
    ).rejects.toMatchObject({ code: 'REPLY_NOT_SUPPORTED', status: 409 });

    // 2. Deterministic phone match links to existing party without creating a duplicate, and uses Vietnamese default deal title when form name is missing.
    expect((await sendLeadWebhook('9001002', '44002')).status).toBe(200);
    expect((await sendLeadWebhook('9001003', '44003')).status).toBe(200);
    const intake2 = await runConversationIntake({ workerDb, runtime: worker, businessLookup, log: () => {} });
    expect(intake2).toEqual({ stored: 2, dropped: 0 });

    const phoneDeals = await rt.query<Deal[]>('crm.party.deals', { partyId: existingPhoneParty.partyId }, { actor: asUser(owner), orgId });
    expect(phoneDeals).toHaveLength(1);
    expect(phoneDeals[0]!.title).toBe(LEAD_DEAL_DEFAULT_TITLE);

    const emailDeals = await rt.query<Deal[]>('crm.party.deals', { partyId: existingEmailParty.partyId }, { actor: asUser(owner), orgId });
    expect(emailDeals).toHaveLength(1);
    expect(emailDeals[0]!.title).toBe('Form Email Match');

    // 3. Home "Hôm nay": only open lead threads older than 1 hour with no note/task/quote/booking are counted; kernel.conversation.today does not double-count leads.
    const todayFresh = await rt.query<TodayItem[]>('crm.today', {}, { actor: asUser(owner), orgId });
    expect(todayFresh.find((i) => i.id === 'uncontacted-leads')).toBeUndefined();

    const convToday = await rt.query<TodayItem[]>('kernel.conversation.today', {}, { actor: asUser(owner), orgId });
    expect(convToday).toEqual([]);

    // Age lead1 past 1 hour -> Home shows 1 uncontacted lead for owner, 0 for viewer.
    await admin(async (c) => {
      await c.query(`UPDATE ludy_kernel.conversation SET opened_at = now() - interval '2 hours' WHERE id = $1`, [lead1Id]);
    });
    const todayAged = await rt.query<TodayItem[]>('crm.today', {}, { actor: asUser(owner), orgId });
    expect(todayAged.find((i) => i.id === 'uncontacted-leads')).toMatchObject({
      kind: 'message',
      app: 'crm',
      title: { key: 'crm.uncontactedLeads', params: { count: 1 } },
      count: 1,
      href: '/social/inbox?kind=lead',
    });
    const todayViewer = await rt.query<TodayItem[]>('crm.today', {}, { actor: asUser(viewer), orgId });
    expect(todayViewer.find((i) => i.id === 'uncontacted-leads')).toBeUndefined();

    // Adding an internal note removes lead1 from uncontacted leads count; assign and resolve work too.
    await rt.execute('kernel.conversation.assign', { conversationId: lead1Id, assigneeUserId: owner }, { actor: asUser(owner), orgId });
    await rt.execute('kernel.conversation.note', { conversationId: lead1Id, body: 'Đã gọi tư vấn cho khách' }, { actor: asUser(owner), orgId });
    const todayAfterNote = await rt.query<TodayItem[]>('crm.today', {}, { actor: asUser(owner), orgId });
    expect(todayAfterNote.find((i) => i.id === 'uncontacted-leads')).toBeUndefined();

    // 4. DSR find + erase removes lead1 cleanly without breaking the linked CRM deal (ON DELETE SET NULL).
    const found = await rt.execute<ConversationPersonalDataResult>(
      'kernel.conversation.personal_data_find',
      { value: '0900 000 111' },
      { actor: asUser(owner), orgId },
    );
    expect(found.items.length).toBeGreaterThanOrEqual(1);
    const erased = await rt.execute<ConversationErased>(
      'kernel.conversation.erase_contact',
      { ...found.items[0]!.eraseTarget, confirm: true },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(erased.threads).toBe(1);
    const dealsAfterDsr = await rt.query<Deal[]>('crm.party.deals', { partyId: lead1PartyId }, { actor: asUser(owner), orgId });
    expect(dealsAfterDsr).toHaveLength(1);

    // 5. Disconnect + erase_channel removes remaining lead threads cleanly.
    await rt.execute('kernel.channel.disconnect', { connectionId }, { actor: asUser(owner), orgId });
    const erasedChan = await rt.execute<ConversationErased>(
      'kernel.conversation.erase_channel',
      { connectionId, confirm: true },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(erasedChan.threads).toBe(2);
  });
});
