// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral and security invariants for Dy's weekly sales note (#8181; ADR-0051 decisions 2, 11, and 13):
//   1. `crm.mcp.sales_week_summary` (`ludy_sales_week_summary`, scope `ludy.read`, R0) returns Monday..Sunday
//      Vietnam-calendar figures that match the CRM screens and `crm.sales_week.summary` for a seeded week,
//      with all monetary amounts as decimal strings per currency (never JS numbers) and zero customer PII or deal titles.
//   2. A member-bound grant reads strictly what that member may read under RLS (hidden channel conversation attribution
//      and unhosted bookings are withheld; cross-org access is refused; browser sessions are refused 403 on `crm.mcp.*`,
//      and MCP grants are refused 403 on browser `crm.sales_week.summary`).
//   3. The read runs in one bounded query set per org (no N+1 per deal, quote, order, or contact).
//   4. `engage.sales_week_ready` wakes a company grant holding `ludy.engage.write` at most once per org per week
//      at Monday 07:00 Vietnam time with body `{ week_start }` only (zero PII), and never before 07:00 or on Tuesday.
//   5. `ludy_notes_draft_create` (`kind: 'sales_week'`) refuses any draft whose number differs from the read with
//      422 `SALES_WEEK_FIGURE_MISMATCH` naming the field (saving nothing), and saves a matching draft as an unpublished
//      AI-marked draft note (`tainted = true`, `actor_origin = 'mcp'`, `ai_coworker = 'dy'`, idempotent per week).
// Part of the invariant suite: self-contained under test/invariant/, importing only packages/src under test and ./fixtures/*.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Deal, PipelineStage, SalesWeekSummary } from '@ludy/kernel-contract';
import { CredentialVault, DomainError, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { marketingReportTools } from '../../src/mcp-engage-month-summary.ts';
import { wakeBody } from '../../src/mcp-wake-body.ts';
import { engageWakeFeed } from '../../src/mcp-wake-engage.ts';
import { makeWakeSecret } from '../../src/mcp-wake-setup.ts';
import { runWakeSweep } from '../../src/mcp-wake-sweep.ts';
import { McpWriteBudget } from '../../src/mcp-write-limit.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const CANARY_CUSTOMER = 'Nguyen Van SalesWeek Canary 8181';
const CANARY_EMAIL = 'salesweek-canary-8181@example.test';
const CANARY_PHONE = '0000-818-181';
const CANARY_ADDRESS = '123 Canary Street, District 1';
const CANARY_DEAL_TITLE = 'Hop dong bi mat Canary 8181';

// Seeded week: Monday 2026-11-30 to Sunday 2026-12-06 (Vietnam time UTC+7).
const WEEK_START = '2026-11-30';
const WEEK_END = '2026-12-06';

suite('Dy weekly sales summary, wake, and figures-checked note draft (#8181)', () => {
  const dbName = `ludy_test_sales_week_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let worker: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const mcpActor = (userId: string, grantId: string, scopes: readonly string[], kind: 'company' | 'member' = 'company'): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Dy', scopes, kind },
  });

  const rows = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return (await c.query<T>(text, params)).rows;
    } finally {
      await c.end();
    }
  };

  async function createGrant(orgId: string, userId: string, scopes: string[], kind: 'company' | 'member' = 'company', withWake = false): Promise<string> {
    const grantId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Dy', 'dy.example.com', $5::text[], $6, now(), now() + interval '30 days', $3, $7, $8)`,
      [orgId, grantId, userId, `client-${grantId}`, scopes, `oauth-${grantId}`, kind, kind === 'member' ? userId : null],
    );
    if (withWake) {
      const made = makeWakeSecret(vault, orgId, grantId);
      await rt.execute('kernel.mcp.wake.set', { grantId, url: 'https://hooks.example.com/ludy', credential: made.credential, schedule: 'off', enabled: true }, { actor: asUser(userId), orgId });
    }
    return grantId;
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
    appPool = createDbPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 6 }, dbIds);
    workerPool = createDbPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 }, dbIds);
    pools.push(appPool, workerPool);
    const registered = {
      commands: [...kernelCommands, ...crmCommands, ...notesCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...notesQueries],
    };
    rt = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register(registered);
  }, 180_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('matches CRM screens for a seeded week, keeps money as decimal strings with zero PII, enforces member scope, bounds queries, wakes once Monday 07:00 VN, and checks draft note figures', async () => {
    const db = createDb(appPool);
    const ownerA = await upsertIdentity(db, { issuer: 'sw', subject: 'ownerA', email: `owner-a-${randomUUID().slice(0, 6)}@sw.test`, name: 'Owner A' });
    const memberA = await upsertIdentity(db, { issuer: 'sw', subject: 'memberA', email: `member-a-${randomUUID().slice(0, 6)}@sw.test`, name: 'Member A' });
    const ownerB = await upsertIdentity(db, { issuer: 'sw', subject: 'ownerB', email: `owner-b-${randomUUID().slice(0, 6)}@sw.test`, name: 'Owner B' });

    const { orgId: orgA } = await createOrg(rt, asUser(ownerA), 'Org SalesWeek A');
    const { orgId: orgB } = await createOrg(rt, asUser(ownerB), 'Org SalesWeek B');
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgA, memberA]);
    await rows('UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1', [orgA]);

    const stagesA = await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(ownerA), orgId: orgA });
    const openStage1 = stagesA.find((s) => s.kind === 'open' && s.position === 1)!;
    const openStage2 = stagesA.find((s) => s.kind === 'open' && s.position === 3)!;
    const wonStage = stagesA.find((s) => s.kind === 'won')!;
    const entityA = (await rows<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1', [orgA]))[0]!.id;

    // Seed Org B data that must NEVER appear in Org A's summary.
    await rt.execute('crm.pipeline.setup', {}, { actor: asUser(ownerB), orgId: orgB });
    const partyB = (await rows<{ id: string }>(
      `INSERT INTO ludy_kernel.party (org_id, kind, name, created_at, updated_at) VALUES ($1, 'person', 'Foreign Org B', '2026-12-02T05:00:00Z', '2026-12-02T05:00:00Z') RETURNING id`,
      [orgB],
    ))[0]!.id;
    await rt.execute('crm.deal.create', { partyId: partyB, title: 'Foreign Deal B', amount: '99999999', expectedClose: null }, { actor: asUser(ownerB), orgId: orgB });

    // 1. Seed contacts in Org A for WEEK_START..WEEK_END (2026-11-30..2026-12-06 VN):
    //    - pFb: Facebook conversation (memberA HAS channel_access)
    //    - pZalo: Zalo OA conversation (memberA does NOT have channel_access)
    //    - pBooking: confirmed booking hosted by ownerA (NOT hosted by memberA)
    //    - pImport: activity kind = 'party.imported'
    //    - pManual: manual entry on Sunday 2026-12-06 23:30 VN (= 2026-12-06T16:30:00Z -> INSIDE week)
    //    - pOutsideBefore: Sunday 2026-11-29 23:30 VN (= 2026-11-29T16:30:00Z -> OUTSIDE)
    //    - pOutsideAfter: Monday 2026-12-07 00:05 VN (= 2026-12-06T17:05:00Z -> OUTSIDE)
    //    - pErased & pDuplicate: inside week but erased / duplicate -> EXCLUDED
    const mkParty = async (name: string, createdIso: string, opts: { duplicateOf?: string; erased?: boolean } = {}) =>
      (
        await rows<{ id: string }>(
          `INSERT INTO ludy_kernel.party (org_id, kind, name, email, phone, duplicate_of, erased_at, created_at, updated_at)
           VALUES ($1, 'person', $2, $3, $4, $5, $6, $7::timestamptz, $7::timestamptz) RETURNING id`,
          [orgA, name, CANARY_EMAIL, CANARY_PHONE, opts.duplicateOf ?? null, opts.erased ? createdIso : null, createdIso],
        )
      )[0]!.id;

    const pFb = await mkParty(`${CANARY_CUSTOMER} FB`, '2026-11-30T01:00:00Z'); // Mon 08:00 VN
    const pZalo = await mkParty(`${CANARY_CUSTOMER} Zalo`, '2026-12-01T02:00:00Z');
    const pBooking = await mkParty(`${CANARY_CUSTOMER} Booking`, '2026-12-02T03:00:00Z');
    const pImport = await mkParty(`${CANARY_CUSTOMER} Import`, '2026-12-03T04:00:00Z');
    const pManual = await mkParty(`${CANARY_CUSTOMER} Manual`, '2026-12-06T16:30:00Z'); // Sun 23:30 VN
    await mkParty(`${CANARY_CUSTOMER} Before`, '2026-11-29T16:30:00Z'); // Sun 23:30 prev week VN
    await mkParty(`${CANARY_CUSTOMER} After`, '2026-12-06T17:05:00Z'); // Mon 00:05 next week VN
    await mkParty(`${CANARY_CUSTOMER} Erased`, '2026-12-02T05:00:00Z', { erased: true });
    await mkParty(`${CANARY_CUSTOMER} Dup`, '2026-12-02T05:00:00Z', { duplicateOf: pManual });

    const fbChannel = randomUUID();
    const zaloChannel = randomUUID();
    const ghnChannel = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES ($1, $2, 'facebook_page', 'fb-8181', 'FB Shop', $5),
              ($1, $3, 'zalo_oa', 'zalo-8181', 'Zalo Shop', $5),
              ($1, $4, 'shipping_ghn', 'ghn-8181', 'GHN Shop', $5)`,
      [orgA, fbChannel, zaloChannel, ghnChannel, ownerA],
    );
    // Grant memberA desk.agent + channel_access ONLY to fbChannel (NOT zaloChannel).
    await rows(`INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, granted_by) VALUES ($1, $2, 'desk.agent', $3)`, [orgA, memberA, ownerA]);
    await rows(`INSERT INTO ludy_kernel.channel_access (org_id, user_id, channel_connection_id, created_by) VALUES ($1, $2, $3, $4)`, [orgA, memberA, fbChannel, ownerA]);

    const seedConv = async (channelId: string, provider: string, partyId: string) => {
      const idId = randomUUID();
      const convId = randomUUID();
      await rows(`INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, party_id) VALUES ($1, $2, $3, $4, $5, $6)`, [orgA, idId, provider, `ext-${idId.slice(0, 8)}`, CANARY_CUSTOMER, partyId]);
      await rows(`INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, status, opened_at, last_seq) VALUES ($1, $2, $3, 'direct', $4, $5, $6, 'new', '2026-12-01T03:00:00Z', 1)`, [orgA, convId, channelId, `t-${convId}`, idId, partyId]);
    };
    await seedConv(fbChannel, 'facebook', pFb);
    await seedConv(zaloChannel, 'zalo', pZalo);

    const eventTypeId = randomUUID();
    const calEventId = randomUUID();
    await rows(`INSERT INTO ludy_crm.event_type (org_id, id, slug, title, duration_min, host_user_id, created_by) VALUES ($1, $2, 'consult-8181', 'Tư vấn', 30, $3, $3)`, [orgA, eventTypeId, ownerA]);
    await rows(`INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, starts_at, ends_at, time_zone, kind, created_by) VALUES ($1, $2, $3, '2026-12-03T03:00:00Z', '2026-12-03T03:30:00Z', 'Asia/Ho_Chi_Minh', 'booking', $3)`, [orgA, calEventId, ownerA]);
    await rows(`INSERT INTO ludy_crm.booking (org_id, event_type_id, calendar_event_id, starts_at, ends_at, status, party_id, visitor_name, time_zone) VALUES ($1, $2, $3, '2026-12-03T03:00:00Z', '2026-12-03T03:30:00Z', 'confirmed', $4, $5, 'Asia/Ho_Chi_Minh')`, [orgA, eventTypeId, calEventId, pBooking, CANARY_CUSTOMER]);
    await rows(`INSERT INTO ludy_kernel.activity (org_id, record_type, record_id, kind, summary, actor_id, occurred_at) VALUES ($1, 'kernel.party', $2, 'party.imported', 'Nhập từ tệp', $3, '2026-12-03T04:00:00Z')`, [orgA, pImport, ownerA]);

    // 2. Seed deals:
    //    - 2 new deals created inside the week (dNew1 open in stage 1, dNew2 won)
    //    - 6 older open stale deals in stage 2 (expected_close in past -> stale; verifies top 5 largest returned!)
    const mkDeal = async (partyId: string, title: string, amount: string, stageId: string, createdIso: string, opts: { closedIso?: string; expectedClose?: string } = {}) => {
      const created = await rt.execute<Deal>('crm.deal.create', { partyId, title, amount, expectedClose: opts.expectedClose ?? null }, { actor: asUser(ownerA), orgId: orgA });
      await rows(
        `UPDATE ludy_crm.deal SET stage_id = $3, created_at = $4::timestamptz, updated_at = $4::timestamptz, closed_at = $5::timestamptz WHERE org_id = $1 AND id = $2`,
        [orgA, created.id, stageId, createdIso, opts.closedIso ?? null],
      );
      return created.id;
    };
    const dNew1 = await mkDeal(pFb, `${CANARY_DEAL_TITLE} New1`, '10000000', openStage1.id, '2026-12-01T05:00:00Z');
    const dNew2 = await mkDeal(pZalo, `${CANARY_DEAL_TITLE} Won`, '15000000.50', wonStage.id, '2026-12-02T05:00:00Z', { closedIso: '2026-12-04T05:00:00Z' });
    const staleAmounts = ['60000000', '50000000', '40000000', '30000000', '20000000', '5000000'];
    const staleIds: string[] = [];
    for (let i = 0; i < staleAmounts.length; i += 1) {
      staleIds.push(await mkDeal(pManual, `${CANARY_DEAL_TITLE} Stale ${i}`, staleAmounts[i]!, openStage2.id, '2026-10-01T05:00:00Z', { expectedClose: '2026-11-15' }));
    }

    // 3. Seed quotes:
    //    - qAccepted: sent & accepted in week (counts in sent=1, accepted=1)
    //    - qDeclined: sent & declined in week (counts in sent=2, declined=1)
    //    - qExpired: sent before week, still status='sent', valid_until='2026-12-04' (counts in expired=1)
    //    - qSentOpen: sent in week, valid_until='2027-12-31' (counts in sent=3)
    const mkQuote = async (dealId: string, num: string, status: string, sentIso: string | null, decidedIso: string | null, validUntil: string, total: string) => {
      const q = await rt.execute<{ id: string }>('crm.quote.save', { dealId, lines: [{ kind: 'item', description: 'Gói dịch vụ', unit: 'gói', quantity: '1', unitPrice: total, vatRate: '0%' }] }, { actor: asUser(ownerA), orgId: orgA });
      await rows(
        `UPDATE ludy_crm.quote SET status = $3, number = $4, sent_at = $5::timestamptz, sent_via = CASE WHEN $5 IS NOT NULL THEN 'link' ELSE NULL END, decided_at = $6::timestamptz, valid_until = $7::date WHERE org_id = $1 AND id = $2`,
        [orgA, q.id, status, num, sentIso, decidedIso, validUntil],
      );
      return q.id;
    };
    const qAccepted = await mkQuote(dNew2, 'BG-2026-8101', 'accepted', '2026-12-02T06:00:00Z', '2026-12-03T06:00:00Z', '2026-12-30', '15000000.50');
    await mkQuote(dNew1, 'BG-2026-8102', 'declined', '2026-12-02T07:00:00Z', '2026-12-04T07:00:00Z', '2026-12-30', '8000000');
    await mkQuote(dNew1, 'BG-2026-8103', 'sent', '2026-11-20T06:00:00Z', null, '2026-12-04', '7000000');
    await mkQuote(dNew1, 'BG-2026-8104', 'sent', '2026-12-05T06:00:00Z', null, '2027-12-31', '9000000');

    // 4. Seed sales orders (1 confirmed in week + 1 cancelled in week -> excluded) + deliveries (1 active, 1 reversed) + 1 failed GHN shipment.
    const orderId = randomUUID();
    await rows(
      `INSERT INTO ludy_crm.sales_order (org_id, id, quote_id, deal_id, party_id, issuer_entity_id, number, order_date, status, buyer_name, subtotal, vat_amount, total, confirmed_at, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'DH-2026-8101', '2026-12-03', 'confirmed', $7, 15000000.50, 0, 15000000.50, '2026-12-03T06:00:00Z', $8)`,
      [orgA, orderId, qAccepted, dNew2, pZalo, entityA, CANARY_CUSTOMER, ownerA],
    );
    await rows(
      `INSERT INTO ludy_crm.sales_order_line (org_id, order_id, line_no, kind, description, unit, quantity, unit_price, vat_rate, amount, vat_amount)
       VALUES ($1, $2, 1, 'item', 'Sản phẩm A', 'cái', 1, 10000000.50, '0%', 10000000.50, 0),
              ($1, $2, 2, 'item', 'Sản phẩm B', 'cái', 1, 5000000, '0%', 5000000, 0)`,
      [orgA, orderId],
    );
    const qCancelled = await mkQuote(dNew1, 'BG-2026-8105', 'accepted', '2026-11-18T06:00:00Z', '2026-11-19T06:00:00Z', '2026-12-30', '3000000');
    await rows(
      `INSERT INTO ludy_crm.sales_order (org_id, quote_id, deal_id, party_id, issuer_entity_id, number, order_date, status, buyer_name, subtotal, vat_amount, total, confirmed_at, cancelled_at, created_by)
       VALUES ($1, $2, $3, $4, $5, 'DH-2026-8102', '2026-12-04', 'cancelled', $6, 3000000, 0, 3000000, '2026-12-04T06:00:00Z', '2026-12-05T06:00:00Z', $7)`,
      [orgA, qCancelled, dNew1, pFb, entityA, CANARY_CUSTOMER, ownerA],
    );
    // Delivery line 1 (active in week) + delivery line 2 (reversed -> must NOT count!)
    const delivReversedId = randomUUID();
    await rows(
      `INSERT INTO ludy_crm.sales_order_delivery (org_id, order_id, line_no, kind, delivered_on, created_by)
       VALUES ($1, $2, 1, 'delivery', '2026-12-05', $3)`,
      [orgA, orderId, ownerA],
    );
    await rows(
      `INSERT INTO ludy_crm.sales_order_delivery (org_id, id, order_id, line_no, kind, delivered_on, created_by)
       VALUES ($1, $2, $3, 2, 'delivery', '2026-12-05', $4)`,
      [orgA, delivReversedId, orderId, ownerA],
    );
    await rows(
      `INSERT INTO ludy_crm.sales_order_delivery (org_id, order_id, line_no, kind, reverses_id, created_by)
       VALUES ($1, $2, 2, 'reversal', $3, $4)`,
      [orgA, orderId, delivReversedId, ownerA],
    );
    // 1 failed shipment in week (recipient fields required by sales_order_shipment_recipient_redaction_ck when pii_redacted_at IS NULL).
    await rows(
      `INSERT INTO ludy_crm.sales_order_shipment (org_id, order_id, channel_connection_id, carrier, status, quoted_fee_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, status_at, created_by)
       VALUES ($1, $2, $3, 'ghn', 'delivery_failed', 25000, 500, $4, $5, $6, 1442, '20101', '2026-12-06T03:00:00Z', $7)`,
      [orgA, orderId, ghnChannel, CANARY_CUSTOMER, CANARY_PHONE, CANARY_ADDRESS, ownerA],
    );

    const companyGrant = await createGrant(orgA, ownerA, ['ludy.read', 'ludy.engage.write', 'ludy.notes.draft_write'], 'company', true);
    const memberGrant = await createGrant(orgA, memberA, ['ludy.read'], 'member');

    // A. Parity between `crm.mcp.sales_week_summary` and browser `crm.sales_week.summary` + bounded query count.
    let sqlQueries = 0;
    const origConnect = appPool.connect.bind(appPool);
    const countedConnect = (async (...args: unknown[]) => {
      const client = (await (origConnect as (...a: unknown[]) => Promise<pg.PoolClient>)(...args)) as pg.PoolClient;
      const origClientQuery = client.query.bind(client);
      client.query = ((...qArgs: unknown[]) => {
        sqlQueries += 1;
        return (origClientQuery as (...a: unknown[]) => unknown)(...qArgs);
      }) as typeof client.query;
      return client;
    }) as typeof appPool.connect;
    appPool.connect = countedConnect;
    let companySummary: SalesWeekSummary;
    try {
      companySummary = await rt.query<SalesWeekSummary>(
        'crm.mcp.sales_week_summary',
        { weekStart: WEEK_START },
        { actor: mcpActor(ownerA, companyGrant, ['ludy.read', 'ludy.engage.write', 'ludy.notes.draft_write']), orgId: orgA },
      );
    } finally {
      appPool.connect = origConnect;
    }
    // Bounded query set (BEGIN + context + 6 data queries + COMMIT <= 14 SQL statements regardless of row count).
    expect(sqlQueries).toBeGreaterThanOrEqual(6);
    expect(sqlQueries).toBeLessThanOrEqual(14);

    const browserSummary = await rt.query<SalesWeekSummary>('crm.sales_week.summary', { weekStart: WEEK_START }, { actor: asUser(ownerA), orgId: orgA });
    expect(companySummary).toEqual(browserSummary);

    // Verify exact figures against seeded CRM screen records.
    expect(companySummary.weekStart).toBe(WEEK_START);
    expect(companySummary.weekEnd).toBe(WEEK_END);
    expect(companySummary.newContacts).toEqual({
      total: 5,
      bySource: [
        { source: 'facebook_page', count: 1 },
        { source: 'zalo_oa', count: 1 },
        { source: 'booking', count: 1 },
        { source: 'import', count: 1 },
        { source: 'manual', count: 1 },
      ],
    });
    expect(companySummary.newDeals).toBe(2);
    expect(companySummary.quotes).toEqual({ sent: 3, accepted: 1, declined: 1, expired: 1 });
    expect(companySummary.orders).toEqual({ count: 1, valueByCurrency: { VND: '15000000.5' } });
    expect(typeof companySummary.orders.valueByCurrency.VND).toBe('string');
    expect(companySummary.deliveries).toEqual({ delivered: 1, failed: 1 });
    expect(companySummary.openDealsByStage.find((s) => s.stageId === openStage1.id)).toMatchObject({ count: 1, valueByCurrency: { VND: '10000000' } });
    expect(companySummary.openDealsByStage.find((s) => s.stageId === openStage2.id)).toMatchObject({ count: 6, valueByCurrency: { VND: '205000000' } });
    expect(companySummary.staleDeals).toHaveLength(5);
    expect(companySummary.staleDeals.map((d) => [d.dealId, d.amount, d.currency, d.reason])).toEqual([
      [staleIds[0], '60000000', 'VND', 'past_close'],
      [staleIds[1], '50000000', 'VND', 'past_close'],
      [staleIds[2], '40000000', 'VND', 'past_close'],
      [staleIds[3], '30000000', 'VND', 'past_close'],
      [staleIds[4], '20000000', 'VND', 'past_close'],
    ]);
    // Zero customer PII, emails, phones, deal titles, or Org B data in the summary.
    const serialized = JSON.stringify(companySummary);
    for (const secret of [CANARY_CUSTOMER, CANARY_EMAIL, CANARY_PHONE, CANARY_ADDRESS, CANARY_DEAL_TITLE, 'Foreign Org B', '99999999', partyB]) {
      expect(serialized).not.toContain(secret);
    }

    // B. Member-bound grant isolation: reads ONLY what memberA may read (sees FB channel, NOT hidden Zalo channel or owner-only booking; cross-org refused).
    const memberSummary = await rt.query<SalesWeekSummary>(
      'crm.mcp.sales_week_summary',
      { weekStart: WEEK_START },
      { actor: mcpActor(memberA, memberGrant, ['ludy.read'], 'member'), orgId: orgA },
    );
    expect(memberSummary.newContacts.total).toBe(5);
    expect(memberSummary.newContacts.bySource).toEqual([
      { source: 'facebook_page', count: 1 },
      { source: 'import', count: 1 },
      { source: 'manual', count: 3 },
    ]);
    expect(memberSummary.orders).toEqual(companySummary.orders);
    // Cross-org refused; browser rejected on crm.mcp.*; MCP grant rejected on browser crm.sales_week.summary.
    await expect(
      rt.query('crm.mcp.sales_week_summary', { weekStart: WEEK_START }, { actor: mcpActor(memberA, memberGrant, ['ludy.read'], 'member'), orgId: orgB }),
    ).rejects.toMatchObject({ status: 401 });
    await expect(rt.query('crm.mcp.sales_week_summary', { weekStart: WEEK_START }, { actor: asUser(ownerA), orgId: orgA })).rejects.toMatchObject({ status: 403 });
    await expect(
      rt.query('crm.sales_week.summary', { weekStart: WEEK_START }, { actor: mcpActor(ownerA, companyGrant, ['ludy.read']), orgId: orgA }),
    ).rejects.toMatchObject({ status: 403 });

    // C. Weekly wake `engage.sales_week_ready`: Monday 06:59 VN -> none; Monday 07:00 VN -> once with `{ week_start }` only; repeat sweep -> deduped.
    const due = () => rows("UPDATE ludy_kernel.agent_grant_wake SET signals_checked_at = now() - interval '10 minutes' WHERE grant_id = $1", [companyGrant]);
    const salesWakes = () =>
      rows<{ type: string; body: { data: Record<string, string> } }>(
        `SELECT type, body FROM ludy_kernel.agent_wake_delivery WHERE org_id = $1 AND grant_id = $2 AND type = 'engage.sales_week_ready'`,
        [orgA, companyGrant],
      );
    await due();
    await runWakeSweep({
      runtime: worker,
      workerDb: createDb(workerPool),
      send: async () => undefined,
      evaluate: async () => ({ items: [], complete: [] }),
      feeds: [engageWakeFeed(worker, () => new Date('2026-12-06T23:59:00.000Z'))], // Mon 2026-12-07 06:59 VN
    });
    expect(await salesWakes()).toHaveLength(0);

    await due();
    await runWakeSweep({
      runtime: worker,
      workerDb: createDb(workerPool),
      send: async () => undefined,
      evaluate: async () => ({ items: [], complete: [] }),
      feeds: [engageWakeFeed(worker, () => new Date('2026-12-07T00:00:00.000Z'))], // Mon 2026-12-07 07:00 VN
    });
    const wakesAfterFirst = await salesWakes();
    expect(wakesAfterFirst).toHaveLength(1);
    expect(wakesAfterFirst[0]!.body.data).toEqual({ week_start: WEEK_START });
    expect(() => wakeBody(wakesAfterFirst[0]!.body)).not.toThrow();

    await due();
    await runWakeSweep({
      runtime: worker,
      workerDb: createDb(workerPool),
      send: async () => undefined,
      evaluate: async () => ({ items: [], complete: [] }),
      feeds: [engageWakeFeed(worker, () => new Date('2026-12-07T02:00:00.000Z'))], // Mon 2026-12-07 09:00 VN
    });
    expect(await salesWakes()).toHaveLength(1);

    // D. Figures-checked Notes draft (`ludy_notes_draft_create`, `kind: 'sales_week'`):
    const companyActor = mcpActor(ownerA, companyGrant, ['ludy.read', 'ludy.engage.write', 'ludy.notes.draft_write']);
    const draftTool = marketingReportTools(rt, companyActor, orgA, new McpWriteBudget(), async () => 0).find((t) => t.name === 'ludy_notes_draft_create')!;

    // Mismatched number is refused naming the field and saves NO note.
    let mismatchErr: unknown = null;
    try {
      await draftTool.read({
        kind: 'sales_week',
        weekStart: WEEK_START,
        title: 'Báo cáo bán hàng tuần 30/11/2026 - 06/12/2026',
        body: 'Tuần rồi chốt 99 đơn hàng với tổng giá trị 15.000.000,5 VND.',
      });
    } catch (error) {
      mismatchErr = error;
    }
    expect(mismatchErr).toBeInstanceOf(DomainError);
    expect(mismatchErr).toMatchObject({
      code: 'SALES_WEEK_FIGURE_MISMATCH',
      status: 422,
      details: expect.objectContaining({ field: 'orders.count', weekStart: WEEK_START }),
    });
    // B1 & B2 smuggling attempts (bare year / date-shaped money / space-separated multiplier / percentage) also refuse with 422.
    for (const smuggledBody of [
      'Doanh thu 2026.000.000 VND.',
      'Doanh thu 5 tỷ VND.',
      'Tỷ lệ chốt tăng 5%.',
    ]) {
      await expect(
        draftTool.read({
          kind: 'sales_week',
          weekStart: WEEK_START,
          title: 'Báo cáo bán hàng tuần 30/11/2026 - 06/12/2026',
          body: smuggledBody,
        }),
      ).rejects.toMatchObject({ code: 'SALES_WEEK_FIGURE_MISMATCH', status: 422 });
    }
    const notesAfterRefusal = await rows<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_notes.note WHERE org_id = $1 AND mcp_dedupe_key = $2`, [orgA, `dy:sales_week:${WEEK_START}`]);
    expect(notesAfterRefusal[0]?.n).toBe(0);

    // Matching draft saves as an unpublished AI-marked draft attributed to `dy`, idempotent on retry.
    const saved = (await draftTool.read({
      kind: 'sales_week',
      weekStart: WEEK_START,
      title: 'Báo cáo bán hàng tuần 30/11/2026 - 06/12/2026',
      body: 'Tuần rồi (2026-11-30 đến 2026-12-06): 5 liên hệ mới, 2 cơ hội mới, 3 báo giá gửi (1 chấp nhận, 1 từ chối, 1 hết hạn), 1 đơn hàng trị giá 15.000.000,5 VND, 1 lượt giao thành công và 1 giao thất bại. Hiện còn 5 cơ hội chậm lớn nhất.',
    })) as { noteId: string; created: boolean; dedupeKey: string; flagged: boolean; tainted: boolean };
    expect(saved).toMatchObject({
      created: true,
      dedupeKey: `dy:sales_week:${WEEK_START}`,
      flagged: false,
      tainted: true,
    });
    expect(saved.noteId).toBeTruthy();

    const storedNote = (
      await rows<{ visibility: string; tainted: boolean; actor_origin: string; ai_coworker: string; ai_grant_id: string }>(
        `SELECT visibility, tainted, actor_origin, ai_coworker, ai_grant_id FROM ludy_notes.note WHERE org_id = $1 AND id = $2`,
        [orgA, saved.noteId],
      )
    )[0];
    expect(storedNote).toEqual({
      visibility: 'private',
      tainted: true,
      actor_origin: 'mcp',
      ai_coworker: 'dy',
      ai_grant_id: companyGrant,
    });

    // NB3: Idempotent retry for the same (org, weekStart) returns created: false with identical noteId and 1 DB row.
    const retried = (await draftTool.read({
      kind: 'sales_week',
      weekStart: WEEK_START,
      title: 'Báo cáo bán hàng tuần 30/11/2026 - 06/12/2026',
      body: 'Tuần rồi (2026-11-30 đến 2026-12-06): 5 liên hệ mới, 2 cơ hội mới, 1 đơn hàng trị giá 15.000.000,5 VND.',
    })) as { noteId: string; created: boolean; dedupeKey: string };
    expect(retried).toMatchObject({ created: false, noteId: saved.noteId, dedupeKey: `dy:sales_week:${WEEK_START}` });
    const countNotes = await rows<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_notes.note WHERE org_id = $1 AND mcp_dedupe_key = $2`, [orgA, `dy:sales_week:${WEEK_START}`]);
    expect(countNotes[0]?.n).toBe(1);

    // NB1: Direct SQL check on `ludy_kernel.mcp_write_row_ok` allows `uy`/`dy` and rejects `vy`/`other`.
    const rowOkCheck = async (coworker: string) =>
      (
        await rows<{ ok: boolean }>(
          `SELECT ludy_kernel.mcp_write_row_ok(
             'mcp_notes_draft_write',
             'ludy_notes.note',
             'INSERT',
             NULL,
             jsonb_build_object(
               'author_user_id', $1::text,
               'visibility', 'private',
               'tainted', true,
               'actor_origin', 'mcp',
               'ai_coworker', $2::text,
               'mcp_dedupe_key', $2::text || ':sales_week:2026-11-30',
               'notebook_id', NULL,
               'source_meeting_id', NULL,
               'pinned', false,
               'archived_at', NULL,
               'deleted_at', NULL,
               'revision', 1
             ),
             $1::uuid
           ) AS ok`,
          [ownerA, coworker],
        )
      )[0]?.ok;
    expect(await rowOkCheck('uy')).toBe(true);
    expect(await rowOkCheck('dy')).toBe(true);
    expect(await rowOkCheck('vy')).toBe(false);
    expect(await rowOkCheck('other')).toBe(false);

    // `note_mcp_origin_ck` allows strictly `('uy', 'dy')` (never `'vy'`), and a sealed `mcp_notes_draft_write`
    // transaction rejects `ai_coworker = 'vy'` at the database layer.
    const ckDef = (
      await rows<{ def: string }>(
        `SELECT pg_catalog.pg_get_constraintdef(c.oid) AS def
         FROM pg_catalog.pg_constraint c
         JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
         JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
         WHERE n.nspname = 'ludy_notes' AND t.relname = 'note' AND c.conname = 'note_mcp_origin_ck'`,
      )
    )[0]?.def;
    expect(ckDef).toContain("'uy'");
    expect(ckDef).toContain("'dy'");
    expect(ckDef).not.toContain("'vy'");

    const appClient = await appPool.connect();
    try {
      await appClient.query('BEGIN');
      await appClient.query(`SELECT ludy_kernel.enter_mcp_company_write_context($1::uuid, $2::uuid, 'ludy.notes.draft_write')`, [orgA, companyGrant]);
      await expect(
        appClient.query(
          `INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title, body, pinned, tainted, revision, actor_origin, ai_coworker, mcp_dedupe_key)
           VALUES ($1, $2, 'private', 'T', 'B', false, true, 1, 'mcp', 'vy', 'vy:disallowed:2026-11-30')`,
          [orgA, ownerA],
        ),
      ).rejects.toThrow(/AGENT_FORBIDDEN|row-level security|note_mcp_origin_ck|violates/i);
    } finally {
      await appClient.query('ROLLBACK').catch(() => undefined);
      appClient.release();
    }

    // Member-bound grant cannot create a draft note.
    const memberDraftTool = marketingReportTools(rt, mcpActor(memberA, memberGrant, ['ludy.read'], 'member'), orgA, new McpWriteBudget(), async () => 0).find(
      (t) => t.name === 'ludy_notes_draft_create',
    )!;
    await expect(
      memberDraftTool.read({
        kind: 'sales_week',
        weekStart: WEEK_START,
        title: 'Báo cáo tuần',
        body: 'Tuần rồi có 5 liên hệ mới.',
      }),
    ).rejects.toMatchObject({ status: 403 });
  });
});
