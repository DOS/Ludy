// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariants for Native Post-Order & Post-Booking CSAT Collector (/-/feedback#<token>)
// and Verified Testimonials Social Proof Block (Issue #12508, Wave G4):
//   - Token security: SHA-256 hash stored at rest only (raw token absent from DB and audit_event),
//     viewer 403 on link_create/link_revoke, rotate/revoke uniform opaque null, and SQL trigger
//     ludy_crm.customer_feedback_guard enforcing immutability (while permitting no-op UPDATE).
//   - DB CHECK constraint customer_feedback_public_gate_chk refuses moderation_status = 'approved' on
//     1-3 star rows, public_consent = false rows, or erased_at IS NOT NULL rows.
//   - Strict RBAC: member and viewer refused (403) on crm.feedback.moderate; owner and admin allowed.
//   - Strict public consent + moderation gate across ALL THREE public surfaces (/p/<slug>, /b/<slug>, /book/<slug>):
//     1-3 star, unconsented 4-5 star, pending, and hidden feedback NEVER appear; ONLY 4-5 star with
//     public_consent = true AND moderation_status = 'approved' AND erased_at IS NULL render with safe
//     display name only (ZERO phone, email, address, internal UUIDs, or unescaped <script> XSS).
//   - PDPL erasure (kernel.personal_data.erase): immediately scrubs comment/display_name/recovery_note,
//     sets revoked_at/erased_at/moderation_status='hidden'/public_consent=false/recovery_status='none',
//     removes testimonials from /p/<slug>, /b/<slug>, and /book/<slug>, and returns uniform opaque null on feedbackLinkView.
//   - org_purge(30) under ludy_worker deletes ludy_crm.customer_feedback rows without touching other orgs.
//   - Zero-PII crm.wake.csat_low + crmCsatLowItems (engage.csat_low_received with rating 'one'|'two'|'three'),
//     company-grant scoping on crm.mcp.feedback_list, and ALL AI kill switches on draftRecoveryForFeedback,
//     draftSocialQuoteForTestimonial, and suggestTestimonialsForLandingPage.
// Set LUDY_TEST_ADMIN_URL or CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ApprovedTestimonialsListResult,
  BookingPage,
  EngageWakeCrmCsatLow,
  FeedbackItem,
  FeedbackLinkCreated,
  FeedbackListResult,
  FeedbackSummary,
  LandingPageDetail,
  McpFeedbackListResult,
  SalesOrder,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import { bioView, renderBioPage } from '../../src/bio-page.ts';
import { bookingView } from '../../src/booking-page.ts';
import {
  crmFeedbackAi,
  draftRecoveryForFeedback,
  draftSocialQuoteForTestimonial,
  suggestTestimonialsForLandingPage,
} from '../../src/crm-feedback-ai.ts';
import { feedbackLinkSubmit, feedbackLinkView } from '../../src/feedback-link.ts';
import { landingPageView, renderLandingPage } from '../../src/landing-page-http.ts';
import { crmCsatLowItems } from '../../src/mcp-wake-engage.ts';
import { makeWakeSecret } from '../../src/mcp-wake-setup.ts';
import { enterUser } from './fixtures/context-token.ts';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const BUYER_EMAIL_CANARY = 'csat-secret-12508@example.com';
const BUYER_PHONE_CANARY = '0909123456';
const BUYER_ADDR_CANARY = '99 Nguyen Hue, Q1';
const LOW_COMMENT_CANARY = 'LOW-CSAT-SECRET-12508-ANGRY';
const UNCONSENTED_CANARY = 'UNCONSENTED-5STAR-SECRET-12508';
const PENDING_CANARY = 'PENDING-5STAR-SECRET-12508';
const HIDDEN_CANARY = 'HIDDEN-5STAR-SECRET-12508';
const APPROVED_QUOTE = 'Dich vu giao nhanh, tu van rat tan tinh!';
const XSS_PAYLOAD = '<script>alert("xss12508")</script><b>Rat hai long</b>';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const DAY = 86_400_000;

