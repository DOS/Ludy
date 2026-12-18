// SPDX-License-Identifier: AGPL-3.0-only
// Email campaign send-time suggestion DB + RPC integration tests on PostgreSQL 17 (#9835, crm.md section 10.4):
// 1) Aggregates the org's own delivered, opt-in click, and inbound email reply timestamps over the last 90 days
//    in Asia/Ho_Chi_Minh, picking top 1-2 slots and completely ignoring open_count and >90-day events.
// 2) Returns deterministic Tuesday/Thursday 09:00 Asia/Ho_Chi_Minh defaults with explicit reason when below
//    delivery or engagement thresholds.
// 3) Enforces org tenant isolation (404 on cross-org audience, zero history leakage).
// 4) Works identically with AI off, and meters optional AI rephrase through email.send_time_explain with
//    graceful degradation to the plain deterministic sentence when AI is off or budget is exhausted.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EmailWriter } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  EMAIL_SEND_TIME_MIN_DELIVERED,
  EMAIL_SEND_TIME_MIN_ENGAGEMENT,
  EMAIL_SEND_TIME_TIMEZONE,
  EMAIL_SEND_TIME_WINDOW_DAYS,
  type EmailAudience,
  type EmailCampaignSendTimeSuggestion,
  type EmailContact,
  type EmailTopic,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  generateVaultKey,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { configureEmail, emailCommands, emailQueries } from '@ludy/mod-email';
import { memberMeter } from '../src/ai-meter.ts';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const INBOUND_DOMAIN = 'in.ludy-test.example';
const JWT_SECRET = 'email-send-time-test-jwt-secret-0123456789';
const JWT_ISSUER = 'ludy-auth';
const SUITE = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const bytes = this.blobs.get(key);
    if (!bytes) throw new Error(`missing ${key}`);
    return bytes;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

function readHttpBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function openAiEnvelope(payload: unknown): string {
  return JSON.stringify({
    id: `chatcmpl-${randomUUID()}`,
    object: 'chat.completion',
    created: 1_700_000_000,
    model: 'test-model',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: JSON.stringify(payload) },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 90, completion_tokens: 45, total_tokens: 135 },
  });
}

/**
 * Returns a Date in the past (at least `minDaysAgo` days ago) that falls exactly on the given
 * ISO weekday (1=Mon..7=Sun) and local hour (0..23) in Asia/Ho_Chi_Minh (+07:00).
 */
function recentVietnamTimestamp(targetIsoWeekday: number, hourVn: number, minDaysAgo: number): Date {
  const vnOffsetMs = 7 * 3_600_000;
  const anchor = new Date(Date.now() - minDaysAgo * 86_400_000 + vnOffsetMs);
  const year = anchor.getUTCFullYear();
  const month = anchor.getUTCMonth();
  const day = anchor.getUTCDate();
  const jsDow = anchor.getUTCDay();
  const isoDow = jsDow === 0 ? 7 : jsDow;
  const backDays = (isoDow - targetIsoWeekday + 7) % 7;
  const utcMs = Date.UTC(year, month, day - backDays, hourVn, 15, 0, 0) - vnOffsetMs;
  return new Date(utcMs);
}

