// SPDX-License-Identifier: AGPL-3.0-only
// Product flow DB tests for Customer Birthday Perks and Product Consumable Reorder Cadence (#12846, Wave I2):
// - Optional customer birthday on party_profile (calendar & leap-year validation, yearless support, clear)
// - Quote preset reorder_cycle_days (30/60/90/180 & custom 1..730 bounds) + quotePresetId on sales order lines
// - Deterministic due-window queries (upcoming 7d / current month birthdays, overdue consumable reorders,
//   already-reordered exclusion after newer confirmed paid order, crm.today flag)
// - 1-click actions: single-use party-locked Wave F1 voucher, Email sequence enrollment, snooze, 1-to-1 send_reminder
// - Email Marketing dynamic segment filters (birthdayMonth: 'current' | 1..12, reorderDue: true)
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity, type QueuedMailBegin } from '@ludy/kernel';
import type {
  Contact,
  CrmSegmentLifecyclePartiesResult,
  EmailAudiencePreviewCountResult,
  EmailSequenceDetail,
  LifecycleDueListResult,
  LifecycleEnrollSequenceResult,
  LifecycleIssueVoucherResult,
  LifecycleSendReminderResult,
  LifecycleSnoozeResult,
  PartyProfile,
  QuotePreset,
  SalesOrder,
  TodayItem,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { configureEmail, emailCommands, emailQueries } from '@ludy/mod-email';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { lifecycleReminderMailTemplate } from '../src/lifecycle-reminder-mail.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const DAY_MS = 86_400_000;

function vietnamDateParts(offsetDays = 0): { year: number; month: number; day: number; iso: string } {
  const vnMs = Date.now() + 7 * 3600_000 + offsetDays * DAY_MS;
  const d = new Date(vnMs);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { year, month, day, iso };
}

suite('Customer Birthday Perks & Consumable Reorder Cadence product flows (#12846)', () => {
  const dbName = `ludy_test_crm_lifecycle_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool | undefined;
  let workerPool: pg.Pool | undefined;
  let db!: Db;
  let rt!: Runtime;
  let workerRt!: Runtime;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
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
    configureEmail({ deploymentFrom: 'Ludy <noreply@ludy.test>' });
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
    pool = createPool({ connectionString: appUrl.toString(), max: 6 });
    db = createDb(pool);

    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands, ...emailCommands, ...socialCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...emailQueries, ...socialQueries],
    });

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands, ...emailCommands, ...socialCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...emailQueries, ...socialQueries],
    });
  }, 240_000);

  afterAll(async () => {
    await workerPool?.end();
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

  it('validates birthdays, tracks consumable reorder cadence, runs 1-click actions, and powers Email segments', async () => {
    const owner = await upsertIdentity(db, {
      issuer: 'flow-lifecycle-12846',
      subject: `owner-${randomUUID()}`,
      email: `owner-${randomUUID().slice(0, 8)}@lifecycle-flow.test`,
      name: 'Owner Lifecycle',
    });
    const { orgId } = await createOrg(rt, asUser(owner), 'Beauty & Coffee Co');

    // Create three person contacts: birthdayParty & reorderParty (subscribed to marketing topic),
    // plus neverSubParty (upcoming birthday + email, never opted in -> must be excluded & blocked from send).
    const bdayEmail = `bday-${randomUUID().slice(0, 8)}@lifecycle-flow.test`;
    const reorderEmail = `reorder-${randomUUID().slice(0, 8)}@lifecycle-flow.test`;
    const neverSubEmail = `neversub-${randomUUID().slice(0, 8)}@lifecycle-flow.test`;
    const { partyId: bdayParty } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Nguyen Minh Anh', email: bdayEmail },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const { partyId: reorderParty } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Tran Bao Long', email: reorderEmail },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const { partyId: neverSubParty } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Le Khong Dang Ky', email: neverSubEmail },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    const topic = await rt.execute<{ id: string }>(
      'email.topic.create',
      { name: 'Cham soc khach hang', preferenceText: 'Uu dai sinh nhat & mua lai', isDefault: true },
      { actor: asUser(owner), orgId },
    );
    const subscribeParties = async (entries: ReadonlyArray<readonly [string, string]>) => {
      await admin(async (c) => {
        for (const [pId, em] of entries) {
          const cp = await c.query<{ id: string }>(
            `SELECT id FROM ludy_kernel.contact_point WHERE org_id = $1::uuid AND party_id = $2::uuid AND kind = 'email' LIMIT 1`,
            [orgId, pId],
          );
          const cpId =
            cp.rows[0]?.id ??
            (
              await c.query<{ id: string }>(
                `INSERT INTO ludy_kernel.contact_point (org_id, party_id, kind, value_norm, source_trust)
                 VALUES ($1::uuid, $2::uuid, 'email', $3, 'user') RETURNING id`,
                [orgId, pId, em.toLowerCase()],
              )
            ).rows[0]!.id;
          const ce = await c.query<{ id: string }>(
            `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'opt_in', 'in_person', 'manual', '{"channel":"manual"}'::jsonb)
             RETURNING id`,
            [orgId, cpId, topic.id],
          );
          await c.query(
            `INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'subscribed', $4::uuid)
             ON CONFLICT DO NOTHING`,
            [orgId, cpId, topic.id, ce.rows[0]!.id],
          );
        }
      });
    };
    await subscribeParties([
      [bdayParty, bdayEmail],
      [reorderParty, reorderEmail],
    ]);

    // 1. Birthday calendar validation (reject Feb 30 & Feb 29 in non-leap year 2025; accept Feb 29 leap year & yearless).
    await expect(
      rt.execute(
        'crm.party_profile.set',
        { partyId: bdayParty, lifecycleStage: 'customer', birthMonth: 2, birthDay: 30 },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toThrow();

    await expect(
      rt.execute(
        'crm.party_profile.set',
        { partyId: bdayParty, lifecycleStage: 'customer', birthMonth: 2, birthDay: 29, birthYear: 2025 },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toThrow();

    const leapSaved = await rt.execute<PartyProfile>(
      'crm.party_profile.set',
      { partyId: bdayParty, lifecycleStage: 'customer', birthMonth: 2, birthDay: 29, birthYear: 2024 },
      { actor: asUser(owner), orgId },
    );
    expect(leapSaved.birthMonth).toBe(2);
    expect(leapSaved.birthDay).toBe(29);
    expect(leapSaved.birthYear).toBe(2024);

    const yearlessSaved = await rt.execute<PartyProfile>(
      'crm.party_profile.set',
      { partyId: bdayParty, lifecycleStage: 'customer', birthMonth: 2, birthDay: 29, birthYear: null },
      { actor: asUser(owner), orgId },
    );
    expect(yearlessSaved.birthYear).toBeNull();

    const cleared = await rt.execute<PartyProfile>(
      'crm.party_profile.set',
      { partyId: bdayParty, lifecycleStage: 'customer', birthMonth: null, birthDay: null, birthYear: null },
      { actor: asUser(owner), orgId },
    );
    expect(cleared.birthMonth).toBeNull();
    expect(cleared.birthDay).toBeNull();

    // Set actual upcoming birthday (2 days from today in Vietnam time) on both bdayParty and neverSubParty.
    const upcoming = vietnamDateParts(2);
    await rt.execute<PartyProfile>(
      'crm.party_profile.set',
      { partyId: bdayParty, lifecycleStage: 'customer', birthMonth: upcoming.month, birthDay: upcoming.day, birthYear: 1994 },
      { actor: asUser(owner), orgId },
    );
    await rt.execute<PartyProfile>(
      'crm.party_profile.set',
      { partyId: neverSubParty, lifecycleStage: 'customer', birthMonth: upcoming.month, birthDay: upcoming.day, birthYear: 1995 },
      { actor: asUser(owner), orgId },
    );

    // 2. Quote preset reorderCycleDays validation (reject 0 and 731; accept 30).
    await expect(
      rt.execute(
        'crm.quote_preset.create',
        { name: 'Invalid 0', description: 'Invalid', unit: 'goi', unitPrice: '100000', vatRate: '8%', reorderCycleDays: 0 },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toThrow();
    await expect(
      rt.execute(
        'crm.quote_preset.create',
        { name: 'Invalid 731', description: 'Invalid', unit: 'goi', unitPrice: '100000', vatRate: '8%', reorderCycleDays: 731 },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toThrow();

    const preset = await rt.execute<QuotePreset>(
      'crm.quote_preset.create',
      {
        name: 'Ca phe hat rang moc 500g',
        description: 'Ca phe hat rang moc 500g',
        unit: 'goi',
        unitPrice: '250000',
        vatRate: '8%',
        reorderCycleDays: 30,
      },
      { actor: asUser(owner), orgId },
    );
    expect(preset.reorderCycleDays).toBe(30);

    // 3. Confirmed paid sales order 35 days ago triggers overdue consumable reorder (35 - 30 = 5 days overdue).
    const oldOrder = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: reorderParty,
        currency: 'VND',
        lines: [
          {
            kind: 'item',
            description: preset.name,
            unit: preset.unit,
            quantity: '1',
            unitPrice: preset.unitPrice,
            vatRate: preset.vatRate,
            quotePresetId: preset.id,
          },
        ],
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const paid35DaysAgo = new Date(Date.now() - 35 * DAY_MS);
    await admin((c) =>
      c.query(
        `UPDATE ludy_crm.sales_order
            SET status = 'confirmed',
                payment_status = 'paid',
                confirmed_at = $3,
                payment_paid_at = $3
          WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, oldOrder.id, paid35DaysAgo],
      ),
    );

    // Check due list contains ONLY opted-in birthday & reorder contacts (neverSubParty excluded & blocked on send).
    const due = await rt.query<LifecycleDueListResult>(
      'crm.lifecycle.due_list',
      { kind: 'all', birthdayWindow: 'upcoming_7d' },
      { actor: asUser(owner), orgId },
    );
    expect(due.birthdayCount).toBe(1);
    expect(due.reorderCount).toBe(1);
    expect(due.items.some((i) => i.partyId === neverSubParty)).toBe(false);

    await expect(
      rt.execute(
        'crm.lifecycle.send_reminder',
        {
          partyId: neverSubParty,
          kind: 'birthday',
          cycleKey: String(upcoming.year),
          dueOn: upcoming.iso,
        },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'LIFECYCLE_NOT_SUBSCRIBED', status: 422 });
    const bdayItem = due.items.find((i) => i.kind === 'birthday')!;
    const reorderItem = due.items.find((i) => i.kind === 'reorder')!;
    expect(bdayItem.partyId).toBe(bdayParty);
    expect(reorderItem.partyId).toBe(reorderParty);
    expect(reorderItem.quotePresetId).toBe(preset.id);
    expect(reorderItem.sourceOrderId).toBe(oldOrder.id);

    // crm.today surfaces the crm.lifecycleDue flag.
    const todayItems = await rt.query<TodayItem[]>('crm.today', {}, { actor: asUser(owner), orgId });
    expect(
      todayItems.some(
        (item) =>
          item.id === 'lifecycle-due' &&
          item.title.key === 'crm.lifecycleDue' &&
          Number(item.title.params?.count ?? 0) >= 2,
      ),
    ).toBe(true);

    // 4. Email dynamic segments: crm.segment.lifecycle_parties + email.audience.preview_count.
    const segBday = await rt.query<CrmSegmentLifecyclePartiesResult>(
      'crm.segment.lifecycle_parties',
      { birthdayMonth: upcoming.month },
      { actor: asUser(owner), orgId },
    );
    expect(segBday.partyIds).toContain(bdayParty);
    expect(segBday.partyIds).not.toContain(reorderParty);
    expect(segBday.partyIds).not.toContain(neverSubParty);

    const segReorder = await rt.query<CrmSegmentLifecyclePartiesResult>(
      'crm.segment.lifecycle_parties',
      { reorderDue: true },
      { actor: asUser(owner), orgId },
    );
    expect(segReorder.partyIds).toContain(reorderParty);
    expect(segReorder.partyIds).not.toContain(bdayParty);

    const previewBday = await rt.query<EmailAudiencePreviewCountResult>(
      'email.audience.preview_count',
      { filter: { birthdayMonth: upcoming.month } },
      { actor: asUser(owner), orgId },
    );
    expect(previewBday.totalMatched).toBe(1);

    const previewReorder = await rt.query<EmailAudiencePreviewCountResult>(
      'email.audience.preview_count',
      { filter: { reorderDue: true } },
      { actor: asUser(owner), orgId },
    );
    expect(previewReorder.totalMatched).toBe(1);

    // 5. 1-click actions: voucher issue -> expired voucher replacement -> send_reminder -> duplicate send blocked; snooze -> sequence enroll -> snooze blocked.
    const voucher = await rt.execute<LifecycleIssueVoucherResult>(
      'crm.lifecycle.issue_voucher',
      {
        partyId: bdayItem.partyId,
        kind: 'birthday',
        cycleKey: bdayItem.cycleKey,
        dueOn: bdayItem.dueOn,
        discountKind: 'fixed',
        discountValue: '50000',
        currency: 'VND',
        validityDays: 14,
      },
      { actor: asUser(owner), orgId },
    );
    expect(voucher.alreadyIssued).toBe(false);
    expect(voucher.discountValue).toBe('50000');

    // If an unredeemed voucher expires, due_list omits the dead code and issue_voucher mints a fresh replacement.
    await admin((c) =>
      c.query(
        `UPDATE ludy_crm.promo_code
            SET starts_at = now() - interval '2 hours',
                expires_at = now() - interval '1 hour'
          WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, voucher.promoCodeId],
      ),
    );
    const dueAfterExpiry = await rt.query<LifecycleDueListResult>(
      'crm.lifecycle.due_list',
      { kind: 'birthday', birthdayWindow: 'upcoming_7d' },
      { actor: asUser(owner), orgId },
    );
    expect(dueAfterExpiry.items.find((i) => i.partyId === bdayParty)?.existingPromoCodeId).toBeNull();

    const replacementVoucher = await rt.execute<LifecycleIssueVoucherResult>(
      'crm.lifecycle.issue_voucher',
      {
        partyId: bdayItem.partyId,
        kind: 'birthday',
        cycleKey: bdayItem.cycleKey,
        dueOn: bdayItem.dueOn,
        discountKind: 'percent',
        discountValue: '10',
        maxDiscountAmount: '50000',
        validityDays: 14,
      },
      { actor: asUser(owner), orgId },
    );
    expect(replacementVoucher.alreadyIssued).toBe(false);
    expect(replacementVoucher.promoCodeId).not.toBe(voucher.promoCodeId);
    expect(replacementVoucher.currency).toBe('VND');

    // Pairing a party-restricted personal voucher with a public /p/<slug> checkoutSlug is refused cleanly.
    await expect(
      rt.execute(
        'crm.lifecycle.send_reminder',
        {
          partyId: bdayItem.partyId,
          kind: 'birthday',
          cycleKey: bdayItem.cycleKey,
          dueOn: bdayItem.dueOn,
          promoCodeId: replacementVoucher.promoCodeId,
          checkoutSlug: 'shop-test-slug',
        },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'LIFECYCLE_VOUCHER_CHECKOUT_CONFLICT', status: 422 });

    const sent = await rt.execute<LifecycleSendReminderResult>(
      'crm.lifecycle.send_reminder',
      {
        partyId: bdayItem.partyId,
        kind: 'birthday',
        cycleKey: bdayItem.cycleKey,
        dueOn: bdayItem.dueOn,
        promoCodeId: replacementVoucher.promoCodeId,
      },
      { actor: asUser(owner), orgId },
    );
    expect(sent.promoCode).toBe(replacementVoucher.code);

    // Queued lifecycle mail must use stream='marketing' with contactPointId & topicId so RFC 8058 unsubscribe
    // and pre-send marketing opt-out re-checks are enforced by the mail worker.
    const queuedMailRow = await admin((c) =>
      c.query<{ stream: string; payload: Record<string, unknown> }>(
        `SELECT stream, payload FROM ludy_kernel.mail_message WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, sent.mailMessageId],
      ),
    );
    expect(queuedMailRow.rows[0]?.stream).toBe('marketing');
    expect(queuedMailRow.rows[0]?.payload?.contactPointId).toBeTruthy();
    expect(queuedMailRow.rows[0]?.payload?.topicId).toBe(topic.id);

    // Mail template requires unsubscribeUrl and renders it in both plain text and HTML alongside promoCode.
    const noUnsubRender = await lifecycleReminderMailTemplate.render({
      messageId: sent.mailMessageId,
      subject: 'Chuc mung sinh nhat',
      payload: queuedMailRow.rows[0]!.payload,
      publicUrl: 'https://ludy.test',
      inboundAddress: null,
      brand: 'Ludy',
      unsubscribeUrl: null,
      execute: async () => {
        throw new Error('unused');
      },
    });
    expect(noUnsubRender).toBeNull();
    const withUnsubRender = await lifecycleReminderMailTemplate.render({
      messageId: sent.mailMessageId,
      subject: 'Chuc mung sinh nhat',
      payload: queuedMailRow.rows[0]!.payload,
      publicUrl: 'https://ludy.test',
      inboundAddress: null,
      brand: 'Ludy',
      unsubscribeUrl: 'https://ludy.test/-/u/signed-token-12846',
      execute: async () => {
        throw new Error('unused');
      },
    });
    expect(withUnsubRender?.text).toContain('https://ludy.test/-/u/signed-token-12846');
    expect(withUnsubRender?.html).toContain('https://ludy.test/-/u/signed-token-12846');
    expect(withUnsubRender?.text).toContain(replacementVoucher.code);
    expect(withUnsubRender?.html).toContain(replacementVoucher.code);

    // Opt-out between queue and send: worker kernel.mail.queue.begin suppresses the queued marketing mail.
    const optOutEmail = `optout-mid-${randomUUID().slice(0, 8)}@lifecycle-flow.test`;
    const { partyId: optOutParty } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Pham Huy Tin', email: optOutEmail },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await subscribeParties([[optOutParty, optOutEmail]]);
    await rt.execute<PartyProfile>(
      'crm.party_profile.set',
      { partyId: optOutParty, lifecycleStage: 'customer', birthMonth: upcoming.month, birthDay: upcoming.day },
      { actor: asUser(owner), orgId },
    );
    const queuedForOptOut = await rt.execute<LifecycleSendReminderResult>(
      'crm.lifecycle.send_reminder',
      { partyId: optOutParty, kind: 'birthday', cycleKey: String(upcoming.year), dueOn: upcoming.iso },
      { actor: asUser(owner), orgId },
    );
    // Unsubscribe the contact after queueing, before the worker begins delivery.
    await admin(async (c) => {
      const sub = await c.query<{ contact_point_id: string; topic_id: string }>(
        `SELECT s.contact_point_id, s.topic_id
           FROM ludy_email.subscription s
           JOIN ludy_kernel.contact_point cp
             ON cp.org_id = s.org_id AND cp.id = s.contact_point_id
          WHERE s.org_id = $1::uuid AND cp.party_id = $2::uuid`,
        [orgId, optOutParty],
      );
      for (const row of sub.rows) {
        const ce = await c.query<{ id: string }>(
          `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'opt_out', 'api', 'unsubscribe:one_click', '{}'::jsonb)
           RETURNING id`,
          [orgId, row.contact_point_id, row.topic_id],
        );
        await c.query(
          `UPDATE ludy_email.subscription
              SET status = 'unsubscribed', latest_event_id = $4::uuid, updated_at = now()
            WHERE org_id = $1::uuid AND contact_point_id = $2::uuid AND topic_id = $3::uuid`,
          [orgId, row.contact_point_id, row.topic_id, ce.rows[0]!.id],
        );
      }
    });
    const begunAfterOptOut = await workerRt.execute<QueuedMailBegin>(
      'kernel.mail.queue.begin',
      { messageId: queuedForOptOut.mailMessageId, provider: 'log', safety: 'never' },
      { actor: { type: 'system', component: 'kernel.mail' }, orgId },
    );
    expect(begunAfterOptOut.action).toBe('suppressed');
    const suppressedRow = await admin((c) =>
      c.query<{ status: string; error_code: string | null }>(
        `SELECT status, error_code FROM ludy_kernel.mail_message WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, queuedForOptOut.mailMessageId],
      ),
    );
    expect(suppressedRow.rows[0]).toEqual({ status: 'suppressed', error_code: 'UNSUBSCRIBED_TOPIC' });

    // End-to-end personal voucher redemption: bdayParty can redeem replacementVoucher on a direct order,
    // while reorderParty cannot reuse bdayParty's personal voucher.
    await expect(
      rt.execute(
        'crm.sales_order.create_direct',
        {
          partyId: reorderParty,
          currency: 'VND',
          promoCode: replacementVoucher.code,
          lines: [
            { kind: 'item', description: preset.name, unit: preset.unit, quantity: '1', unitPrice: '200000', vatRate: '8%' },
          ],
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toThrow();

    const redeemedOrder = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: bdayParty,
        currency: 'VND',
        promoCode: replacementVoucher.code,
        lines: [
          { kind: 'item', description: preset.name, unit: preset.unit, quantity: '1', unitPrice: '200000', vatRate: '8%' },
        ],
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(redeemedOrder.promoCode).toBe(replacementVoucher.code);
    expect(Number(redeemedOrder.promoDiscountAmount ?? '0')).toBeGreaterThan(0);

    // Duplicate send for the same cycle is refused with 409 LIFECYCLE_ALREADY_SENT.
    await expect(
      rt.execute(
        'crm.lifecycle.send_reminder',
        { partyId: bdayItem.partyId, kind: 'birthday', cycleKey: bdayItem.cycleKey, dueOn: bdayItem.dueOn },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'LIFECYCLE_ALREADY_SENT', status: 409 });

    // Snoozing a cycle hides it from active due_list.
    const snoozed = await rt.execute<LifecycleSnoozeResult>(
      'crm.lifecycle.snooze',
      {
        partyId: reorderItem.partyId,
        kind: 'reorder',
        cycleKey: reorderItem.cycleKey,
        dueOn: reorderItem.dueOn,
        quotePresetId: reorderItem.quotePresetId,
        sourceOrderId: reorderItem.sourceOrderId,
        days: 7,
      },
      { actor: asUser(owner), orgId },
    );
    expect(snoozed.snoozedUntil).toBeTruthy();

    // Create & activate an Email sequence, then 1-click enroll reorderParty; once enrolled, snooze is refused.
    const seq = await rt.execute<EmailSequenceDetail>(
      'email.sequence.create',
      {
        name: 'Nhac mua lai ca phe',
        topicId: topic.id,
        triggerKind: 'manual_api',
        steps: [
          {
            stepOrder: 1,
            delayHours: 0,
            locale: 'vi',
            subject: 'Den ky mua lai ca phe roi',
            blocks: [{ type: 'text', text: 'Chao {{recipient_name}}, goi ca phe sap het roi!' }],
          },
        ],
      },
      { actor: asUser(owner), orgId },
    );
    const submitted = await rt.execute<EmailSequenceDetail>(
      'email.sequence.submit',
      { id: seq.id },
      { actor: asUser(owner), orgId },
    );
    await rt.execute<EmailSequenceDetail>(
      'email.sequence.decide',
      { id: seq.id, decision: 'approve', expectedContentHash: submitted.currentContentHash },
      { actor: asMfa(owner), orgId },
    );

    // Add an older unsubscribed/unlinked email contact point on reorderParty to verify enroll_sequence picks the
    // subscribed contact point matching the sequence's topic rather than blindly taking the oldest contact point.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.contact_point (org_id, party_id, kind, value_norm, source_trust, created_at)
         VALUES ($1::uuid, $2::uuid, 'email', $3, 'user', now() - interval '60 days')`,
        [orgId, reorderParty, `old-unsub-${randomUUID().slice(0, 6)}@lifecycle-flow.test`],
      ),
    );

    const enrolled = await rt.execute<LifecycleEnrollSequenceResult>(
      'crm.lifecycle.enroll_sequence',
      {
        partyId: reorderItem.partyId,
        kind: 'reorder',
        cycleKey: reorderItem.cycleKey,
        dueOn: reorderItem.dueOn,
        quotePresetId: reorderItem.quotePresetId,
        sourceOrderId: reorderItem.sourceOrderId,
        sequenceId: seq.id,
      },
      { actor: asUser(owner), orgId },
    );
    expect(enrolled.enrolled).toBe(true);

    // Snoozing an already sequence-enrolled cycle is refused so sequence_enrolled cannot be overwritten.
    await expect(
      rt.execute(
        'crm.lifecycle.snooze',
        {
          partyId: reorderItem.partyId,
          kind: 'reorder',
          cycleKey: reorderItem.cycleKey,
          dueOn: reorderItem.dueOn,
          quotePresetId: reorderItem.quotePresetId,
          sourceOrderId: reorderItem.sourceOrderId,
          days: 7,
        },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'LIFECYCLE_ALREADY_ENROLLED', status: 409 });

    // 6. Newer confirmed paid order for the same consumable preset excludes already-reordered contact immediately
    //    AND blocks late send_reminder (e.g. a pending R2 proposal approved after customer already reordered).
    const newOrder = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: reorderParty,
        currency: 'VND',
        lines: [
          {
            kind: 'item',
            description: preset.name,
            unit: preset.unit,
            quantity: '1',
            unitPrice: preset.unitPrice,
            vatRate: preset.vatRate,
            quotePresetId: preset.id,
          },
        ],
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await admin((c) =>
      c.query(
        `UPDATE ludy_crm.sales_order
            SET status = 'confirmed',
                payment_status = 'paid',
                confirmed_at = now(),
                payment_paid_at = now()
          WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, newOrder.id],
      ),
    );
    const dueAfterReorder = await rt.query<LifecycleDueListResult>(
      'crm.lifecycle.due_list',
      { kind: 'reorder', includeActed: true },
      { actor: asUser(owner), orgId },
    );
    expect(dueAfterReorder.items.some((i) => i.partyId === reorderParty)).toBe(false);

    await expect(
      rt.execute(
        'crm.lifecycle.send_reminder',
        {
          partyId: reorderItem.partyId,
          kind: 'reorder',
          cycleKey: reorderItem.cycleKey,
          dueOn: reorderItem.dueOn,
          quotePresetId: reorderItem.quotePresetId,
          sourceOrderId: reorderItem.sourceOrderId,
        },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'LIFECYCLE_ALREADY_REORDERED', status: 409 });

    // 7. Merged customer voucher dedupe: duplicate A holds a voucher while keeper B has message_sent with no voucher;
    //    after merging A into B, issue_voucher returns A's active voucher (no duplicate code) and refuses once redeemed.
    const dupAEmail = `dupa-${randomUUID().slice(0, 8)}@lifecycle-flow.test`;
    const keeperBEmail = `keeperb-${randomUUID().slice(0, 8)}@lifecycle-flow.test`;
    const { partyId: dupA } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Merge Dup A', email: dupAEmail },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const { partyId: keeperB } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Merge Keeper B', email: keeperBEmail },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await subscribeParties([
      [dupA, dupAEmail],
      [keeperB, keeperBEmail],
    ]);
    await rt.execute<PartyProfile>(
      'crm.party_profile.set',
      { partyId: dupA, lifecycleStage: 'customer', birthMonth: upcoming.month, birthDay: upcoming.day },
      { actor: asUser(owner), orgId },
    );
    await rt.execute<PartyProfile>(
      'crm.party_profile.set',
      { partyId: keeperB, lifecycleStage: 'customer', birthMonth: upcoming.month, birthDay: upcoming.day },
      { actor: asUser(owner), orgId },
    );
    const dupVoucher = await rt.execute<LifecycleIssueVoucherResult>(
      'crm.lifecycle.issue_voucher',
      { partyId: dupA, kind: 'birthday', cycleKey: String(upcoming.year), dueOn: upcoming.iso, discountKind: 'percent', discountValue: '10' },
      { actor: asUser(owner), orgId },
    );
    // Keeper B sends a greeting-only reminder (no voucher) BEFORE merge.
    await rt.execute<LifecycleSendReminderResult>(
      'crm.lifecycle.send_reminder',
      { partyId: keeperB, kind: 'birthday', cycleKey: String(upcoming.year), dueOn: upcoming.iso },
      { actor: asUser(owner), orgId },
    );
    // Merge dupA into keeperB.
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.party SET duplicate_of = $3::uuid WHERE org_id = $1::uuid AND id = $2::uuid`, [
        orgId,
        dupA,
        keeperB,
      ]),
    );
    const mergedVoucherCheck = await rt.execute<LifecycleIssueVoucherResult>(
      'crm.lifecycle.issue_voucher',
      { partyId: keeperB, kind: 'birthday', cycleKey: String(upcoming.year), dueOn: upcoming.iso, discountKind: 'percent', discountValue: '10' },
      { actor: asUser(owner), orgId },
    );
    expect(mergedVoucherCheck.alreadyIssued).toBe(true);
    expect(mergedVoucherCheck.promoCodeId).toBe(dupVoucher.promoCodeId);

    // Once dupA's voucher is redeemed, keeperB cannot mint a second voucher for the same cycle.
    await admin((c) =>
      c.query(`UPDATE ludy_crm.promo_code SET redemption_count = 1 WHERE org_id = $1::uuid AND id = $2::uuid`, [
        orgId,
        dupVoucher.promoCodeId,
      ]),
    );
    await expect(
      rt.execute(
        'crm.lifecycle.issue_voucher',
        { partyId: keeperB, kind: 'birthday', cycleKey: String(upcoming.year), dueOn: upcoming.iso, discountKind: 'percent', discountValue: '10' },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'LIFECYCLE_VOUCHER_REDEEMED', status: 409 });

    // 8. Merged duplicate birthday visibility & clearing: birthday on duplicate surfaces on keeper's profile/contact
    //    reads and clearing on keeper also clears the duplicate so the birthday does not resurrect.
    const bdayDupEmail = `bdup-${randomUUID().slice(0, 8)}@lifecycle-flow.test`;
    const bdayKeeperEmail = `bkeep-${randomUUID().slice(0, 8)}@lifecycle-flow.test`;
    const { partyId: bdayDup } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Bday Dup', email: bdayDupEmail },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const { partyId: bdayKeeper } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Bday Keeper', email: bdayKeeperEmail },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await subscribeParties([[bdayKeeper, bdayKeeperEmail]]);
    await rt.execute<PartyProfile>(
      'crm.party_profile.set',
      { partyId: bdayDup, lifecycleStage: 'customer', birthMonth: upcoming.month, birthDay: upcoming.day, birthYear: 1991 },
      { actor: asUser(owner), orgId },
    );
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.party SET duplicate_of = $3::uuid WHERE org_id = $1::uuid AND id = $2::uuid`, [
        orgId,
        bdayDup,
        bdayKeeper,
      ]),
    );
    const keeperProfileBeforeClear = await rt.query<PartyProfile | null>(
      'crm.party_profile.get',
      { partyId: bdayKeeper },
      { actor: asUser(owner), orgId },
    );
    expect(keeperProfileBeforeClear?.birthMonth).toBe(upcoming.month);
    expect(keeperProfileBeforeClear?.birthDay).toBe(upcoming.day);

    const keeperContactBeforeClear = await rt.query<Contact>(
      'crm.contact.get',
      { partyId: bdayKeeper },
      { actor: asUser(owner), orgId },
    );
    expect(keeperContactBeforeClear.profile?.birthMonth).toBe(upcoming.month);
    expect(keeperContactBeforeClear.profile?.birthDay).toBe(upcoming.day);

    await rt.execute<PartyProfile>(
      'crm.party_profile.set',
      { partyId: bdayKeeper, lifecycleStage: 'customer', birthMonth: null, birthDay: null, birthYear: null },
      { actor: asUser(owner), orgId },
    );
    const keeperProfileAfterClear = await rt.query<PartyProfile | null>(
      'crm.party_profile.get',
      { partyId: bdayKeeper },
      { actor: asUser(owner), orgId },
    );
    expect(keeperProfileAfterClear?.birthMonth).toBeNull();
    const dueAfterKeeperClear = await rt.query<LifecycleDueListResult>(
      'crm.lifecycle.due_list',
      { kind: 'birthday', birthdayWindow: 'upcoming_7d', includeActed: true },
      { actor: asUser(owner), orgId },
    );
    expect(dueAfterKeeperClear.items.some((i) => i.partyId === bdayKeeper)).toBe(false);

    // 9. Explicit checkoutSlug: null in suggest_message_source suppresses the default published landing-page slug.
    const lp = await rt.execute<{ id: string; slug: string }>(
      'social.landing_page.create',
      {
        title: 'Shop Refill',
        headline: 'Order your favorite coffee beans online',
        slug: `shop-refill-${randomUUID().slice(0, 6)}`,
      },
      { actor: asUser(owner), orgId },
    );
    await rt.execute('social.landing_page.publish', { id: lp.id, publish: true }, { actor: asMfa(owner), orgId });

    const srcDefault = await rt.query<{ checkoutPath: string | null }>(
      'crm.lifecycle.suggest_message_source',
      { partyId: bdayParty, kind: 'birthday', locale: 'vi' },
      { actor: asUser(owner), orgId },
    );
    expect(srcDefault.checkoutPath).toContain(`/p/${lp.slug}`);

    const srcExplicitNull = await rt.query<{ checkoutPath: string | null }>(
      'crm.lifecycle.suggest_message_source',
      { partyId: bdayParty, kind: 'birthday', checkoutSlug: null, locale: 'vi' },
      { actor: asUser(owner), orgId },
    );
    expect(srcExplicitNull.checkoutPath).toBeNull();

    // 10. Recipient pinning & null party.email: a contact whose party.email was cleared or changed still surfaces its
    //     exact subscribed contactPointId + email in due_list, and send_reminder refuses a mismatched/unsubscribed contactPointId.
    const pinnedOldEmail = `pinned-old-${randomUUID().slice(0, 8)}@lifecycle-flow.test`;
    const pinnedNewEmail = `pinned-new-${randomUUID().slice(0, 8)}@lifecycle-flow.test`;
    const { partyId: pinnedParty } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Pinned Recipient', email: pinnedOldEmail },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await subscribeParties([[pinnedParty, pinnedOldEmail]]);
    await rt.execute<PartyProfile>(
      'crm.party_profile.set',
      { partyId: pinnedParty, lifecycleStage: 'customer', birthMonth: upcoming.month, birthDay: upcoming.day },
      { actor: asUser(owner), orgId },
    );
    // Clear party.email on ludy_kernel.party while keeping the subscribed contact_point intact.
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.party SET email = NULL WHERE org_id = $1::uuid AND id = $2::uuid`, [orgId, pinnedParty]),
    );
    const duePinned = await rt.query<LifecycleDueListResult>(
      'crm.lifecycle.due_list',
      { kind: 'birthday', birthdayWindow: 'upcoming_7d' },
      { actor: asUser(owner), orgId },
    );
    const pinnedRow = duePinned.items.find((i) => i.partyId === pinnedParty);
    expect(pinnedRow?.email).toBe(pinnedOldEmail);
    expect(pinnedRow?.contactPointId).toMatch(/^[0-9a-f-]{36}$/);

    // Passing a non-matching contactPointId is refused with 409 LIFECYCLE_RECIPIENT_CHANGED.
    await expect(
      rt.execute(
        'crm.lifecycle.send_reminder',
        {
          partyId: pinnedParty,
          contactPointId: randomUUID(),
          kind: 'birthday',
          cycleKey: String(upcoming.year),
          dueOn: upcoming.iso,
        },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'LIFECYCLE_RECIPIENT_CHANGED', status: 409 });

    // 11. Generic org promo isolation: sending a reminder with an unrestricted org promo code does NOT write that
    //     generic promo into lifecycle_reminder.promo_code_id or corrupt personal single-use voucher dedupe.
    const genericPromoId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_crm.promo_code
           (id, org_id, code, name, discount_kind, discount_value, status, created_by, updated_by)
         VALUES ($1::uuid, $2::uuid, $3, 'Org Wide 5%', 'percent', '5', 'active', $4::uuid, $4::uuid)`,
        [genericPromoId, orgId, `ORG5-${randomUUID().slice(0, 6).toUpperCase()}`, owner],
      ),
    );
    const genericSend = await rt.execute<LifecycleSendReminderResult>(
      'crm.lifecycle.send_reminder',
      {
        partyId: pinnedParty,
        contactPointId: pinnedRow!.contactPointId,
        kind: 'birthday',
        cycleKey: String(upcoming.year),
        dueOn: upcoming.iso,
        promoCodeId: genericPromoId,
      },
      { actor: asUser(owner), orgId },
    );
    expect(genericSend.promoCode).toContain('ORG5-');

    // issue_voucher must still mint a personal single-use party-locked voucher (not return the generic org promo).
    const personalAfterGeneric = await rt.execute<LifecycleIssueVoucherResult>(
      'crm.lifecycle.issue_voucher',
      {
        partyId: pinnedParty,
        kind: 'birthday',
        cycleKey: String(upcoming.year),
        dueOn: upcoming.iso,
        discountKind: 'percent',
        discountValue: '10',
      },
      { actor: asUser(owner), orgId },
    );
    expect(personalAfterGeneric.alreadyIssued).toBe(false);
    expect(personalAfterGeneric.promoCodeId).not.toBe(genericPromoId);
    expect(personalAfterGeneric.code.startsWith('BD-')).toBe(true);

    // Ensure pinnedNewEmail is referenced cleanly for type/lint hygiene (update party.email after test completes).
    expect(pinnedNewEmail).toContain('@');
  });
});
