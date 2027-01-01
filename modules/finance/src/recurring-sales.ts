// SPDX-License-Identifier: AGPL-3.0-only
// Recurring Sales Invoices commands & queries (Wave 5C-A1; Refs #10100, #10099).
// - finance.recurring_sales_invoice.{create,update,set_status,delete,run_period} via Runtime.execute()
// - finance.recurring_sales_invoice.{list,get,summary} read-only queries
// run_period creates UNISSUED ludy_finance.einvoice_draft + einvoice_draft_line rows with source_kind = NULL
// (reusing computeDraft) so accountants review and edit before issuing; NEVER auto-issues e-invoices.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type {
  MemberRole,
  RecurringSalesInvoiceCadence,
  RecurringSalesInvoiceRunStatus,
  RecurringSalesInvoiceRunTrigger,
  RecurringSalesInvoiceStatus,
} from '@ludy/db';
import { financeAccountants, notifyMembers, ownersAndAdmins } from '@ludy/kernel';
import {
  RECURRING_SALES_INVOICES_MAX,
  zRecurringSalesInvoice,
  zRecurringSalesInvoiceCreateInput,
  zRecurringSalesInvoiceDeleteInput,
  zRecurringSalesInvoiceDetail,
  zRecurringSalesInvoiceGenerateForMonthInput,
  zRecurringSalesInvoiceGenerateForMonthResult,
  zRecurringSalesInvoiceGetInput,
  zRecurringSalesInvoiceList,
  zRecurringSalesInvoiceListInput,
  zRecurringSalesInvoiceRunPeriodInput,
  zRecurringSalesInvoiceRunResult,
  zRecurringSalesInvoiceSetStatusInput,
  zRecurringSalesInvoiceSummary,
  zRecurringSalesInvoiceSummaryInput,
  zRecurringSalesInvoiceUpdateInput,
  type BuyerKind,
  type RecurringSalesBuyerInput,
  type RecurringSalesInvoice,
  type RecurringSalesInvoiceCreateInput,
  type RecurringSalesInvoiceDeleteInput,
  type RecurringSalesInvoiceDetail,
  type RecurringSalesInvoiceGenerateForMonthCreatedItem,
  type RecurringSalesInvoiceGenerateForMonthFailedItem,
  type RecurringSalesInvoiceGenerateForMonthInput,
  type RecurringSalesInvoiceGenerateForMonthResult,
  type RecurringSalesInvoiceGenerateForMonthSkippedItem,
  type RecurringSalesInvoiceGetInput,
  type RecurringSalesInvoiceList,
  type RecurringSalesInvoiceListInput,
  type RecurringSalesInvoiceRun,
  type RecurringSalesInvoiceRunPeriodInput,
  type RecurringSalesInvoiceRunResult,
  type RecurringSalesInvoiceSetStatusInput,
  type RecurringSalesInvoiceSummary,
  type RecurringSalesInvoiceSummaryInput,
  type RecurringSalesInvoiceUpdateInput,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, money, parseTaxCode } from '@ludy/l10n-vn';
import { orgBookCurrency } from './book-currency.ts';
import { canonical } from './domain/money.ts';
import {
  addCalendarDays,
  addMonthsClamped,
  advanceRunDate,
  billingPeriodForDate,
  billingPeriodMatchesCadence,
  cadenceMonths,
  clampDate,
  computeRecurringSalesLines,
  nextRunOnOrAfter,
  parseLocalDate,
  parseStoredRecurringSalesLines,
  runWindowsOverlap,
} from './domain/recurring-sales.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

const DEFAULT_HORIZON_DAYS = 14;
const RECENT_RUNS_LIMIT = 24;

const usersOnly = () => new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thao tác được với lịch hóa đơn bán ra định kỳ');
const scheduleNotFound = () => new DomainError('RECURRING_SALES_NOT_FOUND', 404, 'Không tìm thấy lịch hóa đơn bán ra định kỳ');
const scheduleLimit = () =>
  new DomainError(
    'RECURRING_SALES_LIMIT',
    422,
    `Mỗi pháp nhân chỉ lưu được tối đa ${RECURRING_SALES_INVOICES_MAX} lịch hóa đơn bán ra định kỳ; hãy xóa bớt một lịch trước khi thêm mới`,
  );

const blank = (value: string | null | undefined): string | null => (value && value.trim() !== '' ? value.trim() : null);

function normalizeBuyer(input: RecurringSalesBuyerInput): {
  buyer_kind: BuyerKind;
  buyer_party_id: string | null;
  buyer_tax_code: string | null;
  buyer_name: string | null;
  buyer_address: string | null;
  buyer_email: string | null;
} {
  if (input.kind === 'consumer') {
    return {
      buyer_kind: 'consumer',
      buyer_party_id: null,
      buyer_tax_code: null,
      buyer_name: null,
      buyer_address: null,
      buyer_email: null,
    };
  }
  const rawTax = blank(input.taxCode);
  return {
    buyer_kind: input.kind,
    buyer_party_id: input.partyId ?? null,
    buyer_tax_code: rawTax === null ? null : (parseTaxCode(rawTax)?.normalized ?? rawTax),
    buyer_name: blank(input.name),
    buyer_address: blank(input.address),
    buyer_email: blank(input.email),
  };
}

interface ScheduleRow {
  id: string;
  legal_entity_id: string;
  name: string;
  status: RecurringSalesInvoiceStatus;
  cadence: RecurringSalesInvoiceCadence;
  day_of_month: number;
  start_date: string;
  end_date: string | null;
  next_run_on: string | null;
  last_run_on: string | null;
  series_id: string | null;
  currency: string;
  buyer_kind: BuyerKind;
  buyer_party_id: string | null;
  buyer_tax_code: string | null;
  buyer_name: string | null;
  buyer_address: string | null;
  buyer_email: string | null;
  lines: unknown;
  note: string | null;
  attach_payment_link: boolean;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

interface RunRow {
  id: string;
  legal_entity_id: string;
  schedule_id: string;
  billing_period: string;
  run_date: string;
  trigger_kind: RecurringSalesInvoiceRunTrigger;
  status: RecurringSalesInvoiceRunStatus;
  einvoice_draft_id: string | null;
  einvoice_draft_state?: string | null;
  payment_collection_intent_id?: string | null;
  error_code: string | null;
  created_at: Date;
}

const lockEntitySchedules = (ctx: CommandContext, entity: string) =>
  sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`finance.recurring_sales_invoice:${ctx.orgId}:${entity}`}, 0))`.execute(ctx.trx);

const lockSchedulePeriod = (ctx: CommandContext, scheduleId: string, billingPeriod: string) =>
  sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`finance.recurring_sales_run:${ctx.orgId}:${scheduleId}:${billingPeriod}`}, 0))`.execute(ctx.trx);

const plain = (value: string): string => canonical(money(value));