suite('CSAT Collector & Verified Testimonials security invariants (#12508)', () => {
  const dbName = `ludy_test_inv_csat_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let workerUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let db!: Db;
  let rt!: Runtime;
  let workerRt!: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);

  const asUser = (userId: string, opts: { mfa?: boolean; sessionId?: string } = {}): UserActor => ({
    type: 'user',
    userId,
    aal: opts.mfa ? 'aal2' : 'aal1',
    ...(opts.mfa ? { mfaAt: Math.floor(Date.now() / 1000) } : {}),
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds ? dbIds.roleName(user) : user;
      u.password = password;
      return u.toString();
    };
    const appPool = createDbPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    const workerPool = createDbPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 }, dbIds);
    pools.push(appPool, workerPool);
    workerUrl = login('ludy_worker', 'test-worker-pw');
    db = createDb(appPool);

    const registered = {
      commands: [...kernelCommands, ...crmCommands, ...socialCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...socialQueries],
    };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registered);
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register(registered);
  }, 240_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  async function seedOrg(label: string) {
    const owner = await upsertIdentity(db, {
      issuer: 'inv-csat-12508',
      subject: `owner-${label}-${randomUUID()}`,
      email: `owner-${label}-${randomUUID().slice(0, 8)}@inv-csat.test`,
      name: null,
    });
    const adminUser = await upsertIdentity(db, {
      issuer: 'inv-csat-12508',
      subject: `admin-${label}-${randomUUID()}`,
      email: `admin-${label}-${randomUUID().slice(0, 8)}@inv-csat.test`,
      name: null,
    });
    const member = await upsertIdentity(db, {
      issuer: 'inv-csat-12508',
      subject: `member-${label}-${randomUUID()}`,
      email: `member-${label}-${randomUUID().slice(0, 8)}@inv-csat.test`,
      name: null,
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'inv-csat-12508',
      subject: `viewer-${label}-${randomUUID()}`,
      email: `viewer-${label}-${randomUUID().slice(0, 8)}@inv-csat.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `CSAT Shop ${label}`);
    const orgSlug = await admin(async (c) => {
      await c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
        [orgId, adminUser, member, viewer],
      );
      const res = await c.query<{ slug: string }>('SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1', [orgId]);
      return res.rows[0]!.slug;
    });

    const partyId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, phone, address)
         VALUES ($1, $2, 'person', 'Nguyen Minh Anh', $3, $4, $5)`,
        [orgId, partyId, BUYER_EMAIL_CANARY, BUYER_PHONE_CANARY, BUYER_ADDR_CANARY],
      ),
    );

    const createOrder = async (desc: string) =>
      rt.execute<SalesOrder>(
        'crm.sales_order.create_direct',
        {
          partyId,
          currency: 'VND',
          lines: [{ kind: 'item', description: desc, unit: 'goi', quantity: '1', unitPrice: '1500000', vatRate: '10%' }],
        },
        { actor: asUser(member), orgId },
      );

    return { orgId, orgSlug, owner, admin: adminUser, member, viewer, partyId, createOrder };
  }

  it('enforces token hashing, guard trigger, DB public gate CHECK, RBAC, zero-leak XSS-safe public rendering, and PDPL erasure across /p, /b, /book', async () => {
    const s = await seedOrg('A');
    const orderLow = await s.createOrder('Don 1 sao');
    const orderUnconsented = await s.createOrder('Don 5 sao khong dong y');
    const orderPending = await s.createOrder('Don 5 sao cho duyet');
    const orderHidden = await s.createOrder('Don 5 sao bi an');
    const orderApproved = await s.createOrder('Don 5 sao duoc duyet');
    const orderXss = await s.createOrder('Don 5 sao kiem tra XSS');

    // 1. Viewer is refused (403) on link_create and link_revoke.
    await expect(
      rt.execute('crm.feedback.link_create', { sourceKind: 'order', sourceId: orderLow.id }, { actor: asUser(s.viewer), orgId: s.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Create links for each scenario as member.
    const linkLow = await rt.execute<FeedbackLinkCreated>(
      'crm.feedback.link_create',
      { sourceKind: 'order', sourceId: orderLow.id },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    const linkUnconsented = await rt.execute<FeedbackLinkCreated>(
      'crm.feedback.link_create',
      { sourceKind: 'order', sourceId: orderUnconsented.id },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    const linkPending = await rt.execute<FeedbackLinkCreated>(
      'crm.feedback.link_create',
      { sourceKind: 'order', sourceId: orderPending.id },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    const linkHidden = await rt.execute<FeedbackLinkCreated>(
      'crm.feedback.link_create',
      { sourceKind: 'order', sourceId: orderHidden.id },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    const linkApproved = await rt.execute<FeedbackLinkCreated>(
      'crm.feedback.link_create',
      { sourceKind: 'order', sourceId: orderApproved.id },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    const linkXss = await rt.execute<FeedbackLinkCreated>(
      'crm.feedback.link_create',
      { sourceKind: 'order', sourceId: orderXss.id },
      { actor: asUser(s.member), orgId: s.orgId },
    );

    // 2. Raw token NEVER appears in customer_feedback or audit_event.
    const rawTokenLeaks = await admin(async (c) => {
      const fb = await c.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM ludy_crm.customer_feedback WHERE org_id = $1 AND token_hash::text LIKE $2',
        [s.orgId, `%${linkLow.token}%`],
      );
      const audits = await c.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND detail::text LIKE $2',
        [s.orgId, `%${linkLow.token}%`],
      );
      return { fb: Number(fb.rows[0]!.n), audits: Number(audits.rows[0]!.n) };
    });
    expect(rawTokenLeaks).toEqual({ fb: 0, audits: 0 });

    await expect(
      rt.execute('crm.feedback.link_revoke', { feedbackId: linkLow.feedbackId }, { actor: asUser(s.viewer), orgId: s.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // 3. Submit all 6 ratings via public feedbackLinkSubmit (display names reject email/phone/URL).
    await expect(
      feedbackLinkSubmit(rt, {
        token: linkApproved.token,
        rating: 5,
        comment: APPROVED_QUOTE,
        publicConsent: true,
        displayName: BUYER_EMAIL_CANARY,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(
      feedbackLinkSubmit(rt, {
        token: linkApproved.token,
        rating: 5,
        comment: APPROVED_QUOTE,
        publicConsent: true,
        displayName: BUYER_PHONE_CANARY,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });

    const subLow = await feedbackLinkSubmit(rt, {
      token: linkLow.token,
      rating: 2,
      comment: LOW_COMMENT_CANARY,
      publicConsent: true, // SQL definer MUST force public_consent = false for rating <= 3.
      displayName: 'Chi Lan',
    });
    expect(subLow).toMatchObject({ status: 'submitted', rating: 2, publicConsent: false });

    const subUnconsented = await feedbackLinkSubmit(rt, {
      token: linkUnconsented.token,
      rating: 5,
      comment: UNCONSENTED_CANARY,
      publicConsent: false,
      displayName: 'Anh Tuan',
    });
    expect(subUnconsented).toMatchObject({ status: 'submitted', rating: 5, publicConsent: false });

    await feedbackLinkSubmit(rt, {
      token: linkPending.token,
      rating: 5,
      comment: PENDING_CANARY,
      publicConsent: true,
      displayName: 'Chi Hoa',
    });
    await feedbackLinkSubmit(rt, {
      token: linkHidden.token,
      rating: 5,
      comment: HIDDEN_CANARY,
      publicConsent: true,
      displayName: 'Anh Nam',
    });
    await feedbackLinkSubmit(rt, {
      token: linkApproved.token,
      rating: 5,
      comment: APPROVED_QUOTE,
      publicConsent: true,
      displayName: 'Chi Minh A.',
    });
    await feedbackLinkSubmit(rt, {
      token: linkXss.token,
      rating: 4,
      comment: XSS_PAYLOAD,
      publicConsent: true,
      displayName: '<img src=x onerror=alert(1)>Khach',
    });

    // 4. SQL guard trigger allows no-op UPDATE on granted columns, blocks mutating immutable customer text,
    // and column-level GRANT UPDATE prevents ludy_tenant from altering rating directly.
    const appClient = await pools[0]!.connect();
    try {
      await appClient.query('BEGIN');
      await enterUser(appClient, s.owner, s.orgId);
      await expect(
        appClient.query('UPDATE ludy_crm.customer_feedback SET revoked_at = revoked_at WHERE org_id = $1 AND id = $2', [
          s.orgId,
          linkApproved.feedbackId,
        ]),
      ).resolves.toBeDefined();
      await appClient.query('SAVEPOINT sp_guard');
      await expect(
        appClient.query("UPDATE ludy_crm.customer_feedback SET comment = 'tampered' WHERE org_id = $1 AND id = $2", [
          s.orgId,
          linkApproved.feedbackId,
        ]),
      ).rejects.toThrow(/CUSTOMER_FEEDBACK_IMMUTABLE/);
      await appClient.query('ROLLBACK TO SAVEPOINT sp_guard');
      await expect(
        appClient.query('UPDATE ludy_crm.customer_feedback SET rating = 1 WHERE org_id = $1 AND id = $2', [
          s.orgId,
          linkApproved.feedbackId,
        ]),
      ).rejects.toThrow(/permission denied/);
      await appClient.query('ROLLBACK');
    } finally {
      await appClient.query('ROLLBACK').catch(() => undefined);
      appClient.release();
    }

    // 5. DB CHECK constraint customer_feedback_public_gate_chk refuses direct SQL approval on 1-3 star or unconsented rows.
    await expect(
      admin((c) =>
        c.query("UPDATE ludy_crm.customer_feedback SET moderation_status = 'approved' WHERE org_id = $1 AND id = $2", [
          s.orgId,
          linkLow.feedbackId,
        ]),
      ),
    ).rejects.toThrow(/customer_feedback_public_gate_chk/);
    await expect(
      admin((c) =>
        c.query("UPDATE ludy_crm.customer_feedback SET moderation_status = 'approved' WHERE org_id = $1 AND id = $2", [
          s.orgId,
          linkUnconsented.feedbackId,
        ]),
      ),
    ).rejects.toThrow(/customer_feedback_public_gate_chk/);

    // 6. RBAC on crm.feedback.moderate: member & viewer refused (403); owner/admin cannot approve low/unconsented rows.
    await expect(
      rt.execute('crm.feedback.moderate', { feedbackId: linkApproved.feedbackId, status: 'approved' }, { actor: asUser(s.member), orgId: s.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      rt.execute('crm.feedback.moderate', { feedbackId: linkApproved.feedbackId, status: 'approved' }, { actor: asUser(s.viewer), orgId: s.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      rt.execute('crm.feedback.moderate', { feedbackId: linkLow.feedbackId, status: 'approved' }, { actor: asUser(s.owner), orgId: s.orgId }),
    ).rejects.toMatchObject({ code: 'FEEDBACK_PUBLIC_GATE_FAILED' });
    await expect(
      rt.execute('crm.feedback.moderate', { feedbackId: linkUnconsented.feedbackId, status: 'approved' }, { actor: asUser(s.owner), orgId: s.orgId }),
    ).rejects.toMatchObject({ code: 'FEEDBACK_PUBLIC_GATE_FAILED' });

    // Owner hides linkHidden, approves linkApproved and linkXss; linkPending stays pending.
    await rt.execute<FeedbackItem>(
      'crm.feedback.moderate',
      { feedbackId: linkHidden.feedbackId, status: 'hidden' },
      { actor: asUser(s.owner), orgId: s.orgId },
    );
    await rt.execute<FeedbackItem>(
      'crm.feedback.moderate',
      { feedbackId: linkApproved.feedbackId, status: 'approved' },
      { actor: asUser(s.owner), orgId: s.orgId },
    );
    await rt.execute<FeedbackItem>(
      'crm.feedback.moderate',
      { feedbackId: linkXss.feedbackId, status: 'approved' },
      { actor: asUser(s.admin), orgId: s.orgId },
    );

    // 7. Publish all three public surfaces: Landing Page (/p/<slug>), Bio Page (/b/<slug>), Booking Page (/book/<org>/<type>).
    const lpSlug = `lp-csat-${randomUUID().slice(0, 8)}`;
    const lp = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug: lpSlug,
        title: 'Landing CSAT Test',
        headline: 'Uu dai kiem tra testimonial',
        showTestimonials: true,
      },
      { actor: asUser(s.owner), orgId: s.orgId },
    );
    await rt.execute('social.landing_page.publish', { id: lp.id, publish: true }, { actor: asUser(s.owner), orgId: s.orgId });

    const bioSlug = `bio-csat-${randomUUID().slice(0, 8)}`;
    await rt.execute(
      'social.bio.save',
      { slug: bioSlug, title: 'Bio CSAT Shop', buttons: [], showPosts: false, published: true },
      { actor: asUser(s.owner), orgId: s.orgId },
    );

    const etSlug = `consult-${randomUUID().slice(0, 6)}`;
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_crm.event_type (org_id, id, slug, title, duration_min, host_user_id, created_by, active)
         VALUES ($1, $2, $3, 'Tu van dich vu', 30, $4, $4, true)`,
        [s.orgId, randomUUID(), etSlug, s.owner],
      ),
    );

    const lpView = await landingPageView(rt, lpSlug);
    const bio = await bioView(rt, bioSlug);
    const book = (await bookingView(rt, s.orgSlug, etSlug, {
      from: new Date().toISOString(),
      to: new Date(Date.now() + 3 * DAY).toISOString(),
    })) as BookingPage;

    for (const [surface, items] of [
      ['landing_page', lpView?.testimonials ?? []],
      ['bio_page', bio?.testimonials ?? []],
      ['booking_page', book?.testimonials ?? []],
    ] as const) {
      expect(items, surface).toHaveLength(2);
      expect(items.every((t) => t.rating >= 4 && t.rating <= 5), surface).toBe(true);
      const serialized = JSON.stringify(items);
      expect(serialized, surface).toContain(APPROVED_QUOTE);
      expect(serialized, surface).toContain('Chi Minh A.');
      for (const canary of [
        LOW_COMMENT_CANARY,
        UNCONSENTED_CANARY,
        PENDING_CANARY,
        HIDDEN_CANARY,
        BUYER_EMAIL_CANARY,
        BUYER_PHONE_CANARY,
        BUYER_ADDR_CANARY,
        s.orgId,
        s.partyId,
        linkApproved.feedbackId,
      ]) {
        expect(serialized, `${surface}:${canary}`).not.toContain(canary);
      }
      expect(UUID_RE.test(serialized), surface).toBe(false);
    }

    // 8. HTML rendering on /p/<slug> and /b/<slug> escapes XSS payloads strictly.
    const lpHtml = renderLandingPage(lpSlug, lpView!);
    const bioHtml = renderBioPage(bioSlug, bio!);
    for (const [label, html] of [
      ['landing_html', lpHtml],
      ['bio_html', bioHtml],
    ] as const) {
      expect(html, label).toContain(APPROVED_QUOTE);
      expect(html, label).not.toContain('<script>alert("xss12508")</script>');
      expect(html, label).not.toContain('<img src=x onerror=alert(1)>');
      expect(html, label).toContain('&lt;script&gt;alert(&quot;xss12508&quot;)&lt;/script&gt;');
      expect(html, label).not.toContain(LOW_COMMENT_CANARY);
      expect(html, label).not.toContain(PENDING_CANARY);
    }

    // 9. PDPL erasure immediately scrubs feedback, revokes tokens, and strips testimonials from ALL 3 public surfaces.
    await rt.execute(
      'kernel.personal_data.erase',
      { value: BUYER_EMAIL_CANARY },
      { actor: asUser(s.owner, { mfa: true, sessionId: randomUUID() }), orgId: s.orgId, idempotencyKey: randomUUID() },
    );
    expect(await feedbackLinkView(rt, { token: linkApproved.token })).toBeNull();
    expect(await feedbackLinkView(rt, { token: linkLow.token })).toBeNull();
    expect((await landingPageView(rt, lpSlug))?.testimonials ?? []).toEqual([]);
    expect((await bioView(rt, bioSlug))?.testimonials ?? []).toEqual([]);
    const bookAfterErase = (await bookingView(rt, s.orgSlug, etSlug, {
      from: new Date().toISOString(),
      to: new Date(Date.now() + 3 * DAY).toISOString(),
    })) as BookingPage;
    expect(bookAfterErase.testimonials ?? []).toEqual([]);

    const scrubbedRows = await admin((c) =>
      c
        .query<{
          comment: string | null;
          display_name: string | null;
          recovery_note: string | null;
          public_consent: boolean;
          moderation_status: string;
          recovery_status: string;
          revoked_at: Date | null;
          erased_at: Date | null;
        }>(
          'SELECT comment, display_name, recovery_note, public_consent, moderation_status, recovery_status, revoked_at, erased_at FROM ludy_crm.customer_feedback WHERE org_id = $1',
          [s.orgId],
        )
        .then((r) => r.rows),
    );
    expect(scrubbedRows.length).toBeGreaterThanOrEqual(6);
    for (const row of scrubbedRows) {
      expect(row.comment).toBeNull();
      expect(row.display_name).toBeNull();
      expect(row.recovery_note).toBeNull();
      expect(row.public_consent).toBe(false);
      expect(row.moderation_status).toBe('hidden');
      expect(row.recovery_status).toBe('none');
      expect(row.revoked_at).not.toBeNull();
      expect(row.erased_at).not.toBeNull();
    }
  });

  it('enforces cross-org isolation, org_purge, zero-PII wake + MCP grant scoping, and all AI kill switches', async () => {
    const orgA = await seedOrg('OrgA');
    const orgB = await seedOrg('OrgB');

    const orderLowA = await orgA.createOrder('Don loi Org A');
    const orderGoodA = await orgA.createOrder('Don tot Org A');
    const orderLowB = await orgB.createOrder('Don loi Org B');

    const linkLowA = await rt.execute<FeedbackLinkCreated>(
      'crm.feedback.link_create',
      { sourceKind: 'order', sourceId: orderLowA.id },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    const linkGoodA = await rt.execute<FeedbackLinkCreated>(
      'crm.feedback.link_create',
      { sourceKind: 'order', sourceId: orderGoodA.id },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    const linkLowB = await rt.execute<FeedbackLinkCreated>(
      'crm.feedback.link_create',
      { sourceKind: 'order', sourceId: orderLowB.id },
      { actor: asUser(orgB.member), orgId: orgB.orgId },
    );

    await feedbackLinkSubmit(rt, { token: linkLowA.token, rating: 1, comment: LOW_COMMENT_CANARY, publicConsent: false });
    await feedbackLinkSubmit(rt, {
      token: linkGoodA.token,
      rating: 5,
      comment: APPROVED_QUOTE,
      publicConsent: true,
      displayName: 'Chi Minh A.',
    });
    await feedbackLinkSubmit(rt, { token: linkLowB.token, rating: 2, comment: 'Org B low comment', publicConsent: false });

    await rt.execute(
      'crm.feedback.moderate',
      { feedbackId: linkGoodA.feedbackId, status: 'approved' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );

    // Cross-org moderate / revoke refused.
    await expect(
      rt.execute('crm.feedback.moderate', { feedbackId: linkGoodA.feedbackId, status: 'hidden' }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ code: 'FEEDBACK_NOT_FOUND' });
    await expect(
      rt.execute('crm.feedback.link_revoke', { feedbackId: linkLowA.feedbackId }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ code: 'FEEDBACK_NOT_FOUND' });

    // Zero-PII crm.wake.csat_low & crm.mcp.feedback_list grant scoping.
    const makeGrant = async (orgId: string, ownerId: string, kind: 'company' | 'member') => {
      const grantId = randomUUID();
      const scopes = kind === 'member' ? ['ludy.member.read'] : ['ludy.read', 'ludy.engage.write'];
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
           VALUES ($1, $2, $3, $4, 'Dy', 'client.example.com', $5::text[], $6, now(), now() + interval '30 days', $3, $7, $8)`,
          [orgId, grantId, ownerId, `client-${grantId}`, scopes, `oauth-${grantId}`, kind, kind === 'member' ? ownerId : null],
        ),
      );
      if (kind === 'company') {
        const made = makeWakeSecret(vault, orgId, grantId);
        await rt.execute(
          'kernel.mcp.wake.set',
          { grantId, url: 'https://hooks.example.com/ludy', credential: made.credential, schedule: 'off', enabled: true },
          { actor: asUser(ownerId), orgId },
        );
      }
      return {
        grantId,
        actor: {
          type: 'user' as const,
          userId: ownerId,
          aal: 'aal1' as const,
          mcp: {
            grantId,
            clientId: `client-${grantId}`,
            clientName: 'Dy',
            scopes,
            ...(kind === 'member' ? { kind: 'member' as const } : {}),
          },
        },
      };
    };

    const companyGrantA = await makeGrant(orgA.orgId, orgA.owner, 'company');
    const memberGrantA = await makeGrant(orgA.orgId, orgA.owner, 'member');

    // Browser session & member grant are refused on crm.wake.csat_low and crm.mcp.feedback_list.
    await expect(rt.query('crm.wake.csat_low', {}, { actor: asUser(orgA.owner), orgId: orgA.orgId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      workerRt.query('crm.wake.csat_low', {}, { actor: memberGrantA.actor, orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      rt.query('crm.mcp.feedback_list', {}, { actor: memberGrantA.actor, orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const wakeA = await workerRt.query<EngageWakeCrmCsatLow>(
      'crm.wake.csat_low',
      {},
      { actor: companyGrantA.actor, orgId: orgA.orgId },
    );
    expect(wakeA.items).toHaveLength(1);
    expect(wakeA.items[0]).toMatchObject({
      feedbackId: linkLowA.feedbackId,
      partyId: orgA.partyId,
      source: 'order',
      sourceId: orderLowA.id,
      rating: 'one',
    });
    const wakeItems = crmCsatLowItems(wakeA);
    expect(wakeItems).toHaveLength(1);
    expect(wakeItems[0]?.type).toBe('engage.csat_low_received');
    expect(wakeItems[0]?.data).toMatchObject({
      feedback_id: linkLowA.feedbackId,
      party_id: orgA.partyId,
      source: 'order',
      source_id: orderLowA.id,
      rating: 'one',
    });
    const wakeSerialized = JSON.stringify(wakeItems);
    expect(wakeSerialized).not.toContain(LOW_COMMENT_CANARY);
    expect(wakeSerialized).not.toContain(BUYER_EMAIL_CANARY);
    expect(wakeSerialized).not.toContain(BUYER_PHONE_CANARY);

    const mcpList = await rt.query<McpFeedbackListResult>(
      'crm.mcp.feedback_list',
      { bucket: 'all', limit: 10 },
      { actor: companyGrantA.actor, orgId: orgA.orgId },
    );
    expect(mcpList.tainted).toBe(true);
    expect(mcpList.items).toHaveLength(2);
    expect(JSON.stringify(mcpList)).not.toContain(BUYER_EMAIL_CANARY);
    expect(JSON.stringify(mcpList)).not.toContain(BUYER_PHONE_CANARY);

    // AI kill switches on all three AI helpers (Dy recovery, Uy social quote, Uy landing page suggestions).
    let aiCalls = 0;
    const fakeAi = crmFeedbackAi(
      {
        draftCsatRecovery: async () => {
          aiCalls += 1;
          return { kind: 'ok', reply: 'Da em chan thanh xin loi anh/chi vi trai nghiem chua tot a.', tainted: true };
        },
        draftTestimonialQuote: async () => {
          aiCalls += 1;
          return { kind: 'ok', body: 'Cam on anh/chi da tin tuong va danh gia 5 sao!', hashtags: ['danhgia'], tainted: true };
        },
        suggestLandingTestimonials: async (inp) => {
          aiCalls += 1;
          return {
            kind: 'ok',
            picks: inp.candidates.slice(0, 1).map((c) => ({ id: c.id, reason: 'Danh gia 5 sao cu the.' })),
            tainted: true,
          };
        },
      },
      new DraftBudget(),
    );

    const recOk = await draftRecoveryForFeedback(rt, fakeAi, orgA.orgId, asUser(orgA.member), {
      feedbackId: linkLowA.feedbackId,
    });
    expect(recOk.ai).toBe('used');
    expect(recOk.tainted).toBe(true);
    const quoteOk = await draftSocialQuoteForTestimonial(rt, fakeAi, orgA.orgId, asUser(orgA.owner), {
      feedbackId: linkGoodA.feedbackId,
    });
    expect(quoteOk.ai).toBe('used');
    expect(quoteOk.tainted).toBe(true);
    const suggestOk = await suggestTestimonialsForLandingPage(rt, fakeAi, orgA.orgId, asUser(orgA.owner), {
      maxCount: 3,
    });
    expect(suggestOk.ai).toBe('used');
    expect(suggestOk.recommendedIds).toEqual([linkGoodA.feedbackId]);
    expect(aiCalls).toBe(3);

    // Engage global AI kill switch -> all three helpers return deterministic fallback with ai='off' and zero model calls.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.global_kill_switch (key, engaged, reason, changed_by)
         VALUES ('ai', true, 'test global ai kill switch #12508', 'invariant')`,
      ),
    );
    try {
      const recOff = await draftRecoveryForFeedback(rt, fakeAi, orgA.orgId, asUser(orgA.member), {
        feedbackId: linkLowA.feedbackId,
      });
      const quoteOff = await draftSocialQuoteForTestimonial(rt, fakeAi, orgA.orgId, asUser(orgA.owner), {
        feedbackId: linkGoodA.feedbackId,
      });
      const suggestOff = await suggestTestimonialsForLandingPage(rt, fakeAi, orgA.orgId, asUser(orgA.owner), {
        maxCount: 3,
      });
      expect(recOff.ai).toBe('off');
      expect(recOff.tainted).toBe(false);
      expect(quoteOff.ai).toBe('off');
      expect(quoteOff.tainted).toBe(false);
      expect(suggestOff.ai).toBe('off');
      expect(suggestOff.tainted).toBe(false);
      expect(suggestOff.recommendedIds).toEqual([linkGoodA.feedbackId]);
      expect(aiCalls).toBe(3);
    } finally {
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.global_kill_switch (key, engaged, reason, changed_by)
           VALUES ('ai', false, 'release global ai kill switch #12508', 'invariant')`,
        ),
      );
    }

    // org_purge(30) under ludy_worker deletes Org A's customer_feedback rows cleanly while keeping Org B intact.
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query("UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1", [orgA.orgId]);
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
        [
          orgA.orgId,
          new Date(Date.now() - 40 * DAY),
          orgA.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 35 * DAY),
          randomUUID(),
        ],
      );
      await c.query('COMMIT');
    });

    const workerClient = createDbClient({ connectionString: workerUrl }, dbIds);
    await workerClient.connect();
    try {
      await workerClient.query('BEGIN');
      await workerClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgA.orgId]);
      const purged = await workerClient.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        'SELECT outcome, counts FROM ludy_kernel.org_purge(30)',
      );
      expect(purged.rows[0]?.outcome).toBe('ok');
      expect(Number(purged.rows[0]?.counts?.deleted?.['ludy_crm.customer_feedback'] ?? 0)).toBe(2);
      await workerClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1::uuid, pg_catalog.now(), 'system', NULL, 'kernel.org.purge', $2::uuid, 'ok', $3, '{}'::jsonb)`,
        [orgA.orgId, randomUUID(), '0'.repeat(64)],
      );
      await workerClient.query('COMMIT');
    } finally {
      await workerClient.query('ROLLBACK').catch(() => undefined);
      await workerClient.end();
    }

    const remaining = await admin(async (c) => {
      const { rows } = await c.query<{ a: string; b: string }>(
        `SELECT (SELECT count(*)::text FROM ludy_crm.customer_feedback WHERE org_id = $1) AS a,
                (SELECT count(*)::text FROM ludy_crm.customer_feedback WHERE org_id = $2) AS b`,
        [orgA.orgId, orgB.orgId],
      );
      return { a: Number(rows[0]!.a), b: Number(rows[0]!.b) };
    });
    expect(remaining).toEqual({ a: 0, b: 1 });
  });

  it('scopes booking-backed feedback to hosts, erases unmerged-party feedback, enforces social app-off, and keeps pinned testimonials', async () => {
    const s = await seedOrg('ScopeAndUnmerge');

    // 1. Booking-backed feedback host scoping (owner hosts booking, member does NOT, viewer excluded from bookings).
    const eventTypeId = randomUUID();
    const calLowId = randomUUID();
    const bookingLowId = randomUUID();
    const calPendingId = randomUUID();
    const bookingPendingId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_crm.event_type (org_id, id, slug, title, duration_min, host_user_id, created_by)
         VALUES ($1, $2, $3, 'Lich tu van rieng', 45, $4, $4)`,
        [s.orgId, eventTypeId, `inv-et-${randomUUID().slice(0, 6)}`, s.owner],
      );
      await c.query(
        `INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, starts_at, ends_at, time_zone, kind, status, created_by)
         VALUES ($1, $2, $4, now() - interval '2 days', now() - interval '2 days' + interval '45 minutes', 'Asia/Ho_Chi_Minh', 'booking', 'active', $4),
                ($1, $3, $4, now() - interval '1 day', now() - interval '1 day' + interval '45 minutes', 'Asia/Ho_Chi_Minh', 'booking', 'active', $4)`,
        [s.orgId, calLowId, calPendingId, s.owner],
      );
      await c.query(
        `INSERT INTO ludy_crm.booking
           (org_id, id, event_type_id, calendar_event_id, starts_at, ends_at, status, party_id, party_unverified, visitor_name, email, time_zone)
         VALUES ($1, $2, $4, $5, now() - interval '2 days', now() - interval '2 days' + interval '45 minutes', 'confirmed', $7, false, 'Khach Lich 1', $8, 'Asia/Ho_Chi_Minh'),
                ($1, $3, $4, $6, now() - interval '1 day', now() - interval '1 day' + interval '45 minutes', 'confirmed', $7, false, 'Khach Lich 2', $8, 'Asia/Ho_Chi_Minh')`,
        [s.orgId, bookingLowId, bookingPendingId, eventTypeId, calLowId, calPendingId, s.partyId, BUYER_EMAIL_CANARY],
      );
    });

    const bookingLinkLow = await rt.execute<FeedbackLinkCreated>(
      'crm.feedback.link_create',
      { sourceKind: 'booking', sourceId: bookingLowId },
      { actor: asUser(s.owner), orgId: s.orgId },
    );
    const bookingLinkPending = await rt.execute<FeedbackLinkCreated>(
      'crm.feedback.link_create',
      { sourceKind: 'booking', sourceId: bookingPendingId },
      { actor: asUser(s.owner), orgId: s.orgId },
    );
    await feedbackLinkSubmit(rt, {
      token: bookingLinkLow.token,
      rating: 2,
      comment: 'Lich hen bat dau tre 20 phut',
      publicConsent: false,
    });

    const viewerList = await rt.query<FeedbackListResult>(
      'crm.feedback.list',
      { view: 'all', limit: 20, offset: 0 },
      { actor: asUser(s.viewer), orgId: s.orgId },
    );
    expect(viewerList.items).toEqual([]);
    expect(viewerList.summary.submittedCount).toBe(0);

    const memberList = await rt.query<FeedbackListResult>(
      'crm.feedback.list',
      { view: 'all', limit: 20, offset: 0 },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    expect(memberList.items).toEqual([]);
    const memberSummary = await rt.query<FeedbackSummary>('crm.feedback.summary', {}, { actor: asUser(s.member), orgId: s.orgId });
    expect(memberSummary.submittedCount).toBe(0);

    await expect(
      rt.execute('crm.feedback.link_revoke', { feedbackId: bookingLinkPending.feedbackId }, { actor: asUser(s.member), orgId: s.orgId }),
    ).rejects.toMatchObject({ code: 'FEEDBACK_NOT_FOUND' });
    await expect(
      rt.execute('crm.feedback.recovery_resolve', { feedbackId: bookingLinkLow.feedbackId, recoveryNote: 'unauthorized' }, { actor: asUser(s.member), orgId: s.orgId }),
    ).rejects.toMatchObject({ code: 'FEEDBACK_NOT_FOUND' });
    await expect(
      rt.query('crm.feedback.recovery_ai_source', { feedbackId: bookingLinkLow.feedbackId }, { actor: asUser(s.member), orgId: s.orgId }),
    ).rejects.toMatchObject({ code: 'FEEDBACK_NOT_FOUND' });

    const ownerList = await rt.query<FeedbackListResult>(
      'crm.feedback.list',
      { view: 'all', limit: 20, offset: 0 },
      { actor: asUser(s.owner), orgId: s.orgId },
    );
    expect(ownerList.items.map((i) => i.id)).toContain(bookingLinkLow.feedbackId);

    // 2. Unmerged party PDPL erase: feedback created while B was merged into A (stored with party_id = A)
    // MUST still be scrubbed and unpublished when B is later unmerged and erased by B's email.
    const partyAId = randomUUID();
    const partyBId = randomUUID();
    const splitEmail = 'split-party-b@inv-csat.test';
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email)
         VALUES ($1, $2, 'person', 'Party A Keeper', 'keeper-a@inv-csat.test'),
                ($1, $3, 'person', 'Party B Split', $4)`,
        [s.orgId, partyAId, partyBId, splitEmail],
      ),
    );
    const orderB = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: partyBId,
        currency: 'VND',
        lines: [{ kind: 'item', description: 'Don cua B', unit: 'goi', quantity: '1', unitPrice: '500000', vatRate: '10%' }],
      },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    await rt.execute(
      'kernel.party.mark_duplicate',
      { partyId: partyBId, keepId: partyAId },
      { actor: asUser(s.owner), orgId: s.orgId },
    );
    const linkMergedB = await rt.execute<FeedbackLinkCreated>(
      'crm.feedback.link_create',
      { sourceKind: 'order', sourceId: orderB.id },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    await feedbackLinkSubmit(rt, {
      token: linkMergedB.token,
      rating: 5,
      comment: 'Danh gia tu don cua B khi dang gop vao A',
      publicConsent: true,
      displayName: 'Khach B',
    });
    await rt.execute(
      'crm.feedback.moderate',
      { feedbackId: linkMergedB.feedbackId, status: 'approved' },
      { actor: asUser(s.owner), orgId: s.orgId },
    );
    await rt.execute(
      'kernel.party.unmark_duplicate',
      { partyId: partyBId },
      { actor: asUser(s.owner), orgId: s.orgId },
    );
    await rt.execute(
      'kernel.personal_data.erase',
      { value: splitEmail },
      { actor: asUser(s.owner, { mfa: true, sessionId: randomUUID() }), orgId: s.orgId, idempotencyKey: randomUUID() },
    );
    const afterUnmergeErase = await admin((c) =>
      c
        .query<{ comment: string | null; display_name: string | null; public_consent: boolean; moderation_status: string; erased_at: Date | null }>(
          'SELECT comment, display_name, public_consent, moderation_status, erased_at FROM ludy_crm.customer_feedback WHERE org_id = $1 AND id = $2',
          [s.orgId, linkMergedB.feedbackId],
        )
        .then((r) => r.rows[0]!),
    );
    expect(afterUnmergeErase.comment).toBeNull();
    expect(afterUnmergeErase.display_name).toBeNull();
    expect(afterUnmergeErase.public_consent).toBe(false);
    expect(afterUnmergeErase.moderation_status).toBe('hidden');
    expect(afterUnmergeErase.erased_at).not.toBeNull();

    // 3. Pinned testimonials outside limit are retained via includeIds, and Uy quote drafter respects Social app-off.
    const orderT1 = await s.createOrder('Don T1');
    const orderT2 = await s.createOrder('Don T2');
    const linkT1 = await rt.execute<FeedbackLinkCreated>(
      'crm.feedback.link_create',
      { sourceKind: 'order', sourceId: orderT1.id },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    const linkT2 = await rt.execute<FeedbackLinkCreated>(
      'crm.feedback.link_create',
      { sourceKind: 'order', sourceId: orderT2.id },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    await feedbackLinkSubmit(rt, { token: linkT1.token, rating: 4, comment: 'Tot 4 sao', publicConsent: true, displayName: 'Khach 1' });
    await feedbackLinkSubmit(rt, { token: linkT2.token, rating: 5, comment: 'Tuyet voi 5 sao', publicConsent: true, displayName: 'Khach 2' });
    await rt.execute('crm.feedback.moderate', { feedbackId: linkT1.feedbackId, status: 'approved' }, { actor: asUser(s.owner), orgId: s.orgId });
    await rt.execute('crm.feedback.moderate', { feedbackId: linkT2.feedbackId, status: 'approved' }, { actor: asUser(s.owner), orgId: s.orgId });

    const withPinned = await rt.query<ApprovedTestimonialsListResult>(
      'crm.feedback.testimonials_list',
      { limit: 1, includeIds: [linkT1.feedbackId] },
      { actor: asUser(s.owner), orgId: s.orgId },
    );
    expect(withPinned.items.map((i) => i.id)).toEqual([linkT1.feedbackId, linkT2.feedbackId]);

    let quoteCalls = 0;
    const socialAi = crmFeedbackAi(
      {
        draftTestimonialQuote: async () => {
          quoteCalls += 1;
          return { kind: 'ok', body: 'Should not run when social app is off', hashtags: ['test'], tainted: true };
        },
      },
      new DraftBudget(),
    );
    await admin((c) => c.query("UPDATE ludy_kernel.tenant SET apps_off = ARRAY['social'] WHERE org_id = $1", [s.orgId]));
    const socialOffRes = await draftSocialQuoteForTestimonial(rt, socialAi, s.orgId, asUser(s.owner), {
      feedbackId: linkT2.feedbackId,
    });
    expect(socialOffRes.ai).toBe('off');
    expect(socialOffRes.tainted).toBe(false);
    expect(quoteCalls).toBe(0);
  });
});
