// SPDX-License-Identifier: AGPL-3.0-only
// Product-flow DB tests for Wave G4 #12508 (Native Post-Order & Post-Booking CSAT Collector and Verified Testimonials):
// - Signed feedback link lifecycle (create, rotate, revoke, view, single-submission idempotency).
// - Inline CSAT submission from Unified Customer Hub (/-/customer#<token> -> customerPortalView -> customerPortalFeedbackSubmit)
//   for both confirmed sales orders and verified bookings using XOR-masked targetRef.
// - CRM Feedback inbox summary KPIs, filter tabs (all, recovery, moderation, approved, pending_links),
//   recovery queue resolve + reopen, and owner/admin testimonials moderation.
// - Landing Page showTestimonials toggle + pinned testimonialIds ordering on /p/<slug>, plus CRM app-off gating.
// Security, tenancy, RBAC, PDPL, org_purge, wake, and AI kill-switch invariants stay in test/invariant/crm-csat-testimonials.db.test.ts.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ApprovedTestimonialsListResult,
  CustomerPortalLinkCreated,
  CustomerPortalPublicHub,
  FeedbackItem,
  FeedbackLinkCreated,
  FeedbackListResult,
  LandingPageDetail,
  SalesOrder,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { customerPortalFeedbackSubmit, customerPortalView } from '../src/customer-portal-link.ts';
