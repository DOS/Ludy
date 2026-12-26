// SPDX-License-Identifier: AGPL-3.0-only
// Recurring customer invoice templates and idempotent draft generator (Wave 25-5; Refs #12904):
// - finance.recurring_invoice_templates.list (read-only query, all roles): lists an entity's recurring customer
//   invoice templates plus their generation status for the requested YYYY-MM period.
// - finance.recurring_invoice_template.set (R1 internal command, owner/admin, user actors only): creates or updates
//   a template under a per-entity advisory lock. Audits structural fields only (NEVER label or line descriptions, #5333)
//   and returns { id, legalEntityId }.
// - finance.recurring_invoice_template.remove (R1 internal command, owner/admin, user actors only): deletes a template
//   (existing generation history stays intact with template_id set to NULL via ON DELETE SET NULL). Structural audit only.
// - finance.recurring_invoice.generate_drafts (R1 internal command, owner/admin/member, user actors only): creates
//   UNISSUED sales invoice drafts (ludy_finance.einvoice_draft + einvoice_draft_line, state = 'draft') and optional
//   pending payment-collection intent drafts (status = 'pending') idempotently per (org_id, template_id, period_ym).
//   HARD SAFETY INVARIANT: NEVER calls finance.einvoice.issue and NEVER auto-posts journal entries; human approval
//   remains mandatory before issuing or sending.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { MemberRole, RecurringInvoiceFrequency } from '@ludy/db';
import {
  RECURRING_INVOICE_TEMPLATES_MAX,
  isGlobalPack,
  zFinanceRecurringInvoiceGenerateDraftsInput,
  zFinanceRecurringInvoiceGenerateDraftsResult,
  zFinanceRecurringInvoiceTemplateRemoveInput,
  zFinanceRecurringInvoiceTemplateRemoved,
  zFinanceRecurringInvoiceTemplateSaved,
  zFinanceRecurringInvoiceTemplateSetInput,
  zFinanceRecurringInvoiceTemplatesList,
  zFinanceRecurringInvoiceTemplatesListInput,
  type FinanceRecurringInvoiceGenerateDraftsInput,
  type FinanceRecurringInvoiceGenerateDraftsResult,
  type FinanceRecurringInvoiceTemplateRemoveInput,
  type FinanceRecurringInvoiceTemplateRemoved,
  type FinanceRecurringInvoiceTemplateSaved,
  type FinanceRecurringInvoiceTemplateSetInput,
  type FinanceRecurringInvoiceTemplatesList,
  type FinanceRecurringInvoiceTemplatesListInput,
  type RecurringInvoiceFailedItem,
  type RecurringInvoiceGeneratedItem,
  type RecurringInvoiceLineInput,
  type RecurringInvoiceSkippedItem,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { orgBookCurrency, orgLocale } from './book-currency.ts';
import { canonical } from './domain/money.ts';
import {
  clampDayToMonth,
  computeRecurringInvoiceLines,
  isDueInPeriod,
  mapDraftStateToGenerationStatus,
  parseStoredRecurringInvoiceLines,
  type RecurringInvoiceLineError,
} from './domain/recurring-invoices.ts';
import { resolveLegalEntity } from './legal-entity.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const REQUESTERS: readonly MemberRole[] = ['owner', 'admin', 'member'];

const usersOnly = () =>
  new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thao tác được với mẫu hóa đơn khách hàng định kỳ');
const templateNotFound = () =>
  new DomainError('NOT_FOUND', 404, 'Không tìm thấy mẫu hóa đơn khách hàng định kỳ trong pháp nhân này');
const templateLimit = () =>
  new DomainError(
    'RECURRING_INVOICE_TEMPLATE_LIMIT',
    422,
    `Mỗi pháp nhân chỉ lưu được tối đa ${RECURRING_INVOICE_TEMPLATES_MAX} mẫu hóa đơn định kỳ; hãy xóa bớt một mẫu trước khi thêm mới`,
  );

const LINE_ERROR_MESSAGES: Record<RecurringInvoiceLineError, string> = {
  EMPTY: 'Mẫu hóa đơn định kỳ cần ít nhất một dòng hàng hóa hoặc dịch vụ',
  DESCRIPTION_REQUIRED: 'Mỗi dòng hóa đơn cần có nội dung hàng hóa hoặc dịch vụ',
  QUANTITY_INVALID: 'Số lượng trên dòng hóa đơn phải lớn hơn 0',
  PRICE_INVALID: 'Đơn giá trên dòng hóa đơn không hợp lệ',
  VAT_RATE_INVALID: 'Thuế suất GTGT trên dòng hóa đơn không hợp lệ',
  CURRENCY_UNSUPPORTED: 'Mã tiền tệ của mẫu hóa đơn chưa được hỗ trợ',
  TOTAL_TOO_LARGE: 'Tổng số tiền của hóa đơn vượt quá giới hạn cho phép',
};

const COLUMNS = [
  'id',
  'legal_entity_id',
  'party_id',
  'label',
  'frequency',
  'day_of_month',
  'currency',
  'lines_json',
  'auto_payment_link',
  'active',
] as const;

interface TemplateRow {
  id: string;
  legal_entity_id: string;
  party_id: string;
  label: string;
  frequency: RecurringInvoiceFrequency;
  day_of_month: number;
  currency: string;
  lines_json: unknown;
  auto_payment_link: boolean;
  active: boolean;
}

interface PartySnapshot {
  id: string;
  kind: string;
  name: string;
  tax_code: string | null;
  address: string | null;
  email: string | null;
}

const plain = (value: string): string => canonical(money(value));

// Structural audit payload only: NEVER includes `label` or line descriptions (PII, #5333).
const auditOf = (
  row: TemplateRow,
  total: string,
  lineCount: number,
  prefix = '',
): Record<string, unknown> => ({
  [`${prefix}party_id`]: row.party_id,
  [`${prefix}frequency`]: row.frequency,
  [`${prefix}day_of_month`]: Number(row.day_of_month),
  [`${prefix}currency`]: row.currency,
  [`${prefix}line_count`]: lineCount,
  [`${prefix}total`]: plain(total),
  [`${prefix}auto_payment_link`]: row.auto_payment_link,
  [`${prefix}active`]: row.active,
});

const lockTemplates = (ctx: CommandContext, entity: string) =>
  sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`finance.recurring_invoice_template:${ctx.orgId}:${entity}`}, 0))`.execute(
    ctx.trx,
  );

const lockGeneration = (ctx: CommandContext, entity: string, periodYm: string) =>
  sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`finance.recurring_invoice_generation:${ctx.orgId}:${entity}:${periodYm}`}, 0))`.execute(
    ctx.trx,
  );