SUITE('email campaign send-time suggestion (#9835)', () => {
  const dbName = `ludy_test_send_time_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let api: Runtime;
  let vault: CredentialVault;
  let openAiServer: ReturnType<typeof createServer>;
  let openAiCalls = 0;
  let appWithAi: ReturnType<typeof createHttpApp>;
  let appAiOff: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return (await client.query<T>(text, params)).rows;
    } finally {
      await client.end();
    }
  }

  async function seedUser(label: string) {
    const tag = `${label}-${randomUUID().slice(0, 8)}`.toLowerCase();
    const subject = `sub-${tag}`;
    const email = `${tag}@example.com`;
    const session = randomUUID();
    const userId = await upsertIdentity(db, {
      issuer: JWT_ISSUER,
      subject,
      email,
      name: `User ${label}`,
    });
    return { userId, subject, email, session };
  }

  async function tokenFor(who: { subject: string; email: string; session: string }) {
    return new SignJWT({
      role: 'authenticated',
      email: who.email,
      session_id: who.session,
      aal: 'aal1',
      is_anonymous: false,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(JWT_ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(JWT_SECRET));
  }

  async function rpc(
    targetApp: ReturnType<typeof createHttpApp>,
    path: string,
    who: { subject: string; email: string; session: string },
    input: unknown,
    orgSlug: string,
  ) {
    const response = await targetApp.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await tokenFor(who)}`,
        'content-type': 'application/json',
        'x-ludy-org': orgSlug,
      },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const text = await response.text();
    const parsed = (text ? JSON.parse(text) : null) as ({ json?: unknown } & Record<string, unknown>) | null;
    return {
      status: response.status,
      body: (parsed && 'json' in parsed ? parsed.json : parsed) as Record<string, unknown> | null,
    };
  }

  async function seedContact(orgId: string, ownerId: string, email: string, name: string): Promise<EmailContact> {
    return api.execute<EmailContact>(
      'email.contact.create',
      { email, name },
      { actor: asUser(ownerId), orgId },
    );
  }

  async function seedPastCampaignWithEvents(params: {
    orgId: string;
    ownerId: string;
    topicId: string;
    audienceId: string;
    contacts: readonly EmailContact[];
    deliveredAt: Date;
    clicks?: { count: number; clickedAt: Date };
    openCount?: number;
  }): Promise<string> {
    const campaignId = randomUUID();
    const contentHash = createHash('sha256').update(campaignId).digest('hex');
    await admin(
      `INSERT INTO ludy_email.campaign
         (org_id, id, name, topic_id, audience_id, locale, from_local_part, subject, preheader, blocks,
          revision, content_hash, status, scheduled_at, started_at, sent_at, recipient_snapshot_done,
          total_recipients, queued_count, skipped_count, open_count, created_by)
       VALUES
         ($1, $2, $3, $4, $5, 'vi', 'news', '[QC] Past campaign', '', '[{"type":"text","text":"Past campaign"}]'::jsonb,
          1, $6, 'sent', $7, $7, $7, true, $8, $8, 0, $9, $10)`,
      [
        params.orgId,
        campaignId,
        `Past ${campaignId.slice(0, 6)}`,
        params.topicId,
        params.audienceId,
        contentHash,
        params.deliveredAt,
        params.contacts.length,
        params.openCount ?? 0,
        params.ownerId,
      ],
    );

    for (const contact of params.contacts) {
      const msgId = randomUUID();
      const emailAddr = contact.valueNorm ?? '';
      const addrHash = createHash('sha256').update(emailAddr).digest('hex');
      await admin(
        `INSERT INTO ludy_kernel.mail_message
           (org_id, id, stream, source, source_id, template_key, template_version, to_address, to_hash,
            subject, payload, message_id_header, status, attempts, created_at, updated_at)
         VALUES
           ($1, $2, 'marketing', 'email.campaign', $3, 'email.campaign', 1, $4, $5,
            '[QC] Past campaign', '{}'::jsonb, $6, 'sending', 0, $7, $7)`,
        [params.orgId, msgId, campaignId, emailAddr, addrHash, `<${msgId}@ludy-test.example>`, params.deliveredAt],
      );
      await admin(
        `UPDATE ludy_kernel.mail_message
            SET status = 'sent', attempts = 1, sent_at = $3, updated_at = $3
          WHERE org_id = $1 AND id = $2`,
        [params.orgId, msgId, params.deliveredAt],
      );
      await admin(
        `UPDATE ludy_kernel.mail_message
            SET status = 'delivered', updated_at = $3
          WHERE org_id = $1 AND id = $2`,
        [params.orgId, msgId, params.deliveredAt],
      );
      await admin(
        `INSERT INTO ludy_kernel.mail_event
           (org_id, id, message_id, provider, provider_event_id, kind, occurred_at, detail)
         VALUES
           ($1, $2, $3, 'smtp', $4, 'delivered', $5, '{}'::jsonb)`,
        [params.orgId, randomUUID(), msgId, `evt-${msgId}`, params.deliveredAt],
      );
      await admin(
        `INSERT INTO ludy_email.campaign_recipient
           (org_id, id, campaign_id, contact_point_id, status, mail_message_id, queued_at, sent_at, created_at, updated_at)
         VALUES
           ($1, $2, $3, $4, 'delivered', $5, $6, $6, $6, $6)`,
        [params.orgId, randomUUID(), campaignId, contact.id, msgId, params.deliveredAt],
      );
    }

    if (params.clicks && params.clicks.count > 0) {
      const url = `https://ludy.vn/promo/${campaignId.slice(0, 8)}`;
      const urlHash = createHash('sha256').update(url).digest('hex');
      await admin(
        `INSERT INTO ludy_email.campaign_link
           (org_id, id, campaign_id, revision, url_sha256, target_url, click_count, last_clicked_at, created_at, updated_at)
         VALUES
           ($1, $2, $3, 1, $4, $5, $6, $7, $8, $7)`,
        [
          params.orgId,
          randomUUID(),
          campaignId,
          urlHash,
          url,
          params.clicks.count,
          params.clicks.clickedAt,
          params.deliveredAt,
        ],
      );
    }

    return campaignId;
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
    pool = createPool({ connectionString: appUrl.toString(), max: 6 });
    db = createDb(pool);

    configureEmail({ spfInclude: null, deploymentFrom: 'noreply@ludy-test.example', complaintsSupported: true });
    vault = new CredentialVault([parseVaultKey(generateVaultKey())]);

    const registered = {
      commands: [...kernelCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: INBOUND_DOMAIN }), ...emailQueries],
    };
    api = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') }).register(registered);

    openAiServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      await readHttpBody(req);
      openAiCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        openAiEnvelope({
          explanation:
            'Khách hàng hay bấm và trả lời vào lúc 20:00 thứ Năm (12 lượt bấm, 3 phản hồi từ 25 email gửi thành công trong 90 ngày qua).',
        }),
      );
    });
    await new Promise<void>((resolve) => openAiServer.listen(0, '127.0.0.1', resolve));
    const addr = openAiServer.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');

    const emailWriter = new EmailWriter({
      baseURL: `http://127.0.0.1:${addr.port}`,
      apiKey: 'test-key',
      model: 'test-model',
      maxRetries: 0,
    });

    const cfg = loadConfig({
      DATABASE_URL: appUrl.toString(),
      AUTH_JWT_SECRET: JWT_SECRET,
      AUTH_ISSUER: JWT_ISSUER,
      AUTH_SESSION_CHECK: 'off',
      PUBLIC_URL: 'http://localhost:8080',
      PUBLIC_AUTH_URL: 'http://127.0.0.1:54321/auth/v1',
      EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      EMAIL_UNSUBSCRIBE_KEY: randomBytes(32).toString('base64'),
    });

    const commonDeps = {
      config: cfg,
      runtime: api,
      store,
      authenticate: createAuthenticator(cfg, db),
      pool,
    };

    appWithAi = createHttpApp({
      ...commonDeps,
      aiEnabled: true,
      aiMeter: (actor) => memberMeter(api, actor, { defaultMonthlyBudget: '100' }),
      channels: { broker: vault, sandbox: false, emailWriter },
    });

    appAiOff = createHttpApp({
      ...commonDeps,
      aiEnabled: false,
      channels: { broker: vault, sandbox: false },
    });
  }, 120_000);

  afterAll(async () => {
    if (openAiServer) {
      await new Promise<void>((resolve) => openAiServer.close(() => resolve()));
    }
    await pool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('aggregates 90-day delivered, click, and reply history in Asia/Ho_Chi_Minh, ignores open_count and old events, and handles thresholds + tenancy + AI-off/budget', async () => {
    const ownerA = await seedUser('sendtime-a');
    const orgA = await createOrg(api, asUser(ownerA.userId), 'Công ty SendTime A', randomUUID());

    const ownerB = await seedUser('sendtime-b');
    const orgB = await createOrg(api, asUser(ownerB.userId), 'Công ty SendTime B', randomUUID());

    const topicA = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Bản tin tuần', preferenceText: 'Bản tin tuần', isDefault: true },
      { actor: asUser(ownerA.userId), orgId: orgA.orgId },
    );

    const smallAudience = await api.execute<EmailAudience>(
      'email.audience.create',
      { kind: 'list', name: 'Danh sách mới' },
      { actor: asUser(ownerA.userId), orgId: orgA.orgId },
    );

    // 1. Empty / small audience falls back to Tuesday/Thursday 09:00 Asia/Ho_Chi_Minh default with explicit reason.
    const emptyRes = await rpc(
      appAiOff,
      'email/suggestCampaignSendTime',
      ownerA,
      { audienceId: smallAudience.id, language: 'vi' },
      orgA.slug,
    );
    expect(emptyRes.status).toBe(200);
    const emptySuggestion = emptyRes.body as unknown as EmailCampaignSendTimeSuggestion;
    expect(emptySuggestion.source).toBe('default');
    expect(emptySuggestion.fallbackReason).toBe('insufficient_deliveries');
    expect(emptySuggestion.timezone).toBe(EMAIL_SEND_TIME_TIMEZONE);
    expect(emptySuggestion.sample.windowDays).toBe(EMAIL_SEND_TIME_WINDOW_DAYS);
    expect(emptySuggestion.sample.minDelivered).toBe(EMAIL_SEND_TIME_MIN_DELIVERED);
    expect(emptySuggestion.sample.minEngagement).toBe(EMAIL_SEND_TIME_MIN_ENGAGEMENT);
    expect(emptySuggestion.slots.map((s) => [s.weekday, s.hour])).toEqual([
      [2, 9],
      [4, 9],
    ]);
    expect(emptySuggestion.explanationSource).toBe('deterministic');
    expect(emptySuggestion.explanation).toContain('0/20');

    // 2. Build a mature audience with 25 contacts and rich 90-day history.
    const mainAudience = await api.execute<EmailAudience>(
      'email.audience.create',
      { kind: 'list', name: 'Khách thân thiết' },
      { actor: asUser(ownerA.userId), orgId: orgA.orgId },
    );
    const contacts: EmailContact[] = [];
    for (let i = 0; i < 25; i += 1) {
      contacts.push(await seedContact(orgA.orgId, ownerA.userId, `khach${i}@sendtime-a.example`, `Khách ${i}`));
    }
    await api.execute(
      'email.audience.members.add',
      { audienceId: mainAudience.id, contactPointIds: contacts.map((c) => c.id) },
      { actor: asUser(ownerA.userId), orgId: orgA.orgId },
    );

    // Campaign 1 (7 days ago, Thursday 20:00 VN): 15 delivered, 12 clicks, 0 open_count.
    const thu20Vn = recentVietnamTimestamp(4, 20, 7);
    await seedPastCampaignWithEvents({
      orgId: orgA.orgId,
      ownerId: ownerA.userId,
      topicId: topicA.id,
      audienceId: mainAudience.id,
      contacts: contacts.slice(0, 15),
      deliveredAt: thu20Vn,
      clicks: { count: 12, clickedAt: thu20Vn },
      openCount: 0,
    });

    // Campaign 2 (14 days ago, Monday 08:00 VN): 10 delivered, 0 clicks, HUGE open_count=9999 (MUST BE IGNORED!).
    const mon08Vn = recentVietnamTimestamp(1, 8, 14);
    await seedPastCampaignWithEvents({
      orgId: orgA.orgId,
      ownerId: ownerA.userId,
      topicId: topicA.id,
      audienceId: mainAudience.id,
      contacts: contacts.slice(15, 25),
      deliveredAt: mon08Vn,
      openCount: 9999,
    });

    // Campaign 3 (120 days ago, outside 90-day window, Friday 14:00 VN): 25 delivered, 500 clicks (MUST BE IGNORED!).
    const oldFri14Vn = recentVietnamTimestamp(5, 14, 120);
    await seedPastCampaignWithEvents({
      orgId: orgA.orgId,
      ownerId: ownerA.userId,
      topicId: topicA.id,
      audienceId: mainAudience.id,
      contacts,
      deliveredAt: oldFri14Vn,
      clicks: { count: 500, clickedAt: oldFri14Vn },
    });

    // Seed 3 email replies at Thursday 20:00 VN and 2 email replies at Saturday 10:00 VN within 90 days.
    const sat10Vn = recentVietnamTimestamp(6, 10, 10);
    const connRows = await admin<{ id: string }>(
      `INSERT INTO ludy_kernel.channel_connection
         (org_id, provider, external_account_id, display_name, status, chat_state, connected_by)
       VALUES ($1, 'email', $2, 'Hộp thư công ty', 'active', 'off', $3)
       RETURNING id`,
      [orgA.orgId, `acct-${randomUUID().slice(0, 8)}`, ownerA.userId],
    );
    const connId = connRows[0]!.id;

    for (let i = 0; i < 3; i += 1) {
      const conv = await admin<{ id: string }>(
        `INSERT INTO ludy_kernel.conversation
           (org_id, channel_connection_id, kind, external_thread_id, party_id, last_inbound_at, last_message_at)
         VALUES ($1, $2, 'email', $3, $4, $5, $5)
         RETURNING id`,
        [orgA.orgId, connId, `thu-thread-${i}`, contacts[i]!.partyId, thu20Vn],
      );
      await admin(
        `INSERT INTO ludy_kernel.conversation_message
           (org_id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, author_kind, body, tainted)
         VALUES ($1, $2, $3, 'email', 1, 'in', $4, 'contact', 'Cho tôi báo giá nhé', true)`,
        [orgA.orgId, conv[0]!.id, connId, thu20Vn],
      );
    }
    for (let i = 3; i < 5; i += 1) {
      const conv = await admin<{ id: string }>(
        `INSERT INTO ludy_kernel.conversation
           (org_id, channel_connection_id, kind, external_thread_id, party_id, last_inbound_at, last_message_at)
         VALUES ($1, $2, 'email', $3, $4, $5, $5)
         RETURNING id`,
        [orgA.orgId, connId, `sat-thread-${i}`, contacts[i]!.partyId, sat10Vn],
      );
      await admin(
        `INSERT INTO ludy_kernel.conversation_message
           (org_id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, author_kind, body, tainted)
         VALUES ($1, $2, $3, 'email', 1, 'in', $4, 'contact', 'Cảm ơn công ty', true)`,
        [orgA.orgId, conv[0]!.id, connId, sat10Vn],
      );
    }

    // 3. Deterministic call (AI off): selects Thursday 20:00 #1 and Saturday 10:00 #2, ignores open_count=9999 and 120d-old campaign.
    const histRes = await rpc(
      appAiOff,
      'email/suggestCampaignSendTime',
      ownerA,
      { audienceId: mainAudience.id, language: 'vi' },
      orgA.slug,
    );
    expect(histRes.status).toBe(200);
    const hist = histRes.body as unknown as EmailCampaignSendTimeSuggestion;
    expect(hist.source).toBe('history');
    expect(hist.fallbackReason).toBeNull();
    expect(hist.explanationSource).toBe('deterministic');
    expect(hist.sample.deliveredCount).toBe(25);
    expect(hist.sample.clickCount).toBe(12);
    expect(hist.sample.replyCount).toBe(5);
    expect(hist.slots).toHaveLength(2);
    expect(hist.slots[0]!.weekday).toBe(4);
    expect(hist.slots[0]!.hour).toBe(20);
    expect(hist.slots[0]!.clickCount).toBe(12);
    expect(hist.slots[0]!.replyCount).toBe(3);
    expect(hist.slots[1]!.weekday).toBe(6);
    expect(hist.slots[1]!.hour).toBe(10);
    expect(hist.slots[1]!.replyCount).toBe(2);
    expect(hist.explanation).toContain('20:00');
    expect(hist.explanation).toContain('thứ Năm');
    expect(openAiCalls).toBe(0);

    // 3b. Fresh static list with 0 direct campaigns falls back to its members' contact_point_id deliveries + replies.
    const freshList = await api.execute<EmailAudience>(
      'email.audience.create',
      { kind: 'list', name: 'Danh sách gom từ khách cũ' },
      { actor: asUser(ownerA.userId), orgId: orgA.orgId },
    );
    await api.execute(
      'email.audience.members.add',
      { audienceId: freshList.id, contactPointIds: contacts.map((c) => c.id) },
      { actor: asUser(ownerA.userId), orgId: orgA.orgId },
    );
    const freshListRes = await rpc(
      appAiOff,
      'email/suggestCampaignSendTime',
      ownerA,
      { audienceId: freshList.id, language: 'vi' },
      orgA.slug,
    );
    expect(freshListRes.status).toBe(200);
    const freshListSuggestion = freshListRes.body as unknown as EmailCampaignSendTimeSuggestion;
    expect(freshListSuggestion.source).toBe('history');
    expect(freshListSuggestion.sample.deliveredCount).toBe(25);
    expect(freshListSuggestion.sample.replyCount).toBe(5);
    expect(freshListSuggestion.slots[0]!.weekday).toBe(4);
    expect(freshListSuggestion.slots[0]!.hour).toBe(20);

    // 4. Cross-org isolation: Org B cannot read Org A's audience send-time suggestion (404).
    const crossOrgRes = await rpc(
      appAiOff,
      'email/suggestCampaignSendTime',
      ownerB,
      { audienceId: mainAudience.id, language: 'vi' },
      orgB.slug,
    );
    expect(crossOrgRes.status).toBe(404);

    // 5. Optional AI rephrase when AI is enabled + funded: calls model via meter ('email.send_time_explain').
    const aiRes = await rpc(
      appWithAi,
      'email/suggestCampaignSendTime',
      ownerA,
      { audienceId: mainAudience.id, language: 'vi', rephraseWithAi: true },
      orgA.slug,
    );
    expect(aiRes.status).toBe(200);
    const aiSuggestion = aiRes.body as unknown as EmailCampaignSendTimeSuggestion;
    expect(aiSuggestion.explanationSource).toBe('ai');
    expect(aiSuggestion.explanation).toContain('20:00');
    expect(openAiCalls).toBe(1);

    // Verify usage was recorded in ludy_kernel.ai_step under 'email.send_time_explain'.
    const aiSteps = await admin<{ feature: string; outcome: string }>(
      `SELECT feature, outcome FROM ludy_kernel.ai_step WHERE org_id = $1 AND feature = 'email.send_time_explain'`,
      [orgA.orgId],
    );
    expect(aiSteps.length).toBeGreaterThanOrEqual(1);
    expect(aiSteps[0]!.outcome).toBe('succeeded');

    // 6. When AI budget is exhausted (hard-stop 0 policy in ludy_kernel.budget_policy) or AI is off,
    //    rephraseWithAi degrades cleanly to the deterministic sentence without calling the model.
    await admin(
      `INSERT INTO ludy_kernel.budget_policy
         (org_id, scope, target, monthly_limit, warn_percent, hard_stop, updated_by)
       VALUES ($1, 'org', '*', '0', 80, true, $2)
       ON CONFLICT (org_id, scope, target) DO UPDATE
         SET monthly_limit = '0', hard_stop = true, updated_by = EXCLUDED.updated_by`,
      [orgA.orgId, ownerA.userId],
    );
    try {
      const zeroBudgetRes = await rpc(
        appWithAi,
        'email/suggestCampaignSendTime',
        ownerA,
        { audienceId: mainAudience.id, language: 'vi', rephraseWithAi: true },
        orgA.slug,
      );
      expect(zeroBudgetRes.status).toBe(200);
      const zeroBudgetSuggestion = zeroBudgetRes.body as unknown as EmailCampaignSendTimeSuggestion;
      expect(zeroBudgetSuggestion.explanationSource).toBe('deterministic');
      expect(zeroBudgetSuggestion.explanation).toContain('20:00');
      expect(openAiCalls).toBe(1);
    } finally {
      await admin(`DELETE FROM ludy_kernel.budget_policy WHERE org_id = $1 AND scope = 'org' AND target = '*'`, [orgA.orgId]);
    }

    const aiOffRephraseRes = await rpc(
      appAiOff,
      'email/suggestCampaignSendTime',
      ownerA,
      { audienceId: mainAudience.id, language: 'vi', rephraseWithAi: true },
      orgA.slug,
    );
    expect(aiOffRephraseRes.status).toBe(200);
    expect((aiOffRephraseRes.body as unknown as EmailCampaignSendTimeSuggestion).explanationSource).toBe('deterministic');
  }, 60_000);
});
