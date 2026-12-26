// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security and domain invariants for Booking Deposits & VietQR Pre-Payment Hold (#12388, Wave F2):
//   - Zero-setup default (`deposit_required = false`) and opt-in VND deposit configuration on `ludy_crm.event_type`.
//   - Atomic timed slot hold (`awaiting_deposit` + active `calendar_event` + unique `LDYDL[A-Z0-9]{8}` code):
//     blocks concurrent double-booking and counts toward `dailyLimit`.
//   - Public VietQR & Tingee double-payment withholding (`bookingStatus` & `bookingManageView`):
//     strictly live `provider = 'tingee'` (never `'sandbox'`), and withholds BOTH `vietQr`, pending `paymentCollection`,
//     AND `bankNote` whenever deposit is `proposed`, `paid`, `expired`, `hasPartialCollection`, or `expiresAt <= now()`.
//   - Deterministic bank-feed & Tingee match stages `deposit_status = 'proposed'` ONLY; never auto-confirms or posts
//     to Finance ledger. Human-only confirmation enforced in TS (`crm.booking.confirm_deposit`) AND SQL trigger
//     (`ludy_crm.booking_deposit_guard`: `BOOKING_DEPOSIT_HUMAN_ONLY`).
//   - Worker-only expiry sweep (`ludy_crm.booking_deposit_hold_orgs()` + `crm.booking.expire_deposits`) releases expired
//     `pending` holds back to available slots while NEVER expiring `proposed` holds.
//   - Dy zero-PII wake facts (`bookingsDepositPending` / `bookingsDepositConfirmed`), proposal-only reminder
//     (`crm.booking.send_deposit_reminder_approved`), and ALL AI kill switches (`global_kill_switch_on('ai')`,
//     org/module `kill_switch`, `conversation_setting.auto_draft`) with 100% deterministic AI-off fallback parity.
//   - Cross-org tenant isolation across deposit RPCs.
// Set LUDY_TEST_ADMIN_URL or CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  BOOKING_DEPOSIT_PAYMENT_CODE_PATTERN,
  GOOGLE_CALENDAR_EVENTS_SCOPE,
  calendarBinding,
  type BookingDepositInfo,
  type BookingDepositSyncMatchesResult,
  type EngageWakeCrm,
  type EventType,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import { bookingDepositAi, draftBookingDepositReminderForBooking } from '../../src/booking-deposit-ai.ts';
import { renderBookingMail } from '../../src/booking-mail.ts';
import { bookingManageView, bookingRequest, bookingStatus, bookingView } from '../../src/booking-page.ts';
import { toolsFor } from '../../src/mcp-endpoint.ts';
import { makeWakeSecret } from '../../src/mcp-wake-setup.ts';
import { McpWriteBudget } from '../../src/mcp-write-limit.ts';
import { enterUser } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SYSTEM = { type: 'system' as const, component: 'invariant.crm.booking_deposits' };
const VISITOR_CANARY = 'VisitorSecretDeposit12388';
const VISITOR_EMAIL_CANARY = 'visitor-deposit-12388@example.com';
const VISITOR_PHONE_CANARY = '0901234567';
const ORG_CANARY = 'ShopDeposit12388';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