async function templateById(ctx: Pick<QueryContext, 'trx' | 'orgId'>, id: string): Promise<TemplateRow | null> {
  const row = await ctx.trx
    .selectFrom('ludy_finance.recurring_invoice_template')
    .select([...COLUMNS])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', id)
    .executeTakeFirst();
  return (row as unknown as TemplateRow | undefined) ?? null;
}

async function fetchParty(ctx: Pick<QueryContext, 'trx' | 'orgId'>, partyId: string): Promise<PartySnapshot | null> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'kind', 'name', 'tax_code', 'address', 'email'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', partyId)
    .executeTakeFirst();
  return (row as unknown as PartySnapshot | undefined) ?? null;
}

async function isInternationalOrg(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<boolean> {
  const locale = await orgLocale(ctx);
  return isGlobalPack({ localizationPack: locale.localizationPack });
}

function assertValidLines(
  lines: readonly RecurringInvoiceLineInput[],
  currency: string,
  international: boolean,
) {
  const result = computeRecurringInvoiceLines(lines, currency, { international });
  if (result.error !== null) {
    throw new DomainError(`RECURRING_INVOICE_${result.error}`, 422, LINE_ERROR_MESSAGES[result.error]);
  }
  return result;
}

export const financeRecurringInvoiceTemplatesListQuery = defineQuery({
  name: 'finance.recurring_invoice_templates.list',
  input: zFinanceRecurringInvoiceTemplatesListInput,
  access: ALL,
  handler: async (
    ctx,
    input: FinanceRecurringInvoiceTemplatesListInput,
  ): Promise<FinanceRecurringInvoiceTemplatesList> => {
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    const international = await isInternationalOrg(ctx);
    const { rows } = await sql<{
      id: string;
      legal_entity_id: string;
      party_id: string;
      party_name: string | null;
      label: string;
      frequency: RecurringInvoiceFrequency;
      day_of_month: number;
      currency: string;
      lines_json: unknown;
      auto_payment_link: boolean;
      active: boolean;
      generation_id: string | null;
      einvoice_draft_id: string | null;
      payment_collection_intent_id: string | null;
      draft_state: string | null;
    }>`
      SELECT
        t.id,
        t.legal_entity_id,
        t.party_id,
        p.name AS party_name,
        t.label,
        t.frequency,
        t.day_of_month,
        t.currency,
        t.lines_json,
        t.auto_payment_link,
        t.active,
        latest.generation_id,
        latest.einvoice_draft_id,
        latest.payment_collection_intent_id,
        latest.draft_state
      FROM ludy_finance.recurring_invoice_template t
      LEFT JOIN ludy_kernel.party p
        ON p.org_id = t.org_id AND p.id = t.party_id
      LEFT JOIN LATERAL (
        SELECT
          g.id AS generation_id,
          g.einvoice_draft_id,
          g.payment_collection_intent_id,
          d.state AS draft_state
        FROM ludy_finance.recurring_invoice_generation g
        LEFT JOIN ludy_finance.einvoice_draft d
          ON d.org_id = g.org_id AND d.id = g.einvoice_draft_id
        WHERE g.org_id = t.org_id
          AND g.template_id = t.id
          AND g.period_ym = ${input.month}
          AND g.einvoice_draft_id IS NOT NULL
        ORDER BY g.created_at DESC, g.id DESC
        LIMIT 1
      ) latest ON true
      WHERE t.org_id = ${ctx.orgId}
        AND t.legal_entity_id = ${entity}
      ORDER BY t.active DESC, t.day_of_month ASC, t.id ASC
      LIMIT ${RECURRING_INVOICE_TEMPLATES_MAX}`.execute(ctx.trx);

    return zFinanceRecurringInvoiceTemplatesList.parse({
      legalEntityId: entity,
      month: input.month,
      limit: RECURRING_INVOICE_TEMPLATES_MAX,
      templates: rows.map((row) => {
        const storedLines = parseStoredRecurringInvoiceLines(row.lines_json);
        const { computed } = computeRecurringInvoiceLines(storedLines, row.currency, { international });
        return {
          id: row.id,
          legalEntityId: row.legal_entity_id,
          partyId: row.party_id,
          partyName: row.party_name,
          label: row.label,
          frequency: row.frequency,
          dayOfMonth: Number(row.day_of_month),
          currency: row.currency,
          lines: computed.lines.map((line, idx) => ({
            lineNo: idx + 1,
            description: line.description,
            unit: line.unit,
            quantity: plain(line.quantity),
            unitPrice: plain(line.unitPrice),
            amount: plain(line.amount),
            vatRate: line.vatRate,
            vatAmount: plain(line.vatAmount),
          })),
          subtotal: plain(computed.subtotal),
          vatAmount: plain(computed.vatAmount),
          total: plain(computed.total),
          autoPaymentLink: row.auto_payment_link,
          active: row.active,
          dueInPeriod: isDueInPeriod(input.month, row.frequency),
          generationStatus: mapDraftStateToGenerationStatus(row.generation_id !== null, row.draft_state),
          einvoiceDraftId: row.einvoice_draft_id,
          paymentCollectionIntentId: row.payment_collection_intent_id,
          invoiceDate: clampDayToMonth(input.month, Number(row.day_of_month)),
        };
      }),
    });
  },
});

export const financeRecurringInvoiceTemplateSetCommand = defineCommand({
  name: 'finance.recurring_invoice_template.set',
  input: zFinanceRecurringInvoiceTemplateSetInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (
    ctx,
    input: FinanceRecurringInvoiceTemplateSetInput,
  ): Promise<FinanceRecurringInvoiceTemplateSaved> => {
    if (ctx.actor.type !== 'user') throw usersOnly();

    const party = await fetchParty(ctx, input.partyId);
    if (!party) {
      throw new DomainError('PARTY_NOT_FOUND', 422, 'Không tìm thấy khách hàng đã chọn; hãy chọn lại');
    }

    const bookCurrency = await orgBookCurrency(ctx);
    const international = await isInternationalOrg(ctx);
    const currency = input.currency.trim().toUpperCase();
    if (currency !== bookCurrency) {
      throw new DomainError(
        'UNSUPPORTED_CURRENCY',
        422,
        `Mẫu hóa đơn định kỳ chỉ hỗ trợ đồng tiền hạch toán ${bookCurrency}`,
        { currency, bookCurrency },
      );
    }
    const { normalized, computed } = assertValidLines(input.lines, currency, international);
    const linesJson = JSON.stringify(normalized);

    if (input.id) {
      const before = await templateById(ctx, input.id);
      if (!before || (input.legalEntityId !== undefined && input.legalEntityId !== before.legal_entity_id)) {
        throw templateNotFound();
      }
      await lockTemplates(ctx, before.legal_entity_id);
      const current = await templateById(ctx, input.id);
      if (!current) throw templateNotFound();
      const prevLines = parseStoredRecurringInvoiceLines(current.lines_json);
      const prevComputed = computeRecurringInvoiceLines(prevLines, current.currency, { international }).computed;

      const updated = (await ctx.trx
        .updateTable('ludy_finance.recurring_invoice_template')
        .set({
          party_id: input.partyId,
          label: input.label,
          frequency: input.frequency,
          day_of_month: input.dayOfMonth,
          currency,
          lines_json: sql<string>`${linesJson}::jsonb`,
          auto_payment_link: input.autoPaymentLink ?? current.auto_payment_link,
          active: input.active ?? current.active,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.id)
        .returning([...COLUMNS])
        .executeTakeFirst()) as unknown as TemplateRow | undefined;

      if (!updated) throw templateNotFound();
      ctx.audit({
        template_id: updated.id,
        legal_entity_id: updated.legal_entity_id,
        created: false,
        ...auditOf(updated, computed.total, normalized.length),
        ...auditOf(current, prevComputed.total, prevLines.length, 'previous_'),
      });
      return zFinanceRecurringInvoiceTemplateSaved.parse({ id: updated.id, legalEntityId: updated.legal_entity_id });
    }

    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    await lockTemplates(ctx, entity);

    const held = await ctx.trx
      .selectFrom('ludy_finance.recurring_invoice_template')
      .select(sql<string>`count(*)`.as('n'))
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity)
      .executeTakeFirst();

    if (Number(held?.n ?? 0) >= RECURRING_INVOICE_TEMPLATES_MAX) {
      throw templateLimit();
    }

    const inserted = (await ctx.trx
      .insertInto('ludy_finance.recurring_invoice_template')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: entity,
        party_id: input.partyId,
        label: input.label,
        frequency: input.frequency,
        day_of_month: input.dayOfMonth,
        currency,
        lines_json: sql<string>`${linesJson}::jsonb`,
        auto_payment_link: input.autoPaymentLink ?? false,
        active: input.active ?? true,
        created_by: ctx.actor.userId,
      })
      .returning([...COLUMNS])
      .executeTakeFirstOrThrow()) as unknown as TemplateRow;

    ctx.audit({
      template_id: inserted.id,
      legal_entity_id: inserted.legal_entity_id,
      created: true,
      ...auditOf(inserted, computed.total, normalized.length),
    });

    return zFinanceRecurringInvoiceTemplateSaved.parse({ id: inserted.id, legalEntityId: inserted.legal_entity_id });
  },
});

