// SPDX-License-Identifier: AGPL-3.0-only
// Google review ask after a delivered order or an attended booking (`engage.review_ask_due` / `ludy_review_link`, #8180):
// - delivered sales order (all goods lines) triggers 3 days later (2 days, partial delivery, or reversed delivery do not);
// - attended (confirmed, verified-party) booking triggers 1 day after ends_at (cancelled, unverified, or <24h do not);
// - anti-gating invariant: customers with angry 1-star messages, 5-star praise, neutral messages, or no messages are all selected identically;
// - excludes opted-out (`mail_suppression` fail-closed via `kernel.mail.suppressed_parties`), erased, merged-duplicate, and unreachable customers;
// - Dy end-to-end MCP flow: `engage.review_ask_due` wake -> `kernel.mcp.review_links` -> `kernel.conversation.reply_approved` -> human approves ->
//   records `engage.review_ask_sent` on party timeline (`ludy_kernel.activity` + `kernel.mcp.party_timeline`) -> 180-day cooldown suppresses second ask;
// - AI-off Home (`crm.today`) shows `crm.reviewAsksDue` and clears once sent; `crm.review_asks.list` serves the order/booking button and refuses MCP grants.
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
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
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

    if (withGbp) {
      const gbpId = randomUUID();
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
      await rows(
        `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, status, last_seq, last_inbound_at, last_message_at, opened_at, reply_window_until)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', 1, now() - interval '2 hours', now() - interval '2 hours', now() - interval '5 days', $8)`,
        [orgId, convId, connId, kind, `thr-${convId}`, identId, partyId, replyWindowUntil],
      );
      if (opts.messageBody) {
        await rows(
          `INSERT INTO ludy_kernel.conversation_message (org_id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, body, tainted)
           VALUES ($1, $2, $3, $4, 1, 'in', now() - interval '2 hours', now() - interval '2 hours', 'contact', $5, true)`,
          [orgId, convId, connId, kind, opts.messageBody],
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
      opts: { endedHoursAgo: number; status?: 'confirmed' | 'cancelled'; partyUnverified?: boolean },
    ) => {
      const bookingId = randomUUID();
      const endsAt = new Date(Date.now() - opts.endedHoursAgo * 3_600_000);
      const startsAt = new Date(endsAt.getTime() - 30 * 60_000);
      await rows(
        `INSERT INTO ludy_crm.booking (org_id, id, event_type_id, starts_at, ends_at, status, time_zone, party_id, party_unverified)
         VALUES ($1, $2, $3, $4, $5, $6, 'Asia/Ho_Chi_Minh', $7, $8)`,
        [orgId, bookingId, eventTypeId, startsAt, endsAt, opts.status ?? 'confirmed', partyId, opts.partyUnverified ?? false],
      );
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

    return { orgId, owner, member, createParty, addThread, addDeliveredOrder, addBooking, makeGrant };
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
    const appPool = createPool(login('ludy_app', 'test-app-pw'), 4);
    const workerPool = createPool(login('ludy_worker', 'test-worker-pw'), 4);
    pools.push(appPool, workerPool);
    workerDb = createDb(workerPool);
    const registered = {
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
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

  it('enforces order 3-day full delivery, booking 1-day end, anti-gating across all sentiments, opt-out/erased/unreachable filters, Dy MCP approval, 180-day cooldown, and AI-off Home', async () => {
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
    const cAngry = await o.addThread(pAngry, { provider: 'facebook_page', windowHoursFromNow: 12, messageBody: '1 sao rất tệ, giao hàng chậm quá!' });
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
    // Delivered only 2 days ago (< 3 days)
    const pTooSoonOrder = await o.createParty('Đơn mới giao 2 ngày', 'soon-ord@revask.test');
    await o.addThread(pTooSoonOrder, { provider: 'email' });
    await o.addDeliveredOrder(pTooSoonOrder, { goodsLines: 1, deliveredDaysAgo: [2] });

    // Partially delivered (1 of 2 goods lines delivered)
    const pPartialOrder = await o.createParty('Đơn giao thiếu dòng', 'partial@revask.test');
    await o.addThread(pPartialOrder, { provider: 'email' });
    await o.addDeliveredOrder(pPartialOrder, { goodsLines: 2, deliveredDaysAgo: [4, null] });

    // Reversed delivery
    const pReversedOrder = await o.createParty('Đơn hoàn giao', 'rev@revask.test');
    await o.addThread(pReversedOrder, { provider: 'email' });
    await o.addDeliveredOrder(pReversedOrder, { goodsLines: 1, deliveredDaysAgo: [4], reverseLineNo: 1 });

    // Booking ended 12h ago (< 24h), cancelled booking, unverified public booking
    const pTooSoonBook = await o.createParty('Lịch mới xong 12h', 'soon-b@revask.test');
    await o.addThread(pTooSoonBook, { provider: 'email' });
    await o.addBooking(pTooSoonBook, { endedHoursAgo: 12 });

    const pCancelledBook = await o.createParty('Lịch đã hủy', 'cancel-b@revask.test');
    await o.addThread(pCancelledBook, { provider: 'email' });
    await o.addBooking(pCancelledBook, { endedHoursAgo: 30, status: 'cancelled' });

    const pUnverifiedBook = await o.createParty('Lịch chưa xác minh', 'unver-b@revask.test');
    await o.addThread(pUnverifiedBook, { provider: 'email' });
    await o.addBooking(pUnverifiedBook, { endedHoursAgo: 30, partyUnverified: true });

    // Closed Messenger window, closed Zalo window, Telegram chat off, erased identity
    const pClosedFb = await o.createParty('FB hết hạn 24h', 'closed-fb@revask.test');
    await o.addThread(pClosedFb, { provider: 'facebook_page', windowHoursFromNow: -1 });
    await o.addDeliveredOrder(pClosedFb, { goodsLines: 1, deliveredDaysAgo: [4] });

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
       VALUES ($1, ludy_kernel.mail_address_hash('optout@revask.test'), 'all', 'unsubscribe')`,
      [o.orgId],
    );

    // 1. Browser UI list + Home line (AI off) select ALL 4 non-gated customers + pExpiredAsk (181d cooldown elapsed) and NONE of the excluded ones!
    const uiList = await rt.query<ReviewAsksList>('crm.review_asks.list', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(uiList.reviewLinks).toHaveLength(1);
    expect(uiList.reviewLinks[0]?.reviewUrl).toBe(REVIEW_URL);
    expect(uiList.items.map((i) => i.partyId).sort()).toEqual([pAngry, pHappy, pNeutral, pSilent, pExpiredAsk].sort());
    expect(uiList.items.find((i) => i.partyId === pAngry)).toMatchObject({ conversationId: cAngry, source: 'order', sourceId: orderAngry, channel: 'facebook_page' });
    expect(uiList.items.find((i) => i.partyId === pHappy)).toMatchObject({ conversationId: cHappy, source: 'booking', sourceId: bookingHappy, channel: 'zalo_oa' });
    expect(uiList.items.find((i) => i.partyId === pNeutral)).toMatchObject({ conversationId: cNeutral, source: 'order', sourceId: orderNeutral, channel: 'telegram' });
    expect(uiList.items.find((i) => i.partyId === pSilent)).toMatchObject({ conversationId: cSilent, source: 'order', sourceId: orderSilent, channel: 'email' });

    const todayItems = await rt.query<TodayItem[]>('crm.today', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(todayItems.find((t) => t.id === 'review-asks-due')).toMatchObject({
      kind: 'flag',
      app: 'crm',
      count: 5,
      title: { key: 'crm.reviewAsksDue', params: { count: 5 } },
    });

    // 2. Wake sweep fires `engage.review_ask_due` for ALL 5 eligible customers and filters out `pOptOut` fail-closed!
    const { grantId, actor: dy } = await o.makeGrant();
    // Browser query refuses MCP grants.
    await expect(rt.query('crm.review_asks.list', {}, { actor: dy, orgId: o.orgId })).rejects.toMatchObject({ status: 403 });

    await runWakeSweep(worker, workerDb, { feeds: [engageWakeFeed(worker)] });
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

    // 3. Dy reads `kernel.mcp.review_links` and proposes a reply via `kernel.conversation.reply_approved` (stays pending until human approves).
    const links = await rt.query<McpReviewLinks>('kernel.mcp.review_links', {}, { actor: dy, orgId: o.orgId });
    expect(links.tainted).toBe(true);
    expect(links.locations).toHaveLength(1);
    expect(links.locations[0]?.reviewUrl).toBe(REVIEW_URL);

    const proposed = await rt.execute<{ proposalId: string }>(
      'kernel.conversation.reply_approved',
      { payload: { conversationId: cAngry, body: `Cảm ơn bạn đã đặt hàng. Mời bạn đánh giá trên Google tại đây: ${REVIEW_URL}`, lastSeenSeq: 1 } },
      { actor: dy, orgId: o.orgId },
    );
    // Before approval: no timeline event recorded yet!
    const beforeApprove = await rt.query<McpPartyTimeline>('kernel.mcp.party_timeline', { partyId: pAngry }, { actor: dy, orgId: o.orgId });
    expect(beforeApprove.items.some((i) => i.kind === REVIEW_ASK_ACTIVITY_KIND)).toBe(false);

    // 4. Person approves Dy's proposal -> reply sends AND `engage.review_ask_sent` lands on party timeline -> 180-day cooldown holds!
    const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposed.proposalId }, { actor: asUser(o.owner), orgId: o.orgId });
    await rt.execute('kernel.proposal.approve', { id: proposed.proposalId, revision: detail.revision }, { actor: asMfa(o.owner), orgId: o.orgId });
    const afterApprove = await rt.query<McpPartyTimeline>('kernel.mcp.party_timeline', { partyId: pAngry }, { actor: dy, orgId: o.orgId });
    expect(afterApprove.items.some((i) => i.kind === REVIEW_ASK_ACTIVITY_KIND)).toBe(true);

    // Customer pAngry is immediately excluded by the 180-day cooldown in both wake read and Home!
    const afterWake = await worker.query<EngageWakeCrmReviewAsks>('crm.wake.review_asks', {}, { actor: dy, orgId: o.orgId });
    expect(afterWake.items.map((i) => i.partyId)).not.toContain(pAngry);
    const afterToday = await rt.query<TodayItem[]>('crm.today', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(afterToday.find((t) => t.id === 'review-asks-due')?.count).toBe(4);
  });
});
