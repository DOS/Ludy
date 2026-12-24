// SPDX-License-Identifier: AGPL-3.0-only
// Website live chat widget (web_chat) end-to-end on PostgreSQL 17 (#12307, Wave E5):
//   - zero-setup defaults, RBAC (member refused, owner/admin save + rotate_key invalidating old key);
//   - auto-embed on /b/<slug> and /p/<slug> with strict dynamic CSP and per-page webChatEnabled opt-out;
//   - GET /api/web-chat/widget.js security headers and plain-text textContent rendering (zero innerHTML);
//   - full two-way flow: session creation -> pre-chat contact capture + PDPL consent -> intake worker
//     -> Inbox conversation (sender_unverified = true, reply.allowed = true) -> AI-off direct human reply
//     (send_state = 'sent', zero external job queued) -> visitor poll -> mark_read;
//   - Dy wake feed surfacing engage.conversation_new for web_chat threads;
//   - PDPL erasure via kernel.conversation.erase_contact removing both conversation and web_chat_session.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  WEB_CHAT_CONSENT_VERSION,
  WEB_CHAT_TOKEN_HEADER,
  WEB_CHAT_WIDGET_HEADER,
  type ConversationDetail,
  type EngageWakeConversations,
  type LandingPageDetail,
  type WebChatWidgetView,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type BlobStore } from '@ludy/kernel-runtime';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { BIO_PAGE_CSP, bioPageCsp } from '../src/bio-page.ts';