export const financeRecurringInvoiceTemplateRemoveCommand = defineCommand({
  name: 'finance.recurring_invoice_template.remove',
  input: zFinanceRecurringInvoiceTemplateRemoveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (
    ctx,
    input: FinanceRecurringInvoiceTemplateRemoveInput,
  ): Promise<FinanceRecurringInvoiceTemplateRemoved> => {
    if (ctx.actor.type !== 'user') throw usersOnly();
    const before = await templateById(ctx, input.id);
    if (!before || (input.legalEntityId !== undefined && input.legalEntityId !== before.legal_entity_id)) {
      throw templateNotFound();
    }
    await lockTemplates(ctx, before.legal_entity_id);
    const current = await templateById(ctx, input.id);
    if (!current) throw templateNotFound();
    const international = await isInternationalOrg(ctx);
    const prevLines = parseStoredRecurringInvoiceLines(current.lines_json);
    const prevComputed = computeRecurringInvoiceLines(prevLines, current.currency, { international }).computed;

    const gone = await ctx.trx
      .deleteFrom('ludy_finance.recurring_invoice_template')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returning(['id'])
      .executeTakeFirst();
    if (!gone) throw templateNotFound();

    ctx.audit({
      template_id: input.id,
      legal_entity_id: current.legal_entity_id,
      ...auditOf(current, prevComputed.total, prevLines.length),
    });
    return zFinanceRecurringInvoiceTemplateRemoved.parse({ id: input.id });
  },
});