function toScheduleDto(row: ScheduleRow): RecurringSalesInvoice {
  const stored = parseStoredRecurringSalesLines(row.lines);
  const { computed } = computeRecurringSalesLines(stored, row.currency);
  return zRecurringSalesInvoice.parse({
    id: row.id,
    legalEntityId: row.legal_entity_id,
    name: row.name,
    status: row.status,
    cadence: row.cadence,
    dayOfMonth: Number(row.day_of_month),
    startDate: row.start_date,
    endDate: row.end_date,
    nextRunOn: row.next_run_on,
    lastRunOn: row.last_run_on,
    seriesId: row.series_id,
    currency: row.currency,
    buyer: {
      kind: row.buyer_kind,
      partyId: row.buyer_party_id,
      taxCode: row.buyer_tax_code,
      name: row.buyer_name,
      address: row.buyer_address,
      email: row.buyer_email,
    },
    lines: computed.lines.map((l, idx) => ({
      lineNo: idx + 1,
      description: l.description,
      unit: l.unit,
      quantity: plain(l.quantity),
      unitPrice: plain(l.unitPrice),
      amount: plain(l.amount),
      vatRate: l.vatRate,
      vatAmount: plain(l.vatAmount),
    })),
    subtotal: plain(computed.subtotal),
    vatAmount: plain(computed.vatAmount),
    total: plain(computed.total),
    note: row.note,
    attachPaymentLink: Boolean(row.attach_payment_link),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  });
}

