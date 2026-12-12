// SPDX-License-Identifier: AGPL-3.0-only
// Bio page inquiry form end-to-end on PostgreSQL 17 (#6828): optional form toggle, CSP and XSS escaping,
// abuse gate (rate limit per IP and per slug, honeypot silent drop, body and field size caps), required
// consent version and timestamp storage, org isolation and social app gate, Hộp thư intake via
// runConversationIntake -> kernel.conversation.bio_inquiry_ingest, Dy wake via engage.conversation_new,
// and AI-off hand-reply support. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { BIO_INQUIRY_CONSENT_LINE_VI, BIO_INQUIRY_CONSENT_VERSION, type ConversationDetail, type EngageWakeConversations } from '@ludy/kernel-contract';
import { DomainError, Runtime, type BlobStore } from '@ludy/kernel-runtime';
import { socialCommands, socialQueries, type BioPage } from '@ludy/mod-social';
import { BIO_PAGE_CSP, bioView, renderBioPage } from '../src/bio-page.ts';
import { loadConfig } from '../src/config.ts';
import { runConversationIntake } from '../src/conversations-worker.ts';
import { createHttpApp } from '../src/http.ts';
import { conversationItems } from '../src/mcp-wake-engage.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('bio page inquiry form end-to-end (#6828)', () => {
  const dbName = `ludy_test_bio_inquiry_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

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
      email: `${tag}-${randomUUID().slice(0, 8)}@bio-inquiry.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${tag}`);
    return { orgId, owner };
  }

  function makeApp(limits?: { requests?: RateLimiter; perSlug?: RateLimiter }) {
    const config = loadConfig({
      DATABASE_URL: adminUrl,
      AUTH_JWT_SECRET: 'x'.repeat(32),
      AUTH_ISSUER: 'ludy-auth',
      AUTH_UPSTREAM_URL: 'http://127.0.0.1:9',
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
      ...(limits ? { bioInquiryLimits: limits } : {}),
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

  it('renders optional inquiry block with form-action self CSP and HTML escaping', async () => {
    const o = await makeOrg('render');
    const slug = `render-${randomUUID().slice(0, 8)}`;
    await rt.execute(
      'social.bio.save',
      { slug, title: 'Tiệm <script>alert(1)</script>', about: 'Xin chào "khách"', buttons: [{ label: '<b>Mua</b>', url: 'https://example.com' }], showPosts: false, published: true, inquiryEnabled: false },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const savedOff = await rt.query<BioPage | null>('social.bio.get', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(savedOff?.inquiryEnabled).toBe(false);
    const viewOff = await bioView(rt, slug);
    expect(viewOff?.inquiryEnabled).toBe(false);
    const htmlOff = renderBioPage(slug, viewOff!);
    expect(htmlOff).not.toContain(`action="/b/${slug}/inquiry"`);

    await rt.execute(
      'social.bio.save',
      { slug, title: 'Tiệm <script>alert(1)</script>', about: 'Xin chào "khách"', buttons: [{ label: '<b>Mua</b>', url: 'https://example.com' }], showPosts: false, published: true, inquiryEnabled: true },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const app = makeApp();
    const res = await app.request(`/b/${slug}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-security-policy')).toBe(BIO_PAGE_CSP);
    expect(BIO_PAGE_CSP).toContain("form-action 'self'");
    const html = await res.text();
    expect(html).toContain(`action="/b/${slug}/inquiry"`);
    expect(html).toContain(BIO_INQUIRY_CONSENT_LINE_VI);
    expect(html).toContain(`value="${BIO_INQUIRY_CONSENT_VERSION}"`);
    expect(html).toContain('Tiệm &lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('name="website"');
  });

  it('enforces consent, honeypot, size caps, rate limits, app gate, and org isolation', async () => {
    const orgA = await makeOrg('iso-a');
    const orgB = await makeOrg('iso-b');
    const slugA = `iso-a-${randomUUID().slice(0, 8)}`;
    const slugOff = `iso-off-${randomUUID().slice(0, 8)}`;

    await rt.execute(
      'social.bio.save',
      { slug: slugA, title: 'Cửa hàng A', buttons: [], showPosts: false, published: true, inquiryEnabled: true },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    await rt.execute(
      'social.bio.save',
      { slug: slugOff, title: 'Cửa hàng B', buttons: [], showPosts: false, published: true, inquiryEnabled: false },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );

    const app = makeApp({
      requests: new RateLimiter({ perMinute: 20 }),
      perSlug: new RateLimiter({ perMinute: 20 }),
    });

    // Disabled inquiry form -> opaque 404.
    const disabledRes = await app.request(`/b/${slugOff}/inquiry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Lan', phone: '0000000100', message: 'Hỏi giá', consent: true, consentVersion: BIO_INQUIRY_CONSENT_VERSION }),
    });
    expect(disabledRes.status).toBe(404);

    // Missing consent -> 422, nothing stored.
    const noConsentRes = await app.request(`/b/${slugA}/inquiry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Lan', phone: '0000000100', message: 'Hỏi giá', consent: false, consentVersion: BIO_INQUIRY_CONSENT_VERSION }),
    });
    expect(noConsentRes.status).toBe(422);

    // Wrong consent version -> 422.
    const badVerRes = await app.request(`/b/${slugA}/inquiry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Lan', phone: '0000000100', message: 'Hỏi giá', consent: true, consentVersion: 'old-version' }),
    });
    expect(badVerRes.status).toBe(422);

    // Trying to inject orgId in payload -> rejected by strict schema (422).
    const injectOrgRes = await app.request(`/b/${slugA}/inquiry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orgId: orgB.orgId, name: 'Lan', phone: '0000000100', message: 'Hỏi giá', consent: true, consentVersion: BIO_INQUIRY_CONSENT_VERSION }),
    });
    expect(injectOrgRes.status).toBe(422);

    // Body over 4 KB cap -> 413.
    const oversizedRes = await app.request(`/b/${slugA}/inquiry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Lan', phone: '0000000100', message: 'a'.repeat(5000), consent: true, consentVersion: BIO_INQUIRY_CONSENT_VERSION }),
    });
    expect(oversizedRes.status).toBe(413);

    // Field size cap (message > 2000 within 4 KB) -> 422.
    const tooLongMsg = await app.request(`/b/${slugA}/inquiry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Lan', phone: '0000000100', message: 'a'.repeat(2001), consent: true, consentVersion: BIO_INQUIRY_CONSENT_VERSION }),
    });
    expect(tooLongMsg.status).toBe(422);

    // Honeypot filled -> silently accepted (202) with zero DB writes.
    const honeypotRes = await app.request(`/b/${slugA}/inquiry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Bot', phone: '0000000100', message: 'Spam', consent: true, consentVersion: BIO_INQUIRY_CONSENT_VERSION, website: 'https://spam.invalid' }),
    });
    expect(honeypotRes.status).toBe(202);
    const countAfterTraps = await admin((c) => c.query<{ n: number }>('SELECT count(*)::int AS n FROM ludy_social.bio_inquiry WHERE org_id = $1', [orgA.orgId]));
    expect(countAfterTraps.rows[0]?.n).toBe(0);

    // Per-IP rate limit -> 429 on 2nd request when limit is 1/min.
    const tightApp = makeApp({
      requests: new RateLimiter({ perMinute: 1 }),
      perSlug: new RateLimiter({ perMinute: 10 }),
    });
    const first = await tightApp.request(`/b/${slugA}/inquiry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Khách 1', phone: '0000000101', message: 'Cần tư vấn', consent: true, consentVersion: BIO_INQUIRY_CONSENT_VERSION }),
    });
    expect(first.status).toBe(202);
    const second = await tightApp.request(`/b/${slugA}/inquiry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Khách 2', phone: '0000000102', message: 'Cần tư vấn', consent: true, consentVersion: BIO_INQUIRY_CONSENT_VERSION }),
    });
    expect(second.status).toBe(429);

    // Org B received zero inquiries.
    const orgBCount = await admin((c) => c.query<{ n: number }>('SELECT count(*)::int AS n FROM ludy_social.bio_inquiry WHERE org_id = $1', [orgB.orgId]));
    expect(orgBCount.rows[0]?.n).toBe(0);
  });

  it('lands in Hop thu, stores consent version and timestamp, wakes Dy via engage.conversation_new, and works with AI off', async () => {
    const o = await makeOrg('intake');
    const slug = `intake-${randomUUID().slice(0, 8)}`;
    await rt.execute(
      'social.bio.save',
      { slug, title: 'Tiệm Hoa', buttons: [], showPosts: false, published: true, inquiryEnabled: true },
      { actor: asUser(o.owner), orgId: o.orgId },
    );

    const app = makeApp();
    // Native HTML form POST (no JS) redirects 303 to /b/<slug>?inquiry=sent.
    const formBody = new URLSearchParams({
      name: 'Nguyễn Minh',
      phone: '0000 000 104',
      message: 'Mình muốn đặt bó hoa hồng giao chiều nay <img src=x>',
      consent: 'on',
      consentVersion: BIO_INQUIRY_CONSENT_VERSION,
      website: '',
    });
    const postRes = await app.request(`/b/${slug}/inquiry`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: formBody.toString(),
    });
    expect(postRes.status).toBe(303);
    expect(postRes.headers.get('location')).toBe(`/b/${slug}?inquiry=sent`);

    // Confirmation banner renders on GET /b/<slug>?inquiry=sent.
    const sentPage = await app.request(`/b/${slug}?inquiry=sent`);
    expect(sentPage.status).toBe(200);
    expect(await sentPage.text()).toContain('Đã gửi tin nhắn');

    // Consent record stored with version and timestamp.
    const inquiries = await admin((c) =>
      c.query<{ id: string; consent_version: string; consented_at: Date; conversation_id: string | null }>(
        'SELECT id, consent_version, consented_at, conversation_id FROM ludy_social.bio_inquiry WHERE org_id = $1',
        [o.orgId],
      ),
    );
    expect(inquiries.rows).toHaveLength(1);
    const inq = inquiries.rows[0]!;
    expect(inq.consent_version).toBe(BIO_INQUIRY_CONSENT_VERSION);
    expect(inq.consented_at).toBeInstanceOf(Date);
    expect(inq.conversation_id).toBeNull();

    // Worker claims pending bio_inquiry notice and runs kernel.conversation.bio_inquiry_ingest.
    const intake = await runConversationIntake({ workerDb, runtime: workerRt, log: () => {} });
    expect(intake.stored).toBeGreaterThanOrEqual(1);
    expect(intake.dropped).toBe(0);

    // bio_inquiry.conversation_id is now linked to the new Hộp thư conversation.
    const linked = await admin((c) =>
      c.query<{ conversation_id: string | null }>('SELECT conversation_id FROM ludy_social.bio_inquiry WHERE org_id = $1 AND id = $2', [o.orgId, inq.id]),
    );
    const convId = linked.rows[0]?.conversation_id;
    expect(convId).toBeTruthy();

    // Conversation is readable in Hộp thư (AI off: ready to answer by hand) and marked tainted.
    const convRows = await admin((c) =>
      c.query<{ kind: string; status: string; body: string; tainted: boolean }>(
        `SELECT c.kind, c.status, m.body, m.tainted
         FROM ludy_kernel.conversation c
         JOIN ludy_kernel.conversation_message m ON m.org_id = c.org_id AND m.conversation_id = c.id
         WHERE c.org_id = $1 AND c.id = $2`,
        [o.orgId, convId],
      ),
    );
    expect(convRows.rows).toHaveLength(1);
    expect(convRows.rows[0]?.kind).toBe('direct');
    expect(convRows.rows[0]?.status).toBe('new');
    expect(convRows.rows[0]?.tainted).toBe(true);
    // Nobody vouched for the phone number or name the visitor typed (#8160): the thread is marked and brings no customer link.
    const marked = await admin((c) => c.query<{ sender_unverified: boolean; party_id: string | null }>('SELECT sender_unverified, party_id FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [o.orgId, convId]));
    expect(marked.rows[0]).toEqual({ sender_unverified: true, party_id: null });
    expect(convRows.rows[0]?.body).toContain('Nguyễn Minh');
    expect(convRows.rows[0]?.body).toContain('0000 000 104');

    // Outbound platform reply and in-app auto-draft are blocked (no external platform behind bio_inquiry) and bio_inquiry is excluded from default Social channel pickers.
    const detail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: convId! }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(detail.reply.allowed).toBe(false);
    expect(detail.reply.reason).toBe('not_supported');
    await expect(
      rt.execute('kernel.conversation.reply', { conversationId: convId!, body: 'Xin chào', lastSeenSeq: detail.conversation.lastSeq }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'REPLY_NOT_SUPPORTED', status: 409 });
    await expect(
      rt.execute('kernel.conversation.draft_request', { conversationId: convId! }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'REPLY_NOT_SUPPORTED', status: 409 });

    // Backdate last_inbound_at past the 20s burst window and verify conversation_draft_due never returns bio_inquiry (prevents global auto-draft starvation).
    await admin((c) => c.query("UPDATE ludy_kernel.conversation SET last_inbound_at = now() - interval '60 seconds' WHERE org_id = $1 AND id = $2", [o.orgId, convId]));
    const draftDue = await workerPool.query<{ conversation_id: string }>('SELECT conversation_id FROM ludy_kernel.conversation_draft_due(50)');
    expect(draftDue.rows.some((r) => r.conversation_id === convId)).toBe(false);

    const defaultChannels = await rt.query<Array<{ provider: string }>>('kernel.channel.list', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(defaultChannels.some((ch) => ch.provider === 'bio_inquiry')).toBe(false);
    const messagingChannels = await rt.query<Array<{ provider: string }>>('kernel.channel.list', { includeMessaging: true }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(messagingChannels.some((ch) => ch.provider === 'bio_inquiry')).toBe(true);

    // Dy wake feed picks up the new direct conversation as engage.conversation_new.
    const wakeRead = await rt.query<EngageWakeConversations>(
      'kernel.wake.conversations',
      { unansweredHours: 4, replyWindowHours: 3 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const wakeEvents = conversationItems(wakeRead);
    expect(wakeEvents.some((ev) => ev.type === 'engage.conversation_new' && ev.data.conversation_id === convId)).toBe(true);
  });
});