export const financeRecurringInvoiceGenerateDraftsCommand = defineCommand({
  name: 'finance.recurring_invoice.generate_drafts',
  input: zFinanceRecurringInvoiceGenerateDraftsInput,
  // Creates UNISSUED sales invoice drafts (and optional pending payment-collection intent drafts).
  // NEVER calls finance.einvoice.issue and NEVER posts journal entries without human approval.
  risk: 'R1',
  sideEffect: 'internal',
  access: REQUESTERS,
  handler: async (
    ctx,
    input: FinanceRecurringInvoiceGenerateDraftsInput,
  ): Promise<FinanceRecurringInvoiceGenerateDraftsResult> => {
    if (ctx.actor.type !== 'user') throw usersOnly();
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    const bookCurrency = await orgBookCurrency(ctx);
    const international = await isInternationalOrg(ctx);
    await lockGeneration(ctx, entity, input.month);

    const defaultSeries = await ctx.trx
      .selectFrom('ludy_finance.einvoice_series')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity)
      .where('is_default', '=', true)
      .executeTakeFirst();
    const defaultSeriesId = defaultSeries?.id ?? null;

    let templatesQuery = ctx.trx
      .selectFrom('ludy_finance.recurring_invoice_template')
      .select([...COLUMNS])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity);

    const requestedIds = input.templateIds ? [...new Set(input.templateIds)] : null;
    if (requestedIds) {
      templatesQuery = templatesQuery.where('id', 'in', requestedIds);
    } else {
      templatesQuery = templatesQuery.where('active', '=', true);
    }

    const templates = (await templatesQuery
      .orderBy('day_of_month', 'asc')
      .orderBy('id', 'asc')
      .limit(RECURRING_INVOICE_TEMPLATES_MAX)
      .execute()) as unknown as TemplateRow[];

    const templateIds = templates.map((t) => t.id);
    const existingByTemplate = new Map<string, string | null>();
    if (templateIds.length > 0) {
      const existingRows = await ctx.trx
        .selectFrom('ludy_finance.recurring_invoice_generation')
        .select(['template_id', 'einvoice_draft_id'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entity)
        .where('period_ym', '=', input.month)
        .where('template_id', 'in', templateIds)
        .where('einvoice_draft_id', 'is not', null)
        .execute();

      for (const row of existingRows) {
        if (row.template_id) {
          existingByTemplate.set(row.template_id, row.einvoice_draft_id);
        }
      }
    }

    const created: RecurringInvoiceGeneratedItem[] = [];
    const skipped: RecurringInvoiceSkippedItem[] = [];
    const failed: RecurringInvoiceFailedItem[] = [];

    if (requestedIds) {
      const foundIds = new Set(templateIds);
      for (const reqId of requestedIds) {
        if (!foundIds.has(reqId)) {
          failed.push({
            templateId: reqId,
            code: 'NOT_FOUND',
            message: 'Không tìm thấy mẫu hóa đơn khách hàng định kỳ trong pháp nhân này',
          });
        }
      }
    }

    for (const template of templates) {
      if (existingByTemplate.has(template.id)) {
        skipped.push({
          templateId: template.id,
          reason: 'already_generated',
          einvoiceDraftId: existingByTemplate.get(template.id) ?? null,
        });
        continue;
      }
      if (!template.active) {
        skipped.push({ templateId: template.id, reason: 'inactive', einvoiceDraftId: null });
        continue;
      }
      if (!isDueInPeriod(input.month, template.frequency)) {
        skipped.push({ templateId: template.id, reason: 'not_due_in_period', einvoiceDraftId: null });
        continue;
      }
      if (template.currency.toUpperCase() !== bookCurrency) {
        failed.push({
          templateId: template.id,
          code: 'UNSUPPORTED_CURRENCY',
          message: `Mẫu hóa đơn định kỳ chỉ hỗ trợ đồng tiền hạch toán ${bookCurrency}`,
        });
        continue;
      }

      const invoiceDate = clampDayToMonth(input.month, Number(template.day_of_month));
      const storedLines = parseStoredRecurringInvoiceLines(template.lines_json);
      const lineCalc = computeRecurringInvoiceLines(storedLines, template.currency, { international });
      if (lineCalc.error !== null) {
        failed.push({
          templateId: template.id,
          code: `RECURRING_INVOICE_${lineCalc.error}`,
          message: LINE_ERROR_MESSAGES[lineCalc.error],
        });
        continue;
      }

      const party = await fetchParty(ctx, template.party_id);
      if (!party) {
        failed.push({
          templateId: template.id,
          code: 'PARTY_NOT_FOUND',
          message: 'Không tìm thấy khách hàng của mẫu hóa đơn này',
        });
        continue;
      }

      const buyerKind = party.kind === 'person' ? 'individual' : 'business';
      const draftId = randomUUID();
      const { computed } = lineCalc;

      await sql`SAVEPOINT sp_recurring_invoice_draft`.execute(ctx.trx);
      try {
        // Check earlier deleted-draft generation rows for this period: block if already paid/partial, cancel if pending.
        const orphanedIntents = await ctx.trx
          .selectFrom('ludy_finance.recurring_invoice_generation as g')
          .innerJoin('ludy_finance.payment_collection_intent as pi', (join) =>
            join.onRef('pi.org_id', '=', 'g.org_id').onRef('pi.id', '=', 'g.payment_collection_intent_id'),
          )
          .select(['pi.id', 'pi.status'])
          .where('g.org_id', '=', ctx.orgId)
          .where('g.legal_entity_id', '=', entity)
          .where('g.template_id', '=', template.id)
          .where('g.period_ym', '=', input.month)
          .where('g.einvoice_draft_id', 'is', null)
          .where('pi.status', 'in', ['pending', 'partial', 'paid'])
          .execute();
        if (orphanedIntents.some((intent) => intent.status === 'partial' || intent.status === 'paid')) {
          throw new DomainError(
            'PERIOD_ALREADY_COLLECTED',
            409,
            'Kỳ hóa đơn này đã ghi nhận thanh toán từ nháp trước đó, không thể tạo lại yêu cầu thu tiền mới',
          );
        }
        for (const orphan of orphanedIntents) {
          if (orphan.status === 'pending') {
            await ctx.run('finance.payment_collection.cancel_intent', {
              intentId: orphan.id,
              legalEntityId: entity,
            });
          }
        }

        await ctx.trx
          .insertInto('ludy_finance.einvoice_draft')
          .values({
            org_id: ctx.orgId,
            id: draftId,
            legal_entity_id: entity,
            series_id: defaultSeriesId,
            invoice_date: invoiceDate,
            sale_date: null,
            late_reason: null,
            currency: template.currency,
            buyer_kind: buyerKind,
            buyer_party_id: party.id,
            buyer_tax_code: party.tax_code,
            buyer_name: party.name,
            buyer_address: party.address,
            buyer_email: party.email,
            buyer_identity_kind: null,
            buyer_identity: null,
            buyer_nationality: null,
            subtotal: computed.subtotal,
            vat_amount: computed.vatAmount,
            total: computed.total,
            created_by: ctx.actor.userId,
          })
          .execute();

        await ctx.trx
          .insertInto('ludy_finance.einvoice_draft_line')
          .values(
            computed.lines.map((line, index) => ({
              org_id: ctx.orgId,
              legal_entity_id: entity,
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

        let paymentCollectionIntentId: string | null = null;
        if (template.auto_payment_link && template.currency === 'VND' && money(computed.total).gt(0)) {
          const intent = await ctx.run<{ id: string }>('finance.payment_collection.create_intent', {
            legalEntityId: entity,
            provider: 'sandbox',
            referenceKind: 'invoice',
            referenceId: draftId,
            partyId: party.id,
            amount: computed.total,
            currency: 'VND',
            description: `Recurring invoice draft ${input.month}`,
          });
          paymentCollectionIntentId = intent.id;
        }

        await ctx.trx
          .insertInto('ludy_finance.recurring_invoice_generation')
          .values({
            org_id: ctx.orgId,
            legal_entity_id: entity,
            template_id: template.id,
            period_ym: input.month,
            einvoice_draft_id: draftId,
            payment_collection_intent_id: paymentCollectionIntentId,
            created_by: ctx.actor.userId,
          })
          .execute();

        await sql`RELEASE SAVEPOINT sp_recurring_invoice_draft`.execute(ctx.trx);
        existingByTemplate.set(template.id, draftId);
        created.push({
          templateId: template.id,
          einvoiceDraftId: draftId,
          paymentCollectionIntentId,
          invoiceDate,
          total: computed.total,
          currency: template.currency,
        });
      } catch (error: unknown) {
        await sql`ROLLBACK TO SAVEPOINT sp_recurring_invoice_draft`.execute(ctx.trx);
        await sql`RELEASE SAVEPOINT sp_recurring_invoice_draft`.execute(ctx.trx);
        if (error instanceof DomainError) {
          failed.push({ templateId: template.id, code: error.code, message: error.message });
        } else {
          const pgCode = (error as { code?: string } | null)?.code;
          if (pgCode === '23514' || pgCode === '23503' || pgCode === '23502' || pgCode === '22P02' || pgCode === '22003') {
            failed.push({
              templateId: template.id,
              code: `DRAFT_PG_${pgCode}`,
              message: 'Không thể tạo hóa đơn nháp do dữ liệu mẫu không hợp lệ',
            });
          } else {
            throw error;
          }
        }
      }
    }

    ctx.audit({
      legal_entity_id: entity,
      period_ym: input.month,
      created_count: created.length,
      skipped_count: skipped.length,
      failed_count: failed.length,
      draft_ids: created.map((c) => c.einvoiceDraftId),
      intent_ids: created.map((c) => c.paymentCollectionIntentId).filter((id): id is string => id !== null),
    });

    return zFinanceRecurringInvoiceGenerateDraftsResult.parse({
      legalEntityId: entity,
      month: input.month,
      created,
      skipped,
      failed,
    });
  },
});

export const recurringInvoiceCommands = [
  financeRecurringInvoiceTemplateSetCommand,
  financeRecurringInvoiceTemplateRemoveCommand,
  financeRecurringInvoiceGenerateDraftsCommand,
];

export const recurringInvoiceQueries = [financeRecurringInvoiceTemplatesListQuery];