function toRunDto(row: RunRow): RecurringSalesInvoiceRun {
  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    scheduleId: row.schedule_id,
    billingPeriod: row.billing_period,
    runDate: row.run_date,
    triggerKind: row.trigger_kind,
    status: row.status,
    einvoiceDraftId: row.einvoice_draft_id,
    einvoiceDraftState: row.einvoice_draft_state ?? null,
    paymentCollectionIntentId: row.payment_collection_intent_id ?? null,
    errorCode: row.error_code,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

function assertValidLines(lines: RecurringSalesInvoiceCreateInput['lines'], currency: string) {
  const result = computeRecurringSalesLines(lines, currency);
  if (result.error === 'EMPTY') {
    throw new DomainError('RECURRING_SALES_LINES_REQUIRED', 422, 'Lịch hóa đơn định kỳ cần ít nhất một dòng hàng hóa/dịch vụ');
  }
  if (result.error === 'QUANTITY_INVALID') {
    throw new DomainError('RECURRING_SALES_QUANTITY_INVALID', 422, 'Số lượng trên dòng hóa đơn phải lớn hơn 0');
  }
  if (result.error === 'PRICE_INVALID') {
    throw new DomainError('RECURRING_SALES_PRICE_INVALID', 422, 'Đơn giá trên dòng hóa đơn không hợp lệ');
  }
  if (result.error === 'VAT_RATE_INVALID') {
    throw new DomainError('RECURRING_SALES_VAT_RATE_INVALID', 422, 'Thuế suất GTGT trên dòng hóa đơn không hợp lệ');
  }
  if (result.error === 'TOTAL_TOO_LARGE') {
    throw new DomainError('EINVOICE_TOTAL_TOO_LARGE', 422, 'Số tiền của hóa đơn quá lớn');
  }
  return result;
}

async function assertReferences(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  entity: string,
  buyerPartyId: string | null,
  seriesId: string | null,
): Promise<void> {
  if (buyerPartyId) {
    const party = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', buyerPartyId)
      .executeTakeFirst();
    if (!party) {
      throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy khách hàng đã chọn');
    }
  }
  if (seriesId) {
    const series = await ctx.trx
      .selectFrom('ludy_finance.einvoice_series')
      .select(['legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', seriesId)
      .executeTakeFirst();
    if (!series) {
      throw new DomainError('EINVOICE_SERIES_NOT_FOUND', 404, 'Không tìm thấy ký hiệu hóa đơn này');
    }
    if (series.legal_entity_id !== entity) {
      throw new DomainError('EINVOICE_SERIES_ENTITY', 422, 'Ký hiệu hóa đơn này thuộc về pháp nhân khác');
    }
  }
}

export const financeRecurringSalesInvoiceListQuery = defineQuery({
  name: 'finance.recurring_sales_invoice.list',
  input: zRecurringSalesInvoiceListInput,
  access: ALL,
  handler: async (ctx, input: RecurringSalesInvoiceListInput): Promise<RecurringSalesInvoiceList> => {
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    let q = ctx.trx
      .selectFrom('ludy_finance.recurring_sales_invoice')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity);
    if (input.status) {
      q = q.where('status', '=', input.status);
    }
    const rows = (await q
      .orderBy('status', 'asc')
      .orderBy(sql`next_run_on ASC NULLS LAST`)
      .orderBy('id', 'asc')
      .limit(RECURRING_SALES_INVOICES_MAX)
      .execute()) as unknown as ScheduleRow[];

    return zRecurringSalesInvoiceList.parse({
      legalEntityId: entity,
      limit: RECURRING_SALES_INVOICES_MAX,
      items: rows.map(toScheduleDto),
    });
  },
});

export const financeRecurringSalesInvoiceGetQuery = defineQuery({
  name: 'finance.recurring_sales_invoice.get',
  input: zRecurringSalesInvoiceGetInput,
  access: ALL,
  handler: async (ctx, input: RecurringSalesInvoiceGetInput): Promise<RecurringSalesInvoiceDetail> => {
    const row = (await ctx.trx
      .selectFrom('ludy_finance.recurring_sales_invoice')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .executeTakeFirst()) as unknown as ScheduleRow | undefined;
    if (!row || (input.legalEntityId !== undefined && row.legal_entity_id !== input.legalEntityId)) {
      throw scheduleNotFound();
    }

    const { rows: runRows } = await sql<RunRow>`
      SELECT
        r.id,
        r.legal_entity_id,
        r.schedule_id,
        r.billing_period,
        r.run_date::text AS run_date,
        r.trigger_kind,
        r.status,
        r.einvoice_draft_id,
        d.state AS einvoice_draft_state,
        r.payment_collection_intent_id,
        r.error_code,
        r.created_at
      FROM ludy_finance.recurring_sales_invoice_run r
      LEFT JOIN ludy_finance.einvoice_draft d
        ON d.org_id = r.org_id AND d.id = r.einvoice_draft_id
      WHERE r.org_id = ${ctx.orgId}
        AND r.schedule_id = ${row.id}
      ORDER BY r.run_date DESC, r.id DESC
      LIMIT ${RECENT_RUNS_LIMIT}`.execute(ctx.trx);

    return zRecurringSalesInvoiceDetail.parse({
      ...toScheduleDto(row),
      runs: runRows.map(toRunDto),
    });
  },
});

export async function evaluateRecurringSalesSummary(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  entity: string,
  horizonDays = DEFAULT_HORIZON_DAYS,
): Promise<{ summary: RecurringSalesInvoiceSummary; truncated: boolean }> {
  const today = await databaseToday(ctx.trx);
  const horizonEnd = addCalendarDays(today, horizonDays);
  const recentFailedCutoff = addCalendarDays(today, -30);

  const rawSchedules = (await ctx.trx
    .selectFrom('ludy_finance.recurring_sales_invoice')
    .select(['id', 'status', 'next_run_on', 'currency', 'lines'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .orderBy('next_run_on', 'asc')
    .orderBy('id', 'asc')
    .limit(RECURRING_SALES_INVOICES_MAX + 1)
    .execute()) as unknown as Array<Pick<ScheduleRow, 'id' | 'status' | 'next_run_on' | 'currency' | 'lines'>>;
  const truncated = rawSchedules.length > RECURRING_SALES_INVOICES_MAX;
  const schedules = truncated ? rawSchedules.slice(0, RECURRING_SALES_INVOICES_MAX) : rawSchedules;

  let activeScheduleCount = 0;
  let pausedScheduleCount = 0;
  let endedScheduleCount = 0;
  let dueTodayCount = 0;
  let dueWithinHorizonCount = 0;
  let dueWithinHorizonTotal = new Decimal(0);

  for (const s of schedules) {
    if (s.status === 'active') activeScheduleCount += 1;
    else if (s.status === 'paused') pausedScheduleCount += 1;
    else endedScheduleCount += 1;

    if (s.status === 'active' && s.next_run_on !== null) {
      if (s.next_run_on <= today) {
        dueTodayCount += 1;
      }
      if (s.next_run_on <= horizonEnd) {
        dueWithinHorizonCount += 1;
        const { computed } = computeRecurringSalesLines(parseStoredRecurringSalesLines(s.lines), s.currency);
        dueWithinHorizonTotal = dueWithinHorizonTotal.plus(money(computed.total));
      }
    }
  }

  const { rows: draftStats } = await sql<{
    unissued_count: string;
    unissued_total: string;
    overdue_count: string;
  }>`
    SELECT
      pg_catalog.count(*)::text AS unissued_count,
      COALESCE(pg_catalog.sum(d.total), 0)::text AS unissued_total,
      pg_catalog.count(*) FILTER (WHERE d.invoice_date < ${today}::date)::text AS overdue_count
    FROM ludy_finance.recurring_sales_invoice_run r
    JOIN ludy_finance.einvoice_draft d
      ON d.org_id = r.org_id AND d.id = r.einvoice_draft_id
    WHERE r.org_id = ${ctx.orgId}
      AND r.legal_entity_id = ${entity}
      AND r.status = 'generated'
      AND d.state = 'draft'`.execute(ctx.trx);

  const { rows: failedStats } = await sql<{ failed_count: string }>`
    SELECT pg_catalog.count(*)::text AS failed_count
    FROM ludy_finance.recurring_sales_invoice_run r
    WHERE r.org_id = ${ctx.orgId}
      AND r.legal_entity_id = ${entity}
      AND r.status = 'failed'
      AND r.run_date >= ${recentFailedCutoff}::date`.execute(ctx.trx);

  const ds = draftStats[0];
  return {
    summary: zRecurringSalesInvoiceSummary.parse({
      legalEntityId: entity,
      asOfDate: today,
      horizonDays,
      activeScheduleCount,
      pausedScheduleCount,
      endedScheduleCount,
      dueTodayCount,
      dueWithinHorizonCount,
      dueWithinHorizonTotal: plain(dueWithinHorizonTotal.toFixed()),
      unissuedDraftCount: Number(ds?.unissued_count ?? 0),
      unissuedDraftTotal: plain(ds?.unissued_total ?? '0'),
      overdueUnissuedDraftCount: Number(ds?.overdue_count ?? 0),
      failedRunCount: Number(failedStats[0]?.failed_count ?? 0),
    }),
    truncated,
  };
}

export const financeRecurringSalesInvoiceSummaryQuery = defineQuery({
  name: 'finance.recurring_sales_invoice.summary',
  input: zRecurringSalesInvoiceSummaryInput,
  access: ALL,
  handler: async (ctx, input: RecurringSalesInvoiceSummaryInput): Promise<RecurringSalesInvoiceSummary> => {
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    const { summary } = await evaluateRecurringSalesSummary(ctx, entity, input.horizonDays ?? DEFAULT_HORIZON_DAYS);
    return summary;
  },
});

export const financeRecurringSalesInvoiceCreateCommand = defineCommand({
  name: 'finance.recurring_sales_invoice.create',
  input: zRecurringSalesInvoiceCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input: RecurringSalesInvoiceCreateInput): Promise<RecurringSalesInvoice> => {
    if (ctx.actor.type !== 'user') throw usersOnly();
    const bookCurrency = await orgBookCurrency(ctx);
    const currency = (input.currency ?? bookCurrency).trim().toUpperCase();
    if (currency !== bookCurrency) {
      throw new DomainError('UNSUPPORTED_CURRENCY', 422, `Hóa đơn bán hàng định kỳ chỉ hỗ trợ đồng tiền hạch toán ${bookCurrency}`, { currency, bookCurrency });
    }
    const endDate = input.endDate ?? null;
    if (endDate !== null && endDate < input.startDate) {
      throw new DomainError('RECURRING_SALES_DATE_RANGE', 422, 'Ngày kết thúc phải lớn hơn hoặc bằng ngày bắt đầu');
    }

    const { normalized, computed } = assertValidLines(input.lines, currency);
    const buyer = normalizeBuyer(input.buyer);
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    await assertReferences(ctx, entity, buyer.buyer_party_id, input.seriesId ?? null);

    await lockEntitySchedules(ctx, entity);
    const held = await ctx.trx
      .selectFrom('ludy_finance.recurring_sales_invoice')
      .select(sql<string>`count(*)`.as('n'))
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity)
      .executeTakeFirst();
    if (Number(held?.n ?? 0) >= RECURRING_SALES_INVOICES_MAX) {
      throw scheduleLimit();
    }

    const today = await databaseToday(ctx.trx);
    const nextRunOn = nextRunOnOrAfter(input.startDate, input.dayOfMonth, input.cadence, today, endDate);
    const status: RecurringSalesInvoiceStatus = nextRunOn === null ? 'ended' : 'active';

    const inserted = (await ctx.trx
      .insertInto('ludy_finance.recurring_sales_invoice')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: entity,
        name: input.name.trim(),
        status,
        cadence: input.cadence,
        day_of_month: input.dayOfMonth,
        start_date: input.startDate,
        end_date: endDate,
        next_run_on: nextRunOn,
        last_run_on: null,
        series_id: input.seriesId ?? null,
        currency,
        ...buyer,
        lines: JSON.stringify(normalized),
        note: blank(input.note),
        attach_payment_link: input.attachPaymentLink ?? false,
        created_by: ctx.actor.userId,
      })
      .returningAll()
      .executeTakeFirstOrThrow()) as unknown as ScheduleRow;

    // Structural audit facts only (NEVER name, buyer PII, or note).
    ctx.audit({
      scheduleId: inserted.id,
      legalEntityId: entity,
      status,
      cadence: inserted.cadence,
      dayOfMonth: inserted.day_of_month,
      startDate: inserted.start_date,
      endDate: inserted.end_date,
      nextRunOn: inserted.next_run_on,
      seriesId: inserted.series_id,
      buyerKind: inserted.buyer_kind,
      buyerPartyId: inserted.buyer_party_id,
      attachPaymentLink: inserted.attach_payment_link,
      lineCount: normalized.length,
      total: plain(computed.total),
    });

    return toScheduleDto(inserted);
  },
});