import { loadConfig } from '../src/config.ts';
import { runConversationIntake } from '../src/conversations-worker.ts';
import { createHttpApp } from '../src/http.ts';
import { landingPageCsp } from '../src/landing-page-http.ts';
import { conversationItems } from '../src/mcp-wake-engage.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('website live chat widget end-to-end (#12307)', () => {
  const dbName = `ludy_test_web_chat_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfaUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function makeOrg(tag: string) {
    const owner = await upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${tag}-${randomUUID().slice(0, 8)}@web-chat.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${tag}`);
    return { orgId, owner };
  }

  function makeApp() {
    const config = loadConfig({
      DATABASE_URL: adminUrl,
      AUTH_JWT_SECRET: 'x'.repeat(32),
      AUTH_ISSUER: 'ludy-auth',
      AUTH_UPSTREAM_URL: 'http://127.0.0.1:9',
      TRUSTED_PROXY_HOPS: '0',
    });
    return createHttpApp({
      config,
      runtime: rt,
      store: {} as BlobStore,
      authenticate: async () => {
        throw new DomainError('UNAUTHENTICATED', 401, 'Unauthenticated');
      },
      pool: appPool,
      aiEnabled: false,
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
    const urlFor = (role: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = role;
      u.password = pw;
      return u.toString();
    };
    appPool = createPool({ connectionString: urlFor('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: urlFor('ludy_worker', 'test-worker-pw'), max: 4 });
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);
    const registry = {
      commands: [...kernelCommands, ...socialCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries],
    };
    rt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(registry);
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registry);
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('serves zero-setup defaults, enforces admin-only save/rotate_key, rejects wildcard origins, and invalidates rotated keys', async () => {
    const o = await makeOrg('config');
    const member = await upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `member-${randomUUID().slice(0, 8)}@web-chat.test`,
      name: null,
    });
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [o.orgId, member]),
    );

    const initial = await rt.query<WebChatWidgetView>('kernel.web_chat.get', {}, { actor: asUser(member), orgId: o.orgId });
    expect(initial.enabled).toBe(false);
    expect(initial.widgetKey).toBeNull();
    expect(initial.showOnBioPage).toBe(true);
    expect(initial.showOnLandingPages).toBe(true);

    // Member cannot save or rotate key.
    await expect(
      rt.execute('kernel.web_chat.save', { enabled: true }, { actor: asUser(member), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      rt.execute('kernel.web_chat.rotate_key', {}, { actor: asUser(member), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Wildcard or path-bearing allowed origins are rejected.
    await expect(
      rt.execute(
        'kernel.web_chat.save',
        { enabled: true, allowedOrigins: ['https://*.example.com'] },
        { actor: asUser(o.owner), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
    await expect(
      rt.execute(
        'kernel.web_chat.save',
        { enabled: true, allowedOrigins: ['https://shop.example.com/path'] },
        { actor: asUser(o.owner), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });

    // Owner enables with 1 click (defaults) and rotates widget key.
    const saved = await rt.execute<WebChatWidgetView>(
      'kernel.web_chat.save',
      { enabled: true },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(saved.enabled).toBe(true);
    expect(saved.widgetKey).toMatch(/^wc_[a-f0-9]{32}$/);

    const app = makeApp();
    expect(
      (await app.request('/api/web-chat/config', { headers: { [WEB_CHAT_WIDGET_HEADER]: saved.widgetKey! } })).status,
    ).toBe(200);

    const rotated = await rt.execute<WebChatWidgetView>(
      'kernel.web_chat.rotate_key',
      {},
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(rotated.widgetKey).toMatch(/^wc_[a-f0-9]{32}$/);
    expect(rotated.widgetKey).not.toBe(saved.widgetKey);

    // Old key immediately becomes opaque 404; new key returns 200.
    expect(
      (await app.request('/api/web-chat/config', { headers: { [WEB_CHAT_WIDGET_HEADER]: saved.widgetKey! } })).status,
    ).toBe(404);
    expect(
      (await app.request('/api/web-chat/config', { headers: { [WEB_CHAT_WIDGET_HEADER]: rotated.widgetKey! } })).status,
    ).toBe(200);
  });

  it('auto-embeds on /b/<slug> and /p/<slug> with strict CSP, honors per-page opt-out, and serves safe widget.js', async () => {
    const o = await makeOrg('embed');
    const bioSlug = `bio-wc-${randomUUID().slice(0, 8)}`;
    const lpSlug = `lp-wc-${randomUUID().slice(0, 8)}`;

    const widget = await rt.execute<WebChatWidgetView>(
      'kernel.web_chat.save',
      { enabled: true, showOnBioPage: true, showOnLandingPages: true },
      { actor: asUser(o.owner), orgId: o.orgId },
    );

    await rt.execute(
      'social.bio.save',
      { slug: bioSlug, title: 'Cửa hàng Bio', buttons: [], showPosts: false, published: true, webChatEnabled: true },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const lp = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      { slug: lpSlug, title: 'Chiến dịch Chat', headline: 'Ưu đãi tháng này', ctaLabel: 'Đăng ký', webChatEnabled: true },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    await rt.execute(
      'social.landing_page.publish',
      { id: lp.id, publish: true },
      { actor: asUser(o.owner), orgId: o.orgId },
    );

    const app = makeApp();

    // GET /api/web-chat/widget.js uses textContent only (zero innerHTML / outerHTML / insertAdjacentHTML).
    const jsRes = await app.request('/api/web-chat/widget.js');
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    expect(jsRes.headers.get('x-content-type-options')).toBe('nosniff');
    const jsBody = await jsRes.text();
    expect(jsBody).toContain('textContent');
    expect(jsBody).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);

    // /b/<slug> embeds widget script with matching CSP.
    const bioRes = await app.request(`/b/${bioSlug}`);
    expect(bioRes.status).toBe(200);
    expect(bioRes.headers.get('content-security-policy')).toBe(bioPageCsp(true));
    const bioHtml = await bioRes.text();
    expect(bioHtml).toContain(`src="/api/web-chat/widget.js"`);
    expect(bioHtml).toContain(`data-widget="${widget.widgetKey}"`);
    expect(bioHtml).toContain(`data-source="bio_page"`);

    // /p/<slug> embeds widget script with matching CSP.
    const lpRes = await app.request(`/p/${lpSlug}`);
    expect(lpRes.status).toBe(200);
    expect(lpRes.headers.get('content-security-policy')).toBe(landingPageCsp(false, true));
    const lpHtml = await lpRes.text();
    expect(lpHtml).toContain(`src="/api/web-chat/widget.js"`);
    expect(lpHtml).toContain(`data-widget="${widget.widgetKey}"`);
    expect(lpHtml).toContain(`data-source="landing_page"`);

    // Per-page opt-out removes <script> and restores strict script-free CSP.
    await rt.execute(
      'social.bio.save',
      { slug: bioSlug, title: 'Cửa hàng Bio', buttons: [], showPosts: false, published: true, webChatEnabled: false },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    await rt.execute(
      'social.landing_page.update',
      { id: lp.id, webChatEnabled: false },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const bioOffRes = await app.request(`/b/${bioSlug}`);
    expect(bioOffRes.headers.get('content-security-policy')).toBe(BIO_PAGE_CSP);
    expect(await bioOffRes.text()).not.toContain('/api/web-chat/widget.js');

    const lpOffRes = await app.request(`/p/${lpSlug}`);
    expect(lpOffRes.headers.get('content-security-policy')).toBe(landingPageCsp(false, false));
    expect(await lpOffRes.text()).not.toContain('/api/web-chat/widget.js');
  });

  it('completes two-way chat with pre-chat consent, AI-off direct Inbox reply, read receipts, Dy wake, and PDPL erasure', async () => {
    const o = await makeOrg('flow');
    const widget = await rt.execute<WebChatWidgetView>(
      'kernel.web_chat.save',
      {
        enabled: true,
        requireContactInfo: true,
        allowedOrigins: ['https://shop.example.com'],
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );

    const app = makeApp();
    const origin = 'https://shop.example.com';

    // 1. Visitor creates session.
    const sessRes = await app.request('/api/web-chat/sessions', {
      method: 'POST',
      headers: {
        origin,
        'content-type': 'application/json',
        [WEB_CHAT_WIDGET_HEADER]: widget.widgetKey!,
      },
      body: JSON.stringify({ sourceKind: 'external' }),
    });
    expect(sessRes.status).toBe(201);
    const session = (await sessRes.json()) as { sessionId: string; token: string; expiresAt: string };

    // 2. First message without required contact/consent -> 422.
    const missingContact = await app.request('/api/web-chat/messages', {
      method: 'POST',
      headers: {
        origin,
        'content-type': 'application/json',
        [WEB_CHAT_WIDGET_HEADER]: widget.widgetKey!,
        [WEB_CHAT_TOKEN_HEADER]: session.token,
      },
      body: JSON.stringify({ message: 'Cho mình hỏi giá combo 2' }),
    });
    expect(missingContact.status).toBe(422);
    expect(missingContact.headers.get('access-control-allow-origin')).toBe(origin);

    // 2b. Contact info sent without PDPL consent is rejected with 422.
    const unconsentedContact = await app.request('/api/web-chat/messages', {
      method: 'POST',
      headers: {
        origin,
        'content-type': 'application/json',
        [WEB_CHAT_WIDGET_HEADER]: widget.widgetKey!,
        [WEB_CHAT_TOKEN_HEADER]: session.token,
      },
      body: JSON.stringify({
        message: 'Cho mình hỏi giá combo 2',
        visitorName: 'Trần Lan',
        visitorPhone: '0000 000 104',
      }),
    });
    expect(unconsentedContact.status).toBe(422);

    // 3. First message with contact + PDPL consent -> 202 accepted.
    const sentRes = await app.request('/api/web-chat/messages', {
      method: 'POST',
      headers: {
        origin,
        'content-type': 'application/json',
        [WEB_CHAT_WIDGET_HEADER]: widget.widgetKey!,
        [WEB_CHAT_TOKEN_HEADER]: session.token,
      },
      body: JSON.stringify({
        message: 'Cho mình hỏi giá combo 2 giao quận 1 <script>alert(1)</script>',
        visitorName: 'Trần Lan',
        visitorPhone: '0000 000 104',
        consent: true,
        consentVersion: WEB_CHAT_CONSENT_VERSION,
      }),
    });
    expect(sentRes.status).toBe(202);
    const sentBody = (await sentRes.json()) as { accepted: boolean; clientMessageId: string; expiresAt: string };
    expect(sentBody.accepted).toBe(true);
    expect(sentBody.clientMessageId).toBeTruthy();

    // 4. Intake worker drains conversation_inbound_pending -> creates web_chat thread in Inbox.
    const intake = await runConversationIntake({ workerDb, runtime: workerRt, log: () => {} });
    expect(intake.stored).toBeGreaterThanOrEqual(1);
    expect(intake.dropped).toBe(0);

    const convLookup = await admin((c) =>
      c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = $2`,
        [o.orgId, `web_chat:${session.sessionId}`],
      ),
    );
    const convId = convLookup.rows[0]?.id;
    expect(convId).toBeTruthy();

    // Thread is marked sender_unverified = true, kind = 'direct', tainted = true, and supports two-way reply.
    const detail = await rt.query<ConversationDetail>(
      'kernel.conversation.get',
      { conversationId: convId! },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(detail.conversation.channel.provider).toBe('web_chat');
    expect(detail.conversation.kind).toBe('direct');
    expect(detail.conversation.senderUnverified).toBe(true);
    expect(detail.conversation.contact.partyId).toBeNull();
    expect(detail.reply.allowed).toBe(true);
    expect(detail.messages).toHaveLength(1);
    expect(detail.messages[0]?.body).toContain('Trần Lan');
    expect(detail.messages[0]?.body).toContain('0000 000 104');
    const taintedRow = await admin((c) =>
      c.query<{ tainted: boolean }>(
        `SELECT tainted FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2`,
        [o.orgId, convId],
      ),
    );
    expect(taintedRow.rows[0]?.tainted).toBe(true);

    // 5. Dy wake feed surfaces the new web_chat thread as engage.conversation_new.
    const wakeRead = await rt.query<EngageWakeConversations>(
      'kernel.wake.conversations',
      { unansweredHours: 4, replyWindowHours: 3 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const wakeEvents = conversationItems(wakeRead);
    expect(wakeEvents.some((ev) => ev.type === 'engage.conversation_new' && ev.data.conversation_id === convId)).toBe(true);

    // 6. Human replies directly in Inbox (AI off) -> marked sent immediately with zero queued reply job.
    const replyRes = await rt.execute<{ messageId: string; seq: number }>(
      'kernel.conversation.reply',
      {
        conversationId: convId!,
        body: 'Chào chị Lan, combo 2 giá 450.000đ giao trong ngày ạ!',
        lastSeenSeq: detail.conversation.lastSeq,
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(replyRes.seq).toBeGreaterThan(detail.conversation.lastSeq);

    const outRow = await admin((c) =>
      c.query<{ send_state: string }>(
        `SELECT send_state FROM ludy_kernel.conversation_message WHERE org_id = $1 AND id = $2`,
        [o.orgId, replyRes.messageId],
      ),
    );
    expect(outRow.rows[0]?.send_state).toBe('sent');

    // 7. Visitor polls GET /api/web-chat/messages and sees both inbound and outbound messages (with clientMessageId dedup).
    const pollRes = await app.request('/api/web-chat/messages?afterSeq=0', {
      method: 'GET',
      headers: {
        origin,
        [WEB_CHAT_WIDGET_HEADER]: widget.widgetKey!,
        [WEB_CHAT_TOKEN_HEADER]: session.token,
      },
    });
    expect(pollRes.status).toBe(200);
    const polled = (await pollRes.json()) as {
      status: string;
      visitorReadSeq: number;
      hasMore: boolean;
      messages: Array<{ seq: number; direction: string; body: string; deliveryState: string; clientMessageId?: string | null }>;
    };
    expect(polled.messages).toHaveLength(2);
    expect(polled.messages[0]?.direction).toBe('in');
    expect(polled.messages[0]?.clientMessageId).toBe(sentBody.clientMessageId);
    expect(polled.messages[1]?.direction).toBe('out');
    expect(polled.messages[1]?.body).toContain('450.000đ');
    expect(polled.messages[1]?.deliveryState).toBe('sent');

    // Poll lazily links conversation_id on web_chat_session and persists PDPL consent_version.
    const linkedAfterPoll = await admin((c) =>
      c.query<{ conversation_id: string | null; consent_version: string | null }>(
        `SELECT conversation_id, consent_version FROM ludy_kernel.web_chat_session WHERE org_id = $1 AND id = $2`,
        [o.orgId, session.sessionId],
      ),
    );
    expect(linkedAfterPoll.rows[0]?.conversation_id).toBe(convId);
    expect(linkedAfterPoll.rows[0]?.consent_version).toBe(WEB_CHAT_CONSENT_VERSION);

    // 8. Visitor marks read -> advances visitorReadSeq and reports deliveryState = 'read' on subsequent full polls.
    const readRes = await app.request('/api/web-chat/read', {
      method: 'POST',
      headers: {
        origin,
        'content-type': 'application/json',
        [WEB_CHAT_WIDGET_HEADER]: widget.widgetKey!,
        [WEB_CHAT_TOKEN_HEADER]: session.token,
      },
      body: JSON.stringify({ readSeq: replyRes.seq }),
    });
    expect(readRes.status).toBe(200);
    expect((await readRes.json()) as { visitorReadSeq: number }).toEqual({ visitorReadSeq: replyRes.seq });

    const pollFullAfterRead = await app.request('/api/web-chat/messages?afterSeq=0', {
      method: 'GET',
      headers: {
        origin,
        [WEB_CHAT_WIDGET_HEADER]: widget.widgetKey!,
        [WEB_CHAT_TOKEN_HEADER]: session.token,
      },
    });
    expect(pollFullAfterRead.status).toBe(200);
    const polledFullAfterRead = (await pollFullAfterRead.json()) as {
      visitorReadSeq: number;
      messages: Array<{ seq: number; direction: string; deliveryState: string }>;
    };
    expect(polledFullAfterRead.visitorReadSeq).toBe(replyRes.seq);
    expect(polledFullAfterRead.messages[1]?.deliveryState).toBe('read');

    const pollAfterRead = await app.request(`/api/web-chat/messages?afterSeq=${replyRes.seq}`, {
      method: 'GET',
      headers: {
        origin,
        [WEB_CHAT_WIDGET_HEADER]: widget.widgetKey!,
        [WEB_CHAT_TOKEN_HEADER]: session.token,
      },
    });
    expect(pollAfterRead.status).toBe(200);
    expect((await pollAfterRead.json()) as { visitorReadSeq: number; messages: unknown[] }).toMatchObject({
      visitorReadSeq: replyRes.seq,
      messages: [],
    });

    // 8b. Disabling the widget blocks further agent replies (reply.allowed = false) until re-enabled.
    await rt.execute(
      'kernel.web_chat.save',
      { enabled: false },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const detailWhileOff = await rt.query<ConversationDetail>(
      'kernel.conversation.get',
      { conversationId: convId! },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(detailWhileOff.reply.allowed).toBe(false);
    expect(detailWhileOff.reply.reason).toBe('channel_inactive');
    await expect(
      rt.execute(
        'kernel.conversation.reply',
        { conversationId: convId!, body: 'Tin nhắn khi widget tắt', lastSeenSeq: replyRes.seq },
        { actor: asUser(o.owner), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ code: 'CHANNEL_NOT_ACTIVE', status: 409 });
    await rt.execute(
      'kernel.web_chat.save',
      { enabled: true },
      { actor: asUser(o.owner), orgId: o.orgId },
    );

    // 8c. Google review-ask 180-day cooldown is enforced on web_chat replies (immediate sent state still records engage.review_ask_sent).
    const reviewParty = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Trần Lan' },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    await rt.execute(
      'kernel.conversation.link_contact',
      { conversationId: convId!, partyId: reviewParty.partyId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const placeId = 'ChIJWebChatReviewTest01';
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, provider, external_account_id, display_name, status, connected_by, place_id)
         VALUES ($1, 'google_business', 'gbp-wc-1', 'Cửa hàng Test', 'active', $2, $3)`,
        [o.orgId, o.owner, placeId],
      ),
    );
    const reviewReply = await rt.execute<{ messageId: string; seq: number }>(
      'kernel.conversation.reply',
      {
        conversationId: convId!,
        body: `Cảm ơn chị Lan! Mời chị đánh giá tại https://search.google.com/local/writereview?placeid=${placeId}`,
        lastSeenSeq: replyRes.seq,
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    await expect(
      rt.execute(
        'kernel.conversation.reply',
        {
          conversationId: convId!,
          body: `Mời chị đánh giá lại tại https://search.google.com/local/writereview?placeid=${placeId}`,
          lastSeenSeq: reviewReply.seq,
        },
        { actor: asUser(o.owner), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ code: 'REVIEW_ASK_ALREADY_SENT', status: 409 });

    // 9. PDPL erasure via kernel.conversation.erase_contact deletes both the conversation and its web_chat_session.
    const erased = await rt.execute<{ threads: number; messages: number }>(
      'kernel.conversation.erase_contact',
      { conversationId: convId!, confirm: true },
      { actor: asMfaUser(o.owner), orgId: o.orgId },
    );
    expect(erased.threads).toBeGreaterThanOrEqual(1);

    const sessionAfterErase = await admin((c) =>
      c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_kernel.web_chat_session WHERE org_id = $1 AND id = $2`,
        [o.orgId, session.sessionId],
      ),
    );
    expect(sessionAfterErase.rows[0]?.n).toBe(0);

    // Subsequent visitor poll with the erased session token returns opaque 404.
    const pollAfterErase = await app.request('/api/web-chat/messages?afterSeq=0', {
      method: 'GET',
      headers: {
        origin,
        [WEB_CHAT_WIDGET_HEADER]: widget.widgetKey!,
        [WEB_CHAT_TOKEN_HEADER]: session.token,
      },
    });
    expect(pollAfterErase.status).toBe(404);
  });
});