suite('Booking Deposits, VietQR Hold & Dy Reminder Invariants (#12388)', () => {
  const dbName = `ludy_test_inv_booking_dep_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool | undefined;
  let workerPool: pg.Pool | undefined;
  let db!: Db;
  let rt!: Runtime;
  let worker!: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);

  const asUser = (userId: string, mfa = false): UserActor => ({
    type: 'user',
    userId,
    aal: mfa ? 'aal2' : 'aal1',
    ...(mfa ? { sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) } : {}),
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
    pool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, dbIds);
    db = createDb(pool);

    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 4 }, dbIds);

    const commands = [...kernelCommands, ...crmCommands, ...financeCommands];
    const queries = [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...financeQueries];
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands, queries });
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register({ commands, queries });
  }, 240_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  async function seedOrg(label: string) {
    const owner = await upsertIdentity(db, {
      issuer: 'inv-booking-dep-12388',
      subject: `owner-${label}-${randomUUID()}`,
      email: `owner-${label}-${randomUUID().slice(0, 8)}@inv-dep.test`,
      name: 'Chủ Shop',
    });
    const adminUser = await upsertIdentity(db, {
      issuer: 'inv-booking-dep-12388',
      subject: `admin-${label}-${randomUUID()}`,
      email: `admin-${label}-${randomUUID().slice(0, 8)}@inv-dep.test`,
      name: 'Quản trị',
    });
    const { orgId } = await createOrg(rt, asUser(owner), `${ORG_CANARY} ${label}`);
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')", [orgId, adminUser]),
    );
    const orgSlug = await admin((c) =>
      c.query<{ slug: string }>('SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1', [orgId]).then((r) => r.rows[0]!.slug),
    );
    const legalEntityId = await admin((c) =>
      c
        .query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, created_at ASC LIMIT 1', [orgId])
        .then((r) => r.rows[0]!.id),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number, bank_code)
         VALUES ($1, $2, '1121', '0071009998888', 'VCB')`,
        [orgId, legalEntityId],
      ),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_crm.quote_setting (org_id, bank_note)
         VALUES ($1, 'VCB 0071009998888 - Manual booking deposit note')
         ON CONFLICT (org_id) DO UPDATE SET bank_note = EXCLUDED.bank_note`,
        [orgId],
      ),
    );
    await rt.execute(
      'kernel.calendar.hours.save',
      { timeZone: 'Asia/Ho_Chi_Minh', windows: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, start: 0, end: 1440 })) },
      { actor: asUser(owner), orgId },
    );
    // Default event type (zero-setup): depositRequired must default to false.
    const defaultType = await rt.execute<EventType>(
      'crm.event_type.create',
      {
        slug: `free-${label}`,
        title: `Tư vấn miễn phí ${label}`,
        description: null,
        durationMin: 30,
        bufferBeforeMin: 0,
        bufferAfterMin: 0,
        minNoticeMin: 0,
        horizonDays: 60,
        dailyLimit: null,
        dueBackDays: null,
        locationKind: 'video',
        locationValue: null,
        hostUserId: owner,
        assignment: 'single',
        coHostUserIds: [],
      },
      { actor: asUser(owner), orgId },
    );
    // Opt-in deposit event type: 250,000 VND, 30-minute hold.
    const depositType = await rt.execute<EventType>(
      'crm.event_type.create',
      {
        slug: `deposit-${label}`,
        title: `Khám dịch vụ có cọc ${label}`,
        description: null,
        durationMin: 30,
        bufferBeforeMin: 0,
        bufferAfterMin: 0,
        minNoticeMin: 0,
        horizonDays: 60,
        dailyLimit: 2,
        dueBackDays: null,
        locationKind: 'in_person',
        locationValue: '123 Lê Lợi',
        hostUserId: owner,
        assignment: 'single',
        coHostUserIds: [],
        depositRequired: true,
        depositAmount: '250000',
        depositCurrency: 'VND',
        depositHoldMinutes: 30,
      },
      { actor: asUser(owner), orgId },
    );
    const grantId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $5, 'Dy', 'client.example.com', ARRAY['ludy.read', 'ludy.engage.write']::text[], $4, now(), now() + interval '30 days', $3, 'company', NULL)`,
        [orgId, grantId, owner, `oauth-${grantId}`, `client-${grantId}`],
      ),
    );
    const wakeSecret = makeWakeSecret(vault, orgId, grantId);
    await rt.execute(
      'kernel.mcp.wake.set',
      { grantId, url: 'https://hooks.example.com/ludy', credential: wakeSecret.credential, schedule: 'off', enabled: true },
      { actor: asUser(owner), orgId },
    );
    return { orgId, orgSlug, owner, adminUser, legalEntityId, defaultType, depositType, grantId };
  }

  async function nextAvailableSlot(orgSlug: string, typeSlug: string): Promise<{ start: string; end: string }> {
    const from = new Date(Date.now() + 2 * 86_400_000);
    const to = new Date(from.getTime() + 14 * 86_400_000);
    const page = await bookingView(rt, orgSlug, typeSlug, { from: from.toISOString(), to: to.toISOString() });
    expect(page).not.toBeNull();
    expect(page!.slots.length).toBeGreaterThan(0);
    return page!.slots[0]!;
  }

  it('holds slots atomically on awaiting_deposit, blocks double booking, enforces sandbox isolation & double-payment withholding, and requires human-only confirmation', async () => {
    const o = await seedOrg('flow');
    expect(o.defaultType.depositRequired).toBe(false);
    expect(o.depositType.depositRequired).toBe(true);
    expect(o.depositType.depositAmount).toBe('250000');
    expect(o.depositType.depositHoldMinutes).toBe(30);

    const slot = await nextAvailableSlot(o.orgSlug, o.depositType.slug);

    // 1. Visitor 1 requests the slot; worker confirms into awaiting_deposit with active hold.
    const req1 = await bookingRequest(rt, o.orgSlug, o.depositType.slug, {
      startsAt: slot.start,
      name: VISITOR_CANARY,
      email: VISITOR_EMAIL_CANARY,
      phone: VISITOR_PHONE_CANARY,
      note: 'Dat coc giu lich',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(req1).not.toBeNull();
    const booking1Id = await admin((c) =>
      c.query<{ id: string }>('SELECT id FROM ludy_crm.booking WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1', [o.orgId]).then((r) => r.rows[0]!.id),
    );
    await worker.execute('crm.booking.confirm', { bookingId: booking1Id }, { actor: SYSTEM, orgId: o.orgId });

    const st1 = await bookingStatus(rt, o.orgSlug, o.depositType.slug, { token: req1!.token });
    expect(st1?.status).toBe('awaiting_deposit');
    expect(st1?.deposit?.status).toBe('pending');
    expect(st1?.deposit?.paymentCode).toMatch(BOOKING_DEPOSIT_PAYMENT_CODE_PATTERN);
    expect(st1?.deposit?.vietQr?.status).toBe('pending');
    expect(st1?.deposit?.vietQr?.qrData).toBeTruthy();
    expect(st1?.deposit?.bankNote).toContain('0071009998888');
    // Zero visitor PII or internal UUIDs in public status payload.
    const rawStatusJson = JSON.stringify(st1);
    expect(rawStatusJson).not.toContain(VISITOR_CANARY);
    expect(rawStatusJson).not.toContain(VISITOR_EMAIL_CANARY);
    expect(rawStatusJson).not.toContain(VISITOR_PHONE_CANARY);
    expect(rawStatusJson).not.toMatch(UUID_RE);

    const paymentCode = st1!.deposit!.paymentCode!;

    // 2. Concurrent Visitor 2 trying the exact same slot is refused as 'taken'.
    const req2 = await bookingRequest(rt, o.orgSlug, o.depositType.slug, {
      startsAt: slot.start,
      name: 'Second Visitor',
      email: 'second@example.com',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(req2).not.toBeNull();
    const booking2Id = await admin((c) =>
      c
        .query<{ id: string }>('SELECT id FROM ludy_crm.booking WHERE org_id = $1 AND id <> $2 ORDER BY created_at DESC LIMIT 1', [o.orgId, booking1Id])
        .then((r) => r.rows[0]!.id),
    );
    await worker.execute('crm.booking.confirm', { bookingId: booking2Id }, { actor: SYSTEM, orgId: o.orgId });
    const st2 = await bookingStatus(rt, o.orgSlug, o.depositType.slug, { token: req2!.token });
    expect(st2?.status).toBe('refused');
    expect(st2?.refusal).toBe('taken');

    // 3. Sandbox payment_collection_intent is strictly ignored on public view and deterministic match sync.
    const sandboxIntentId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.payment_collection_intent
           (org_id, id, legal_entity_id, provider, reference_kind, reference_id, amount, paid_amount, currency, status, description, qr_data, payment_url, paid_at)
         VALUES ($1, $2, $3, 'sandbox', 'deposit', $4, 250000, 250000, 'VND', 'paid', 'Sandbox deposit', 'SANDBOX_QR_LEAK', 'https://sandbox.example/pay', now())`,
        [o.orgId, sandboxIntentId, o.legalEntityId, booking1Id],
      ),
    );
    const stAfterSandbox = await bookingStatus(rt, o.orgSlug, o.depositType.slug, { token: req1!.token });
    expect(stAfterSandbox?.deposit?.paymentCollection).toBeNull();
    expect(JSON.stringify(stAfterSandbox)).not.toContain('SANDBOX_QR_LEAK');
    const syncSandbox = await rt.execute<BookingDepositSyncMatchesResult>(
      'crm.booking.sync_deposit_matches',
      { bookingId: booking1Id },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(syncSandbox.proposed).toBe(0);

    // 4. Live Tingee partial intent strictly withholds BOTH vietQr AND bankNote AND pending paymentCollection.
    const partialIntentId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.payment_collection_intent
           (org_id, id, legal_entity_id, provider, reference_kind, reference_id, amount, paid_amount, currency, status, description, qr_data, payment_url)
         VALUES ($1, $2, $3, 'tingee', 'deposit', $4, 250000, 100000, 'VND', 'partial', 'Partial deposit', 'SHOULD_NOT_SHOW', 'https://pay.tingee.vn/partial')`,
        [o.orgId, partialIntentId, o.legalEntityId, booking1Id],
      ),
    );
    const stPartial = await bookingStatus(rt, o.orgSlug, o.depositType.slug, { token: req1!.token });
    expect(stPartial?.deposit?.hasPartialCollection).toBe(true);
    expect(stPartial?.deposit?.vietQr).toBeNull();
    expect(stPartial?.deposit?.bankNote).toBeNull();
    expect(stPartial?.deposit?.paymentCollection).toBeNull();
    await admin((c) => c.query('DELETE FROM ludy_finance.payment_collection_intent WHERE org_id = $1 AND id = $2', [o.orgId, partialIntentId]));

    // 5. Exact bank-feed credit stages deposit_status = 'proposed' ONLY (never auto-confirms, withholds QR + bankNote).
    const bankLineId = randomUUID();
    const bankImportId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_line
           (org_id, id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, bank_ref, dedupe_key, ambiguous)
         VALUES ($1, $2, $3, '1121', $4, 1, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $5, 250000, NULL, $6, false)`,
        [o.orgId, bankLineId, o.legalEntityId, bankImportId, `DAT COC ${paymentCode}`, `dedupe-${bankLineId}`],
      ),
    );
    const synced = await rt.execute<BookingDepositSyncMatchesResult>(
      'crm.booking.sync_deposit_matches',
      { bookingId: booking1Id },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(synced.proposed).toBe(1);
    expect(synced.proposedBookingIds).toEqual([booking1Id]);

    const stProposed = await bookingStatus(rt, o.orgSlug, o.depositType.slug, { token: req1!.token });
    expect(stProposed?.status).toBe('awaiting_deposit');
    expect(stProposed?.deposit?.status).toBe('proposed');
    expect(stProposed?.deposit?.vietQr).toBeNull();
    expect(stProposed?.deposit?.bankNote).toBeNull();
    expect(stProposed?.deposit?.paymentCollection).toBeNull();

    // 6. Human-only confirmation enforced in TS AND SQL trigger (`BOOKING_DEPOSIT_HUMAN_ONLY`).
    await expect(
      worker.execute('crm.booking.confirm_deposit', { bookingId: booking1Id, mode: 'confirm_proposal' }, { actor: SYSTEM, orgId: o.orgId }),
    ).rejects.toThrow();

    const wc = await workerPool!.connect();
    try {
      await wc.query('BEGIN');
      await wc.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [o.orgId]);
      await expect(
        wc.query(
          `UPDATE ludy_crm.booking
              SET status = 'confirmed', deposit_status = 'paid', deposit_paid_at = now(), deposit_paid_source = 'bank_feed', deposit_paid_amount = 250000
            WHERE org_id = $1 AND id = $2`,
          [o.orgId, booking1Id],
        ),
      ).rejects.toThrow(/BOOKING_DEPOSIT_HUMAN_ONLY/);
    } finally {
      await wc.query('ROLLBACK').catch(() => undefined);
      wc.release();
    }

    // 7. Proposed booking cannot be cancelled while proposal is pending review.
    await expect(
      rt.execute('crm.booking.cancel', { bookingId: booking1Id }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toThrow();

    // 8. Direct human confirmation finalizes booking and never auto-posts to Finance ledger.
    const financeCounts = () =>
      admin(async (c) => {
        const je = await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1', [o.orgId]);
        const cv = await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.cash_voucher WHERE org_id = $1', [o.orgId]);
        return { je: Number(je.rows[0]!.n), cv: Number(cv.rows[0]!.n) };
      });
    const financeBefore = await financeCounts();
    await rt.execute(
      'crm.booking.confirm_deposit',
      { bookingId: booking1Id, mode: 'confirm_proposal' },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const financeAfter = await financeCounts();
    expect(financeAfter).toEqual(financeBefore);

    const stPaid = await bookingStatus(rt, o.orgSlug, o.depositType.slug, { token: req1!.token });
    expect(stPaid?.status).toBe('confirmed');
    expect(stPaid?.deposit?.status).toBe('paid');
    expect(stPaid?.deposit?.bankNote).toBeNull();
    expect(stPaid?.deposit?.vietQr?.status).toBe('paid');
    expect(stPaid?.deposit?.vietQr?.qrData).toBeNull();
    expect(stPaid?.deposit?.vietQr?.accountNumber).toBeNull();

    // 9. Cross-org isolation: Org B cannot read or mutate Org A's booking deposit.
    const orgB = await seedOrg('other');
    await expect(
      rt.query<BookingDepositInfo>('crm.booking.deposit_info', { bookingId: booking1Id }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toThrow();
  });

  it('expires unpaid pending holds cleanly via worker sweep while never auto-expiring proposed holds, and blocks non-worker definer access', async () => {
    const o = await seedOrg('expire');
    const slot = await nextAvailableSlot(o.orgSlug, o.depositType.slug);

    const req = await bookingRequest(rt, o.orgSlug, o.depositType.slug, {
      startsAt: slot.start,
      name: 'Expiring Guest',
      email: 'expire@example.com',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    const bookingId = await admin((c) =>
      c.query<{ id: string }>('SELECT id FROM ludy_crm.booking WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1', [o.orgId]).then((r) => r.rows[0]!.id),
    );
    await worker.execute('crm.booking.confirm', { bookingId }, { actor: SYSTEM, orgId: o.orgId });

    // Non-worker role (`ludy_app`) must be denied executing `ludy_crm.booking_deposit_hold_orgs(timestamptz, uuid, integer)`.
    const ac = await pool!.connect();
    try {
      await ac.query('BEGIN');
      await enterUser(ac, o.owner, o.orgId);
      await expect(ac.query('SELECT * FROM ludy_crm.booking_deposit_hold_orgs(now(), NULL::uuid, 10)')).rejects.toMatchObject({ code: '42501' });
    } finally {
      await ac.query('ROLLBACK').catch(() => undefined);
      ac.release();
    }

    // Push deposit_expires_at into the past: public view immediately withholds VietQR + bankNote even before sweep.
    await admin((c) =>
      c.query("UPDATE ludy_crm.booking SET deposit_expires_at = now() - interval '2 minutes' WHERE org_id = $1 AND id = $2", [o.orgId, bookingId]),
    );
    const stPreSweep = await bookingStatus(rt, o.orgSlug, o.depositType.slug, { token: req!.token });
    expect(stPreSweep?.deposit?.vietQr).toBeNull();
    expect(stPreSweep?.deposit?.bankNote).toBeNull();

    // If deposit_status = 'proposed', sweep MUST NOT expire it.
    await admin((c) =>
      c.query(
        "UPDATE ludy_crm.booking SET deposit_status = 'proposed', deposit_proposed_at = now(), deposit_proposed_source = 'bank_feed', deposit_proposed_amount = 250000 WHERE org_id = $1 AND id = $2",
        [o.orgId, bookingId],
      ),
    );
    const sweepProposed = await worker.execute<{ expired: number }>(
      'crm.booking.expire_deposits',
      {},
      { actor: SYSTEM, orgId: o.orgId },
    );
    expect(sweepProposed.expired).toBe(0);

    // Reset to 'pending' and run sweep -> booking transitions to deposit_expired and slot becomes free again!
    await admin((c) =>
      c.query(
        "UPDATE ludy_crm.booking SET deposit_status = 'pending', deposit_proposed_at = NULL, deposit_proposed_source = NULL, deposit_proposed_amount = NULL WHERE org_id = $1 AND id = $2",
        [o.orgId, bookingId],
      ),
    );
    const sweepPending = await worker.execute<{ expired: number }>(
      'crm.booking.expire_deposits',
      {},
      { actor: SYSTEM, orgId: o.orgId },
    );
    expect(sweepPending.expired).toBe(1);

    const stExpired = await bookingStatus(rt, o.orgSlug, o.depositType.slug, { token: req!.token });
    expect(stExpired?.status).toBe('deposit_expired');
    expect(stExpired?.deposit?.status).toBe('expired');
    expect(stExpired?.deposit?.vietQr).toBeNull();
    expect(stExpired?.deposit?.bankNote).toBeNull();

    // Slot is now free for a new visitor!
    const reqAfter = await bookingRequest(rt, o.orgSlug, o.depositType.slug, {
      startsAt: slot.start,
      name: 'Fresh Guest',
      email: 'fresh@example.com',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    const bookingAfterId = await admin((c) =>
      c
        .query<{ id: string }>('SELECT id FROM ludy_crm.booking WHERE org_id = $1 AND id <> $2 ORDER BY created_at DESC LIMIT 1', [o.orgId, bookingId])
        .then((r) => r.rows[0]!.id),
    );
    await worker.execute('crm.booking.confirm', { bookingId: bookingAfterId }, { actor: SYSTEM, orgId: o.orgId });
    const stAfter = await bookingStatus(rt, o.orgSlug, o.depositType.slug, { token: reqAfter!.token });
    expect(stAfter?.status).toBe('awaiting_deposit');
  });

  it('enforces all AI kill switches + deterministic fallback on Dy reminder drafts, emits zero-PII wake facts, and gates Dy reminder proposals on MFA approval', async () => {
    const o = await seedOrg('ai');
    const slot = await nextAvailableSlot(o.orgSlug, o.depositType.slug);

    await bookingRequest(rt, o.orgSlug, o.depositType.slug, {
      startsAt: slot.start,
      name: VISITOR_CANARY,
      email: VISITOR_EMAIL_CANARY,
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    const bookingId = await admin((c) =>
      c.query<{ id: string }>('SELECT id FROM ludy_crm.booking WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1', [o.orgId]).then((r) => r.rows[0]!.id),
    );
    await worker.execute('crm.booking.confirm', { bookingId }, { actor: SYSTEM, orgId: o.orgId });

    // Backdate created_at by 20 minutes so crm.wake.facts emits bookingsDepositPending (zero PII).
    await admin((c) =>
      c.query("UPDATE ludy_crm.booking SET created_at = now() - interval '20 minutes' WHERE org_id = $1 AND id = $2", [o.orgId, bookingId]),
    );
    const wakeFacts = await worker.query<EngageWakeCrm>(
      'crm.wake.facts',
      { offset: 0 },
      {
        actor: {
          type: 'user',
          userId: o.owner,
          aal: 'aal1',
          mcp: { grantId: o.grantId, clientId: `client-${o.grantId}`, clientName: 'Dy', scopes: ['ludy.read', 'ludy.engage.write'], kind: 'company' },
        },
        orgId: o.orgId,
      },
    );
    expect(wakeFacts.bookingsDepositPending?.some((b) => b.bookingId === bookingId)).toBe(true);
    expect(JSON.stringify(wakeFacts.bookingsDepositPending)).not.toContain(VISITOR_CANARY);
    expect(JSON.stringify(wakeFacts.bookingsDepositPending)).not.toContain(VISITOR_EMAIL_CANARY);

    let readerCalls = 0;
    const mockAi = bookingDepositAi(
      {
        bookingDepositReminderWords: async () => {
          readerCalls += 1;
          return {
            kind: 'words',
            words: {
              lead: 'Dạ em gửi anh/chị thông tin đặt cọc giữ lịch hẹn sắp tới ạ.',
              closing: 'Anh/chị hoàn tất chuyển khoản trước giờ giữ chỗ nhé. Cảm ơn anh/chị ạ.',
            },
          };
        },
      },
      new DraftBudget(),
    );

    // Baseline: AI on -> reader called, tainted = true.
    const used = await draftBookingDepositReminderForBooking(rt, mockAi, o.orgId, asUser(o.owner), { bookingId, locale: 'vi' });
    expect(used.ai).toBe('used');
    expect(used.tainted).toBe(true);
    expect(used.message).toContain(used.paymentCode);
    expect(readerCalls).toBe(1);

    // Kill switch 1: conversation_setting.auto_draft = false -> reader NOT called, deterministic fallback.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.conversation_setting (org_id, auto_draft) VALUES ($1, false)
         ON CONFLICT (org_id) DO UPDATE SET auto_draft = false`,
        [o.orgId],
      ),
    );
    const blockedAutoDraft = await draftBookingDepositReminderForBooking(rt, mockAi, o.orgId, asUser(o.owner), { bookingId, locale: 'vi' });
    expect(blockedAutoDraft.ai).toBe('off');
    expect(blockedAutoDraft.tainted).toBe(false);
    expect(blockedAutoDraft.message).toContain(used.paymentCode);
    expect(readerCalls).toBe(1);
    await admin((c) => c.query('UPDATE ludy_kernel.conversation_setting SET auto_draft = true WHERE org_id = $1', [o.orgId]));

    // Kill switch 2: org-level kill_switch -> reader NOT called, deterministic fallback.
    const ksOrgId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, id, scope, target, reason, engaged_by) VALUES ($1, $2, 'org', '*', 'test org ks', $3)`,
        [o.orgId, ksOrgId, o.owner],
      ),
    );
    const blockedOrgKs = await draftBookingDepositReminderForBooking(rt, mockAi, o.orgId, asUser(o.owner), { bookingId, locale: 'vi' });
    expect(blockedOrgKs.ai).toBe('off');
    expect(readerCalls).toBe(1);
    await admin((c) => c.query('UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $3 WHERE org_id = $1 AND id = $2', [o.orgId, ksOrgId, o.owner]));

    // Kill switch 3: module-level ('crm') kill_switch -> reader NOT called, deterministic fallback.
    const ksModId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, id, scope, target, reason, engaged_by) VALUES ($1, $2, 'module', 'crm', 'test crm ks', $3)`,
        [o.orgId, ksModId, o.owner],
      ),
    );
    const blockedModKs = await draftBookingDepositReminderForBooking(rt, mockAi, o.orgId, asUser(o.owner), { bookingId, locale: 'vi' });
    expect(blockedModKs.ai).toBe('off');
    expect(readerCalls).toBe(1);
    await admin((c) => c.query('UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $3 WHERE org_id = $1 AND id = $2', [o.orgId, ksModId, o.owner]));

    // Kill switch 4: global 'ai' kill_switch (append-only) -> reader NOT called, deterministic fallback.
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.global_kill_switch (key, engaged, reason, changed_by) VALUES ('ai', true, 'test global ai ks', 'test')`),
    );
    const blockedGlobalKs = await draftBookingDepositReminderForBooking(rt, mockAi, o.orgId, asUser(o.owner), { bookingId, locale: 'vi' });
    expect(blockedGlobalKs.ai).toBe('off');
    expect(readerCalls).toBe(1);
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.global_kill_switch (key, engaged, reason, changed_by) VALUES ('ai', false, 'release global ai ks', 'test')`),
    );

    // Dy proposal-only twin `crm.booking.send_deposit_reminder_approved`: stages pending proposal, MFA approval queues ONE deposit_remind mail.
    const mcpActor: UserActor = {
      type: 'user',
      userId: o.owner,
      aal: 'aal1',
      mcp: { grantId: o.grantId, clientId: `client-${o.grantId}`, clientName: 'Dy', scopes: ['ludy.read', 'ludy.engage.write'], kind: 'company' },
    };
    const reminderTool = toolsFor(rt, mcpActor, o.orgId, new DraftBudget(), new McpWriteBudget()).find((t) => t.name === 'ludy_booking_send_deposit_reminder');
    expect(reminderTool).toBeDefined();
    const proposed = (await reminderTool!.read({ bookingId, note: 'Moi anh hoan tat dat coc som' })) as { proposalId: string; status: string };
    expect(proposed.status).toBe('pending');

    // Four-eyes MFA approval by adminUser executes reminder once and queues a deposit_remind mail.
    const proposalRev = await admin((c) =>
      c
        .query<{ revision: number }>('SELECT revision FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2', [o.orgId, proposed.proposalId])
        .then((r) => r.rows[0]?.revision ?? 1),
    );
    await rt.execute('kernel.proposal.approve', { id: proposed.proposalId, revision: proposalRev }, { actor: asUser(o.adminUser, true), orgId: o.orgId });
    const mailRow = await admin((c) =>
      c
        .query<{ id: string; subject: string; payload: Record<string, unknown> }>(
          "SELECT id, subject, payload FROM ludy_kernel.mail_message WHERE org_id = $1 AND source = 'crm.booking.deposit_remind' ORDER BY created_at DESC LIMIT 1",
          [o.orgId],
        )
        .then((r) => r.rows[0]),
    );
    expect(mailRow?.payload.bookingId).toBe(bookingId);
    expect(mailRow?.payload.kind).toBe('deposit_remind');

    // Verify rendered deposit_remind mail contains VietQR manage link, amount, code, and NO .ics attachment.
    const rendered = await renderBookingMail({
      messageId: mailRow!.id,
      inboundAddress: null,
      payload: mailRow!.payload,
      subject: mailRow!.subject,
      publicUrl: 'https://app.ludy.vn',
      brand: 'Ludy',
      execute: (cmd, input) => worker.execute(cmd, input, { actor: SYSTEM, orgId: o.orgId }),
    });
    expect(rendered).not.toBeNull();
    expect(rendered!.attachments).toBeUndefined();
    expect(rendered!.text).toContain(used.paymentCode);
    expect(rendered!.text).toContain('#m=');
    expect(rendered!.text).toContain('Moi anh hoan tat dat coc som');

    // Once deposit is confirmed, re-rendering a stale queued deposit_remind mail returns null (fail-closed).
    await rt.execute('crm.booking.confirm_deposit', { bookingId, mode: 'manual' }, { actor: asUser(o.owner), orgId: o.orgId });
    const renderedAfterPaid = await renderBookingMail({
      messageId: mailRow!.id,
      inboundAddress: null,
      payload: mailRow!.payload,
      subject: mailRow!.subject,
      publicUrl: 'https://app.ludy.vn',
      brand: 'Ludy',
      execute: (cmd, input) => worker.execute(cmd, input, { actor: SYSTEM, orgId: o.orgId }),
    });
    expect(renderedAfterPaid).toBeNull();
  });

  it('protects paid/partial holds during expiry sweep, queues deposit_hold mails, resolves late payments safely, and preserves cross-host Google Meet', async () => {
    const o = await seedOrg('late-meet');
    const from = new Date(Date.now() + 2 * 86_400_000);
    const to = new Date(from.getTime() + 28 * 86_400_000);
    const page = await bookingView(rt, o.orgSlug, o.depositType.slug, { from: from.toISOString(), to: to.toISOString() });
    // Pick one slot per distinct day so o.depositType's dailyLimit (2/day) never interferes.
    const distinctDaySlots: Array<{ start: string; end: string }> = [];
    const seenDays = new Set<string>();
    for (const s of page!.slots) {
      const day = s.start.slice(0, 10);
      if (!seenDays.has(day)) {
        seenDays.add(day);
        distinctDaySlots.push(s);
      }
    }
    expect(distinctDaySlots.length).toBeGreaterThanOrEqual(12);

    async function createHeldBooking(slotIdx: number, tag: string) {
      const slot = distinctDaySlots[slotIdx]!;
      const req = await bookingRequest(rt, o.orgSlug, o.depositType.slug, {
        startsAt: slot.start,
        name: `Guest ${tag}`,
        email: `${tag}@example.com`,
        timeZone: 'Asia/Ho_Chi_Minh',
      });
      expect(req).not.toBeNull();
      const row = await admin((c) =>
        c
          .query<{ id: string }>('SELECT id FROM ludy_crm.booking WHERE org_id = $1 AND email = $2 ORDER BY created_at DESC LIMIT 1', [o.orgId, `${tag}@example.com`])
          .then((r) => r.rows[0]!),
      );
      await worker.execute('crm.booking.confirm', { bookingId: row.id }, { actor: SYSTEM, orgId: o.orgId });
      const info = await rt.query<BookingDepositInfo>('crm.booking.deposit_info', { bookingId: row.id }, { actor: asUser(o.owner), orgId: o.orgId });
      return { bookingId: row.id, token: req!.token, paymentCode: info.paymentCode!, slot };
    }

    // 1. Hold creation queues deposit_hold mails to visitor (with manage/VietQR link) and host (no .ics).
    const bBankSweep = await createHeldBooking(0, 'sweep-bank');
    const holdMails = await admin((c) =>
      c
        .query<{ id: string; subject: string; payload: Record<string, unknown> }>(
          `SELECT id, subject, payload FROM ludy_kernel.mail_message
           WHERE org_id = $1 AND source = 'crm.booking.deposit_hold' AND payload ->> 'bookingId' = $2`,
          [o.orgId, bBankSweep.bookingId],
        )
        .then((r) => r.rows),
    );
    expect(holdMails.map((m) => m.payload.recipient).sort()).toEqual(['host', 'visitor']);
    const visitorHoldMail = holdMails.find((m) => m.payload.recipient === 'visitor')!;
    const renderedHold = await renderBookingMail({
      messageId: visitorHoldMail.id,
      inboundAddress: null,
      payload: visitorHoldMail.payload,
      subject: visitorHoldMail.subject,
      publicUrl: 'https://app.ludy.vn',
      brand: 'Ludy',
      execute: (cmd, input) => worker.execute(cmd, input, { actor: SYSTEM, orgId: o.orgId }),
    });
    expect(renderedHold).not.toBeNull();
    expect(renderedHold!.attachments).toBeUndefined();
    expect(renderedHold!.text).toContain(bBankSweep.paymentCode);
    expect(renderedHold!.text).toContain('#m=');

    // 2. Sweep payment protection:
    //    - Exact bank credit arriving before sweep stages 'proposed' instead of expiring.
    //    - Live Tingee paid intent stages 'proposed' instead of expiring.
    //    - Live Tingee partial intent protects the hold from expiring (remains pending).
    const bTingeeSweep = await createHeldBooking(1, 'sweep-tingee');
    const bPartialSweep = await createHeldBooking(2, 'sweep-partial');

    const sweepBankLineId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_line
           (org_id, id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, bank_ref, dedupe_key, ambiguous)
         VALUES ($1, $2, $3, '1121', $4, 1, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $5, 250000, NULL, $6, false)`,
        [o.orgId, sweepBankLineId, o.legalEntityId, randomUUID(), `COC ${bBankSweep.paymentCode}`, `dedupe-${sweepBankLineId}`],
      ),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.payment_collection_intent
           (org_id, id, legal_entity_id, provider, reference_kind, reference_id, amount, paid_amount, currency, status, description, qr_data, payment_url, paid_at)
         VALUES ($1, $2, $3, 'tingee', 'deposit', $4, 250000, 250000, 'VND', 'paid', 'Paid Tingee deposit', 'QR', 'https://pay.tingee.vn/paid', now())`,
        [o.orgId, randomUUID(), o.legalEntityId, bTingeeSweep.bookingId],
      ),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.payment_collection_intent
           (org_id, id, legal_entity_id, provider, reference_kind, reference_id, amount, paid_amount, currency, status, description, qr_data, payment_url)
         VALUES ($1, $2, $3, 'tingee', 'deposit', $4, 250000, 100000, 'VND', 'partial', 'Partial Tingee deposit', 'QR', 'https://pay.tingee.vn/partial')`,
        [o.orgId, randomUUID(), o.legalEntityId, bPartialSweep.bookingId],
      ),
    );
    await admin((c) =>
      c.query(
        `UPDATE ludy_crm.booking SET deposit_expires_at = now() - interval '2 minutes'
         WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [o.orgId, [bBankSweep.bookingId, bTingeeSweep.bookingId, bPartialSweep.bookingId]],
      ),
    );

    const protectedSweep = await worker.execute<{ expired: number; proposed?: number }>(
      'crm.booking.expire_deposits',
      {},
      { actor: SYSTEM, orgId: o.orgId },
    );
    expect(protectedSweep.expired).toBe(0);
    expect(protectedSweep.proposed).toBe(2);

    const bankSweepState = await rt.query<BookingDepositInfo>('crm.booking.deposit_info', { bookingId: bBankSweep.bookingId }, { actor: asUser(o.owner), orgId: o.orgId });
    const tingeeSweepState = await rt.query<BookingDepositInfo>('crm.booking.deposit_info', { bookingId: bTingeeSweep.bookingId }, { actor: asUser(o.owner), orgId: o.orgId });
    const partialSweepState = await rt.query<BookingDepositInfo>('crm.booking.deposit_info', { bookingId: bPartialSweep.bookingId }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(bankSweepState.bookingStatus).toBe('awaiting_deposit');
    expect(bankSweepState.depositStatus).toBe('proposed');
    expect(tingeeSweepState.bookingStatus).toBe('awaiting_deposit');
    expect(tingeeSweepState.depositStatus).toBe('proposed');
    expect(partialSweepState.bookingStatus).toBe('awaiting_deposit');
    expect(partialSweepState.depositStatus).toBe('pending');
    expect(partialSweepState.hasPartialCollection).toBe(true);

    // Once bBankSweep is proposed, re-rendering its stale deposit_hold mail returns null (fail-closed send-time guard).
    const renderedHoldAfterProposed = await renderBookingMail({
      messageId: visitorHoldMail.id,
      inboundAddress: null,
      payload: visitorHoldMail.payload,
      subject: visitorHoldMail.subject,
      publicUrl: 'https://app.ludy.vn',
      brand: 'Ludy',
      execute: (cmd, input) => worker.execute(cmd, input, { actor: SYSTEM, orgId: o.orgId }),
    });
    expect(renderedHoldAfterProposed).toBeNull();

    // 3. Late payment after expiry (bank_feed AND live Tingee):
    //    - Sync records 'late_received' WITHOUT reviving the released slot.
    //    - Human-only resolve_late_deposit('rebook') succeeds when free, fails BOOKING_TIME_TAKEN when occupied.
    //    - Human-only resolve_late_deposit('mark_refund') marks 'refund_marked' and rejects system actors.
    const bLateBank = await createHeldBooking(3, 'late-bank');
    const bLateTingee = await createHeldBooking(4, 'late-tingee');
    await admin((c) =>
      c.query(
        `UPDATE ludy_crm.booking SET deposit_expires_at = now() - interval '2 minutes'
         WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [o.orgId, [bLateBank.bookingId, bLateTingee.bookingId]],
      ),
    );
    const expiredTwo = await worker.execute<{ expired: number; bookingIds: string[] }>(
      'crm.booking.expire_deposits',
      {},
      { actor: SYSTEM, orgId: o.orgId },
    );
    expect(expiredTwo.expired).toBe(2);
    expect(expiredTwo.bookingIds.sort()).toEqual([bLateBank.bookingId, bLateTingee.bookingId].sort());

    // Outbox must carry crm.booking.deposit_expired for immediate calendar write-back.
    const expiredOutbox = await admin((c) =>
      c
        .query<{ n: string }>(
          "SELECT count(*)::text AS n FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'crm.booking.deposit_expired'",
          [o.orgId],
        )
        .then((r) => Number(r.rows[0]!.n)),
    );
    expect(expiredOutbox).toBeGreaterThanOrEqual(2);

    // Payment arrives AFTER expiry for both bookings.
    const lateBankLineId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_line
           (org_id, id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, bank_ref, dedupe_key, ambiguous)
         VALUES ($1, $2, $3, '1121', $4, 1, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $5, 250000, NULL, $6, false)`,
        [o.orgId, lateBankLineId, o.legalEntityId, randomUUID(), `LATE ${bLateBank.paymentCode}`, `dedupe-${lateBankLineId}`],
      ),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.payment_collection_intent
           (org_id, id, legal_entity_id, provider, reference_kind, reference_id, amount, paid_amount, currency, status, description, qr_data, payment_url, paid_at)
         VALUES ($1, $2, $3, 'tingee', 'deposit', $4, 250000, 250000, 'VND', 'paid', 'Late Tingee deposit', 'QR', 'https://pay.tingee.vn/late', now())`,
        [o.orgId, randomUUID(), o.legalEntityId, bLateTingee.bookingId],
      ),
    );

    const lateSync = await rt.execute<BookingDepositSyncMatchesResult>(
      'crm.booking.sync_deposit_matches',
      {},
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(lateSync.lateReceived).toBe(2);
    expect([...(lateSync.lateReceivedBookingIds ?? [])].sort()).toEqual([bLateBank.bookingId, bLateTingee.bookingId].sort());

    const latePublic = await bookingStatus(rt, o.orgSlug, o.depositType.slug, { token: bLateBank.token });
    expect(latePublic?.status).toBe('deposit_expired');
    expect(latePublic?.deposit?.status).toBe('late_received');
    expect(latePublic?.deposit?.vietQr).toBeNull();
    expect(latePublic?.deposit?.bankNote).toBeNull();

    // System actor cannot resolve late deposit (human-only).
    await expect(
      worker.execute('crm.booking.resolve_late_deposit', { bookingId: bLateBank.bookingId, action: 'rebook' }, { actor: SYSTEM, orgId: o.orgId }),
    ).rejects.toThrow();

    // Rebooking succeeds when slot is still free -> transitions to confirmed + paid!
    const rebooked = await rt.execute<BookingDepositInfo>(
      'crm.booking.resolve_late_deposit',
      { bookingId: bLateBank.bookingId, action: 'rebook' },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(rebooked.bookingStatus).toBe('confirmed');
    expect(rebooked.depositStatus).toBe('paid');

    // Occupy bLateTingee's slot with a new booking -> rebook MUST fail BOOKING_TIME_TAKEN, then mark_refund succeeds.
    const reqTakeSlot = await bookingRequest(rt, o.orgSlug, o.depositType.slug, {
      startsAt: bLateTingee.slot.start,
      name: 'Slot Taker',
      email: 'slot-taker@example.com',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(reqTakeSlot).not.toBeNull();
    const takerId = await admin((c) =>
      c
        .query<{ id: string }>("SELECT id FROM ludy_crm.booking WHERE org_id = $1 AND email = 'slot-taker@example.com' ORDER BY created_at DESC LIMIT 1", [o.orgId])
        .then((r) => r.rows[0]!.id),
    );
    await worker.execute('crm.booking.confirm', { bookingId: takerId }, { actor: SYSTEM, orgId: o.orgId });

    await expect(
      rt.execute('crm.booking.resolve_late_deposit', { bookingId: bLateTingee.bookingId, action: 'rebook' }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'BOOKING_TIME_TAKEN' });

    const refundMarked = await rt.execute<BookingDepositInfo>(
      'crm.booking.resolve_late_deposit',
      { bookingId: bLateTingee.bookingId, action: 'mark_refund' },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(refundMarked.bookingStatus).toBe('deposit_expired');
    expect(refundMarked.depositStatus).toBe('refund_marked');
    expect(refundMarked.refundMarkedAt).toBeTruthy();

    // 3b. Cancel payment protection + late payment after cancel + dismissed-match suppression after expiry:
    //     - Cancelling a hold with a partial Tingee payment MUST fail with BOOKING_DEPOSIT_LOCKED.
    await expect(
      rt.execute('crm.booking.cancel', { bookingId: bPartialSweep.bookingId }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'BOOKING_DEPOSIT_LOCKED' });

    //     - Cancelling a hold with an unsynced exact bank credit MUST fail with BOOKING_DEPOSIT_LOCKED.
    const bCancelGuard = await createHeldBooking(5, 'cancel-guard');
    const unsyncedBankId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_line
           (org_id, id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, bank_ref, dedupe_key, ambiguous)
         VALUES ($1, $2, $3, '1121', $4, 1, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $5, 250000, NULL, $6, false)`,
        [o.orgId, unsyncedBankId, o.legalEntityId, randomUUID(), `UNSYNCED ${bCancelGuard.paymentCode}`, `dedupe-${unsyncedBankId}`],
      ),
    );
    await expect(
      rt.execute('crm.booking.cancel', { bookingId: bCancelGuard.bookingId }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'BOOKING_DEPOSIT_LOCKED' });

    //     - Dismissed match does NOT resurface as late_received during system sync after expiry.
    await rt.execute('crm.booking.sync_deposit_matches', { bookingId: bCancelGuard.bookingId }, { actor: asUser(o.owner), orgId: o.orgId });
    await rt.execute('crm.booking.dismiss_deposit_proposal', { bookingId: bCancelGuard.bookingId }, { actor: asUser(o.owner), orgId: o.orgId });
    await admin((c) =>
      c.query("UPDATE ludy_crm.booking SET deposit_expires_at = now() - interval '2 minutes' WHERE org_id = $1 AND id = $2", [
        o.orgId,
        bCancelGuard.bookingId,
      ]),
    );
    const expiredDismissed = await worker.execute<{ expired: number; bookingIds: string[] }>(
      'crm.booking.expire_deposits',
      {},
      { actor: SYSTEM, orgId: o.orgId },
    );
    expect(expiredDismissed.bookingIds).toContain(bCancelGuard.bookingId);
    const sysSyncDismissed = await worker.execute<BookingDepositSyncMatchesResult>(
      'crm.booking.sync_deposit_matches',
      { bookingId: bCancelGuard.bookingId },
      { actor: SYSTEM, orgId: o.orgId },
    );
    expect(sysSyncDismissed.lateReceived ?? 0).toBe(0);

    //     - Cancelling a clean unpaid hold succeeds, and a payment arriving AFTER cancel transitions to late_received
    //       while keeping status = 'cancelled', allowing human rebook (clearing cancelled_at) or mark_refund.
    const bCancelLateRefund = await createHeldBooking(6, 'cancel-late-refund');
    const bCancelLateRebook = await createHeldBooking(7, 'cancel-late-rebook');
    await rt.execute('crm.booking.cancel', { bookingId: bCancelLateRefund.bookingId }, { actor: asUser(o.owner), orgId: o.orgId });
    await rt.execute('crm.booking.cancel', { bookingId: bCancelLateRebook.bookingId }, { actor: asUser(o.owner), orgId: o.orgId });
    const afterCancelBank1 = randomUUID();
    const afterCancelBank2 = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_line
           (org_id, id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, bank_ref, dedupe_key, ambiguous)
         VALUES ($1, $2, $3, '1121', $4, 1, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $5, 250000, NULL, $6, false),
                ($1, $7, $3, '1121', $4, 2, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $8, 250000, NULL, $9, false)`,
        [
          o.orgId,
          afterCancelBank1,
          o.legalEntityId,
          randomUUID(),
          `AFTER CANCEL 1 ${bCancelLateRefund.paymentCode}`,
          `dedupe-${afterCancelBank1}`,
          afterCancelBank2,
          `AFTER CANCEL 2 ${bCancelLateRebook.paymentCode}`,
          `dedupe-${afterCancelBank2}`,
        ],
      ),
    );
    const cancelLateSync = await worker.execute<BookingDepositSyncMatchesResult>(
      'crm.booking.sync_deposit_matches',
      {},
      { actor: SYSTEM, orgId: o.orgId },
    );
    expect(cancelLateSync.lateReceivedBookingIds).toEqual(expect.arrayContaining([bCancelLateRefund.bookingId, bCancelLateRebook.bookingId]));
    const cancelRefunded = await rt.execute<BookingDepositInfo>(
      'crm.booking.resolve_late_deposit',
      { bookingId: bCancelLateRefund.bookingId, action: 'mark_refund' },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(cancelRefunded.bookingStatus).toBe('cancelled');
    expect(cancelRefunded.depositStatus).toBe('refund_marked');

    const cancelRebooked = await rt.execute<BookingDepositInfo>(
      'crm.booking.resolve_late_deposit',
      { bookingId: bCancelLateRebook.bookingId, action: 'rebook' },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(cancelRebooked.bookingStatus).toBe('confirmed');
    expect(cancelRebooked.depositStatus).toBe('paid');

    // 3c. Partial Tingee hold -> truthful cancel_deposit_for_refund frees slot & records actual partial amount (100000), NEVER 'paid'.
    const partialRefunded = await rt.execute<BookingDepositInfo>(
      'crm.booking.cancel_deposit_for_refund',
      { bookingId: bPartialSweep.bookingId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(partialRefunded.bookingStatus).toBe('cancelled');
    expect(partialRefunded.depositStatus).toBe('refund_marked');
    expect(partialRefunded.proposedAmount).toBe('100000');
    expect(partialRefunded.paidAt).toBeNull();

    // 3d. Duplicate exact bank transfers & wrong-amount bank transfers:
    //     - Sweep MUST NOT expire them; cancel MUST fail BOOKING_DEPOSIT_LOCKED; sync surfaces needsReviewBookingIds;
    //     - cancel_deposit_for_refund frees slot and marks refund_marked with the actual received amount.
    const bDupBank = await createHeldBooking(8, 'dup-bank');
    const bWrongBank = await createHeldBooking(9, 'wrong-bank');
    const dupLine1 = randomUUID();
    const dupLine2 = randomUUID();
    const wrongLine = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_line
           (org_id, id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, bank_ref, dedupe_key, ambiguous)
         VALUES ($1, $2, $3, '1121', $4, 1, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $5, 250000, NULL, $6, false),
                ($1, $7, $3, '1121', $4, 2, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $8, 250000, NULL, $9, false),
                ($1, $10, $3, '1121', $4, 3, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $11, 180000, NULL, $12, false)`,
        [
          o.orgId,
          dupLine1,
          o.legalEntityId,
          randomUUID(),
          `DUP1 ${bDupBank.paymentCode}`,
          `dedupe-${dupLine1}`,
          dupLine2,
          `DUP2 ${bDupBank.paymentCode}`,
          `dedupe-${dupLine2}`,
          wrongLine,
          `UNDERPAID ${bWrongBank.paymentCode}`,
          `dedupe-${wrongLine}`,
        ],
      ),
    );
    await admin((c) =>
      c.query(
        `UPDATE ludy_crm.booking SET deposit_expires_at = now() - interval '2 minutes'
         WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [o.orgId, [bDupBank.bookingId, bWrongBank.bookingId]],
      ),
    );
    const sweepAbnormal = await worker.execute<{ expired: number; bookingIds: string[] }>(
      'crm.booking.expire_deposits',
      {},
      { actor: SYSTEM, orgId: o.orgId },
    );
    expect(sweepAbnormal.bookingIds).not.toContain(bDupBank.bookingId);
    expect(sweepAbnormal.bookingIds).not.toContain(bWrongBank.bookingId);
    await expect(
      rt.execute('crm.booking.cancel', { bookingId: bDupBank.bookingId }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'BOOKING_DEPOSIT_LOCKED' });
    await expect(
      rt.execute('crm.booking.cancel', { bookingId: bWrongBank.bookingId }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'BOOKING_DEPOSIT_LOCKED' });

    const syncAbnormal = await rt.execute<BookingDepositSyncMatchesResult>(
      'crm.booking.sync_deposit_matches',
      {},
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(syncAbnormal.needsReviewBookingIds).toEqual(expect.arrayContaining([bDupBank.bookingId, bWrongBank.bookingId]));

    const wrongRefunded = await rt.execute<BookingDepositInfo>(
      'crm.booking.cancel_deposit_for_refund',
      { bookingId: bWrongBank.bookingId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(wrongRefunded.bookingStatus).toBe('cancelled');
    expect(wrongRefunded.depositStatus).toBe('refund_marked');
    expect(wrongRefunded.proposedAmount).toBe('180000');
    expect(wrongRefunded.refundCredits).toHaveLength(1);
    expect(wrongRefunded.refundCredits?.[0]?.refId).toBe(wrongLine);
    expect(wrongRefunded.paidAt).toBeNull();

    //     - Wrong-amount / duplicate bank transfers ALSO withhold public VietQR + bankNote and refuse deposit reminders
    //       even while the hold window is still active (reset expiry into the future so we test payment-signal refusal, not expiry)!
    await admin((c) =>
      c.query("UPDATE ludy_crm.booking SET deposit_expires_at = now() + interval '20 minutes' WHERE org_id = $1 AND id = $2", [
        o.orgId,
        bDupBank.bookingId,
      ]),
    );
    const dupPublic = await bookingStatus(rt, o.orgSlug, o.depositType.slug, { token: bDupBank.token });
    expect(dupPublic?.deposit?.vietQr).toBeNull();
    expect(dupPublic?.deposit?.bankNote).toBeNull();
    expect(dupPublic?.deposit?.hasPartialCollection).toBe(true);
    await expect(
      rt.execute('crm.booking.send_deposit_reminder', { bookingId: bDupBank.bookingId }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'BOOKING_DEPOSIT_NOT_PENDING' });

    //     - Duplicate-refund persists BOTH duplicate bank credits (neither disappears) and records refund_marked immutably!
    const dupRefunded = await rt.execute<BookingDepositInfo>(
      'crm.booking.cancel_deposit_for_refund',
      { bookingId: bDupBank.bookingId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(dupRefunded.bookingStatus).toBe('cancelled');
    expect(dupRefunded.depositStatus).toBe('refund_marked');
    expect(dupRefunded.paidAt).toBeNull();
    expect(dupRefunded.refundCredits?.map((c) => c.refId).sort()).toEqual([dupLine1, dupLine2].sort());
    expect(dupRefunded.refundCredits?.every((c) => c.amount === '250000')).toBe(true);

    //     - Second transfer arriving while deposit is ALREADY proposed surfaces in reviewCredits on deposit_info & sync!
    const secondOnProposed = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_line
           (org_id, id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, bank_ref, dedupe_key, ambiguous)
         VALUES ($1, $2, $3, '1121', $4, 1, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $5, 250000, NULL, $6, false)`,
        [o.orgId, secondOnProposed, o.legalEntityId, randomUUID(), `SECOND ${bBankSweep.paymentCode}`, `dedupe-${secondOnProposed}`],
      ),
    );
    const proposedDupInfo = await rt.query<BookingDepositInfo>(
      'crm.booking.deposit_info',
      { bookingId: bBankSweep.bookingId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(proposedDupInfo.depositStatus).toBe('proposed');
    expect(proposedDupInfo.reviewCredits?.some((c) => c.refId === secondOnProposed)).toBe(true);

    // 3e. Dismissed paid Tingee match -> excluded from collected lock so BOTH cancel AND expiry succeed cleanly.
    const bDismissTingeeCancel = await createHeldBooking(10, 'dismiss-tingee-cancel');
    const bDismissTingeeExpire = await createHeldBooking(11, 'dismiss-tingee-expire');
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.payment_collection_intent
           (org_id, id, legal_entity_id, provider, reference_kind, reference_id, amount, paid_amount, currency, status, description, qr_data, payment_url, paid_at)
         VALUES ($1, $2, $3, 'tingee', 'deposit', $4, 250000, 250000, 'VND', 'paid', 'Paid Tingee 1', 'QR', 'https://pay.tingee.vn/d1', now()),
                ($1, $5, $3, 'tingee', 'deposit', $6, 250000, 250000, 'VND', 'paid', 'Paid Tingee 2', 'QR', 'https://pay.tingee.vn/d2', now())`,
        [o.orgId, randomUUID(), o.legalEntityId, bDismissTingeeCancel.bookingId, randomUUID(), bDismissTingeeExpire.bookingId],
      ),
    );
    await rt.execute('crm.booking.sync_deposit_matches', { bookingId: bDismissTingeeCancel.bookingId }, { actor: asUser(o.owner), orgId: o.orgId });
    await rt.execute('crm.booking.dismiss_deposit_proposal', { bookingId: bDismissTingeeCancel.bookingId }, { actor: asUser(o.owner), orgId: o.orgId });
    const cancelledDismissedTingee = await rt.execute<{ bookingId: string; status: string }>(
      'crm.booking.cancel',
      { bookingId: bDismissTingeeCancel.bookingId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(cancelledDismissedTingee.status).toBe('cancelled');

    await rt.execute('crm.booking.sync_deposit_matches', { bookingId: bDismissTingeeExpire.bookingId }, { actor: asUser(o.owner), orgId: o.orgId });
    await rt.execute('crm.booking.dismiss_deposit_proposal', { bookingId: bDismissTingeeExpire.bookingId }, { actor: asUser(o.owner), orgId: o.orgId });
    await admin((c) =>
      c.query("UPDATE ludy_crm.booking SET deposit_expires_at = now() - interval '2 minutes' WHERE org_id = $1 AND id = $2", [
        o.orgId,
        bDismissTingeeExpire.bookingId,
      ]),
    );
    const expiredDismissedTingee = await worker.execute<{ expired: number; bookingIds: string[] }>(
      'crm.booking.expire_deposits',
      {},
      { actor: SYSTEM, orgId: o.orgId },
    );
    expect(expiredDismissedTingee.bookingIds).toContain(bDismissTingeeExpire.bookingId);

    // 4. Cross-host Google Meet confirmation: owner confirms deposit for a DIFFERENT member host who has
    //    an active Google calendar_connection (write_back = true). System-context crm.booking.deposit_meet_prepare
    //    sees the host's connection and sets calendar_event.conference = true instead of marking meeting_state = 'failed'.
    const memberHost = await upsertIdentity(db, {
      issuer: 'inv-booking-dep-12388',
      subject: `host-meet-${randomUUID()}`,
      email: `host-meet-${randomUUID().slice(0, 8)}@inv-dep.test`,
      name: 'Chuyên viên Meet',
    });
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [o.orgId, memberHost]),
    );
    await rt.execute(
      'kernel.calendar.hours.save',
      { timeZone: 'Asia/Ho_Chi_Minh', windows: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, start: 0, end: 1440 })) },
      { actor: asUser(memberHost), orgId: o.orgId },
    );
    const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
    const googleAccount = `${randomUUID().slice(0, 8)}@gmail.test`;
    const sealed = vault.seal(JSON.stringify({ accessToken: 'a', refreshToken: 'r' }), calendarBinding(o.orgId, 'google', googleAccount));
    const connected = await rt.execute<{ connectionId: string }>(
      'kernel.calendar.connect',
      {
        provider: 'google',
        externalAccount: googleAccount,
        displayName: googleAccount,
        scopes: ['https://www.googleapis.com/auth/calendar.freebusy', GOOGLE_CALENDAR_EVENTS_SCOPE],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(memberHost), orgId: o.orgId },
    );
    await rt.execute('kernel.calendar.write_back.set', { connectionId: connected.connectionId, enabled: true }, { actor: asUser(memberHost), orgId: o.orgId });

    const meetDepositType = await rt.execute<EventType>(
      'crm.event_type.create',
      {
        slug: 'meet-deposit',
        title: 'Tư vấn Meet có đặt cọc',
        description: null,
        durationMin: 30,
        bufferBeforeMin: 0,
        bufferAfterMin: 0,
        minNoticeMin: 0,
        horizonDays: 60,
        dailyLimit: null,
        dueBackDays: null,
        locationKind: 'google_meet',
        locationValue: null,
        hostUserId: memberHost,
        assignment: 'single',
        coHostUserIds: [],
        depositRequired: true,
        depositAmount: '250000',
        depositCurrency: 'VND',
        depositHoldMinutes: 30,
      },
      { actor: asUser(memberHost), orgId: o.orgId },
    );
    const meetSlot = await nextAvailableSlot(o.orgSlug, meetDepositType.slug);
    const meetReq = await bookingRequest(rt, o.orgSlug, meetDepositType.slug, {
      startsAt: meetSlot.start,
      name: 'Meet Guest',
      email: 'meet-guest@example.com',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(meetReq).not.toBeNull();
    const meetBookingId = await admin((c) =>
      c
        .query<{ id: string }>("SELECT id FROM ludy_crm.booking WHERE org_id = $1 AND email = 'meet-guest@example.com' ORDER BY created_at DESC LIMIT 1", [o.orgId])
        .then((r) => r.rows[0]!.id),
    );
    await worker.execute('crm.booking.confirm', { bookingId: meetBookingId }, { actor: SYSTEM, orgId: o.orgId });

    // Owner (NOT memberHost) confirms the deposit manually; meeting_state stays 'pending' (NOT 'failed').
    await rt.execute('crm.booking.confirm_deposit', { bookingId: meetBookingId, mode: 'manual' }, { actor: asUser(o.owner), orgId: o.orgId });
    const afterOwnerConfirm = await admin((c) =>
      c
        .query<{ status: string; meeting_state: string; calendar_event_id: string }>(
          'SELECT status, meeting_state, calendar_event_id FROM ludy_crm.booking WHERE org_id = $1 AND id = $2',
          [o.orgId, meetBookingId],
        )
        .then((r) => r.rows[0]!),
    );
    expect(afterOwnerConfirm.status).toBe('confirmed');
    expect(afterOwnerConfirm.meeting_state).toBe('pending');

    // System worker runs crm.booking.deposit_meet_prepare -> sees memberHost's Google connection & enables conference!
    const prepared = await worker.execute<{ bookingId: string; meetingState: string }>(
      'crm.booking.deposit_meet_prepare',
      { bookingId: meetBookingId },
      { actor: SYSTEM, orgId: o.orgId },
    );
    expect(prepared.meetingState).toBe('pending');
    const calEv = await admin((c) =>
      c
        .query<{ conference: boolean }>('SELECT conference FROM ludy_kernel.calendar_event WHERE org_id = $1 AND id = $2', [o.orgId, afterOwnerConfirm.calendar_event_id])
        .then((r) => r.rows[0]!),
    );
    expect(calEv.conference).toBe(true);
  });

  it('supports Finance-off manual late resolution, deduplicates bank-first + Tingee-second pairs, tracks duplicate late/post-refund credits, and avoids false duplicate alarms on manual confirmation', async () => {
    const o = await seedOrg('manual-paired-dup');
    const from = new Date(Date.now() + 2 * 86_400_000);
    const to = new Date(from.getTime() + 25 * 86_400_000);
    const page = await bookingView(rt, o.orgSlug, o.depositType.slug, { from: from.toISOString(), to: to.toISOString() });
    const distinctDaySlots: Array<{ start: string; end: string }> = [];
    const seenDays = new Set<string>();
    for (const s of page!.slots) {
      const day = s.start.slice(0, 10);
      if (!seenDays.has(day)) {
        seenDays.add(day);
        distinctDaySlots.push(s);
      }
    }
    expect(distinctDaySlots.length).toBeGreaterThanOrEqual(7);

    async function createHeldBooking(slotIdx: number, tag: string) {
      const slot = distinctDaySlots[slotIdx]!;
      const req = await bookingRequest(rt, o.orgSlug, o.depositType.slug, {
        startsAt: slot.start,
        name: `Guest ${tag}`,
        email: `${tag}@example.com`,
        timeZone: 'Asia/Ho_Chi_Minh',
      });
      expect(req).not.toBeNull();
      const row = await admin((c) =>
        c
          .query<{ id: string }>('SELECT id FROM ludy_crm.booking WHERE org_id = $1 AND email = $2 ORDER BY created_at DESC LIMIT 1', [
            o.orgId,
            `${tag}@example.com`,
          ])
          .then((r) => r.rows[0]!),
      );
      await worker.execute('crm.booking.confirm', { bookingId: row.id }, { actor: SYSTEM, orgId: o.orgId });
      const info = await rt.query<BookingDepositInfo>('crm.booking.deposit_info', { bookingId: row.id }, { actor: asUser(o.owner), orgId: o.orgId });
      return { bookingId: row.id, paymentCode: info.paymentCode!, slot };
    }

    // 1. Bank line staged FIRST, then paired Tingee intent becomes paid SECOND:
    //    MUST treat both refs as ONE single payment in deposit_info, sync, AND cancel_deposit_for_refund.
    const bPaired = await createHeldBooking(0, 'paired-order');
    const pairedBankId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_line
           (org_id, id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, bank_ref, dedupe_key, ambiguous)
         VALUES ($1, $2, $3, '1121', $4, 1, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $5, 250000, NULL, $6, false)`,
        [o.orgId, pairedBankId, o.legalEntityId, randomUUID(), `PAIR ${bPaired.paymentCode}`, `dedupe-${pairedBankId}`],
      ),
    );
    const syncBankFirst = await rt.execute<BookingDepositSyncMatchesResult>(
      'crm.booking.sync_deposit_matches',
      { bookingId: bPaired.bookingId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(syncBankFirst.proposed).toBe(1);

    // Paired live Tingee intent settles for the exact same payment.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.payment_collection_intent
           (org_id, id, legal_entity_id, provider, reference_kind, reference_id, amount, paid_amount, currency, status, description, qr_data, payment_url, paid_at)
         VALUES ($1, $2, $3, 'tingee', 'deposit', $4, 250000, 250000, 'VND', 'paid', 'Paired Tingee deposit', 'QR', 'https://pay.tingee.vn/pair', now())`,
        [o.orgId, randomUUID(), o.legalEntityId, bPaired.bookingId],
      ),
    );
    const pairedInfo = await rt.query<BookingDepositInfo>('crm.booking.deposit_info', { bookingId: bPaired.bookingId }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(pairedInfo.depositStatus).toBe('proposed');
    expect(pairedInfo.reviewCredits ?? []).toHaveLength(0);

    const pairedSync = await rt.execute<BookingDepositSyncMatchesResult>(
      'crm.booking.sync_deposit_matches',
      { bookingId: bPaired.bookingId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(pairedSync.needsReviewBookingIds ?? []).not.toContain(bPaired.bookingId);

    const pairedRefund = await rt.execute<BookingDepositInfo>(
      'crm.booking.cancel_deposit_for_refund',
      { bookingId: bPaired.bookingId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(pairedRefund.depositStatus).toBe('refund_marked');
    expect(pairedRefund.refundCredits).toHaveLength(1);
    expect(pairedRefund.refundCredits?.[0]?.amount).toBe('250000');

    // 2. Duplicate late transfers on `late_received` AND extra transfer arriving AFTER `refund_marked`:
    const bLateDup = await createHeldBooking(1, 'late-dup');
    await admin((c) =>
      c.query("UPDATE ludy_crm.booking SET deposit_expires_at = now() - interval '2 minutes' WHERE org_id = $1 AND id = $2", [
        o.orgId,
        bLateDup.bookingId,
      ]),
    );
    await worker.execute('crm.booking.expire_deposits', {}, { actor: SYSTEM, orgId: o.orgId });
    const lateLine1 = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_line
           (org_id, id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, bank_ref, dedupe_key, ambiguous)
         VALUES ($1, $2, $3, '1121', $4, 1, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $5, 250000, NULL, $6, false)`,
        [o.orgId, lateLine1, o.legalEntityId, randomUUID(), `LATE1 ${bLateDup.paymentCode}`, `dedupe-${lateLine1}`],
      ),
    );
    await rt.execute('crm.booking.sync_deposit_matches', { bookingId: bLateDup.bookingId }, { actor: asUser(o.owner), orgId: o.orgId });

    // Second transfer arrives while booking is `late_received`.
    const lateLine2 = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_line
           (org_id, id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, bank_ref, dedupe_key, ambiguous)
         VALUES ($1, $2, $3, '1121', $4, 2, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $5, 250000, NULL, $6, false)`,
        [o.orgId, lateLine2, o.legalEntityId, randomUUID(), `LATE2 ${bLateDup.paymentCode}`, `dedupe-${lateLine2}`],
      ),
    );
    const lateDupInfo = await rt.query<BookingDepositInfo>('crm.booking.deposit_info', { bookingId: bLateDup.bookingId }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(lateDupInfo.depositStatus).toBe('late_received');
    expect(lateDupInfo.reviewCredits?.some((c) => c.refId === lateLine2)).toBe(true);

    // resolve_late_deposit(mark_refund) MUST persist BOTH lateLine1 and lateLine2 in refundCredits!
    const lateMarked = await rt.execute<BookingDepositInfo>(
      'crm.booking.resolve_late_deposit',
      { bookingId: bLateDup.bookingId, action: 'mark_refund' },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(lateMarked.depositStatus).toBe('refund_marked');
    expect(lateMarked.refundCredits?.map((c) => c.refId).sort()).toEqual([lateLine1, lateLine2].sort());

    // Third transfer arrives AFTER refund_marked -> MUST still surface in deposit_info.reviewCredits AND sync.needsReviewBookingIds!
    const lateLine3 = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_line
           (org_id, id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, bank_ref, dedupe_key, ambiguous)
         VALUES ($1, $2, $3, '1121', $4, 3, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $5, 250000, NULL, $6, false)`,
        [o.orgId, lateLine3, o.legalEntityId, randomUUID(), `LATE3 ${bLateDup.paymentCode}`, `dedupe-${lateLine3}`],
      ),
    );
    const afterRefundInfo = await rt.query<BookingDepositInfo>(
      'crm.booking.deposit_info',
      { bookingId: bLateDup.bookingId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(afterRefundInfo.reviewCredits?.map((c) => c.refId)).toEqual([lateLine3]);
    const afterRefundSync = await rt.execute<BookingDepositSyncMatchesResult>(
      'crm.booking.sync_deposit_matches',
      { bookingId: bLateDup.bookingId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(afterRefundSync.needsReviewBookingIds).toContain(bLateDup.bookingId);

    // 3. Manual confirmation (`paid_source = 'manual'`) followed by original single exact bank transfer:
    //    MUST label it `manual_settlement_candidate` (NOT duplicate) and NOT flag in sync.needsReviewBookingIds.
    const bManualPaid = await createHeldBooking(2, 'manual-paid');
    await rt.execute('crm.booking.confirm_deposit', { bookingId: bManualPaid.bookingId, mode: 'manual' }, { actor: asUser(o.owner), orgId: o.orgId });
    const manualSettleLine = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_line
           (org_id, id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, bank_ref, dedupe_key, ambiguous)
         VALUES ($1, $2, $3, '1121', $4, 1, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $5, 250000, NULL, $6, false)`,
        [o.orgId, manualSettleLine, o.legalEntityId, randomUUID(), `SETTLE ${bManualPaid.paymentCode}`, `dedupe-${manualSettleLine}`],
      ),
    );
    const manualInfo = await rt.query<BookingDepositInfo>(
      'crm.booking.deposit_info',
      { bookingId: bManualPaid.bookingId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(manualInfo.reviewCredits).toHaveLength(1);
    expect(manualInfo.reviewCredits?.[0]?.reason).toBe('manual_settlement_candidate');
    expect(manualInfo.reviewCredit).toBeNull();
    const manualSync = await rt.execute<BookingDepositSyncMatchesResult>(
      'crm.booking.sync_deposit_matches',
      { bookingId: bManualPaid.bookingId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(manualSync.needsReviewBookingIds ?? []).not.toContain(bManualPaid.bookingId);

    // 4. Finance OFF manual late-payment path: expired holds can STILL be rebooked OR marked for refund manually by human staff!
    const bFinOffRebook = await createHeldBooking(3, 'finoff-rebook');
    const bFinOffRefund = await createHeldBooking(4, 'finoff-refund');
    await admin((c) =>
      c.query("UPDATE ludy_crm.booking SET deposit_expires_at = now() - interval '2 minutes' WHERE org_id = $1 AND id = ANY($2::uuid[])", [
        o.orgId,
        [bFinOffRebook.bookingId, bFinOffRefund.bookingId],
      ]),
    );
    await rt.execute('kernel.org.set_app', { module: 'finance', enabled: false }, { actor: asUser(o.owner), orgId: o.orgId });
    await worker.execute('crm.booking.expire_deposits', {}, { actor: SYSTEM, orgId: o.orgId });

    // System actor still rejected on manual late resolution!
    await expect(
      worker.execute(
        'crm.booking.resolve_late_deposit',
        { bookingId: bFinOffRebook.bookingId, action: 'rebook', mode: 'manual' },
        { actor: SYSTEM, orgId: o.orgId },
      ),
    ).rejects.toThrow();

    const finOffRebooked = await rt.execute<BookingDepositInfo>(
      'crm.booking.resolve_late_deposit',
      { bookingId: bFinOffRebook.bookingId, action: 'rebook', mode: 'manual' },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(finOffRebooked.bookingStatus).toBe('confirmed');
    expect(finOffRebooked.depositStatus).toBe('paid');
    expect(finOffRebooked.paidSource).toBe('manual');

    const finOffRefunded = await rt.execute<BookingDepositInfo>(
      'crm.booking.resolve_late_deposit',
      { bookingId: bFinOffRefund.bookingId, action: 'mark_refund', mode: 'manual' },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(finOffRefunded.bookingStatus).toBe('deposit_expired');
    expect(finOffRefunded.depositStatus).toBe('refund_marked');
    expect(finOffRefunded.proposedSource).toBe('manual');
    expect(finOffRefunded.paidAt).toBeNull();
  });

  it('pairs Tingee settlements across duplicates/partials/weekends, honors secondary refund_credits claims across bookings, and syncs paired dismissed refs with public SQL', async () => {
    const o = await seedOrg('pair-claim-dismiss');
    const from = new Date(Date.now() + 2 * 86_400_000);
    const to = new Date(from.getTime() + 25 * 86_400_000);
    const page = await bookingView(rt, o.orgSlug, o.depositType.slug, { from: from.toISOString(), to: to.toISOString() });
    const distinctDaySlots: Array<{ start: string; end: string }> = [];
    const seenDays = new Set<string>();
    for (const s of page!.slots) {
      const day = s.start.slice(0, 10);
      if (!seenDays.has(day)) {
        seenDays.add(day);
        distinctDaySlots.push(s);
      }
    }
    expect(distinctDaySlots.length).toBeGreaterThanOrEqual(7);

    async function createHeldBooking(slotIdx: number, tag: string) {
      const slot = distinctDaySlots[slotIdx]!;
      const req = await bookingRequest(rt, o.orgSlug, o.depositType.slug, {
        startsAt: slot.start,
        name: `Guest ${tag}`,
        email: `${tag}@example.com`,
        timeZone: 'Asia/Ho_Chi_Minh',
      });
      expect(req).not.toBeNull();
      const row = await admin((c) =>
        c
          .query<{ id: string }>('SELECT id FROM ludy_crm.booking WHERE org_id = $1 AND email = $2 ORDER BY created_at DESC LIMIT 1', [
            o.orgId,
            `${tag}@example.com`,
          ])
          .then((r) => r.rows[0]!),
      );
      await worker.execute('crm.booking.confirm', { bookingId: row.id }, { actor: SYSTEM, orgId: o.orgId });
      const info = await rt.query<BookingDepositInfo>('crm.booking.deposit_info', { bookingId: row.id }, { actor: asUser(o.owner), orgId: o.orgId });
      return { bookingId: row.id, paymentCode: info.paymentCode!, token: req!.token };
    }

    // 1. Real duplicate (1 paid Tingee intent + 2 matching bank lines):
    //    ONE bank line pairs with the Tingee intent, leaving ONLY 2 refund credits (I + B2, never 3).
    const bRealDup = await createHeldBooking(0, 'real-dup');
    const dupIntentId = randomUUID();
    const dupB1 = randomUUID();
    const dupB2 = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.payment_collection_intent
           (org_id, id, legal_entity_id, provider, reference_kind, reference_id, amount, paid_amount, currency, status, description, qr_data, payment_url, paid_at)
         VALUES ($1, $2, $3, 'tingee', 'deposit', $4, 250000, 250000, 'VND', 'paid', 'Dup Tingee', 'QR', 'https://pay.tingee.vn/rd', now())`,
        [o.orgId, dupIntentId, o.legalEntityId, bRealDup.bookingId],
      ),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_line
           (org_id, id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, bank_ref, dedupe_key, ambiguous)
         VALUES ($1, $2, $3, '1121', $4, 1, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $5, 250000, NULL, $6, false),
                ($1, $7, $3, '1121', $4, 2, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $8, 250000, NULL, $9, false)`,
        [o.orgId, dupB1, o.legalEntityId, randomUUID(), `RD1 ${bRealDup.paymentCode}`, `dedupe-${dupB1}`, dupB2, `RD2 ${bRealDup.paymentCode}`, `dedupe-${dupB2}`],
      ),
    );
    const realDupRefund = await rt.execute<BookingDepositInfo>(
      'crm.booking.cancel_deposit_for_refund',
      { bookingId: bRealDup.bookingId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(realDupRefund.depositStatus).toBe('refund_marked');
    expect(realDupRefund.refundCredits).toHaveLength(2);
    expect(realDupRefund.refundCredits?.some((c) => c.source === 'payment_collection' && c.refId === dupIntentId)).toBe(true);
    expect(realDupRefund.refundCredits?.filter((c) => c.source === 'bank_feed')).toHaveLength(1);

    // 2. Partial Tingee receipt (100k) + matching 100k bank settlement -> ONLY 1 refund credit of 100000 (not 200000).
    const bPartialPair = await createHeldBooking(1, 'partial-pair');
    const partialIntentId = randomUUID();
    const partialBankId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.payment_collection_intent
           (org_id, id, legal_entity_id, provider, reference_kind, reference_id, amount, paid_amount, currency, status, description, qr_data, payment_url, paid_at)
         VALUES ($1, $2, $3, 'tingee', 'deposit', $4, 250000, 100000, 'VND', 'partial', 'Partial Tingee', 'QR', 'https://pay.tingee.vn/pp', now())`,
        [o.orgId, partialIntentId, o.legalEntityId, bPartialPair.bookingId],
      ),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_line
           (org_id, id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, bank_ref, dedupe_key, ambiguous)
         VALUES ($1, $2, $3, '1121', $4, 1, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $5, 100000, NULL, $6, false)`,
        [o.orgId, partialBankId, o.legalEntityId, randomUUID(), `PP ${bPartialPair.paymentCode}`, `dedupe-${partialBankId}`],
      ),
    );
    const partialPairRefund = await rt.execute<BookingDepositInfo>(
      'crm.booking.cancel_deposit_for_refund',
      { bookingId: bPartialPair.bookingId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(partialPairRefund.depositStatus).toBe('refund_marked');
    expect(partialPairRefund.refundCredits).toHaveLength(1);
    expect(partialPairRefund.refundCredits?.[0]?.amount).toBe('100000');

    // 3. Weekend settlement (Tingee paid 3 days before bank value_date) -> paired cleanly as ONE payment (zero false duplicate warning after confirm).
    const bWeekend = await createHeldBooking(2, 'weekend-settle');
    const weekendIntentId = randomUUID();
    const weekendBankId = randomUUID();
    await admin((c) =>
      c.query("UPDATE ludy_crm.booking SET created_at = now() - interval '4 days' WHERE org_id = $1 AND id = $2", [o.orgId, bWeekend.bookingId]),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.payment_collection_intent
           (org_id, id, legal_entity_id, provider, reference_kind, reference_id, amount, paid_amount, currency, status, description, qr_data, payment_url, paid_at)
         VALUES ($1, $2, $3, 'tingee', 'deposit', $4, 250000, 250000, 'VND', 'paid', 'Weekend Tingee', 'QR', 'https://pay.tingee.vn/wk', now() - interval '3 days')`,
        [o.orgId, weekendIntentId, o.legalEntityId, bWeekend.bookingId],
      ),
    );
    await rt.execute('crm.booking.sync_deposit_matches', { bookingId: bWeekend.bookingId }, { actor: asUser(o.owner), orgId: o.orgId });
    await rt.execute('crm.booking.confirm_deposit', { bookingId: bWeekend.bookingId, mode: 'confirm_proposal' }, { actor: asUser(o.owner), orgId: o.orgId });
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_line
           (org_id, id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, bank_ref, dedupe_key, ambiguous)
         VALUES ($1, $2, $3, '1121', $4, 1, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $5, 250000, NULL, $6, false)`,
        [o.orgId, weekendBankId, o.legalEntityId, randomUUID(), `WK ${bWeekend.paymentCode}`, `dedupe-${weekendBankId}`],
      ),
    );
    const weekendInfo = await rt.query<BookingDepositInfo>('crm.booking.deposit_info', { bookingId: bWeekend.bookingId }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(weekendInfo.depositStatus).toBe('paid');
    expect(weekendInfo.reviewCredits ?? []).toHaveLength(0);

    // 4. Secondary credit stored in booking A's deposit_refund_credits (multi-code bank line) is treated as claimed on booking B.
    const bMultiA = await createHeldBooking(3, 'multi-a');
    const bMultiB = await createHeldBooking(4, 'multi-b');
    const primaryLineA = randomUUID();
    const sharedMultiLine = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_line
           (org_id, id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, bank_ref, dedupe_key, ambiguous)
         VALUES ($1, $2, $3, '1121', $4, 1, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $5, 120000, NULL, $6, false),
                ($1, $7, $3, '1121', $4, 2, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $8, 250000, NULL, $9, false)`,
        [
          o.orgId,
          primaryLineA,
          o.legalEntityId,
          randomUUID(),
          `PARTIAL A ${bMultiA.paymentCode}`,
          `dedupe-${primaryLineA}`,
          sharedMultiLine,
          `SHARED ${bMultiA.paymentCode} ${bMultiB.paymentCode}`,
          `dedupe-${sharedMultiLine}`,
        ],
      ),
    );
    const multiARefund = await rt.execute<BookingDepositInfo>(
      'crm.booking.cancel_deposit_for_refund',
      { bookingId: bMultiA.bookingId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(multiARefund.refundCredits?.map((c) => c.refId).sort()).toEqual([primaryLineA, sharedMultiLine].sort());
    // Booking B MUST NOT re-claim sharedMultiLine from booking A's deposit_refund_credits.
    await expect(
      rt.execute('crm.booking.cancel_deposit_for_refund', { bookingId: bMultiB.bookingId }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'BOOKING_DEPOSIT_LATE_MISSING' });
    const cancelledB = await rt.execute<{ bookingId: string; status: string }>(
      'crm.booking.cancel',
      { bookingId: bMultiB.bookingId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(cancelledB.status).toBe('cancelled');

    // 5. Dismissing a paired Tingee proposal persists deposit_dismissed_paired_ref_id so public bookingStatus AND send_deposit_reminder agree.
    const bDismissPair = await createHeldBooking(5, 'dismiss-pair');
    const dismissIntentId = randomUUID();
    const dismissBankId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.payment_collection_intent
           (org_id, id, legal_entity_id, provider, reference_kind, reference_id, amount, paid_amount, currency, status, description, qr_data, payment_url, paid_at)
         VALUES ($1, $2, $3, 'tingee', 'deposit', $4, 250000, 250000, 'VND', 'paid', 'Dismiss paired', 'QR', 'https://pay.tingee.vn/dp', now())`,
        [o.orgId, dismissIntentId, o.legalEntityId, bDismissPair.bookingId],
      ),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_line
           (org_id, id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, bank_ref, dedupe_key, ambiguous)
         VALUES ($1, $2, $3, '1121', $4, 1, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $5, 250000, NULL, $6, false)`,
        [o.orgId, dismissBankId, o.legalEntityId, randomUUID(), `DP ${bDismissPair.paymentCode}`, `dedupe-${dismissBankId}`],
      ),
    );
    await rt.execute('crm.booking.sync_deposit_matches', { bookingId: bDismissPair.bookingId }, { actor: asUser(o.owner), orgId: o.orgId });
    await rt.execute('crm.booking.dismiss_deposit_proposal', { bookingId: bDismissPair.bookingId }, { actor: asUser(o.owner), orgId: o.orgId });

    // Both public bookingStatus AND send_deposit_reminder see the hold as payable again (neither blocks on the dismissed pair)!
    const dismissedPublic = await bookingStatus(rt, o.orgSlug, o.depositType.slug, { token: bDismissPair.token });
    expect(dismissedPublic?.deposit?.vietQr).not.toBeNull();
    expect(Boolean(dismissedPublic?.deposit?.hasPartialCollection)).toBe(false);
    const dismissedRemind = await rt.execute<{ bookingId: string; mailId: string }>(
      'crm.booking.send_deposit_reminder',
      { bookingId: bDismissPair.bookingId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(dismissedRemind.mailId).toBeTruthy();

    // 6. Multi-partial Tingee (two 50k webhook transfers summing to 100k on intent + two 50k settlement bank lines + one extra 50k bank line):
    // pairs the two 50k settlement lines with the 100k Tingee intent, preserving only the 3rd extra 50k bank line (150k total, NOT 250k).
    const bMultiPartial = await createHeldBooking(6, 'multi-partial');
    const mpIntentId = randomUUID();
    const mpWh1 = randomUUID();
    const mpWh2 = randomUUID();
    const mpLine1 = randomUUID();
    const mpLine2 = randomUUID();
    const mpLineExtra = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.payment_collection_intent
           (org_id, id, legal_entity_id, provider, reference_kind, reference_id, amount, paid_amount, currency, status, description, qr_data, payment_url, paid_at)
         VALUES ($1, $2, $3, 'tingee', 'deposit', $4, 250000, 100000, 'VND', 'partial', 'Multi partial', 'QR', 'https://pay.tingee.vn/mp', now())`,
        [o.orgId, mpIntentId, o.legalEntityId, bMultiPartial.bookingId],
      ),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.payment_collection_webhook_event
           (org_id, id, legal_entity_id, provider, external_tx_id, intent_id, reference_id, amount, currency, paid_at, signature_sha512, raw_payload, processing_status)
         VALUES ($1, $2, $3, 'tingee', $4, $5, $6, 50000, 'VND', now(), repeat('a', 128), '{}'::jsonb, 'matched'),
                ($1, $7, $3, 'tingee', $8, $5, $6, 50000, 'VND', now(), repeat('b', 128), '{}'::jsonb, 'matched')`,
        [o.orgId, mpWh1, o.legalEntityId, `tx-${mpWh1}`, mpIntentId, bMultiPartial.bookingId, mpWh2, `tx-${mpWh2}`],
      ),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_line
           (org_id, id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, bank_ref, dedupe_key, ambiguous)
         VALUES ($1, $2, $3, '1121', $4, 1, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $5, 50000, NULL, $6, false),
                ($1, $7, $3, '1121', $4, 2, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $5, 50000, NULL, $8, false),
                ($1, $9, $3, '1121', $4, 3, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $5, 50000, NULL, $10, false)`,
        [
          o.orgId,
          mpLine1,
          o.legalEntityId,
          randomUUID(),
          `MP ${bMultiPartial.paymentCode}`,
          `dedupe-${mpLine1}`,
          mpLine2,
          `dedupe-${mpLine2}`,
          mpLineExtra,
          `dedupe-${mpLineExtra}`,
        ],
      ),
    );
    const mpRefund = await rt.execute<BookingDepositInfo>(
      'crm.booking.cancel_deposit_for_refund',
      { bookingId: bMultiPartial.bookingId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(mpRefund.depositStatus).toBe('refund_marked');
    expect(mpRefund.refundCredits).toHaveLength(2);
    expect(mpRefund.refundCredits?.map((c) => ({ source: c.source, amount: c.amount })).sort((a, b) => a.source.localeCompare(b.source))).toEqual([
      { source: 'bank_feed', amount: '50000' },
      { source: 'payment_collection', amount: '100000' },
    ]);
  });

  it('keeps booking deposit partial-payment guards active in booking_status, booking_manage_view, and bookingExpireDeposits when Finance is off (#12537)', async () => {
    const o = await seedOrg('finance-off-guard');
    const from = new Date(Date.now() + 3 * 86_400_000);
    const to = new Date(from.getTime() + 14 * 86_400_000);
    const page = await bookingView(rt, o.orgSlug, o.depositType.slug, { from: from.toISOString(), to: to.toISOString() });
    expect(page).not.toBeNull();
    expect(page!.slots.length).toBeGreaterThanOrEqual(3);

    const firstSlotMs = Date.parse(page!.slots[0]!.start);
    const nextDaySlot = page!.slots.find((s) => Date.parse(s.start) - firstSlotMs >= 48 * 3_600_000);
    expect(nextDaySlot).toBeDefined();
    const chosenSlots = [page!.slots[0]!, page!.slots[1]!, nextDaySlot!];

    const makeHold = async (slotIdx: number, suffix: string) => {
      const req = await bookingRequest(rt, o.orgSlug, o.depositType.slug, {
        startsAt: chosenSlots[slotIdx]!.start,
        name: `Visitor ${suffix}`,
        email: `visitor-${suffix}@example.com`,
        timeZone: 'Asia/Ho_Chi_Minh',
      });
      expect(req).not.toBeNull();
      const bookingId = await admin((c) =>
        c
          .query<{ id: string }>('SELECT id FROM ludy_crm.booking WHERE org_id = $1 AND email = $2 ORDER BY created_at DESC LIMIT 1', [
            o.orgId,
            `visitor-${suffix}@example.com`,
          ])
          .then((r) => r.rows[0]!.id),
      );
      await worker.execute('crm.booking.confirm', { bookingId }, { actor: SYSTEM, orgId: o.orgId });
      const st = await bookingStatus(rt, o.orgSlug, o.depositType.slug, { token: req!.token });
      expect(st?.status).toBe('awaiting_deposit');
      const manageToken = await admin(async (c) => {
        await c.query('BEGIN');
        await c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [o.orgId]);
        const r = await c.query<{ tok: string | null }>('SELECT ludy_crm.booking_manage_token($1::uuid) AS tok', [bookingId]);
        await c.query('ROLLBACK');
        return r.rows[0]!.tok!;
      });
      expect(manageToken).toBeTruthy();
      return { bookingId, token: req!.token, manageToken, paymentCode: st!.deposit!.paymentCode! };
    };

    const bPartial = await makeHold(0, 'fin-off-partial');
    const bBank = await makeHold(1, 'fin-off-bank');
    const bUnpaid = await makeHold(2, 'fin-off-unpaid');

    // Seed a live Tingee partial payment on bPartial and a bank-feed credit on bBank while Finance is on.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.payment_collection_intent
           (org_id, id, legal_entity_id, provider, reference_kind, reference_id, amount, paid_amount, currency, status, description, qr_data, payment_url)
         VALUES ($1, $2, $3, 'tingee', 'deposit', $4, 250000, 100000, 'VND', 'partial', 'Partial before finance off', 'QR_HIDDEN', 'https://pay.tingee.vn/fo')`,
        [o.orgId, randomUUID(), o.legalEntityId, bPartial.bookingId],
      ),
    );
    const bankLineId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_line
           (org_id, id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, bank_ref, dedupe_key, ambiguous)
         VALUES ($1, $2, $3, '1121', $4, 1, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $5, 100000, NULL, $6, false)`,
        [o.orgId, bankLineId, o.legalEntityId, randomUUID(), `DAT COC ${bBank.paymentCode}`, `dedupe-${bankLineId}`],
      ),
    );

    // Turn Finance OFF for the org mid-hold.
    await admin((c) => c.query("UPDATE ludy_kernel.tenant SET apps_off = ARRAY['finance'] WHERE org_id = $1", [o.orgId]));

    // 1. booking_status and booking_manage_view must STILL hide bankNote / vietQr / paymentCollection for bPartial and bBank.
    const stPartial = await bookingStatus(rt, o.orgSlug, o.depositType.slug, { token: bPartial.token });
    expect(stPartial?.deposit?.hasPartialCollection).toBe(true);
    expect(stPartial?.deposit?.bankNote).toBeNull();
    expect(stPartial?.deposit?.vietQr).toBeNull();
    expect(stPartial?.deposit?.paymentCollection).toBeNull();

    const mgPartial = await bookingManageView(rt, o.orgSlug, o.depositType.slug, { manage: bPartial.manageToken });
    expect(mgPartial?.deposit?.hasPartialCollection).toBe(true);
    expect(mgPartial?.deposit?.bankNote).toBeNull();
    expect(mgPartial?.deposit?.vietQr).toBeNull();
    expect(mgPartial?.deposit?.paymentCollection).toBeNull();

    const stBank = await bookingStatus(rt, o.orgSlug, o.depositType.slug, { token: bBank.token });
    expect(stBank?.deposit?.hasPartialCollection).toBe(true);
    expect(stBank?.deposit?.bankNote).toBeNull();

    const mgBank = await bookingManageView(rt, o.orgSlug, o.depositType.slug, { manage: bBank.manageToken });
    expect(mgBank?.deposit?.hasPartialCollection).toBe(true);
    expect(mgBank?.deposit?.bankNote).toBeNull();

    // Unpaid hold with Finance off still shows manual bankNote (no VietQR/paymentCollection).
    const stUnpaid = await bookingStatus(rt, o.orgSlug, o.depositType.slug, { token: bUnpaid.token });
    expect(Boolean(stUnpaid?.deposit?.hasPartialCollection)).toBe(false);
    expect(stUnpaid?.deposit?.bankNote).toContain('0071009998888');
    expect(stUnpaid?.deposit?.vietQr).toBeNull();
    expect(stUnpaid?.deposit?.paymentCollection).toBeNull();

    // Staff deposit info panel hides bankNote and flags hasPartialCollection on bPartial even with Finance off.
    const staffPartial = await rt.query<BookingDepositInfo>(
      'crm.booking.deposit_info',
      { bookingId: bPartial.bookingId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(staffPartial.hasPartialCollection).toBe(true);
    expect(staffPartial.bankNote).toBeNull();

    // Staff cannot send a payment reminder, draft a reminder, or plain-cancel bPartial while Finance is off.
    await expect(
      rt.execute('crm.booking.send_deposit_reminder', { bookingId: bPartial.bookingId }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toThrow();
    await expect(
      rt.query('crm.booking.deposit_reminder_source', { bookingId: bPartial.bookingId }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toThrow();
    await expect(
      rt.execute('crm.booking.cancel', { bookingId: bPartial.bookingId }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toThrow();

    // Branch-scoped member restricted to a non-default legal entity gets NULL (fail-closed) from
    // booking_deposit_has_collection, so deposit_info hides bankNote and reminder/cancel are refused.
    const branchMember = await upsertIdentity(db, {
      issuer: 'inv-booking-dep-12388',
      subject: `branch-member-${randomUUID()}`,
      email: `branch-${randomUUID().slice(0, 8)}@inv-dep.test`,
      name: 'Nhân viên chi nhánh',
    });
    const branchEntityId = await admin((c) =>
      c
        .query<{ id: string }>(
          "INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhanh 2', 'branch', $2) RETURNING id",
          [o.orgId, o.owner],
        )
        .then((r) => r.rows[0]!.id),
    );
    await admin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [o.orgId, branchMember]);
      await c.query(
        "INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)",
        [o.orgId, branchMember, branchEntityId, o.owner],
      );
      // Make branchMember the host on the deposit event type so host checks pass and only the Finance-off guard decides.
      await c.query(
        `UPDATE ludy_crm.event_type SET host_user_id = $3::uuid WHERE org_id = $1 AND id = $2`,
        [o.orgId, o.depositType.id, branchMember],
      );
    });
    const branchClient = await pool!.connect();
    try {
      await branchClient.query('BEGIN');
      await enterUser(branchClient, branchMember, o.orgId);
      const res = await branchClient.query<{ collected: boolean | null }>(
        'SELECT ludy_crm.booking_deposit_has_collection($1::uuid, $2::uuid) AS collected',
        [o.orgId, bPartial.bookingId],
      );
      expect(res.rows[0]?.collected).toBeNull();
    } finally {
      await branchClient.query('ROLLBACK').catch(() => undefined);
      branchClient.release();
    }
    const branchInfo = await rt.query<BookingDepositInfo>(
      'crm.booking.deposit_info',
      { bookingId: bPartial.bookingId },
      { actor: asUser(branchMember), orgId: o.orgId },
    );
    expect(branchInfo.bankNote).toBeNull();
    await expect(
      rt.execute('crm.booking.send_deposit_reminder', { bookingId: bPartial.bookingId }, { actor: asUser(branchMember), orgId: o.orgId }),
    ).rejects.toThrow();
    await expect(
      rt.query('crm.booking.deposit_reminder_source', { bookingId: bPartial.bookingId }, { actor: asUser(branchMember), orgId: o.orgId }),
    ).rejects.toThrow();
    await expect(
      rt.execute('crm.booking.cancel', { bookingId: bPartial.bookingId }, { actor: asUser(branchMember), orgId: o.orgId }),
    ).rejects.toThrow();

    // 2. Backdate deposit_expires_at on all three holds and run bookingExpireDeposits with Finance off.
    await admin((c) =>
      c.query(
        `UPDATE ludy_crm.booking
            SET deposit_expires_at = now() - interval '5 minutes'
          WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [o.orgId, [bPartial.bookingId, bBank.bookingId, bUnpaid.bookingId]],
      ),
    );
    const exp = await worker.execute<{ expired: number; bookingIds: string[] }>(
      'crm.booking.expire_deposits',
      {},
      { actor: SYSTEM, orgId: o.orgId },
    );
    expect(exp.bookingIds).toContain(bUnpaid.bookingId);
    expect(exp.bookingIds).not.toContain(bPartial.bookingId);
    expect(exp.bookingIds).not.toContain(bBank.bookingId);

    const states = await admin((c) =>
      c
        .query<{ id: string; status: string; deposit_status: string }>(
          'SELECT id, status, deposit_status FROM ludy_crm.booking WHERE org_id = $1 AND id = ANY($2::uuid[])',
          [o.orgId, [bPartial.bookingId, bBank.bookingId, bUnpaid.bookingId]],
        )
        .then((r) => new Map(r.rows.map((row) => [row.id, row]))),
    );
    expect(states.get(bPartial.bookingId)).toMatchObject({ status: 'awaiting_deposit', deposit_status: 'pending' });
    expect(states.get(bBank.bookingId)).toMatchObject({ status: 'awaiting_deposit', deposit_status: 'pending' });
    expect(states.get(bUnpaid.bookingId)).toMatchObject({ status: 'deposit_expired', deposit_status: 'expired' });
  });
});
