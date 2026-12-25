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
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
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
  let db!: Db;
  let rt!: Runtime;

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
      commands: [...kernelCommands, ...crmCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...emailQueries],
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

  it('validates birthdays, tracks consumable reorder cadence, runs 1-click actions, and powers Email segments', async () => {
    const owner = await upsertIdentity(db, {
      issuer: 'flow-lifecycle-12846',
      subject: `owner-${randomUUID()}`,
      email: `owner-${randomUUID().slice(0, 8)}@lifecycle-flow.test`,
      name: 'Owner Lifecycle',
    });
    const { orgId } = await createOrg(rt, asUser(owner), 'Beauty & Coffee Co');

    // Create two person contacts: birthdayParty (upcoming in 2 days) and reorderParty (consumable buyer).
    const bdayEmail = `bday-${randomUUID().slice(0, 8)}@lifecycle-flow.test`;
    const reorderEmail = `reorder-${randomUUID().slice(0, 8)}@lifecycle-flow.test`;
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

    // Set actual upcoming birthday (2 days from today in Vietnam time).
    const upcoming = vietnamDateParts(2);
    await rt.execute<PartyProfile>(
      'crm.party_profile.set',
      { partyId: bdayParty, lifecycleStage: 'customer', birthMonth: upcoming.month, birthDay: upcoming.day, birthYear: 1994 },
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

    // Check due list contains BOTH the upcoming birthday and the overdue consumable reorder.
    const due = await rt.query<LifecycleDueListResult>(
      'crm.lifecycle.due_list',
      { kind: 'all', birthdayWindow: 'upcoming_7d' },
      { actor: asUser(owner), orgId },
    );
    expect(due.birthdayCount).toBe(1);
    expect(due.reorderCount).toBe(1);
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

    const segReorder = await rt.query<CrmSegmentLifecyclePartiesResult>(
      'crm.segment.lifecycle_parties',
      { reorderDue: true },
      { actor: asUser(owner), orgId },
    );
    expect(segReorder.partyIds).toContain(reorderParty);
    expect(segReorder.partyIds).not.toContain(bdayParty);

    // Create an Email topic + confirmed subscriptions so email.audience.preview_count and sequence enroll work end-to-end.
    const topic = await rt.execute<{ id: string }>(
      'email.topic.create',
      { name: 'Cham soc khach hang', preferenceText: 'Uu dai sinh nhat & mua lai', isDefault: true },
      { actor: asUser(owner), orgId },
    );
    await admin(async (c) => {
      for (const [pId, em] of [
        [bdayParty, bdayEmail],
        [reorderParty, reorderEmail],
      ] as const) {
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
        `UPDATE ludy_crm.promo_code SET expires_at = now() - interval '1 hour' WHERE org_id = $1::uuid AND id = $2::uuid`,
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
  });
});
