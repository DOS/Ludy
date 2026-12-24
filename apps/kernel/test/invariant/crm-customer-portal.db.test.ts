// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariants for the Unified Customer Self-Service Hub (/-/customer#<token>)
// and Dy Inbox portal link suggestion (Issue #12389, Wave F3):
//   - Capability token lifecycle: SHA-256 hash stored at rest only (raw token never in DB or audit_event),
//     viewer 403 refusal on create/revoke, rotate/revoke immediate uniform opaque null/404,
//     and SQL trigger ludy_crm.customer_portal_link_guard raising CUSTOMER_PORTAL_LINK_IMMUTABLE.
//   - Strict bounded zero-leak public projection:
//     * Quotes: includes sent/accepted/declined only (excludes drafts, internal remarks/terms, buyer PII, other contacts)
//       and mirrors linked confirmed order payment status (`paid` / `proposed`).
//     * Sales Orders: includes confirmed/cancelled only with VND VietQR (when Finance entitled) and zero-PII shipping tracking;
//       Finance-off strips vietQr to null while keeping the rest of the hub working.
//     * Retainers: includes active/paused only with neutral cadence/amount/renewal fields (excludes internal title, notes, and cancelled retainers).
//     * Bookings: includes verified bookings (`party_unverified = false`) scoped to the link creator's role (owner/admin org-wide;
//       member only bookings they host or hold), excluding unverified bookings and visitor PII.
//     * Canonical merged-party scoping includes duplicate party records and excludes other contacts and other orgs.
//     * Zero internal UUIDs, buyer PII, staff emails, or secret canaries in customerPortalView JSON.
//   - Uniform opaque null on invalid, expired, revoked, CRM-off, and PDPL-erased party (`personal_data.erase`
//     revokes active `customer_portal_link` rows across the merged cluster immediately).
//   - `org_purge(30)` removes all `customer_portal_link` rows cleanly under `ludy_worker` without affecting other orgs.
//   - Dy Inbox link suggestion enforces ALL AI kill switches (`global_kill_switch_on('ai')`, unreleased org
//     `kill_switch`, unreleased `module='crm'` `kill_switch`, `conversation_setting.auto_draft = false`),
//     verifies client-supplied `portalUrl` token hash against the conversation's contact cluster, and blocks
//     private portal links on public `comment_thread` conversations.
// Set LUDY_TEST_ADMIN_URL or CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  CustomerPortalInboxSuggestion,
  CustomerPortalLinkCreated,
  CustomerPortalLinkListResult,
  CustomerPortalLinkRevoked,
  CustomerPortalPublicHub,
  SalesOrder,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import { customerPortalAi, suggestCustomerPortalForConversation } from '../../src/customer-portal-ai.ts';
import { customerPortalView } from '../../src/customer-portal-link.ts';
import { enterUser } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SELLER_CANARY = 'SellerShopPortal12389';
const BUYER_EMAIL_CANARY = 'buyer-secret-12389@example.com';
const BUYER_PHONE_CANARY = '0000123891';
const BUYER_TAX_CANARY = '0318881238';
const BUYER_ADDR_CANARY = '88 Le Loi, Q1';
const DRAFT_QUOTE_CANARY = 'DraftQuoteSecret12389';
const INTERNAL_NOTE_CANARY = 'InternalMarginSecret12389';
const OTHER_CONTACT_CANARY = 'OtherContactSecret12389';
const UNVERIFIED_BOOKING_CANARY = 'UnverifiedBookingSecret12389';
const RECIPIENT_PII_CANARY = 'RecipientSecret12389';
const RETAINER_TITLE_CANARY = 'InternalRetainerTitleSecret12389';
const OWNER_BOOKING_TITLE = 'Tư vấn riêng của quản trị';
const MEMBER_BOOKING_TITLE = 'Tư vấn triển khai';
const DAY = 86_400_000;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