export const financeRecurringSalesInvoiceUpdateCommand = defineCommand({
  name: 'finance.recurring_sales_invoice.update',
  input: zRecurringSalesInvoiceUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'finance.recurring_sales_invoice', id: input.id }),
  handler: async (ctx, input: RecurringSalesInvoiceUpdateInput): Promise<RecurringSalesInvoice> => {
    if (ctx.actor.type !== 'user') throw usersOnly();
    const bookCurrency = await orgBookCurrency(ctx);
    const currency = (input.currency ?? bookCurrency).trim().toUpperCase();
    if (currency !== bookCurrency) {
      throw new DomainError('UNSUPPORTED_CURRENCY', 422, `Hóa đơn bán hàng định kỳ chỉ hỗ trợ đồng tiền hạch toán ${bookCurrency}`, { currency, bookCurrency });
    }
    const endDate = input.endDate ?? null;
    if (endDate !== null && endDate < input.startDate) {
      throw new DomainError('RECURRING_SALES_DATE_RANGE', 422, 'Ngày kết thúc phải lớn hơn hoặc bằng ngày bắt đầu');
    }

    const { normalized, computed } = assertValidLines(input.lines, currency);
    const buyer = normalizeBuyer(input.buyer);

    const before = (await ctx.trx
      .selectFrom('ludy_finance.recurring_sales_invoice')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst()) as unknown as ScheduleRow | undefined;
    if (!before || (input.legalEntityId !== undefined && before.legal_entity_id !== input.legalEntityId)) {
      throw scheduleNotFound();
    }

    await assertReferences(ctx, before.legal_entity_id, buyer.buyer_party_id, input.seriesId ?? null);

    let nextRunOn = before.next_run_on;
    let nextStatus = before.status;
    const scheduleChanged =
      before.cadence !== input.cadence ||
      Number(before.day_of_month) !== input.dayOfMonth ||
      before.start_date !== input.startDate ||
      before.end_date !== endDate;

    if (scheduleChanged && before.status !== 'ended') {
      const today = await databaseToday(ctx.trx);
      const floor = input.startDate >= today ? input.startDate : today;
      const cadenceOrStartChanged = before.cadence !== input.cadence || before.start_date !== input.startDate;
      let anchorFloor = floor;
      if (!cadenceOrStartChanged && before.next_run_on !== null && before.next_run_on >= floor) {
        const nextMonthStart = `${before.next_run_on.slice(0, 7)}-01`;
        anchorFloor = nextMonthStart >= input.startDate ? nextMonthStart : input.startDate;
      } else if (
        cadenceOrStartChanged &&
        before.last_run_on !== null &&
        (before.next_run_on === null || before.last_run_on < before.next_run_on)
      ) {
        const last = parseLocalDate(before.last_run_on);
        const afterLastPeriod = addMonthsClamped(last.year, last.month, cadenceMonths(before.cadence), 1);
        if (afterLastPeriod > anchorFloor) anchorFloor = afterLastPeriod;
      }
      nextRunOn = nextRunOnOrAfter(input.startDate, input.dayOfMonth, input.cadence, anchorFloor, endDate);
      if (cadenceOrStartChanged && nextRunOn !== null) {
        const generatedRuns = await ctx.trx
          .selectFrom('ludy_finance.recurring_sales_invoice_run')
          .select(['billing_period', 'run_date'])
          .where('org_id', '=', ctx.orgId)
          .where('schedule_id', '=', before.id)
          .where('status', '=', 'generated')
          .where('einvoice_draft_id', 'is not', null)
          .execute();
        while (
          nextRunOn !== null &&
          generatedRuns.some((r) => runWindowsOverlap(r.run_date, r.billing_period, nextRunOn as string, input.cadence))
        ) {
          nextRunOn = advanceRunDate(nextRunOn, input.dayOfMonth, input.cadence, endDate);
        }
      }
      if (nextRunOn === null && before.status === 'active') {
        nextStatus = 'ended';
      }
    }

    const updated = (await ctx.trx
      .updateTable('ludy_finance.recurring_sales_invoice')
      .set({
        name: input.name.trim(),
        status: nextStatus,
        cadence: input.cadence,
        day_of_month: input.dayOfMonth,
        start_date: input.startDate,
        end_date: endDate,
        next_run_on: nextRunOn,
        series_id: input.seriesId ?? null,
        currency,
        ...buyer,
        lines: JSON.stringify(normalized),
        note: blank(input.note),
        attach_payment_link: input.attachPaymentLink ?? before.attach_payment_link,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returningAll()
      .executeTakeFirstOrThrow()) as unknown as ScheduleRow;

    ctx.audit({
      scheduleId: updated.id,
      legalEntityId: updated.legal_entity_id,
      status: updated.status,
      previousStatus: before.status,
      cadence: updated.cadence,
      dayOfMonth: updated.day_of_month,
      nextRunOn: updated.next_run_on,
      seriesId: updated.series_id,
      buyerKind: updated.buyer_kind,
      buyerPartyId: updated.buyer_party_id,
      attachPaymentLink: updated.attach_payment_link,
      lineCount: normalized.length,
      total: plain(computed.total),
    });

    return toScheduleDto(updated);
  },
});

export const financeRecurringSalesInvoiceSetStatusCommand = defineCommand({
  name: 'finance.recurring_sales_invoice.set_status',
  input: zRecurringSalesInvoiceSetStatusInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'finance.recurring_sales_invoice', id: input.id }),
  handler: async (ctx, input: RecurringSalesInvoiceSetStatusInput): Promise<RecurringSalesInvoice> => {
    if (ctx.actor.type !== 'user') throw usersOnly();
    const before = (await ctx.trx
      .selectFrom('ludy_finance.recurring_sales_invoice')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst()) as unknown as ScheduleRow | undefined;
    if (!before || (input.legalEntityId !== undefined && before.legal_entity_id !== input.legalEntityId)) {
      throw scheduleNotFound();
    }

    let nextRunOn = before.next_run_on;
    if (input.status === 'active') {
      const today = await databaseToday(ctx.trx);
      if (nextRunOn === null || nextRunOn < today) {
        const candidate = nextRunOnOrAfter(before.start_date, before.day_of_month, before.cadence, today, before.end_date);
        if (candidate === null) {
          throw new DomainError(
            'RECURRING_SALES_NO_FUTURE_RUN',
            422,
            'Lịch đã qua ngày kết thúc nên không thể kích hoạt lại; hãy cập nhật ngày kết thúc trước',
          );
        }
        nextRunOn = candidate;
      }
    } else if (input.status === 'ended') {
      nextRunOn = null;
    }

    const updated = (await ctx.trx
      .updateTable('ludy_finance.recurring_sales_invoice')
      .set({
        status: input.status,
        next_run_on: nextRunOn,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returningAll()
      .executeTakeFirstOrThrow()) as unknown as ScheduleRow;

    ctx.audit({
      scheduleId: updated.id,
      legalEntityId: updated.legal_entity_id,
      previousStatus: before.status,
      status: updated.status,
      nextRunOn: updated.next_run_on,
    });

    return toScheduleDto(updated);
  },
});

