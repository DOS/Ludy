// SPDX-License-Identifier: AGPL-3.0-only
// Google review ask after a delivered order or an attended booking (`engage.review_ask_due` / `ludy_review_link`, #8180):
// - delivered sales order (all goods lines) triggers 3 days later (1 day, partial delivery, or reversed delivery do not);
// - attended (confirmed, verified-party) booking triggers 1 day after ends_at (cancelled, unverified, or <24h do not);
// - anti-gating invariant: customers with angry 1-star messages, 5-star praise, neutral messages, or no messages are all selected identically;
// - Messenger >24h (within 168h HUMAN_AGENT window) is NOT selected and rejected at send time;
// - excludes opted-out (`mail_suppression` fail-closed via `kernel.mail.suppressed_parties`), erased, merged-duplicate, and unreachable customers;
// - Dy end-to-end MCP flow: `engage.review_ask_due` wake -> `kernel.mcp.review_links` -> `kernel.conversation.reply_approved` -> human approves ->
//   opt-out between proposal & approval rejects 409 `REVIEW_ASK_OPTED_OUT`; failed send writes NO `engage.review_ask_sent` activity;
//   accepted send (`reply_record`) writes `engage.review_ask_sent` on party timeline (`ludy_kernel.activity` + `kernel.mcp.party_timeline`) -> 180-day cooldown holds;
// - AI-off Home (`crm.today`) and `crm.review_asks.list` (including `source`/`sourceIds` filter and Social `apps_off` hiding);
// - reconnecting `google_business` without `placeId` clears stale `place_id`.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity, type McpPartyTimeline } from '@ludy/kernel';
import {
  REVIEW_ASK_ACTIVITY_KIND,
  type EngageWakeCrmReviewAsks,
  type McpReviewLinks,
  type ReviewAsksList,
  type TodayItem,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type SystemActor, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { socialQueries } from '@ludy/mod-social';
import { makeWakeSecret } from '../src/mcp-wake-setup.ts';
import { engageWakeFeed } from '../src/mcp-wake-engage.ts';
import { runWakeSweep } from '../src/mcp-wake-sweep.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SCOPES = ['ludy.read', 'ludy.engage.write'];
const PLACE_ID = 'ChIJN1t_tDeuEmsRUsoyG83fr8180';
const REVIEW_URL = `https://search.google.com/local/writereview?placeid=${PLACE_ID}`;
const DAY_MS = 86_400_000;
const SYSTEM: SystemActor = { type: 'system', component: 'review-ask-test' };

function vnDayOffset(daysAgo: number): string {
  return new Date(Date.now() - daysAgo * DAY_MS + 7 * 3_600_000).toISOString().slice(0, 10);
}

suite('Google review ask after delivery or booking (#8180)', () => {
  const dbName = `ludy_test_review_ask_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let rt: Runtime;
  let worker: Runtime;
  let workerDb: Db;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const rows = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return (await c.query<T>(text, params)).rows;
    } finally {
      await c.end();
    }
  };

  async function makeOrg(label: string, withGbp = true) {
    const owner = (await upsertIdentity(createDb(pools[0] as pg.Pool), { issuer: 'test', subject: randomUUID(), email: `${label}-${randomUUID().slice(0, 8)}@revask.test`, name: null })) as string;
    const member = (await upsertIdentity(createDb(pools[0] as pg.Pool), { issuer: 'test', subject: randomUUID(), email: `m-${label}-${randomUUID().slice(0, 8)}@revask.test`, name: null })) as string;
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${label}`);
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]);
    await rt.execute('crm.pipeline.setup', {}, { actor: asUser(owner), orgId });
    const openStage = (await rows<{ id: string }>("SELECT id FROM ludy_crm.pipeline_stage WHERE org_id = $1 AND kind = 'open' LIMIT 1", [orgId]))[0]!.id;
    const entityId = (await rows<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1', [orgId]))[0]!.id;

    let gbpId: string | null = null;
    if (withGbp) {
      gbpId = randomUUID();
      await rows(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by, place_id)
         VALUES ($1, $2, 'google_business', 'accounts/100/locations/8180', 'Tiệm Cà Phê Ludy', 'active', $3, $4)`,
        [orgId, gbpId, owner, PLACE_ID],
      );
    }

    const emailConn = randomUUID();
    const fbConn = randomUUID();
    const zaloConn = randomUUID();
    const tgOnConn = randomUUID();
    const tgOffConn = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, chat_state, chat_hook, connected_by) VALUES
        ($1, $2, 'email', 'inbox', 'Email', 'active', 'off', NULL, $7),
        ($1, $3, 'facebook_page', 'fb-8180', 'Messenger', 'active', 'off', NULL, $7),
        ($1, $4, 'zalo_oa', 'zalo-8180', 'Zalo OA', 'active', 'off', NULL, $7),
        ($1, $5, 'telegram', 'tg-on-8180', 'Telegram On', 'active', 'on', $8, $7),
        ($1, $6, 'telegram', 'tg-off-8180', 'Telegram Off', 'active', 'off', NULL, $7)`,
      [orgId, emailConn, fbConn, zaloConn, tgOnConn, tgOffConn, owner, randomBytes(32).toString('base64url')],
    );

    const eventTypeId = randomUUID();
    await rows(
      `INSERT INTO ludy_crm.event_type (org_id, id, slug, title, duration_min, host_user_id, created_by)
       VALUES ($1, $2, $3, 'Tư vấn 30 phút', 30, $4, $4)`,
      [orgId, eventTypeId, `consult-${label.toLowerCase()}`, owner],
    );

    let seq = 0;
    const createParty = async (name: string, email: string | null, opts: { duplicateOf?: string | null; erased?: boolean } = {}) => {
      const id = (
        await rows<{ id: string }>(
          `INSERT INTO ludy_kernel.party (org_id, name, kind, email, duplicate_of, erased_at)
           VALUES ($1, $2, 'person', $3, $4, $5) RETURNING id`,
          [orgId, name, email, opts.duplicateOf ?? null, opts.erased ? new Date() : null],
        )
      )[0]!.id;
      return id;
    };

    const addThread = async (
      partyId: string,
      opts: {
        provider: 'email' | 'facebook_page' | 'zalo_oa' | 'telegram' | 'telegram_off';
        windowHoursFromNow?: number | null;
        lastInboundHoursAgo?: number;
        messageBody?: string | null;
        erasedIdentity?: boolean;
      },
    ) => {
      seq += 1;
      const connId =
        opts.provider === 'email'
          ? emailConn
          : opts.provider === 'facebook_page'
            ? fbConn
            : opts.provider === 'zalo_oa'
              ? zaloConn
              : opts.provider === 'telegram'
                ? tgOnConn
                : tgOffConn;
      const identProvider =
        opts.provider === 'facebook_page' ? 'facebook' : opts.provider === 'telegram_off' ? 'telegram' : opts.provider;
      const kind = opts.provider === 'email' ? 'email' : 'direct';
      const identId = randomUUID();
      const convId = randomUUID();
      await rows(
        `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, party_id, erased_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [orgId, identId, identProvider, opts.provider === 'email' ? `cust-${seq}@revask.test` : `ext-u-${seq}`, `Khách ${seq}`, partyId, opts.erasedIdentity ? new Date() : null],
      );
      const replyWindowUntil =
        opts.windowHoursFromNow === undefined || opts.windowHoursFromNow === null
          ? null
          : new Date(Date.now() + opts.windowHoursFromNow * 3_600_000);
      const lastInboundAt = new Date(Date.now() - (opts.lastInboundHoursAgo ?? 2) * 3_600_000);
      await rows(
        `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, status, last_seq, last_inbound_at, last_message_at, opened_at, reply_window_until)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', 1, $8, $8, now() - interval '5 days', $9)`,
        [orgId, convId, connId, kind, `thr-${convId}`, identId, partyId, lastInboundAt, replyWindowUntil],
      );
      if (opts.messageBody) {
        await rows(
          `INSERT INTO ludy_kernel.conversation_message (org_id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, body, tainted)
           VALUES ($1, $2, $3, $4, 1, 'in', $5, $5, 'contact', $6, true)`,
          [orgId, convId, connId, kind, lastInboundAt, opts.messageBody],
        );
      }
      return convId;
    };

    const addDeliveredOrder = async (
      partyId: string,
      opts: {
        goodsLines: number;
        deliveredDaysAgo: Array<number | null>;
        reverseLineNo?: number;
        status?: 'confirmed' | 'cancelled';
        ownerUserId?: string;
      },
    ) => {
      seq += 1;
      const dealId = randomUUID();
      const quoteId = randomUUID();
      const orderId = randomUUID();
      const orderDay = vnDayOffset(Math.max(10, ...opts.deliveredDaysAgo.filter((d): d is number => d !== null)));
      await rows(
        `INSERT INTO ludy_crm.deal (org_id, id, party_id, title, stage_id, sort_key, owner_user_id, created_by)
         VALUES ($1, $2, $3, $4, $5, 'A', $6, $7)`,
        [orgId, dealId, partyId, `Deal ${seq}`, openStage, opts.ownerUserId ?? owner, owner],
      );
      await rows(
        `INSERT INTO ludy_crm.quote (org_id, id, deal_id, party_id, valid_until, created_by, status, number, sent_at, sent_via, issuer_entity_id, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, $4, '2031-01-31', $5, 'accepted', $6, now() - interval '12 days', 'link', $7, 400000, 0, 400000)`,
        [orgId, quoteId, dealId, partyId, owner, `BG-8180-${String(seq).padStart(4, '0')}`, entityId],
      );
      await rows(
        `INSERT INTO ludy_crm.sales_order (org_id, id, quote_id, deal_id, party_id, issuer_entity_id, number, order_date, status, buyer_name, subtotal, vat_amount, total, created_by, confirmed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, $9, 'Khách hàng', 400000, 0, 400000, $10, now() - interval '10 days')`,
        [orgId, orderId, quoteId, dealId, partyId, entityId, `DH-8180-${String(seq).padStart(4, '0')}`, orderDay, opts.status ?? 'confirmed', owner],
      );
      for (let lineNo = 1; lineNo <= opts.goodsLines; lineNo += 1) {
        await rows(
          `INSERT INTO ludy_crm.sales_order_line (org_id, id, order_id, line_no, kind, description, quantity, unit_price, vat_rate, amount, vat_amount)
           VALUES ($1, $2, $3, $4, 'item', $5, 1, 200000, '0%', 200000, 0)`,
          [orgId, randomUUID(), orderId, lineNo, `Hàng ${lineNo}`],
        );
        const daysAgo = opts.deliveredDaysAgo[lineNo - 1];
        if (daysAgo !== null && daysAgo !== undefined) {
          const deliveryId = randomUUID();
          await rows(
            `INSERT INTO ludy_crm.sales_order_delivery (org_id, id, order_id, line_no, kind, delivered_on, created_by)
             VALUES ($1, $2, $3, $4, 'delivery', $5::date, $6)`,
            [orgId, deliveryId, orderId, lineNo, vnDayOffset(daysAgo), owner],
          );
          if (opts.reverseLineNo === lineNo) {
            await rows(
              `INSERT INTO ludy_crm.sales_order_delivery (org_id, id, order_id, line_no, kind, delivered_on, reverses_id, created_by)
               VALUES ($1, $2, $3, $4, 'reversal', NULL, $5, $6)`,
              [orgId, randomUUID(), orderId, lineNo, deliveryId, owner],
            );
          }
        }
      }
      return orderId;
    };

    const addBooking = async (
      partyId: string,
      opts: { endedHoursAgo: number; status?: 'confirmed' | 'cancelled' | 'no_show'; partyUnverified?: boolean },
    ) => {
      const bookingId = randomUUID();
      const calEventId = randomUUID();
      const status = opts.status ?? 'confirmed';
      const isCancelled = status === 'cancelled';
      const isNoShow = status === 'no_show';
      const endsAt = new Date(Date.now() - opts.endedHoursAgo * 3_600_000);
      const startsAt = new Date(endsAt.getTime() - 30 * 60_000);
      const cancelledAt = isCancelled ? new Date(endsAt.getTime() - 3_600_000) : null;
      await rows(
        `INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, title, starts_at, ends_at, time_zone, kind, status, cancelled_at, created_by)
         VALUES ($1, $2, $3, 'Tư vấn 30 phút', $4, $5, 'Asia/Ho_Chi_Minh', 'booking', $6, $7, $3)`,
        [orgId, calEventId, owner, startsAt, endsAt, isCancelled ? 'cancelled' : 'active', cancelledAt],
      );
      await rows(
        `INSERT INTO ludy_crm.booking (org_id, id, event_type_id, calendar_event_id, starts_at, ends_at, status, cancelled_at, time_zone, party_id, party_unverified)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'Asia/Ho_Chi_Minh', $9, $10)`,
        [orgId, bookingId, eventTypeId, calEventId, startsAt, endsAt, isNoShow ? 'confirmed' : status, cancelledAt, partyId, opts.partyUnverified ?? false],
      );
      if (isNoShow) {
        await rows(
          `UPDATE ludy_crm.booking SET status = 'no_show', no_show_at = $3, no_show_by = $4 WHERE org_id = $1 AND id = $2`,
          [orgId, bookingId, new Date(endsAt.getTime() + 60_000), owner],
        );
      }
      return bookingId;
    };

    const makeGrant = async () => {
      const grantId = randomUUID();
      await rows(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
         VALUES ($1, $2, $3, $4, 'Dy', 'client.example.com', $5::text[], $6, now(), now() + interval '30 days', $3, 'company')`,
        [orgId, grantId, owner, `client-${grantId}`, SCOPES, `oauth-${grantId}`],
      );
      const made = makeWakeSecret(vault, orgId, grantId);
      await rt.execute('kernel.mcp.wake.set', { grantId, url: 'https://hooks.example.com/ludy', credential: made.credential, schedule: 'off', enabled: true }, { actor: asUser(owner), orgId });
      const actor: UserActor = { type: 'user', userId: owner, aal: 'aal1', mcp: { grantId, clientId: 'dy', clientName: 'Dy', scopes: SCOPES } };
      return { grantId, actor };
    };

    return { orgId, owner, member, gbpId, createParty, addThread, addDeliveredOrder, addBooking, makeGrant };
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
    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    const appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    const workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);
    workerDb = createDb(workerPool);
    const registered = {
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...socialQueries],
    };
    rt = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register(registered);
  }, 120_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('enforces order 3-day full delivery, booking 1-day end, anti-gating, Messenger 24h, opt-out/cooldown guards, post-delivery activity, and AI-off Home', async () => {
    const o = await makeOrg('Main', true);
    const noGbp = await makeOrg('NoGbp', false);

    // Org without a connected GBP place_id never emits anything.
    const noGbpParty = await noGbp.createParty('Khách không GBP', 'nogbp@revask.test');
    await noGbp.addThread(noGbpParty, { provider: 'email' });
    await noGbp.addDeliveredOrder(noGbpParty, { goodsLines: 1, deliveredDaysAgo: [4] });
    const noGbpGrant = await noGbp.makeGrant();
    expect((await worker.query<EngageWakeCrmReviewAsks>('crm.wake.review_asks', {}, { actor: noGbpGrant.actor, orgId: noGbp.orgId })).items).toEqual([]);

    // --- Anti-gating cohort: 4 eligible customers across wildly different sentiments/ratings ---
    // 1. Angry 1-star complaint (2 goods lines, fully delivered 3 days ago, Messenger within 24h window)
    const pAngry = await o.createParty('Khách 1 sao', 'angry@revask.test');
    const cAngry = await o.addThread(pAngry, { provider: 'facebook_page', windowHoursFromNow: 12, lastInboundHoursAgo: 4, messageBody: '1 sao rất tệ, giao hàng chậm quá!' });
    const orderAngry = await o.addDeliveredOrder(pAngry, { goodsLines: 2, deliveredDaysAgo: [5, 3] });

    // 2. Happy 5-star praise (attended booking ended 30 hours ago, Zalo OA within 48h window)
    const pHappy = await o.createParty('Khách 5 sao', 'happy@revask.test');
    const cHappy = await o.addThread(pHappy, { provider: 'zalo_oa', windowHoursFromNow: 24, messageBody: '5 sao rất hài lòng, tuyệt vời!' });
    const bookingHappy = await o.addBooking(pHappy, { endedHoursAgo: 30 });

    // 3. Neutral message (delivered order 4 days ago, Telegram chat on)
    const pNeutral = await o.createParty('Khách trung lập', 'neutral@revask.test');
    const cNeutral = await o.addThread(pNeutral, { provider: 'telegram', messageBody: 'Đã nhận hàng' });
    const orderNeutral = await o.addDeliveredOrder(pNeutral, { goodsLines: 1, deliveredDaysAgo: [4] });

    // 4. No messages at all (delivered order 4 days ago, Email thread)
    const pSilent = await o.createParty('Khách im lặng', 'silent@revask.test');
    const cSilent = await o.addThread(pSilent, { provider: 'email', messageBody: null });
    const orderSilent = await o.addDeliveredOrder(pSilent, { goodsLines: 1, deliveredDaysAgo: [4] });

    // --- Exclusions that MUST NOT appear ---
    // Delivered only 1 day ago (< 3 days, avoiding Vietnam midnight boundary flakes)
    const pTooSoonOrder = await o.createParty('Đơn mới giao 1 ngày', 'soon-ord@revask.test');
    await o.addThread(pTooSoonOrder, { provider: 'email' });
    await o.addDeliveredOrder(pTooSoonOrder, { goodsLines: 1, deliveredDaysAgo: [1] });

    // Partially delivered (1 of 2 goods lines delivered)
    const pPartialOrder = await o.createParty('Đơn giao thiếu dòng', 'partial@revask.test');
    await o.addThread(pPartialOrder, { provider: 'email' });
    await o.addDeliveredOrder(pPartialOrder, { goodsLines: 2, deliveredDaysAgo: [4, null] });

    // Reversed delivery
    const pReversedOrder = await o.createParty('Đơn hoàn giao', 'rev@revask.test');
    await o.addThread(pReversedOrder, { provider: 'email' });
    await o.addDeliveredOrder(pReversedOrder, { goodsLines: 1, deliveredDaysAgo: [4], reverseLineNo: 1 });

    // Booking ended 12h ago (< 24h), cancelled booking, unverified public booking (staggered slots for calendar GiST constraint)
    const pTooSoonBook = await o.createParty('Lịch mới xong 12h', 'soon-b@revask.test');
    await o.addThread(pTooSoonBook, { provider: 'email' });
    await o.addBooking(pTooSoonBook, { endedHoursAgo: 12 });

    const pCancelledBook = await o.createParty('Lịch đã hủy', 'cancel-b@revask.test');
    await o.addThread(pCancelledBook, { provider: 'email' });
    await o.addBooking(pCancelledBook, { endedHoursAgo: 32, status: 'cancelled' });

    const pUnverifiedBook = await o.createParty('Lịch chưa xác minh', 'unver-b@revask.test');
    await o.addThread(pUnverifiedBook, { provider: 'email' });
    await o.addBooking(pUnverifiedBook, { endedHoursAgo: 34, partyUnverified: true });

    // Messenger past 24h (even with 7-day HUMAN_AGENT reply_window_until still open!), closed Zalo window, Telegram chat off, erased identity
    const pFbHumanAgent = await o.createParty('FB quá 24h HUMAN_AGENT', 'fb-ha@revask.test');
    const cFbHumanAgent = await o.addThread(pFbHumanAgent, { provider: 'facebook_page', lastInboundHoursAgo: 36, windowHoursFromNow: 120 });
    await o.addDeliveredOrder(pFbHumanAgent, { goodsLines: 1, deliveredDaysAgo: [4] });

    const pClosedZalo = await o.createParty('Zalo hết hạn 48h', 'closed-zalo@revask.test');
    await o.addThread(pClosedZalo, { provider: 'zalo_oa', windowHoursFromNow: -2 });
    await o.addDeliveredOrder(pClosedZalo, { goodsLines: 1, deliveredDaysAgo: [4] });

    const pTgOff = await o.createParty('Telegram tắt chat', 'tg-off@revask.test');
    await o.addThread(pTgOff, { provider: 'telegram_off' });
    await o.addDeliveredOrder(pTgOff, { goodsLines: 1, deliveredDaysAgo: [4] });

    const pErasedIdent = await o.createParty('Danh tính đã xóa', 'erased-id@revask.test');
    await o.addThread(pErasedIdent, { provider: 'email', erasedIdentity: true });
    await o.addDeliveredOrder(pErasedIdent, { goodsLines: 1, deliveredDaysAgo: [4] });

    // Erased party
    const pErased = await o.createParty('Khách đã xóa', 'erased@revask.test', { erased: true });
    await o.addThread(pErased, { provider: 'email' });
    await o.addDeliveredOrder(pErased, { goodsLines: 1, deliveredDaysAgo: [4] });

    // Merged duplicate party whose canonical was already asked 30 days ago (still inside 180-day cooldown)
    const pCanonicalAsked = await o.createParty('Khách đã hỏi 30 ngày trước', 'asked@revask.test');
    const pDuplicate = await o.createParty('Khách trùng', 'dup@revask.test', { duplicateOf: pCanonicalAsked });
    await o.addThread(pDuplicate, { provider: 'email' });
    await o.addDeliveredOrder(pDuplicate, { goodsLines: 1, deliveredDaysAgo: [4] });
    await rows(
      `INSERT INTO ludy_kernel.activity (org_id, record_type, record_id, kind, summary, actor_id, occurred_at)
       VALUES ($1, 'kernel.party', $2, $3, 'Gửi lời mời đánh giá Google', $4, now() - interval '30 days')`,
      [o.orgId, pCanonicalAsked, REVIEW_ASK_ACTIVITY_KIND, o.owner],
    );

    // Customer whose previous review ask was 181 days ago (> 180-day cooldown) MUST be eligible again!
    const pExpiredAsk = await o.createParty('Khách hỏi 181 ngày trước', 'expired-ask@revask.test');
    await o.addThread(pExpiredAsk, { provider: 'email' });
    await o.addDeliveredOrder(pExpiredAsk, { goodsLines: 1, deliveredDaysAgo: [4] });
    await rows(
      `INSERT INTO ludy_kernel.activity (org_id, record_type, record_id, kind, summary, actor_id, occurred_at)
       VALUES ($1, 'kernel.party', $2, $3, 'Gửi lời mời đánh giá Google', $4, now() - interval '181 days')`,
      [o.orgId, pExpiredAsk, REVIEW_ASK_ACTIVITY_KIND, o.owner],
    );

    // Opted-out customer via mail_suppression (must be excluded in browser UI AND in wake sweep via fail-closed post-filter)
    const pOptOut = await o.createParty('Khách từ chối nhận tin', 'optout@revask.test');
    await o.addThread(pOptOut, { provider: 'email' });
    await o.addDeliveredOrder(pOptOut, { goodsLines: 1, deliveredDaysAgo: [4] });
    await rows(
      `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
       VALUES ($1, ludy_kernel.mail_address_hash('optout@revask.test'), 'all', 'unsubscribe_all')`,
      [o.orgId],
    );

    // No-show booking ended 36 hours ago (#8185 regression, non-overlapping slot): MUST be excluded from attended-visit review asks!
    const pNoShow = await o.createParty('Khách không đến', 'noshow@revask.test');
    await o.addThread(pNoShow, { provider: 'email' });
    await o.addBooking(pNoShow, { endedHoursAgo: 36, status: 'no_show' });

    // 1. Browser UI list + Home line (AI off) select ALL 4 non-gated customers + pExpiredAsk and NONE of the excluded ones!
    const uiList = await rt.query<ReviewAsksList>('crm.review_asks.list', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(uiList.reviewLinks).toHaveLength(1);
    expect(uiList.reviewLinks[0]?.reviewUrl).toBe(REVIEW_URL);
    expect(uiList.items.map((i) => i.partyId).sort()).toEqual([pAngry, pHappy, pNeutral, pSilent, pExpiredAsk].sort());
    expect(uiList.items.find((i) => i.partyId === pAngry)).toMatchObject({ conversationId: cAngry, source: 'order', sourceId: orderAngry, channel: 'facebook_page' });
    expect(uiList.items.find((i) => i.partyId === pHappy)).toMatchObject({ conversationId: cHappy, source: 'booking', sourceId: bookingHappy, channel: 'zalo_oa' });
    expect(uiList.items.find((i) => i.partyId === pNeutral)).toMatchObject({ conversationId: cNeutral, source: 'order', sourceId: orderNeutral, channel: 'telegram' });
    expect(uiList.items.find((i) => i.partyId === pSilent)).toMatchObject({ conversationId: cSilent, source: 'order', sourceId: orderSilent, channel: 'email' });

    // Source + sourceIds scoping returns only requested orders/bookings (never truncated by 100-row global page limit).
    const orderScoped = await rt.query<ReviewAsksList>('crm.review_asks.list', { source: 'order', sourceIds: [orderAngry] }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(orderScoped.items.map((i) => i.sourceId)).toEqual([orderAngry]);
    const bookingScoped = await rt.query<ReviewAsksList>('crm.review_asks.list', { source: 'booking', sourceIds: [bookingHappy] }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(bookingScoped.items.map((i) => i.sourceId)).toEqual([bookingHappy]);

    const todayItems = await rt.query<TodayItem[]>('crm.today', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(todayItems.find((t) => t.id === 'review-asks-due')).toMatchObject({
      kind: 'flag',
      app: 'crm',
      count: 5,
      title: { key: 'crm.reviewAsksDue', params: { count: 5 } },
    });

    // Sending a review ask over Messenger >24h (HUMAN_AGENT window) is refused at send time, including query-suffix/reordered variants,
    // while a non-matching prefix (`?placeid=<id>EXTRA`) is treated as a normal message and does NOT trigger review-ask guards.
    for (const variantUrl of [
      REVIEW_URL,
      `${REVIEW_URL}&hl=vi`,
      `${REVIEW_URL}#review`,
      `https://search.google.com/local/writereview?hl=vi&placeid=${PLACE_ID}`,
      `http://Search.Google.Com/Local/WriteReview?hl=vi&PLACEID=${PLACE_ID}`,
    ]) {
      await expect(
        rt.execute(
          'kernel.conversation.reply',
          { conversationId: cFbHumanAgent, body: `Mời bạn đánh giá trên Google tại đây: ${variantUrl}`, lastSeenSeq: 1 },
          { actor: asUser(o.owner), orgId: o.orgId },
        ),
      ).rejects.toMatchObject({ status: 409, code: 'REPLY_WINDOW_CLOSED' });
    }
    const nonMatchSent = await rt.execute<{ messageId: string }>(
      'kernel.conversation.reply',
      { conversationId: cFbHumanAgent, body: `Không khớp mã: ${REVIEW_URL}EXTRA`, lastSeenSeq: 1 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const nonMatchBegin = await worker.execute<{ action: string; callKey?: string }>('kernel.conversation.reply_begin', { messageId: nonMatchSent.messageId }, { actor: SYSTEM, orgId: o.orgId });
    expect(nonMatchBegin.action).toBe('call');
    await worker.execute(
      'kernel.conversation.reply_record',
      { messageId: nonMatchSent.messageId, callKey: nonMatchBegin.callKey!, result: { kind: 'accepted', externalId: 'fb-mid-8180-nonmatch' } },
      { actor: SYSTEM, orgId: o.orgId },
    );
    const nonMatchActs = await rows<{ id: string }>(
      `SELECT id FROM ludy_kernel.activity WHERE org_id = $1 AND record_type = 'kernel.party' AND record_id = $2 AND kind = $3`,
      [o.orgId, pFbHumanAgent, REVIEW_ASK_ACTIVITY_KIND],
    );
    expect(nonMatchActs).toEqual([]);

    // 2. Wake sweep fires `engage.review_ask_due` for ALL 5 eligible customers and filters out `pOptOut` fail-closed!
    const { grantId, actor: dy } = await o.makeGrant();
    await expect(rt.query('crm.review_asks.list', {}, { actor: dy, orgId: o.orgId })).rejects.toMatchObject({ status: 403 });

    const handedOver: string[] = [];
    await runWakeSweep({
      runtime: worker,
      workerDb,
      send: async (req) => {
        handedOver.push(req.id);
      },
      evaluate: async () => ({ items: [], complete: [] }),
      feeds: [engageWakeFeed(worker)],
    });
    expect(handedOver.length).toBeGreaterThanOrEqual(5);
    const deliveries = await rows<{ type: string; body: { data: Record<string, string> } }>(
      `SELECT type, body FROM ludy_kernel.agent_wake_delivery WHERE org_id = $1 AND grant_id = $2 AND type = 'engage.review_ask_due'`,
      [o.orgId, grantId],
    );
    expect(deliveries).toHaveLength(5);
    expect(deliveries.map((d) => d.body.data.party_id).sort()).toEqual([pAngry, pHappy, pNeutral, pSilent, pExpiredAsk].sort());
    for (const d of deliveries) {
      expect(Object.keys(d.body.data).sort()).toEqual(['conversation_id', 'on', 'party_id', 'source', 'source_id']);
      expect(JSON.stringify(d.body)).not.toContain('writereview');
      expect(JSON.stringify(d.body)).not.toContain('Khách');
      expect(JSON.stringify(d.body)).not.toContain('sao');
    }

    // 3. Dy reads `kernel.mcp.review_links` and proposes a reply via `kernel.conversation.reply_approved`.
    const links = await rt.query<McpReviewLinks>('kernel.mcp.review_links', {}, { actor: dy, orgId: o.orgId });
    expect(links.tainted).toBe(true);
    expect(links.locations).toHaveLength(1);
    expect(links.locations[0]?.reviewUrl).toBe(REVIEW_URL);

    // 3a. Opting out AFTER proposal creation but BEFORE human approval blocks the send (409 REVIEW_ASK_OPTED_OUT).
    const proposedSilent = await rt.execute<{ proposalId: string }>(
      'kernel.conversation.reply_approved',
      { payload: { conversationId: cSilent, body: `Cảm ơn bạn. Mời bạn đánh giá trên Google: ${REVIEW_URL}`, lastSeenSeq: 1 } },
      { actor: dy, orgId: o.orgId },
    );
    await rows(
      `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
       VALUES ($1, ludy_kernel.mail_address_hash('silent@revask.test'), 'marketing', 'unsubscribe_all')`,
      [o.orgId],
    );
    const silentDetail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposedSilent.proposalId }, { actor: asUser(o.owner), orgId: o.orgId });
    await expect(
      rt.execute('kernel.proposal.approve', { id: proposedSilent.proposalId, revision: silentDetail.revision }, { actor: asMfa(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ status: 409, code: 'REVIEW_ASK_OPTED_OUT' });

    // 3b. Failed delivery writes NO `engage.review_ask_sent` activity, leaving customer eligible again!
    const failedQueued = await rt.execute<{ messageId: string }>(
      'kernel.conversation.reply',
      { conversationId: cNeutral, body: `Mời bạn đánh giá trên Google tại đây: ${REVIEW_URL}`, lastSeenSeq: 1 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const failedBegin = await worker.execute<{ action: string; callKey?: string }>('kernel.conversation.reply_begin', { messageId: failedQueued.messageId }, { actor: SYSTEM, orgId: o.orgId });
    expect(failedBegin.action).toBe('call');
    await worker.execute(
      'kernel.conversation.reply_record',
      { messageId: failedQueued.messageId, callKey: failedBegin.callKey!, result: { kind: 'rejected', error: 'bad_request', code: '400' } },
      { actor: SYSTEM, orgId: o.orgId },
    );
    const timelineAfterFail = await rt.query<McpPartyTimeline>('kernel.mcp.party_timeline', { partyId: pNeutral }, { actor: dy, orgId: o.orgId });
    expect(timelineAfterFail.items.some((i) => i.kind === REVIEW_ASK_ACTIVITY_KIND)).toBe(false);
    const wakeAfterFail = await rt.query<EngageWakeCrmReviewAsks>('crm.wake.review_asks', {}, { actor: dy, orgId: o.orgId });
    expect(wakeAfterFail.items.map((i) => i.partyId)).toContain(pNeutral);

    // 4. Approved Dy proposal queues reply (no premature activity yet, but in-flight blocks duplicate send),
    //    and once delivery succeeds (`reply_record` accepted), `engage.review_ask_sent` lands on party timeline and 180d cooldown holds!
    const proposed = await rt.execute<{ proposalId: string }>(
      'kernel.conversation.reply_approved',
      { payload: { conversationId: cAngry, body: `Cảm ơn bạn đã đặt hàng. Mời bạn đánh giá trên Google tại đây: ${REVIEW_URL}&hl=vi`, lastSeenSeq: 1 } },
      { actor: dy, orgId: o.orgId },
    );
    const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposed.proposalId }, { actor: asUser(o.owner), orgId: o.orgId });
    await rt.execute('kernel.proposal.approve', { id: proposed.proposalId, revision: detail.revision }, { actor: asMfa(o.owner), orgId: o.orgId });

    // Queued (not yet sent): timeline does NOT claim sent yet, while in-flight suppresses duplicate wakes & sends.
    const beforeDelivery = await rt.query<McpPartyTimeline>('kernel.mcp.party_timeline', { partyId: pAngry }, { actor: dy, orgId: o.orgId });
    expect(beforeDelivery.items.some((i) => i.kind === REVIEW_ASK_ACTIVITY_KIND)).toBe(false);
    await expect(
      rt.execute(
        'kernel.conversation.reply',
        { conversationId: cAngry, body: `Nhắc lại đánh giá Google: ${REVIEW_URL}#review`, lastSeenSeq: 2 },
        { actor: asUser(o.owner), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'REVIEW_ASK_ALREADY_SENT' });

    const queuedMsg = (
      await rows<{ id: string }>(
        `SELECT id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2 AND direction = 'out' ORDER BY seq DESC LIMIT 1`,
        [o.orgId, cAngry],
      )
    )[0]!;
    const okBegin = await worker.execute<{ action: string; callKey?: string }>('kernel.conversation.reply_begin', { messageId: queuedMsg.id }, { actor: SYSTEM, orgId: o.orgId });
    expect(okBegin.action).toBe('call');
    await worker.execute(
      'kernel.conversation.reply_record',
      { messageId: queuedMsg.id, callKey: okBegin.callKey!, result: { kind: 'accepted', externalId: 'fb-mid-8180-1' } },
      { actor: SYSTEM, orgId: o.orgId },
    );

    const afterDelivery = await rt.query<McpPartyTimeline>('kernel.mcp.party_timeline', { partyId: pAngry }, { actor: dy, orgId: o.orgId });
    expect(afterDelivery.items.filter((i) => i.kind === REVIEW_ASK_ACTIVITY_KIND)).toHaveLength(1);

    // Customer pAngry (sent) and pSilent (opted out) are both excluded; remaining 3 (pHappy, pNeutral, pExpiredAsk) stay due.
    const afterWake = await rt.query<EngageWakeCrmReviewAsks>('crm.wake.review_asks', {}, { actor: dy, orgId: o.orgId });
    expect(afterWake.items.map((i) => i.partyId)).not.toContain(pAngry);
    const afterToday = await rt.query<TodayItem[]>('crm.today', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(afterToday.find((t) => t.id === 'review-asks-due')?.count).toBe(3);

    // 5. Turning Social app off hides review asks in both `crm.review_asks.list` and `crm.today`.
    await rows(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY['social']::text[] WHERE org_id = $1`, [o.orgId]);
    const whenSocialOff = await rt.query<ReviewAsksList>('crm.review_asks.list', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(whenSocialOff.items).toEqual([]);
    const todaySocialOff = await rt.query<TodayItem[]>('crm.today', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(todaySocialOff.find((t) => t.id === 'review-asks-due')).toBeUndefined();
    await rows(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY[]::text[] WHERE org_id = $1`, [o.orgId]);

    // 6. Reconnecting google_business without a valid placeId clears the stale place_id to NULL.
    const sealed = vault.seal('reconnected-token', { orgId: o.orgId, provider: 'google_business', externalAccountId: 'accounts/100/locations/8180' });
    await rt.execute(
      'kernel.channel.connect',
      {
        provider: 'google_business',
        externalAccountId: 'accounts/100/locations/8180',
        displayName: 'Tiệm Cà Phê Ludy',
        scopes: ['https://www.googleapis.com/auth/business.manage'],
        expiresAt: null,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const afterReconnect = await rt.query<McpReviewLinks>('kernel.mcp.review_links', {}, { actor: dy, orgId: o.orgId });
    expect(afterReconnect.locations).toEqual([]);
  });
});