suite('Unified Customer Self-Service Hub & Dy Inbox suggestion invariants (#12389)', () => {
  const dbName = `ludy_test_inv_customer_portal_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let workerUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool | undefined;
  let db!: Db;
  let rt!: Runtime;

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

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appUrl.password = 'test-app-pw';
    const wUrl = new URL(adminUrl);
    wUrl.username = dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker';
    wUrl.password = 'test-worker-pw';
    workerUrl = wUrl.toString();
    pool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, dbIds);
    db = createDb(pool);

    const commands = [...kernelCommands, ...crmCommands, ...financeCommands];
    const queries = [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...financeQueries];
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands, queries });
  }, 240_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  async function seedOrg() {
    const owner = await upsertIdentity(db, {
      issuer: 'inv-portal-12389',
      subject: `owner-${randomUUID()}`,
      email: `owner-${randomUUID().slice(0, 8)}@inv-portal.test`,
      name: null,
    });
    const member = await upsertIdentity(db, {
      issuer: 'inv-portal-12389',
      subject: `member-${randomUUID()}`,
      email: `member-${randomUUID().slice(0, 8)}@inv-portal.test`,
      name: null,
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'inv-portal-12389',
      subject: `viewer-${randomUUID()}`,
      email: `viewer-${randomUUID().slice(0, 8)}@inv-portal.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), SELLER_CANARY);
    await admin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')", [
        orgId,
        member,
        viewer,
      ]);
    });
    const legalEntityId = await admin((c) =>
      c
        .query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, created_at ASC LIMIT 1', [orgId])
        .then((r) => r.rows[0]!.id),
    );
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number, bank_code)
         VALUES ($1, $2, '1121', '0071005556666', 'VCB')`,
        [orgId, legalEntityId],
      );
      await c.query(
        `INSERT INTO ludy_crm.quote_setting (org_id, bank_note)
         VALUES ($1, 'VCB 0071005556666 - Cong khach hang')
         ON CONFLICT (org_id) DO UPDATE SET bank_note = EXCLUDED.bank_note`,
        [orgId],
      );
    });
    const partyId = await admin((c) =>
      c
        .query<{ id: string }>(
          "INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone, tax_code, address) VALUES ($1, 'Chị Minh Anh', 'person', $2, $3, $4, $5) RETURNING id",
          [orgId, BUYER_EMAIL_CANARY, BUYER_PHONE_CANARY, BUYER_TAX_CANARY, BUYER_ADDR_CANARY],
        )
        .then((r) => r.rows[0]!.id),
    );
    const dupPartyId = await admin((c) =>
      c
        .query<{ id: string }>(
          "INSERT INTO ludy_kernel.party (org_id, name, kind, duplicate_of) VALUES ($1, 'Chị Minh Anh (dup)', 'person', $2) RETURNING id",
          [orgId, partyId],
        )
        .then((r) => r.rows[0]!.id),
    );
    const otherPartyId = await admin((c) =>
      c
        .query<{ id: string }>(
          "INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, $2, 'person') RETURNING id",
          [orgId, OTHER_CONTACT_CANARY],
        )
        .then((r) => r.rows[0]!.id),
    );
    return { orgId, owner, member, viewer, legalEntityId, partyId, dupPartyId, otherPartyId };
  }

  it('enforces token security, viewer RBAC, SQL immutability trigger, zero-leak canonical projection, Finance-off, and PDPL erasure', async () => {
    const s = await seedOrg();

    // Viewer cannot create or revoke links.
    await expect(
      rt.execute('crm.customer_portal.link_create', { partyId: s.partyId }, { actor: asUser(s.viewer), orgId: s.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Seed sent quote, draft quote (excluded), other contact's quote (excluded), confirmed order with shipment,
    // retainer (on duplicate party to test canonical merge), verified booking, and unverified booking (excluded).
    const stages = await rt.execute<Array<{ id: string; kind: string }>>('crm.pipeline.setup', {}, { actor: asUser(s.owner), orgId: s.orgId });
    const openStage = stages.find((st) => st.kind === 'open')!;

    const dealId = randomUUID();
    const otherDealId = randomUUID();
    const sentQuoteId = randomUUID();
    const paidLinkedQuoteId = randomUUID();
    const draftQuoteId = randomUUID();
    const otherQuoteId = randomUUID();
    const memberEventTypeId = randomUUID();
    const ownerEventTypeId = randomUUID();
    const verifiedMemberCalId = randomUUID();
    const verifiedOwnerCalId = randomUUID();
    const unverifiedCalId = randomUUID();

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_crm.deal (org_id, id, party_id, title, amount, stage_id, sort_key, created_by, updated_by)
         VALUES ($1, $2, $3, 'Deal Portal 12389', 5000000, $4, 'a0', $5, $5),
                ($1, $6, $7, 'Other Contact Deal', 9000000, $4, 'a1', $5, $5)`,
        [s.orgId, dealId, s.partyId, openStage.id, s.member, otherDealId, s.otherPartyId],
      );
      await c.query(
        `INSERT INTO ludy_crm.quote
           (org_id, id, deal_id, party_id, valid_until, created_by, status, number, sent_at, sent_via, issuer_entity_id,
            buyer_name, buyer_email, buyer_tax_code, buyer_address, remarks, terms, currency, subtotal, vat_amount, total)
         VALUES
           ($1, $2, $3, $4, current_date + 14, $5, 'sent', 'BG-PORTAL-01', now(), 'link', $6,
            'Chị Minh Anh', $7, $8, $9, $10, $10, 'VND', 2000000, 200000, 2200000),
           ($1, $17, $3, $4, current_date + 14, $5, 'accepted', 'BG-PORTAL-02', now() - interval '1 hour', 'link', $6,
            'Chị Minh Anh', $7, $8, $9, $10, $10, 'VND', 1500000, 150000, 1650000),
           ($1, $11, $3, $4, current_date + 14, $5, 'draft', $12, NULL, NULL, $6,
            'Chị Minh Anh', $7, $8, $9, $10, $10, 'VND', 1000000, 100000, 1100000),
           ($1, $13, $14, $15, current_date + 14, $5, 'sent', 'BG-OTHER-99', now(), 'link', $6,
            $16, NULL, NULL, NULL, NULL, NULL, 'VND', 9000000, 0, 9000000)`,
        [
          s.orgId,
          sentQuoteId,
          dealId,
          s.partyId,
          s.member,
          s.legalEntityId,
          BUYER_EMAIL_CANARY,
          BUYER_TAX_CANARY,
          BUYER_ADDR_CANARY,
          INTERNAL_NOTE_CANARY,
          draftQuoteId,
          DRAFT_QUOTE_CANARY,
          otherQuoteId,
          otherDealId,
          s.otherPartyId,
          OTHER_CONTACT_CANARY,
          paidLinkedQuoteId,
        ],
      );
      await c.query(
        `INSERT INTO ludy_crm.sales_order
           (org_id, number, order_date, quote_id, deal_id, party_id, issuer_entity_id, buyer_name,
            currency, subtotal, vat_amount, total, status, payment_status, payment_paid_at, confirmed_at, created_by)
         VALUES
           ($1, 'DH-PAID-Q2', current_date, $2, $3, $4, $5, 'Chị Minh Anh',
            'VND', 1500000, 150000, 1650000, 'confirmed', 'paid', now(), now() - interval '30 minutes', $6)`,
        [s.orgId, paidLinkedQuoteId, dealId, s.partyId, s.legalEntityId, s.member],
      );
      await c.query(
        `INSERT INTO ludy_crm.retainer
           (org_id, source_kind, source_deal_id, party_id, title, notes, cadence, status, amount, currency, next_renewal_date, anchor_day, lead_days, created_by, updated_by)
         VALUES
           ($1, 'deal', $2, $3, $6, $4, 'monthly', 'active', 3000000, 'VND', current_date + 20, 15, 7, $5, $5),
           ($1, 'deal', $2, $3, 'Gói đã hủy ẩn đi', $4, 'monthly', 'cancelled', 1000000, 'VND', current_date + 5, 15, 7, $5, $5)`,
        [s.orgId, dealId, s.dupPartyId, INTERNAL_NOTE_CANARY, s.member, RETAINER_TITLE_CANARY],
      );
      await c.query(
        `INSERT INTO ludy_crm.event_type (org_id, id, slug, title, duration_min, host_user_id, created_by)
         VALUES ($1, $2, $3, $4, 45, $5, $5),
                ($1, $6, $7, $8, 30, $9, $9)`,
        [
          s.orgId,
          memberEventTypeId,
          `portal-et-m-${randomUUID().slice(0, 6)}`,
          MEMBER_BOOKING_TITLE,
          s.member,
          ownerEventTypeId,
          `portal-et-o-${randomUUID().slice(0, 6)}`,
          OWNER_BOOKING_TITLE,
          s.owner,
        ],
      );
      await c.query(
        `INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, starts_at, ends_at, time_zone, kind, status, created_by)
         VALUES ($1, $2, $3, now() + interval '2 days', now() + interval '2 days 45 minutes', 'Asia/Ho_Chi_Minh', 'booking', 'active', $3),
                ($1, $4, $5, now() + interval '2 days 2 hours', now() + interval '2 days 2 hours 30 minutes', 'Asia/Ho_Chi_Minh', 'booking', 'active', $5),
                ($1, $6, $3, now() + interval '3 days', now() + interval '3 days 45 minutes', 'Asia/Ho_Chi_Minh', 'booking', 'active', $3)`,
        [s.orgId, verifiedMemberCalId, s.member, verifiedOwnerCalId, s.owner, unverifiedCalId],
      );
      await c.query(
        `INSERT INTO ludy_crm.booking
           (org_id, event_type_id, calendar_event_id, starts_at, ends_at, status, party_id, party_unverified, visitor_name, email, phone, note, time_zone)
         VALUES
           ($1, $2, $3, now() + interval '2 days', now() + interval '2 days 45 minutes', 'confirmed', $4, false, 'Chị Minh Anh', $5, $6, $7, 'Asia/Ho_Chi_Minh'),
           ($1, $10, $11, now() + interval '2 days 2 hours', now() + interval '2 days 2 hours 30 minutes', 'confirmed', $4, false, 'Chị Minh Anh', $5, $6, $7, 'Asia/Ho_Chi_Minh'),
           ($1, $2, $8, now() + interval '3 days', now() + interval '3 days 45 minutes', 'confirmed', $4, true, $9, $5, $6, $7, 'Asia/Ho_Chi_Minh')`,
        [
          s.orgId,
          memberEventTypeId,
          verifiedMemberCalId,
          s.partyId,
          BUYER_EMAIL_CANARY,
          BUYER_PHONE_CANARY,
          INTERNAL_NOTE_CANARY,
          unverifiedCalId,
          UNVERIFIED_BOOKING_CANARY,
          ownerEventTypeId,
          verifiedOwnerCalId,
        ],
      );
    });

    const order = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: s.partyId,
        currency: 'VND',
        lines: [{ kind: 'item', description: 'Gói dịch vụ khách hàng', unit: 'gói', quantity: '1', unitPrice: '2000000', vatRate: '10%' }],
      },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    const shipConnId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
         VALUES ($1, $2, 'shipping_ghn', '123890', 'GHN Portal Test', 'active', $3)`,
        [s.orgId, shipConnId, s.owner],
      );
      await c.query(
        `INSERT INTO ludy_crm.sales_order_shipment
           (org_id, order_id, channel_connection_id, carrier, status, status_at, quoted_fee_vnd, weight_grams,
            to_district_id, to_ward_code, tracking_code, recipient_name, recipient_phone, recipient_address, created_by)
         VALUES ($1, $2, $3, 'ghn', 'in_transit', now(), 30000, 500, 1450, '20804', 'GHNPORTAL123', $4, $5, $6, $7)`,
        [s.orgId, order.id, shipConnId, RECIPIENT_PII_CANARY, BUYER_PHONE_CANARY, BUYER_ADDR_CANARY, s.member],
      );
    });

    // Creating a portal link on the duplicate party resolves cleanly to the canonical party.
    const link1 = await rt.execute<CustomerPortalLinkCreated>(
      'crm.customer_portal.link_create',
      { partyId: s.dupPartyId, expiresInDays: 90 },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    expect(link1.canonicalPartyId).toBe(s.partyId);
    expect(link1.path).toBe(`/-/customer#${link1.token}`);

    // Raw token must NEVER be persisted in ludy_crm.customer_portal_link or ludy_kernel.audit_event.
    const rawCheck = await admin(async (c) => {
      const links = await c.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM ludy_crm.customer_portal_link WHERE org_id = $1 AND token_sha256::text LIKE $2',
        [s.orgId, `%${link1.token}%`],
      );
      const audits = await c.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND detail::text LIKE $2',
        [s.orgId, `%${link1.token}%`],
      );
      return { links: Number(links.rows[0]!.n), audits: Number(audits.rows[0]!.n) };
    });
    expect(rawCheck).toEqual({ links: 0, audits: 0 });

    // Viewer can read link metadata list (never tokens), cannot revoke.
    const listAsViewer = await rt.query<CustomerPortalLinkListResult>(
      'crm.customer_portal.links_list',
      { partyId: s.partyId },
      { actor: asUser(s.viewer), orgId: s.orgId },
    );
    expect(listAsViewer.hasActiveLink).toBe(true);
    expect(listAsViewer.activeLinkId).toBe(link1.linkId);
    expect(JSON.stringify(listAsViewer)).not.toContain(link1.token);
    await expect(
      rt.execute('crm.customer_portal.link_revoke', { linkId: link1.linkId }, { actor: asUser(s.viewer), orgId: s.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Public view returns strictly allowlisted, zero-PII, zero-UUID hub projection.
    const hub = (await customerPortalView(rt, { token: link1.token })) as CustomerPortalPublicHub;
    expect(hub).not.toBeNull();
    expect(hub.seller.name).toBe(SELLER_CANARY);
    expect('customer' in hub).toBe(false);
    expect(hub.quotes.map((q) => ({ number: q.number, paymentStatus: q.paymentStatus }))).toEqual([
      { number: 'BG-PORTAL-01', paymentStatus: 'unpaid' },
      { number: 'BG-PORTAL-02', paymentStatus: 'paid' },
    ]);
    const directOrder = hub.orders.find((o) => o.number === order.number);
    expect(directOrder?.vietQr?.status).toBe('pending');
    expect(directOrder?.vietQr?.transferCode).toBe(order.paymentCode);
    expect(directOrder?.fulfillment.shipments[0]?.trackingCode).toBe('GHNPORTAL123');
    expect(hub.retainers).toHaveLength(1);
    expect(hub.retainers[0]).toMatchObject({ cadence: 'monthly', status: 'active', amount: '3000000', currency: 'VND' });
    expect('title' in (hub.retainers[0] as Record<string, unknown>)).toBe(false);
    // Member-created link sees ONLY verified bookings hosted/held by that member (never another host's booking).
    expect(hub.bookings.map((b) => b.eventTitle)).toEqual([MEMBER_BOOKING_TITLE]);

    const serialized = JSON.stringify(hub);
    for (const canary of [
      BUYER_EMAIL_CANARY,
      BUYER_PHONE_CANARY,
      BUYER_TAX_CANARY,
      BUYER_ADDR_CANARY,
      DRAFT_QUOTE_CANARY,
      INTERNAL_NOTE_CANARY,
      OTHER_CONTACT_CANARY,
      UNVERIFIED_BOOKING_CANARY,
      RECIPIENT_PII_CANARY,
      RETAINER_TITLE_CANARY,
      OWNER_BOOKING_TITLE,
      'BG-OTHER-99',
      'Gói đã hủy ẩn đi',
      link1.token,
      s.orgId,
      s.partyId,
      s.dupPartyId,
      order.id,
      sentQuoteId,
    ]) {
      expect(serialized, canary).not.toContain(canary);
    }
    expect(UUID_RE.test(serialized)).toBe(false);

    // Owner-created link sees org-wide verified bookings (both member's and owner's), still excluding unverified.
    const ownerLink = await rt.execute<CustomerPortalLinkCreated>(
      'crm.customer_portal.link_create',
      { partyId: s.partyId },
      { actor: asUser(s.owner), orgId: s.orgId },
    );
    const ownerHub = (await customerPortalView(rt, { token: ownerLink.token })) as CustomerPortalPublicHub;
    expect(ownerHub.bookings.map((b) => b.eventTitle).sort()).toEqual([MEMBER_BOOKING_TITLE, OWNER_BOOKING_TITLE].sort());

    // Two concurrent live links exist (link1 + ownerLink); revokeAll revokes both atomically.
    const twoLive = await rt.query<CustomerPortalLinkListResult>(
      'crm.customer_portal.links_list',
      { partyId: s.partyId },
      { actor: asUser(s.viewer), orgId: s.orgId },
    );
    expect(twoLive.activeCount).toBe(2);
    const revokedAll = await rt.execute<CustomerPortalLinkRevoked>(
      'crm.customer_portal.link_revoke',
      { linkId: ownerLink.linkId, revokeAll: true },
      { actor: asUser(s.owner), orgId: s.orgId },
    );
    expect(revokedAll.revokedCount).toBe(2);
    expect(await customerPortalView(rt, { token: link1.token })).toBeNull();
    expect(await customerPortalView(rt, { token: ownerLink.token })).toBeNull();

    // Recreate a fresh link for Finance-off / CRM-off / rotate / expiry / PDPL erasure checks.
    const linkFresh = await rt.execute<CustomerPortalLinkCreated>(
      'crm.customer_portal.link_create',
      { partyId: s.partyId },
      { actor: asUser(s.member), orgId: s.orgId },
    );

    // Finance-off strips order vietQr to null while keeping the rest of the hub working.
    await admin((c) => c.query("UPDATE ludy_kernel.tenant SET apps_off = ARRAY['finance'] WHERE org_id = $1", [s.orgId]));
    const financeOffHub = (await customerPortalView(rt, { token: linkFresh.token })) as CustomerPortalPublicHub;
    expect(financeOffHub).not.toBeNull();
    expect(financeOffHub.orders.find((o) => o.number === order.number)?.vietQr).toBeNull();
    expect(financeOffHub.seller.bankNote).toContain('Cong khach hang');

    // CRM-off returns uniform opaque null.
    await admin((c) => c.query("UPDATE ludy_kernel.tenant SET apps_off = ARRAY['crm'] WHERE org_id = $1", [s.orgId]));
    expect(await customerPortalView(rt, { token: linkFresh.token })).toBeNull();
    await admin((c) => c.query("UPDATE ludy_kernel.tenant SET apps_off = ARRAY[]::text[] WHERE org_id = $1", [s.orgId]));

    // Rotate immediately invalidates linkFresh and activates link2.
    const link2 = await rt.execute<CustomerPortalLinkCreated>(
      'crm.customer_portal.link_create',
      { partyId: s.partyId, rotate: true },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    expect(link2.rotatedCount).toBe(1);
    expect(await customerPortalView(rt, { token: linkFresh.token })).toBeNull();
    expect(await customerPortalView(rt, { token: link2.token })).not.toBeNull();

    // SQL trigger customer_portal_link_guard blocks un-revoking linkFresh.
    const client = await pool!.connect();
    try {
      await client.query('BEGIN');
      await enterUser(client, s.member, s.orgId);
      await expect(
        client.query('UPDATE ludy_crm.customer_portal_link SET revoked_at = NULL, revoked_by = NULL WHERE org_id = $1 AND id = $2', [
          s.orgId,
          linkFresh.linkId,
        ]),
      ).rejects.toThrow(/CUSTOMER_PORTAL_LINK_IMMUTABLE/);
      await client.query('ROLLBACK');
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }

    // Expired link returns uniform null.
    await admin((c) =>
      c.query("UPDATE ludy_crm.customer_portal_link SET expires_at = created_at + interval '1 second' WHERE org_id = $1 AND id = $2", [
        s.orgId,
        link2.linkId,
      ]),
    );
    await admin((c) =>
      c.query("UPDATE ludy_crm.customer_portal_link SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' WHERE org_id = $1 AND id = $2", [
        s.orgId,
        link2.linkId,
      ]),
    );
    expect(await customerPortalView(rt, { token: link2.token })).toBeNull();

    // Splitting a merged duplicate revokes active portal links on that cluster immediately so the split-out
    // contact cannot keep viewing the keeper's hub data.
    const preSplitLink = await rt.execute<CustomerPortalLinkCreated>(
      'crm.customer_portal.link_create',
      { partyId: s.dupPartyId },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    expect(await customerPortalView(rt, { token: preSplitLink.token })).not.toBeNull();
    await rt.execute(
      'kernel.party.unmark_duplicate',
      { partyId: s.dupPartyId },
      { actor: asUser(s.owner), orgId: s.orgId },
    );
    expect(await customerPortalView(rt, { token: preSplitLink.token })).toBeNull();

    // Fresh link3 is immediately revoked upon PDPL personal_data.erase of the party.
    const link3 = await rt.execute<CustomerPortalLinkCreated>(
      'crm.customer_portal.link_create',
      { partyId: s.partyId },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    expect(await customerPortalView(rt, { token: link3.token })).not.toBeNull();
    await rt.execute(
      'kernel.personal_data.erase',
      { value: BUYER_EMAIL_CANARY },
      { actor: asUser(s.owner, { mfa: true, sessionId: randomUUID() }), orgId: s.orgId, idempotencyKey: randomUUID() },
    );
    expect(await customerPortalView(rt, { token: link3.token })).toBeNull();
    const revokedAfterErase = await admin((c) =>
      c
        .query<{ revoked_at: Date | null }>('SELECT revoked_at FROM ludy_crm.customer_portal_link WHERE org_id = $1 AND id = $2', [
          s.orgId,
          link3.linkId,
        ])
        .then((r) => r.rows[0]?.revoked_at ?? null),
    );
    expect(revokedAfterErase).not.toBeNull();
  });

  it('enforces cross-org isolation, org_purge cleanup, and all AI kill switches on Dy Inbox suggestion', async () => {
    const orgA = await seedOrg();
    const orgB = await seedOrg();
    const linkA = await rt.execute<CustomerPortalLinkCreated>(
      'crm.customer_portal.link_create',
      { partyId: orgA.partyId },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    const linkB = await rt.execute<CustomerPortalLinkCreated>(
      'crm.customer_portal.link_create',
      { partyId: orgB.partyId },
      { actor: asUser(orgB.member), orgId: orgB.orgId },
    );

    // Cross-org revoke is refused with CUSTOMER_PORTAL_LINK_NOT_FOUND.
    await expect(
      rt.execute('crm.customer_portal.link_revoke', { linkId: linkA.linkId }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ code: 'CUSTOMER_PORTAL_LINK_NOT_FOUND' });

    // Seed an inbox email conversation, a public comment_thread, a grant-linked thread, and an unverified-sender thread.
    const convId = randomUUID();
    const commentConvId = randomUUID();
    const grantConvId = randomUUID();
    const unverifiedSenderConvId = randomUUID();
    const connId = randomUUID();
    const fbConnId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
         VALUES ($1, $2, 'email', 'inbox@portal.test', 'Inbox Portal', 'active', $3),
                ($1, $4, 'facebook_page', 'fb-portal-12389', 'FB Portal Page', 'active', $3)`,
        [orgA.orgId, connId, orgA.owner, fbConnId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation
           (org_id, id, channel_connection_id, kind, external_thread_id, party_id, party_linked_by, sender_unverified, status, last_seq, last_message_at, created_at)
         VALUES ($1, $2, $3, 'email', 'portal-thread-1', $4, 'person', false, 'new', 1, now(), now()),
                ($1, $5, $6, 'comment_thread', 'portal-comment-1', $4, 'person', false, 'new', 1, now(), now()),
                ($1, $7, $3, 'email', 'portal-grant-1', $4, 'grant', false, 'new', 1, now(), now()),
                ($1, $8, $3, 'email', 'portal-unverified-1', $4, 'person', true, 'new', 1, now(), now())`,
        [orgA.orgId, convId, connId, orgA.partyId, commentConvId, fbConnId, grantConvId, unverifiedSenderConvId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation_message
           (org_id, conversation_id, channel_connection_id, kind, seq, direction, author_kind, body, sent_at, tainted)
         VALUES ($1, $2, $3, 'email', 1, 'in', 'contact', 'Shop gửi lại giúp mình link đơn hàng và báo giá với ạ', now(), true),
                ($1, $4, $5, 'comment_thread', 1, 'in', 'contact', 'Shop gửi lại giúp mình link đơn hàng và báo giá với ạ', now(), true),
                ($1, $6, $3, 'email', 1, 'in', 'contact', 'Shop gửi lại giúp mình link đơn hàng và báo giá với ạ', now(), true),
                ($1, $7, $3, 'email', 1, 'in', 'contact', 'Shop gửi lại giúp mình link đơn hàng và báo giá với ạ', now(), true)`,
        [orgA.orgId, convId, connId, commentConvId, fbConnId, grantConvId, unverifiedSenderConvId],
      );
    });

    let aiCalls = 0;
    const fakeAi = customerPortalAi(
      {
        customerPortalSuggestWords: async () => {
          aiCalls += 1;
          return {
            kind: 'words',
            words: {
              lead: 'Dạ em gửi cổng khách hàng để anh/chị xem đầy đủ đơn hàng và báo giá ạ:',
              closing: 'Cần hỗ trợ thêm anh/chị nhắn lại em ngay nhé.',
            },
          };
        },
      },
      new DraftBudget(),
    );

    const portalUrl = `https://app.ludy.vn/-/customer#${linkA.token}`;
    const foreignPortalUrl = `https://app.ludy.vn/-/customer#${linkB.token}`;

    // 0a. Viewer is forbidden from calling inbox suggestion (blocks AI budget abuse and token verification oracle).
    await expect(
      suggestCustomerPortalForConversation(rt, fakeAi, orgA.orgId, asUser(orgA.viewer), {
        conversationId: convId,
        portalUrl,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(aiCalls).toBe(0);

    // 0b. Public comment_thread, AI-grant-linked threads, and unverified-sender threads are NEVER eligible
    // for private portal link suggestion (and comment_thread refuses portal links on reply).
    for (const [label, blockedConvId] of [
      ['comment_thread', commentConvId],
      ['party_linked_by=grant', grantConvId],
      ['sender_unverified=true', unverifiedSenderConvId],
    ] as const) {
      const blocked = await suggestCustomerPortalForConversation(rt, fakeAi, orgA.orgId, asUser(orgA.owner), {
        conversationId: blockedConvId,
        portalUrl,
      });
      expect(blocked.eligible, label).toBe(false);
      expect(blocked.hasActivePortalLink, label).toBe(false);
      expect(blocked.message, label).toBeNull();
    }
    expect(aiCalls).toBe(0);
    await expect(
      rt.execute(
        'kernel.conversation.reply',
        { conversationId: commentConvId, body: `Xem tại ${portalUrl}`, lastSeenSeq: 1 },
        { actor: asUser(orgA.owner), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION' });

    // 0b. Cross-contact / unverified portalUrl is stripped server-side so another contact's token is never suggested.
    const unverifiedUrlSuggest = await suggestCustomerPortalForConversation(rt, fakeAi, orgA.orgId, asUser(orgA.owner), {
      conversationId: convId,
      portalUrl: foreignPortalUrl,
    });
    expect(unverifiedUrlSuggest.eligible).toBe(true);
    expect(unverifiedUrlSuggest.message).not.toContain(linkB.token);
    expect(aiCalls).toBe(1);

    // 1. All switches open with verified portalUrl -> AI wording runs cleanly and includes the verified link.
    const used = (await suggestCustomerPortalForConversation(rt, fakeAi, orgA.orgId, asUser(orgA.owner), {
      conversationId: convId,
      portalUrl,
    })) as CustomerPortalInboxSuggestion;
    expect(used.eligible).toBe(true);
    expect(used.ai).toBe('used');
    expect(used.tainted).toBe(true);
    expect(used.topics).toContain('order');
    expect(used.topics).toContain('quote');
    expect(used.message).toContain(portalUrl);
    expect(aiCalls).toBe(2);

    // 2. Module 'crm' kill_switch suppresses AI cleanly -> deterministic fallback (ai: 'off', tainted: false).
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
         VALUES ($1, 'module', 'crm', 'test crm kill switch', $2)`,
        [orgA.orgId, orgA.owner],
      ),
    );
    const crmKilled = await suggestCustomerPortalForConversation(rt, fakeAi, orgA.orgId, asUser(orgA.owner), {
      conversationId: convId,
      portalUrl,
    });
    expect(crmKilled.eligible).toBe(true);
    expect(crmKilled.ai).toBe('off');
    expect(crmKilled.tainted).toBe(false);
    expect(crmKilled.message).toContain(portalUrl);
    expect(aiCalls).toBe(2);
    await admin((c) => c.query("DELETE FROM ludy_kernel.kill_switch WHERE org_id = $1 AND scope = 'module' AND target = 'crm'", [orgA.orgId]));

    // 3. Org-wide kill_switch suppresses AI cleanly.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
         VALUES ($1, 'org', '*', 'test org kill switch', $2)`,
        [orgA.orgId, orgA.owner],
      ),
    );
    const orgKilled = await suggestCustomerPortalForConversation(rt, fakeAi, orgA.orgId, asUser(orgA.owner), {
      conversationId: convId,
      portalUrl,
    });
    expect(orgKilled.ai).toBe('off');
    expect(orgKilled.tainted).toBe(false);
    expect(aiCalls).toBe(2);
    await admin((c) => c.query("DELETE FROM ludy_kernel.kill_switch WHERE org_id = $1 AND scope = 'org'", [orgA.orgId]));

    // 4. conversation_setting.auto_draft = false suppresses AI cleanly.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.conversation_setting (org_id, auto_draft) VALUES ($1, false)
         ON CONFLICT (org_id) DO UPDATE SET auto_draft = false`,
        [orgA.orgId],
      ),
    );
    const autoDraftOff = await suggestCustomerPortalForConversation(rt, fakeAi, orgA.orgId, asUser(orgA.owner), {
      conversationId: convId,
      portalUrl,
    });
    expect(autoDraftOff.ai).toBe('off');
    expect(autoDraftOff.tainted).toBe(false);
    expect(aiCalls).toBe(2);
    await admin((c) => c.query('UPDATE ludy_kernel.conversation_setting SET auto_draft = true WHERE org_id = $1', [orgA.orgId]));

    // 5. global_kill_switch('ai') suppresses AI cleanly.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.global_kill_switch (key, engaged, reason, changed_by)
         VALUES ('ai', true, 'test global ai kill switch', 'invariant')`,
      ),
    );
    try {
      const globalKilled = await suggestCustomerPortalForConversation(rt, fakeAi, orgA.orgId, asUser(orgA.owner), {
        conversationId: convId,
        portalUrl,
      });
      expect(globalKilled.ai).toBe('off');
      expect(globalKilled.tainted).toBe(false);
      expect(aiCalls).toBe(2);
    } finally {
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.global_kill_switch (key, engaged, reason, changed_by)
           VALUES ('ai', false, 'release test global ai kill switch', 'invariant')`,
        ),
      );
    }

    // 6. org_purge(30) under ludy_worker deletes Org A's customer_portal_link rows cleanly while leaving Org B intact.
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
      expect(Number(purged.rows[0]?.counts?.deleted?.['ludy_crm.customer_portal_link'] ?? 0)).toBeGreaterThanOrEqual(1);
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

    const counts = await admin(async (c) => {
      const { rows } = await c.query<{ a_links: string; b_links: string }>(
        `SELECT (SELECT count(*)::text FROM ludy_crm.customer_portal_link WHERE org_id = $1) AS a_links,
                (SELECT count(*)::text FROM ludy_crm.customer_portal_link WHERE org_id = $2) AS b_links`,
        [orgA.orgId, orgB.orgId],
      );
      return { a: Number(rows[0]!.a_links), b: Number(rows[0]!.b_links) };
    });
    expect(counts).toEqual({ a: 0, b: 1 });
    expect(await customerPortalView(rt, { token: linkA.token })).toBeNull();
    expect(await customerPortalView(rt, { token: linkB.token })).not.toBeNull();
  });
});