export const financeRecurringSalesInvoiceDeleteCommand = defineCommand({
  name: 'finance.recurring_sales_invoice.delete',
  input: zRecurringSalesInvoiceDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'finance.recurring_sales_invoice', id: input.id }),
  handler: async (ctx, input: RecurringSalesInvoiceDeleteInput): Promise<{ deleted: true }> => {
    if (ctx.actor.type !== 'user') throw usersOnly();
    const before = await ctx.trx
      .selectFrom('ludy_finance.recurring_sales_invoice')
      .select(['id', 'legal_entity_id', 'status', 'cadence'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!before || (input.legalEntityId !== undefined && before.legal_entity_id !== input.legalEntityId)) {
      throw scheduleNotFound();
    }

    await ctx.trx
      .deleteFrom('ludy_finance.recurring_sales_invoice')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .execute();

    ctx.audit({
      scheduleId: before.id,
      legalEntityId: before.legal_entity_id,
      status: before.status,
      cadence: before.cadence,
    });

    return { deleted: true };
  },
});

async function recordFailedScheduledRun(
  ctx: CommandContext,
  schedule: ScheduleRow,
  billingPeriod: string,
  runDate: string,
  errorCode: string,
): Promise<RecurringSalesInvoiceRunResult> {
  const inserted = (await ctx.trx
    .insertInto('ludy_finance.recurring_sales_invoice_run')
    .values({
      org_id: ctx.orgId,
      legal_entity_id: schedule.legal_entity_id,
      schedule_id: schedule.id,
      billing_period: billingPeriod,
      run_date: runDate,
      trigger_kind: 'scheduled',
      status: 'failed',
      einvoice_draft_id: null,
      error_code: errorCode,
      created_by: null,
    })
    .returningAll()
    .executeTakeFirstOrThrow()) as unknown as RunRow;

  const nextRunOn = advanceRunDate(runDate, schedule.day_of_month, schedule.cadence, schedule.end_date);
  const nextStatus: RecurringSalesInvoiceStatus = nextRunOn === null ? 'ended' : schedule.status;
  await ctx.trx
    .updateTable('ludy_finance.recurring_sales_invoice')
    .set({
      next_run_on: nextRunOn,
      status: nextStatus,
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', schedule.id)
    .execute();

  ctx.audit({
    scheduleId: schedule.id,
    runId: inserted.id,
    legalEntityId: schedule.legal_entity_id,
    billingPeriod,
    runDate,
    triggerKind: 'scheduled',
    status: 'failed',
    errorCode,
    nextRunOn,
  });

  return zRecurringSalesInvoiceRunResult.parse({
    run: toRunDto(inserted),
    created: false,
    einvoiceDraftId: null,
    nextRunOn,
    scheduleStatus: nextStatus,
  });
}

function computeNextScheduleState(
  schedule: Pick<ScheduleRow, 'status' | 'next_run_on' | 'cadence' | 'day_of_month' | 'end_date'>,
  billingPeriod: string,
): { nextRunOn: string | null; nextStatus: RecurringSalesInvoiceStatus; advanced: boolean } {
  let nextRunOn = schedule.next_run_on;
  let nextStatus: RecurringSalesInvoiceStatus = schedule.status;
  // Advance next_run_on ONLY when the schedule is active and this run billed the exact period that next_run_on points to.
  if (
    schedule.status === 'active' &&
    nextRunOn !== null &&
    billingPeriodForDate(nextRunOn, schedule.cadence) === billingPeriod
  ) {
    nextRunOn = advanceRunDate(nextRunOn, schedule.day_of_month, schedule.cadence, schedule.end_date);
    if (nextRunOn === null) {
      nextStatus = 'ended';
    }
    return { nextRunOn, nextStatus, advanced: true };
  }
  return { nextRunOn, nextStatus, advanced: false };
}

export const financeRecurringSalesInvoiceRunPeriodCommand = defineCommand({
  name: 'finance.recurring_sales_invoice.run_period',
  input: zRecurringSalesInvoiceRunPeriodInput,
  // Creates an UNISSUED sales e-invoice draft (source_kind = NULL) so an accountant can edit and approve before issuing.
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'finance.recurring_sales_invoice', id: input.id }),
  handler: async (ctx, input: RecurringSalesInvoiceRunPeriodInput): Promise<RecurringSalesInvoiceRunResult> => {
    if (ctx.actor.type !== 'user' && ctx.actor.type !== 'system') throw usersOnly();
    const triggerKind: RecurringSalesInvoiceRunTrigger = ctx.actor.type === 'system' ? 'scheduled' : 'manual';
    const userId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    const today = await databaseToday(ctx.trx);

    const schedule = (await ctx.trx
      .selectFrom('ludy_finance.recurring_sales_invoice')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst()) as unknown as ScheduleRow | undefined;
    if (!schedule || (input.legalEntityId !== undefined && schedule.legal_entity_id !== input.legalEntityId)) {
      throw scheduleNotFound();
    }

    if (triggerKind === 'scheduled') {
      if (schedule.status !== 'active' || schedule.next_run_on === null || schedule.next_run_on > today) {
        throw new DomainError('RECURRING_SALES_NOT_DUE', 409, 'Lịch hóa đơn định kỳ không ở trạng thái đến hạn chạy tự động');
      }
      if (schedule.end_date !== null && schedule.next_run_on > schedule.end_date) {
        throw new DomainError('RECURRING_SALES_ENDED', 409, 'Lịch hóa đơn định kỳ đã vượt quá ngày kết thúc');
      }
    } else if (schedule.status === 'ended') {
      throw new DomainError('RECURRING_SALES_ENDED', 409, 'Lịch hóa đơn định kỳ đã kết thúc, không thể tạo bản nháp mới');
    }

    const runDate = triggerKind === 'scheduled' ? (schedule.next_run_on as string) : (input.runDate ?? schedule.next_run_on ?? today);
    const billingPeriod =
      triggerKind === 'scheduled'
        ? billingPeriodForDate(runDate, schedule.cadence)
        : (input.billingPeriod ?? billingPeriodForDate(runDate, schedule.cadence));

    if (!billingPeriodMatchesCadence(billingPeriod, schedule.cadence)) {
      throw new DomainError(
        'RECURRING_SALES_PERIOD_MISMATCH',
        422,
        'Kỳ hóa đơn không khớp với chu kỳ (tháng/quý/năm) của lịch này',
      );
    }
    if (triggerKind === 'manual') {
      if (billingPeriod !== billingPeriodForDate(runDate, schedule.cadence)) {
        throw new DomainError(
          'RECURRING_SALES_PERIOD_DATE_MISMATCH',
          422,
          'Ngày lập bản nháp không nằm trong kỳ hóa đơn đã chọn',
        );
      }
      if (runDate < schedule.start_date || (schedule.end_date !== null && runDate > schedule.end_date)) {
        throw new DomainError(
          'RECURRING_SALES_DATE_RANGE',
          422,
          'Ngày lập bản nháp nằm ngoài khoảng thời gian hiệu lực của lịch này',
        );
      }
    }

    await lockSchedulePeriod(ctx, schedule.id, billingPeriod);

    const exactRun = (await ctx.trx
      .selectFrom('ludy_finance.recurring_sales_invoice_run')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('schedule_id', '=', schedule.id)
      .where('billing_period', '=', billingPeriod)
      .executeTakeFirst()) as unknown as RunRow | undefined;

    // Collect exact run plus all cross-cadence overlapping runs (unless exactRun already holds a live draft),
    // then evaluate in strict precedence: (1) any live draft -> already_generated, (2) any paid/partial intent ->
    // PERIOD_ALREADY_COLLECTED, (3) cancel all pending orphan intents and clean up dead runs before generating.
    let overlappingRuns: RunRow[] = [];
    if (!(exactRun && exactRun.status === 'generated' && exactRun.einvoice_draft_id !== null)) {
      const priorRuns = (await ctx.trx
        .selectFrom('ludy_finance.recurring_sales_invoice_run')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('schedule_id', '=', schedule.id)
        .where('status', '=', 'generated')
        .where((eb) =>
          eb.or([eb('einvoice_draft_id', 'is not', null), eb('payment_collection_intent_id', 'is not', null)]),
        )
        .orderBy('run_date', 'desc')
        .orderBy('id', 'desc')
        .execute()) as unknown as RunRow[];
      overlappingRuns = priorRuns.filter(
        (r) =>
          r.id !== exactRun?.id &&
          !billingPeriodMatchesCadence(r.billing_period, schedule.cadence) &&
          runWindowsOverlap(r.run_date, r.billing_period, runDate, schedule.cadence),
      );
    }

    const candidateRuns: RunRow[] = [...(exactRun ? [exactRun] : []), ...overlappingRuns];
    const liveRun = candidateRuns.find((r) => r.status === 'generated' && r.einvoice_draft_id !== null);

    if (liveRun && liveRun.einvoice_draft_id !== null) {
      const { nextRunOn, nextStatus, advanced } = computeNextScheduleState(schedule, billingPeriod);
      if (advanced) {
        await ctx.trx
          .updateTable('ludy_finance.recurring_sales_invoice')
          .set({ next_run_on: nextRunOn, status: nextStatus, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', schedule.id)
          .execute();
      }
      const draftRow = await ctx.trx
        .selectFrom('ludy_finance.einvoice_draft')
        .select(['state'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', liveRun.einvoice_draft_id)
        .executeTakeFirst();
      return zRecurringSalesInvoiceRunResult.parse({
        run: toRunDto({ ...liveRun, einvoice_draft_state: draftRow?.state ?? null }),
        created: false,
        einvoiceDraftId: liveRun.einvoice_draft_id,
        paymentCollectionIntentId: liveRun.payment_collection_intent_id ?? null,
        nextRunOn,
        scheduleStatus: nextStatus,
      });
    }

    const deadOrOrphanRuns = candidateRuns.filter((r) => r.status === 'failed' || r.einvoice_draft_id === null);
    if (deadOrOrphanRuns.length > 0) {
      const intentIds = [
        ...new Set(
          deadOrOrphanRuns
            .map((r) => r.payment_collection_intent_id)
            .filter((id): id is string => typeof id === 'string' && id.length > 0),
        ),
      ];
      if (intentIds.length > 0) {
        const orphanIntents = await ctx.trx
          .selectFrom('ludy_finance.payment_collection_intent')
          .select(['id', 'status'])
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', intentIds)
          .execute();
        const collectedIntent = orphanIntents.find((pi) => pi.status === 'partial' || pi.status === 'paid');
        if (collectedIntent) {
          const collectedRun =
            deadOrOrphanRuns.find((r) => r.payment_collection_intent_id === collectedIntent.id) ?? deadOrOrphanRuns[0]!;
          if (triggerKind === 'scheduled') {
            // Keep the existing run + paid/partial intent link and advance next_run_on so the 07:00 sweep never stalls.
            const { nextRunOn, nextStatus, advanced } = computeNextScheduleState(schedule, billingPeriod);
            if (advanced) {
              await ctx.trx
                .updateTable('ludy_finance.recurring_sales_invoice')
                .set({ next_run_on: nextRunOn, status: nextStatus, updated_at: ctx.now })
                .where('org_id', '=', ctx.orgId)
                .where('id', '=', schedule.id)
                .execute();
            }
            ctx.audit({
              scheduleId: schedule.id,
              runId: collectedRun.id,
              legalEntityId: schedule.legal_entity_id,
              billingPeriod,
              triggerKind,
              skippedReason: 'PERIOD_ALREADY_COLLECTED',
              paymentCollectionIntentId: collectedIntent.id,
              nextRunOn,
              scheduleStatus: nextStatus,
            });
            return zRecurringSalesInvoiceRunResult.parse({
              run: toRunDto({ ...collectedRun, einvoice_draft_state: null }),
              created: false,
              einvoiceDraftId: null,
              paymentCollectionIntentId: collectedIntent.id,
              nextRunOn,
              scheduleStatus: nextStatus,
            });
          }
          throw new DomainError(
            'PERIOD_ALREADY_COLLECTED',
            409,
            'Kỳ hóa đơn này đã ghi nhận thanh toán từ nháp trước đó, không thể tạo lại yêu cầu thu tiền mới',
          );
        }
        for (const pendingIntent of orphanIntents) {
          if (pendingIntent.status === 'pending') {
            await ctx.run('finance.payment_collection.cancel_intent', {
              intentId: pendingIntent.id,
              legalEntityId: schedule.legal_entity_id,
            });
          }
        }
      }
      await ctx.trx
        .deleteFrom('ludy_finance.recurring_sales_invoice_run')
        .where('org_id', '=', ctx.orgId)
        .where(
          'id',
          'in',
          deadOrOrphanRuns.map((r) => r.id),
        )
        .execute();
    }

    const storedLines = parseStoredRecurringSalesLines(schedule.lines);
    const computedResult = computeRecurringSalesLines(storedLines, schedule.currency);
    if (computedResult.error !== null) {
      if (triggerKind === 'scheduled') {
        return recordFailedScheduledRun(ctx, schedule, billingPeriod, runDate, `LINES_${computedResult.error}`);
      }
      assertValidLines(storedLines, schedule.currency);
    }

    let resolvedSeriesId = schedule.series_id;
    if (resolvedSeriesId !== null) {
      const series = await ctx.trx
        .selectFrom('ludy_finance.einvoice_series')
        .select(['legal_entity_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', resolvedSeriesId)
        .executeTakeFirst();
      if (!series || series.legal_entity_id !== schedule.legal_entity_id) {
        resolvedSeriesId = null;
      }
    }

    let resolvedPartyId = schedule.buyer_kind === 'consumer' ? null : schedule.buyer_party_id;
    if (resolvedPartyId !== null) {
      const party = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', resolvedPartyId)
        .executeTakeFirst();
      if (!party) {
        resolvedPartyId = null;
      }
    }

    const draftId = randomUUID();
    const { computed } = computedResult;
    // Scheduled runs stamp invoice_date with today (VN) so delayed sweeps never produce backdated drafts with null late_reason.
    const draftInvoiceDate = triggerKind === 'scheduled' ? today : runDate;

    const insertDraft = async () => {
      await ctx.trx
        .insertInto('ludy_finance.einvoice_draft')
        .values({
          org_id: ctx.orgId,
          id: draftId,
          legal_entity_id: schedule.legal_entity_id,
          series_id: resolvedSeriesId,
          invoice_date: draftInvoiceDate,
          sale_date: null,
          late_reason: null,
          currency: schedule.currency,
          buyer_kind: schedule.buyer_kind,
          buyer_party_id: resolvedPartyId,
          buyer_tax_code: schedule.buyer_kind === 'consumer' ? null : schedule.buyer_tax_code,
          buyer_name: schedule.buyer_kind === 'consumer' ? null : schedule.buyer_name,
          buyer_address: schedule.buyer_kind === 'consumer' ? null : schedule.buyer_address,
          buyer_email: schedule.buyer_kind === 'consumer' ? null : schedule.buyer_email,
          buyer_identity_kind: null,
          buyer_identity: null,
          buyer_nationality: null,
          subtotal: computed.subtotal,
          vat_amount: computed.vatAmount,
          total: computed.total,
          created_by: userId,
        })
        .execute();

      // Insert lines with source_kind = NULL so accountants can freely edit the draft before issuing.
      if (computed.lines.length > 0) {
        await ctx.trx
          .insertInto('ludy_finance.einvoice_draft_line')
          .values(
            computed.lines.map((line, index) => ({
              org_id: ctx.orgId,
              legal_entity_id: schedule.legal_entity_id,
              draft_id: draftId,
              line_no: index + 1,
              description: line.description,
              unit: line.unit,
              quantity: line.quantity,
              unit_price: line.unitPrice,
              amount: line.amount,
              vat_rate: line.vatRate,
              vat_amount: line.vatAmount,
              source_kind: null,
              source_id: null,
              source_line_no: null,
            })),
          )
          .execute();
      }
    };

    let paymentCollectionIntentId: string | null = null;
    const createPaymentIntentIfNeeded = async () => {
      if (schedule.attach_payment_link && schedule.currency === 'VND' && money(computed.total).gt(0)) {
        const intent = await ctx.run<{ id: string }>('finance.payment_collection.create_intent', {
          legalEntityId: schedule.legal_entity_id,
          provider: 'sandbox',
          referenceKind: 'invoice',
          referenceId: draftId,
          ...(resolvedPartyId ? { partyId: resolvedPartyId } : {}),
          amount: computed.total,
          currency: 'VND',
          description: `Recurring invoice draft ${billingPeriod}`,
        });
        paymentCollectionIntentId = intent.id;
      }
    };

    if (triggerKind === 'scheduled') {
      await sql`SAVEPOINT sp_recurring_sales_draft`.execute(ctx.trx);
      try {
        await insertDraft();
        await createPaymentIntentIfNeeded();
        await sql`RELEASE SAVEPOINT sp_recurring_sales_draft`.execute(ctx.trx);
      } catch (error) {
        const code = (error as { code?: string } | null)?.code;
        if (code === '23514' || code === '23503' || code === '23502' || code === '22P02') {
          await sql`ROLLBACK TO SAVEPOINT sp_recurring_sales_draft`.execute(ctx.trx);
          await sql`RELEASE SAVEPOINT sp_recurring_sales_draft`.execute(ctx.trx);
          return recordFailedScheduledRun(ctx, schedule, billingPeriod, runDate, `DRAFT_PG_${code}`);
        }
        throw error;
      }
    } else {
      await insertDraft();
      await createPaymentIntentIfNeeded();
    }

    const insertedRun = (await ctx.trx
      .insertInto('ludy_finance.recurring_sales_invoice_run')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: schedule.legal_entity_id,
        schedule_id: schedule.id,
        billing_period: billingPeriod,
        run_date: runDate,
        trigger_kind: triggerKind,
        status: 'generated',
        einvoice_draft_id: draftId,
        payment_collection_intent_id: paymentCollectionIntentId,
        error_code: null,
        created_by: userId,
      })
      .returningAll()
      .executeTakeFirstOrThrow()) as unknown as RunRow;

    const nextLastRunOn =
      schedule.last_run_on === null || runDate > schedule.last_run_on ? runDate : schedule.last_run_on;
    const { nextRunOn, nextStatus } = computeNextScheduleState(schedule, billingPeriod);

    await ctx.trx
      .updateTable('ludy_finance.recurring_sales_invoice')
      .set({
        last_run_on: nextLastRunOn,
        next_run_on: nextRunOn,
        status: nextStatus,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', schedule.id)
      .execute();

    // Notify finance accountants and org owners/admins on scheduled system runs (notifyMembers requires a system actor).
    if (ctx.actor.type === 'system') {
      const [owners, accountants] = await Promise.all([
        ownersAndAdmins(ctx),
        financeAccountants(ctx, schedule.legal_entity_id),
      ]);
      const recipients = [...new Set([...owners, ...accountants])];
      if (recipients.length > 0) {
        await notifyMembers(ctx, {
          kind: 'finance.recurring_sales_draft_ready',
          users: recipients,
          key: `recurring_sales_draft:${schedule.id}:${billingPeriod}`,
          legalEntityId: schedule.legal_entity_id,
          detail: {
            scheduleId: schedule.id,
            einvoiceDraftId: draftId,
            billingPeriod,
            runDate,
            triggerKind,
            total: plain(computed.total),
            currency: schedule.currency,
          },
        });
      }
    }

    ctx.audit({
      scheduleId: schedule.id,
      runId: insertedRun.id,
      einvoiceDraftId: draftId,
      paymentCollectionIntentId,
      legalEntityId: schedule.legal_entity_id,
      billingPeriod,
      runDate,
      triggerKind,
      lineCount: computed.lines.length,
      total: plain(computed.total),
      nextRunOn,
      scheduleStatus: nextStatus,
      created: true,
    });

    return zRecurringSalesInvoiceRunResult.parse({
      run: toRunDto({ ...insertedRun, einvoice_draft_state: 'draft' }),
      created: true,
      einvoiceDraftId: draftId,
      paymentCollectionIntentId,
      nextRunOn,
      scheduleStatus: nextStatus,
    });
  },
});

function scheduleDueInMonth(schedule: Pick<ScheduleRow, 'cadence' | 'start_date'>, monthNum: number): boolean {
  if (schedule.cadence === 'monthly') return true;
  const startMonth = Number(schedule.start_date.slice(5, 7));
  if (schedule.cadence === 'quarterly') return ((monthNum - startMonth) % 3 + 3) % 3 === 0;
  return monthNum === startMonth;
}

export const financeRecurringSalesInvoiceGenerateForMonthCommand = defineCommand({
  name: 'finance.recurring_sales_invoice.generate_for_month',
  input: zRecurringSalesInvoiceGenerateForMonthInput,
  // Generates UNISSUED sales e-invoice drafts (and optional pending payment-collection intent drafts)
  // for a chosen YYYY-MM month by delegating each due schedule to finance.recurring_sales_invoice.run_period,
  // strictly preserving the one-draft-per-schedule-per-period invariant across automatic & manual runs.
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (
    ctx,
    input: RecurringSalesInvoiceGenerateForMonthInput,
  ): Promise<RecurringSalesInvoiceGenerateForMonthResult> => {
    if (ctx.actor.type !== 'user') throw usersOnly();
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    const year = Number(input.month.slice(0, 4));
    const monthNum = Number(input.month.slice(5, 7));

    let query = ctx.trx
      .selectFrom('ludy_finance.recurring_sales_invoice')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity);

    const requestedIds = input.scheduleIds ? [...new Set(input.scheduleIds)] : null;
    if (requestedIds) {
      query = query.where('id', 'in', requestedIds);
    } else {
      query = query.where('status', '=', 'active');
    }

    const schedules = (await query
      .orderBy('day_of_month', 'asc')
      .orderBy('id', 'asc')
      .limit(RECURRING_SALES_INVOICES_MAX)
      .execute()) as unknown as ScheduleRow[];

    const created: RecurringSalesInvoiceGenerateForMonthCreatedItem[] = [];
    const skipped: RecurringSalesInvoiceGenerateForMonthSkippedItem[] = [];
    const failed: RecurringSalesInvoiceGenerateForMonthFailedItem[] = [];

    if (requestedIds) {
      const foundIds = new Set(schedules.map((s) => s.id));
      for (const reqId of requestedIds) {
        if (!foundIds.has(reqId)) {
          failed.push({
            scheduleId: reqId,
            code: 'RECURRING_SALES_NOT_FOUND',
            message: 'Không tìm thấy lịch hóa đơn bán ra định kỳ',
          });
        }
      }
    }

    for (const schedule of schedules) {
      if (schedule.status !== 'active') {
        skipped.push({ scheduleId: schedule.id, billingPeriod: null, reason: 'inactive', einvoiceDraftId: null });
        continue;
      }
      if (!scheduleDueInMonth(schedule, monthNum)) {
        skipped.push({ scheduleId: schedule.id, billingPeriod: null, reason: 'not_due_in_period', einvoiceDraftId: null });
        continue;
      }
      const runDate = clampDate(year, monthNum, Number(schedule.day_of_month));
      const billingPeriod = billingPeriodForDate(runDate, schedule.cadence);
      if (runDate < schedule.start_date || (schedule.end_date !== null && runDate > schedule.end_date)) {
        skipped.push({ scheduleId: schedule.id, billingPeriod, reason: 'out_of_range', einvoiceDraftId: null });
        continue;
      }

      await sql`SAVEPOINT sp_recurring_sales_month`.execute(ctx.trx);
      try {
        const res = await ctx.run<RecurringSalesInvoiceRunResult>('finance.recurring_sales_invoice.run_period', {
          id: schedule.id,
          legalEntityId: entity,
          billingPeriod,
          runDate,
        });
        await sql`RELEASE SAVEPOINT sp_recurring_sales_month`.execute(ctx.trx);

        if (!res.created || !res.einvoiceDraftId) {
          skipped.push({
            scheduleId: schedule.id,
            billingPeriod,
            reason: 'already_generated',
            einvoiceDraftId: res.einvoiceDraftId ?? null,
          });
        } else {
          const { computed } = computeRecurringSalesLines(parseStoredRecurringSalesLines(schedule.lines), schedule.currency);
          created.push({
            scheduleId: schedule.id,
            billingPeriod,
            einvoiceDraftId: res.einvoiceDraftId,
            paymentCollectionIntentId: res.paymentCollectionIntentId ?? null,
            runDate,
            total: plain(computed.total),
            currency: schedule.currency,
          });
        }
      } catch (error: unknown) {
        await sql`ROLLBACK TO SAVEPOINT sp_recurring_sales_month`.execute(ctx.trx);
        await sql`RELEASE SAVEPOINT sp_recurring_sales_month`.execute(ctx.trx);
        if (error instanceof DomainError) {
          failed.push({ scheduleId: schedule.id, code: error.code, message: error.message });
        } else {
          const pgCode = (error as { code?: string } | null)?.code;
          if (pgCode === '23514' || pgCode === '23503' || pgCode === '23502' || pgCode === '22P02' || pgCode === '22003') {
            failed.push({
              scheduleId: schedule.id,
              code: `DRAFT_PG_${pgCode}`,
              message: 'Không thể tạo hóa đơn nháp do dữ liệu lịch định kỳ không hợp lệ',
            });
          } else {
            throw error;
          }
        }
      }
    }

    ctx.audit({
      legalEntityId: entity,
      month: input.month,
      createdCount: created.length,
      skippedCount: skipped.length,
      failedCount: failed.length,
      draftIds: created.map((c) => c.einvoiceDraftId),
      intentIds: created.map((c) => c.paymentCollectionIntentId).filter((id): id is string => id !== null),
    });

    return zRecurringSalesInvoiceGenerateForMonthResult.parse({
      legalEntityId: entity,
      month: input.month,
      created,
      skipped,
      failed,
    });
  },
});

export const recurringSalesInvoiceCommands = [
  financeRecurringSalesInvoiceCreateCommand,
  financeRecurringSalesInvoiceUpdateCommand,
  financeRecurringSalesInvoiceSetStatusCommand,
  financeRecurringSalesInvoiceDeleteCommand,
  financeRecurringSalesInvoiceRunPeriodCommand,
  financeRecurringSalesInvoiceGenerateForMonthCommand,
];

export const recurringSalesInvoiceQueries = [
  financeRecurringSalesInvoiceListQuery,
  financeRecurringSalesInvoiceGetQuery,
  financeRecurringSalesInvoiceSummaryQuery,
];