import { feedbackLinkSubmit, feedbackLinkView } from '../src/feedback-link.ts';
import { landingPageView } from '../src/landing-page-http.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('CSAT Collector & Verified Testimonials product flows (#12508)', () => {
  const dbName = `ludy_test_csat_flows_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool | undefined;
  let db!: Db;
  let rt!: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(pool);

    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands, ...socialCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...socialQueries],
    });
  }, 240_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end();
    }
  });

  it('runs end-to-end CSAT links, Customer Hub inline submit, recovery queue, moderation, and pinned Landing Page testimonials', async () => {
    const owner = await upsertIdentity(db, {
      issuer: 'csat-flows-12508',
      subject: `owner-${randomUUID()}`,
      email: `owner-${randomUUID().slice(0, 8)}@csat-flows.test`,
      name: null,
    });
    const member = await upsertIdentity(db, {
      issuer: 'csat-flows-12508',
      subject: `member-${randomUUID()}`,
      email: `member-${randomUUID().slice(0, 8)}@csat-flows.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), 'Studio CSAT Flow');
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]),
    );

    const { partyId } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Tran Thu Ha', email: 'thuha-flow@csat-flows.test', phone: '0909123456' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    const order1 = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId,
        currency: 'VND',
        lines: [{ kind: 'item', description: 'Goi tu van A', unit: 'goi', quantity: '1', unitPrice: '2000000', vatRate: '10%' }],
      },
      { actor: asUser(member), orgId },
    );
    const order2 = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId,
        currency: 'VND',
        lines: [{ kind: 'item', description: 'Goi tu van B', unit: 'goi', quantity: '1', unitPrice: '3000000', vatRate: '10%' }],
      },
      { actor: asUser(member), orgId },
    );

    // Seed a verified booking for inline Customer Hub CSAT.
    const eventTypeId = randomUUID();
    const calId = randomUUID();
    const bookingId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_crm.event_type (org_id, id, slug, title, duration_min, host_user_id, created_by)
         VALUES ($1, $2, $3, 'Lich tu van 1-1', 45, $4, $4)`,
        [orgId, eventTypeId, `flow-et-${randomUUID().slice(0, 6)}`, owner],
      );
      await c.query(
        `INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, starts_at, ends_at, time_zone, kind, status, created_by)
         VALUES ($1, $2, $3, now() - interval '2 days', now() - interval '2 days' + interval '45 minutes', 'Asia/Ho_Chi_Minh', 'booking', 'active', $3)`,
        [orgId, calId, owner],
      );
      await c.query(
        `INSERT INTO ludy_crm.booking
           (org_id, id, event_type_id, calendar_event_id, starts_at, ends_at, status, party_id, party_unverified, visitor_name, email, time_zone)
         VALUES ($1, $2, $3, $4, now() - interval '2 days', now() - interval '2 days' + interval '45 minutes', 'confirmed', $5, false, 'Tran Thu Ha', 'thuha-flow@csat-flows.test', 'Asia/Ho_Chi_Minh')`,
        [orgId, bookingId, eventTypeId, calId, partyId],
      );
    });

    // 1. Create, rotate, view, and submit single-use signed CSAT link on order1 (2 stars -> recovery queue).
    const link1 = await rt.execute<FeedbackLinkCreated>(
      'crm.feedback.link_create',
      { sourceKind: 'order', sourceId: order1.id, expiresInDays: 30 },
      { actor: asUser(member), orgId },
    );
    expect(link1.path).toBe(`/-/feedback#${link1.token}`);
    const view1 = await feedbackLinkView(rt, { token: link1.token });
    expect(view1).toMatchObject({
      sellerName: 'Studio CSAT Flow',
      sourceKind: 'order',
      sourceLabel: order1.number,
      alreadySubmitted: false,
      submittedRating: null,
    });

    const rotated1 = await rt.execute<FeedbackLinkCreated>(
      'crm.feedback.link_create',
      { sourceKind: 'order', sourceId: order1.id, rotate: true },
      { actor: asUser(member), orgId },
    );
    expect(rotated1.rotatedCount).toBe(1);
    expect(rotated1.feedbackId).not.toBe(link1.feedbackId);
    expect(await feedbackLinkView(rt, { token: link1.token })).toBeNull();

    const firstSubmit = await feedbackLinkSubmit(rt, {
      token: rotated1.token,
      rating: 2,
      comment: 'Giao hang hoi tre 1 ngay',
      publicConsent: false,
    });
    expect(firstSubmit).toMatchObject({ status: 'submitted', rating: 2, publicConsent: false });

    // Single-submission idempotency: second submit does not overwrite rating and returns already_submitted.
    const dupSubmit = await feedbackLinkSubmit(rt, {
      token: rotated1.token,
      rating: 5,
      comment: 'Co gang ghi de',
      publicConsent: true,
    });
    expect(dupSubmit).toMatchObject({ status: 'already_submitted', rating: 2, publicConsent: false });

    // 2. Mark both orders paid so they are eligible for inline Customer Hub CSAT, then submit on order2 (5 stars + consent) and booking1 (4 stars + consent).
    await admin((c) =>
      c.query(
        "UPDATE ludy_crm.sales_order SET payment_status = 'paid', payment_paid_at = now() WHERE org_id = $1 AND id = ANY($2::uuid[])",
        [orgId, [order1.id, order2.id]],
      ),
    );
    const portalLink = await rt.execute<CustomerPortalLinkCreated>(
      'crm.customer_portal.link_create',
      { partyId },
      { actor: asUser(owner), orgId },
    );
    const hubBefore = (await customerPortalView(rt, { token: portalLink.token })) as CustomerPortalPublicHub;
    const portalOrder1 = hubBefore.orders.find((o) => o.number === order1.number);
    const portalOrder2 = hubBefore.orders.find((o) => o.number === order2.number);
    const portalBooking = hubBefore.bookings[0];
    expect(portalOrder1?.feedback).toMatchObject({ eligible: true, submitted: true, rating: 2 });
    expect(portalOrder2?.feedback?.eligible).toBe(true);
    expect(portalOrder2?.feedback?.submitted).toBe(false);
    expect(portalOrder2?.feedback?.targetRef).toMatch(/^[0-9a-f]{32}$/);
    expect(portalBooking?.feedback?.eligible).toBe(true);
    expect(portalBooking?.feedback?.submitted).toBe(false);
    expect(portalBooking?.feedback?.targetRef).toMatch(/^[0-9a-f]{32}$/);

    const hubOrderSubmit = await customerPortalFeedbackSubmit(rt, {
      token: portalLink.token,
      sourceKind: 'order',
      targetRef: portalOrder2!.feedback!.targetRef!,
      rating: 5,
      comment: 'San pham rat dung mo ta, dong goi can than!',
      publicConsent: true,
      displayName: 'Chi Thu Ha',
    });
    expect(hubOrderSubmit).toMatchObject({ status: 'submitted', rating: 5, publicConsent: true });

    const hubBookingSubmit = await customerPortalFeedbackSubmit(rt, {
      token: portalLink.token,
      sourceKind: 'booking',
      targetRef: portalBooking!.feedback!.targetRef!,
      rating: 4,
      comment: 'Buoi tu van ro rang, de hieu.',
      publicConsent: true,
      displayName: 'Thu H.',
    });
    expect(hubBookingSubmit).toMatchObject({ status: 'submitted', rating: 4, publicConsent: true });

    // Idempotent repeat via Customer Hub returns already_submitted.
    const hubBookingRepeat = await customerPortalFeedbackSubmit(rt, {
      token: portalLink.token,
      sourceKind: 'booking',
      targetRef: portalBooking!.feedback!.targetRef!,
      rating: 1,
      comment: 'Overwritten?',
      publicConsent: false,
    });
    expect(hubBookingRepeat).toMatchObject({ status: 'already_submitted', rating: 4, publicConsent: true });

    // Hub now reflects submitted ratings on both order2 and booking.
    const hubAfter = (await customerPortalView(rt, { token: portalLink.token })) as CustomerPortalPublicHub;
    expect(hubAfter.orders.find((o) => o.number === order2.number)?.feedback).toMatchObject({ submitted: true, rating: 5 });
    expect(hubAfter.bookings[0]?.feedback).toMatchObject({ submitted: true, rating: 4 });

    // 3. Feedback inbox KPIs, offset pagination, zero-PII audit events on public submits, recovery queue resolve + reopen, and testimonials moderation.
    const auditEvents = await admin((c) =>
      c.query<{ command: string; detail: Record<string, unknown> }>(
        `SELECT command, detail
         FROM ludy_kernel.audit_event
         WHERE org_id = $1 AND command IN ('crm.feedback.public_submit', 'crm.feedback.portal_submit')
         ORDER BY occurred_at ASC`,
        [orgId],
      ),
    );
    expect(auditEvents.rows.map((r) => r.command).sort()).toEqual([
      'crm.feedback.portal_submit',
      'crm.feedback.portal_submit',
      'crm.feedback.public_submit',
    ]);
    expect(JSON.stringify(auditEvents.rows)).not.toContain(rotated1.token);
    expect(JSON.stringify(auditEvents.rows)).not.toContain('Giao hang hoi tre 1 ngay');

    const inboxPage1 = await rt.query<FeedbackListResult>(
      'crm.feedback.list',
      { view: 'all', limit: 2, offset: 0 },
      { actor: asUser(owner), orgId },
    );
    expect(inboxPage1.items).toHaveLength(2);
    expect(inboxPage1.hasMore).toBe(true);
    const inboxPage2 = await rt.query<FeedbackListResult>(
      'crm.feedback.list',
      { view: 'all', limit: 2, offset: 2 },
      { actor: asUser(owner), orgId },
    );
    expect(inboxPage2.items).toHaveLength(1);
    expect(inboxPage2.hasMore).toBe(false);

    const inbox = await rt.query<FeedbackListResult>('crm.feedback.list', { view: 'all' }, { actor: asUser(owner), orgId });
    expect(inbox.hasMore).toBe(false);
    expect(inbox.summary).toMatchObject({
      submittedCount: 3,
      lowCount: 1,
      openRecoveryCount: 1,
      pendingModerationCount: 2,
      approvedTestimonialCount: 0,
    });

    const resolved = await rt.execute<FeedbackItem>(
      'crm.feedback.recovery_resolve',
      { feedbackId: rotated1.feedbackId, recoveryNote: 'Da goi dien xin loi va giao bu trong ngay.' },
      { actor: asUser(member), orgId },
    );
    expect(resolved.recoveryStatus).toBe('resolved');
    expect(resolved.recoveryNote).toBe('Da goi dien xin loi va giao bu trong ngay.');

    const reopened = await rt.execute<FeedbackItem>(
      'crm.feedback.recovery_resolve',
      { feedbackId: rotated1.feedbackId, reopen: true },
      { actor: asUser(member), orgId },
    );
    expect(reopened.recoveryStatus).toBe('open');

    const modQueue = await rt.query<FeedbackListResult>(
      'crm.feedback.list',
      { view: 'moderation' },
      { actor: asUser(owner), orgId },
    );
    expect(modQueue.items).toHaveLength(2);
    const fbOrder2 = modQueue.items.find((i) => i.salesOrderId === order2.id)!;
    const fbBooking = modQueue.items.find((i) => i.bookingId === bookingId)!;

    await rt.execute('crm.feedback.moderate', { feedbackId: fbOrder2.id, status: 'approved' }, { actor: asUser(owner), orgId });
    await rt.execute('crm.feedback.moderate', { feedbackId: fbBooking.id, status: 'approved' }, { actor: asUser(owner), orgId });

    const approvedList = await rt.query<ApprovedTestimonialsListResult>(
      'crm.feedback.testimonials_list',
      { limit: 10 },
      { actor: asUser(owner), orgId },
    );
    expect(approvedList.items.map((i) => i.id).sort()).toEqual([fbOrder2.id, fbBooking.id].sort());

    // 4. Landing Page showTestimonials toggle + pinned testimonialIds ordering + CRM-off gating.
    const slug = `lp-flow-${randomUUID().slice(0, 8)}`;
    const lp = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug,
        title: 'Chien dich CSAT',
        headline: 'Uu dai thang nay',
        showTestimonials: true,
        testimonialIds: [fbBooking.id, fbOrder2.id],
      },
      { actor: asUser(owner), orgId },
    );
    await rt.execute('social.landing_page.publish', { id: lp.id, publish: true }, { actor: asUser(owner), orgId });

    const pinnedView = await landingPageView(rt, slug);
    expect(pinnedView?.testimonials?.map((t) => t.displayName)).toEqual(['Thu H.', 'Chi Thu Ha']);

    // Turning showTestimonials off hides testimonials cleanly on /p/<slug>.
    await rt.execute(
      'social.landing_page.update',
      { id: lp.id, showTestimonials: false },
      { actor: asUser(owner), orgId },
    );
    const hiddenView = await landingPageView(rt, slug);
    expect(hiddenView?.testimonials).toEqual([]);

    // Re-enabling testimonials and turning CRM app off strips testimonials gracefully while keeping the Landing Page alive.
    await rt.execute(
      'social.landing_page.update',
      { id: lp.id, showTestimonials: true },
      { actor: asUser(owner), orgId },
    );
    await admin((c) => c.query("UPDATE ludy_kernel.tenant SET apps_off = ARRAY['crm'] WHERE org_id = $1", [orgId]));
    const crmOffView = await landingPageView(rt, slug);
    expect(crmOffView).not.toBeNull();
    expect(crmOffView?.testimonials).toEqual([]);
    expect(await feedbackLinkView(rt, { token: rotated1.token })).toBeNull();
  });
});
