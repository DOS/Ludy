// SPDX-License-Identifier: AGPL-3.0-only
// Foreign Contractor Tax (FCT — Circular 103/2014/TT-BTC & Form 01/NTNN; issue #8573 FCT-1, Refs #8572):
// - finance.fct.period (read-only query: saved assessments, totals, fct_01_ntnn receipt, unassessed foreign purchase candidates)
// - finance.fct.declaration (read-only query: period report + taxpayer info for HTKK 01/NTNN XML)
// - finance.fct.upsert (R1 internal command, owner/admin, user-only, server-side deterministic calculation)
// - finance.fct.void (R1 internal command, owner/admin, user-only, draft-only void)
// - finance.fct.export (R0 audit-only command for Excel/XML exports)
// - R3 posting via finance.journal_voucher.prepare ({ fct }) -> kernel.proposal.request -> kernel.proposal.approve
//   -> finance.journal_voucher.record (TK 33382, duplicate guard, atomic fct_assessment posted update).
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  JOURNAL_VOUCHER_KIND,
  vietnamToday,
  zFctPeriodInput,
  zFctUpsertInput,
  zFctVoidInput,
  zId,
  zVatPeriod,
  type FctAssessmentViewContract,
  type FctCandidateDocumentContract,
  type FctPeriodReportContract,
  type FctProposalRequest,
  type FctVoidResultContract,
  type JournalVoucherProposal,
  type JournalVoucherRequest,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { booksOn } from './books.ts';
import {
  FCT_KEY_PREFIX,
  buildFctJournalLines,
  calculateFct,
  fctVoucherDescription,
  fctVoucherKey,
  isFctVoucher,
  parseFctKey,
  type FctAssessmentStatus,
  type FctContractMode,
  type FctServiceCategory,
} from './domain/fct.ts';
import { buildForm01NtnnXml, type Fct01NtnnRow } from './domain/fct-01ntnn-xml.ts';
import { JOURNAL_VOUCHER_SOURCE, journalVoucherTotal } from './domain/journal-voucher.ts';
import { HTKK_AMOUNT_LIMIT, HtkkAmountError, type Vat01Taxpayer } from './domain/vat-01gtgt-xml.ts';
import { vatPeriod, vatPeriodOf } from './domain/vat-return.ts';
import type { FctExportInput } from './fct-export.ts';
import { resolveLegalEntity } from './legal-entity.ts';

type Ctx = Pick<QueryContext, 'trx' | 'orgId'>;

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
export const FCT_ASSESSMENT_LIMIT = 500;
export const FCT_CANDIDATE_LIMIT = 200;

const FCT_EXPORT_FORMATS = ['xlsx', 'htkk_01ntnn_xml'] as const;

export interface FctDeclaration {
  report: FctPeriodReportContract;
  taxpayer: Vat01Taxpayer;
}

function isoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function dateString(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10);
}

function formatAssessmentRow(row: {
  id: string;
  legal_entity_id: string;
  period: string;
  purchase_document_id: string | null;
  invoice_series: string | null;
  invoice_number: string | null;
  invoice_date: string | null;
  party_id: string | null;
  party_name: string | null;
  party_tax_code: string | null;
  contract_mode: FctContractMode;
  service_category: FctServiceCategory;
  currency: string;
  foreign_amount: string;
  exchange_rate: string;
  base_vnd: string;
  cit_rate: string;
  vat_rate: string;
  cit_taxable_vnd: string;
  cit_amount_vnd: string;
  vat_taxable_vnd: string;
  vat_amount_vnd: string;
  deductible_vat: boolean;
  status: FctAssessmentStatus;
  journal_entry_id: string | null;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
}): FctAssessmentViewContract {
  const citAmount = money(row.cit_amount_vnd).toFixed(0);
  const vatAmount = money(row.vat_amount_vnd).toFixed(0);
  const totalTax = money(citAmount).plus(money(vatAmount)).toFixed(0);
  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    period: row.period,
    purchaseDocumentId: row.purchase_document_id,
    invoiceSeries: row.invoice_series,
    invoiceNumber: row.invoice_number,
    invoiceDate: dateString(row.invoice_date),
    partyId: row.party_id,
    partyName: row.party_name,
    partyTaxCode: row.party_tax_code,
    contractMode: row.contract_mode,
    serviceCategory: row.service_category,
    currency: row.currency,
    foreignAmount: money(row.foreign_amount).toFixed(2),
    exchangeRate: money(row.exchange_rate).toFixed(6),
    baseVnd: money(row.base_vnd).toFixed(0),
    citRate: money(row.cit_rate).toFixed(4),
    vatRate: money(row.vat_rate).toFixed(4),
    citTaxableVnd: money(row.cit_taxable_vnd).toFixed(0),
    citAmountVnd: citAmount,
    vatTaxableVnd: money(row.vat_taxable_vnd).toFixed(0),
    vatAmountVnd: vatAmount,
    totalTaxVnd: totalTax,
    deductibleVat: row.deductible_vat,
    status: row.status,
    journalEntryId: row.journal_entry_id,
    createdBy: row.created_by,
    createdAt: isoString(row.created_at),
    updatedAt: isoString(row.updated_at),
  };
}

async function loadAssessmentViewById(ctx: Ctx, id: string): Promise<FctAssessmentViewContract | null> {
  const row = await ctx.trx
    .selectFrom('ludy_finance.fct_assessment as a')
    .leftJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'a.org_id').onRef('p.id', '=', 'a.party_id'))
    .leftJoin('ludy_finance.purchase_document as d', (join) => join.onRef('d.org_id', '=', 'a.org_id').onRef('d.id', '=', 'a.purchase_document_id'))
    .select([
      'a.id',
      'a.legal_entity_id',
      'a.period',
      'a.purchase_document_id',
      'd.invoice_series',
      'd.invoice_number',
      'd.invoice_date',
      'a.party_id',
      'p.name as party_name',
      'p.tax_code as party_tax_code',
      'a.contract_mode',
      'a.service_category',
      'a.currency',
      'a.foreign_amount',
      'a.exchange_rate',
      'a.base_vnd',
      'a.cit_rate',
      'a.vat_rate',
      'a.cit_taxable_vnd',
      'a.cit_amount_vnd',
      'a.vat_taxable_vnd',
      'a.vat_amount_vnd',
      'a.deductible_vat',
      'a.status',
      'a.journal_entry_id',
      'a.created_by',
      'a.created_at',
      'a.updated_at',
    ])
    .where('a.org_id', '=', ctx.orgId)
    .where('a.id', '=', id)
    .executeTakeFirst();
  return row ? formatAssessmentRow(row) : null;
}

export interface FctPeriodExposureSummary {
  draftCount: number;
  postedCount: number;
  voidedCount: number;
  assessedBaseVnd: string;
  assessedCitTotalVnd: string;
  assessedVatTotalVnd: string;
  assessedTaxTotalVnd: string;
  unassessedCandidateCount: number;
  unassessedCandidateTotalVnd: string;
}

/**
 * Uncapped SQL aggregate exposure for FCT Form 01/NTNN (zero PII selected).
 * For a quarter (YYYY-Qn), aggregates assessments filed under the quarter key or any of its 3 months,
 * and counts unassessed foreign purchase candidates across the quarter's date range.
 */
export async function loadFctPeriodExposure(
  ctx: Ctx,
  periodRaw: string,
  legalEntityId: string,
): Promise<FctPeriodExposureSummary> {
  const period = vatPeriod(periodRaw);
  const periodKeys = (() => {
    if (period.kind === 'month') return [period.period];
    const year = period.period.slice(0, 4);
    const q = Number(period.period.slice(6));
    const startMonth = (q - 1) * 3 + 1;
    return [
      period.period,
      `${year}-${String(startMonth).padStart(2, '0')}`,
      `${year}-${String(startMonth + 1).padStart(2, '0')}`,
      `${year}-${String(startMonth + 2).padStart(2, '0')}`,
    ];
  })();

  const assessmentAgg = await ctx.trx
    .selectFrom('ludy_finance.fct_assessment as a')
    .leftJoin('ludy_finance.purchase_document as d', (join) =>
      join.onRef('d.org_id', '=', 'a.org_id').onRef('d.id', '=', 'a.purchase_document_id'),
    )
    .select([
      sql<string>`count(*) FILTER (WHERE a.status = 'draft')::text`.as('draft_count'),
      sql<string>`count(*) FILTER (WHERE a.status = 'posted')::text`.as('posted_count'),
      sql<string>`count(*) FILTER (WHERE a.status = 'voided')::text`.as('voided_count'),
      sql<string>`coalesce(sum(a.base_vnd) FILTER (WHERE a.status <> 'voided'), 0)::text`.as('base_vnd'),
      sql<string>`coalesce(sum(a.cit_amount_vnd) FILTER (WHERE a.status <> 'voided'), 0)::text`.as('cit_amount_vnd'),
      sql<string>`coalesce(sum(a.vat_amount_vnd) FILTER (WHERE a.status <> 'voided'), 0)::text`.as('vat_amount_vnd'),
    ])
    .where('a.org_id', '=', ctx.orgId)
    .where('a.legal_entity_id', '=', legalEntityId)
    .where((eb) => {
      if (period.kind === 'quarter') {
        return eb('a.period', 'in', periodKeys);
      }
      const containingQuarter = vatPeriodOf(period.from, 'quarter');
      return eb.or([
        eb('a.period', '=', period.period),
        eb.and([
          eb('a.period', '=', containingQuarter),
          eb('d.invoice_date', '>=', period.from),
          eb('d.invoice_date', '<=', period.to),
        ]),
      ]);
    })
    .executeTakeFirstOrThrow();

  const candidateAgg = await ctx.trx
    .selectFrom('ludy_finance.purchase_document as d')
    .select([
      sql<string>`count(*)::text`.as('candidate_count'),
      sql<string>`coalesce(sum(greatest(d.total, 0)), 0)::text`.as('candidate_total'),
    ])
    .where('d.org_id', '=', ctx.orgId)
    .where('d.legal_entity_id', '=', legalEntityId)
    .where('d.direction', '=', 'purchase')
    .where('d.currency', '<>', 'VND')
    .where('d.invoice_date', '>=', period.from)
    .where('d.invoice_date', '<=', period.to)
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM ludy_finance.purchase_document_void v WHERE v.org_id = d.org_id AND v.document_id = d.id)`)
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM ludy_finance.fct_assessment fa WHERE fa.org_id = d.org_id AND fa.purchase_document_id = d.id AND fa.status <> 'voided')`)
    .executeTakeFirstOrThrow();

  const citTotal = money(assessmentAgg.cit_amount_vnd);
  const vatTotal = money(assessmentAgg.vat_amount_vnd);
  return {
    draftCount: Number(assessmentAgg.draft_count),
    postedCount: Number(assessmentAgg.posted_count),
    voidedCount: Number(assessmentAgg.voided_count),
    assessedBaseVnd: money(assessmentAgg.base_vnd).toFixed(0),
    assessedCitTotalVnd: citTotal.toFixed(0),
    assessedVatTotalVnd: vatTotal.toFixed(0),
    assessedTaxTotalVnd: citTotal.plus(vatTotal).toFixed(0),
    unassessedCandidateCount: Number(candidateAgg.candidate_count),
    unassessedCandidateTotalVnd: money(candidateAgg.candidate_total).toFixed(0),
  };
}

export async function loadFctPeriodReport(ctx: Ctx, periodRaw: string, legalEntityId: string): Promise<FctPeriodReportContract> {
  const period = vatPeriod(periodRaw);
  const rows = await ctx.trx
    .selectFrom('ludy_finance.fct_assessment as a')
    .leftJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'a.org_id').onRef('p.id', '=', 'a.party_id'))
    .leftJoin('ludy_finance.purchase_document as d', (join) => join.onRef('d.org_id', '=', 'a.org_id').onRef('d.id', '=', 'a.purchase_document_id'))
    .select([
      'a.id',
      'a.legal_entity_id',
      'a.period',
      'a.purchase_document_id',
      'd.invoice_series',
      'd.invoice_number',
      'd.invoice_date',
      'a.party_id',
      'p.name as party_name',
      'p.tax_code as party_tax_code',
      'a.contract_mode',
      'a.service_category',
      'a.currency',
      'a.foreign_amount',
      'a.exchange_rate',
      'a.base_vnd',
      'a.cit_rate',
      'a.vat_rate',
      'a.cit_taxable_vnd',
      'a.cit_amount_vnd',
      'a.vat_taxable_vnd',
      'a.vat_amount_vnd',
      'a.deductible_vat',
      'a.status',
      'a.journal_entry_id',
      'a.created_by',
      'a.created_at',
      'a.updated_at',
    ])
    .where('a.org_id', '=', ctx.orgId)
    .where('a.legal_entity_id', '=', legalEntityId)
    .where('a.period', '=', period.period)
    .orderBy('a.created_at', 'desc')
    .orderBy('a.id', 'desc')
    .limit(FCT_ASSESSMENT_LIMIT)
    .execute();

  const assessments = rows.map(formatAssessmentRow);
  let draftCount = 0;
  let postedCount = 0;
  let voidedCount = 0;
  let baseVnd = money(0);
  let citAmountVnd = money(0);
  let vatAmountVnd = money(0);
  for (const item of assessments) {
    if (item.status === 'voided') {
      voidedCount += 1;
      continue;
    }
    if (item.status === 'draft') draftCount += 1;
    if (item.status === 'posted') postedCount += 1;
    baseVnd = baseVnd.plus(money(item.baseVnd));
    citAmountVnd = citAmountVnd.plus(money(item.citAmountVnd));
    vatAmountVnd = vatAmountVnd.plus(money(item.vatAmountVnd));
  }
  const totalTaxVnd = citAmountVnd.plus(vatAmountVnd);

  const receiptRow = await ctx.trx
    .selectFrom('ludy_finance.tax_filing_receipt')
    .select(['id', 'file_id', 'file_name', 'receipt_number', 'submitted_on', 'created_at'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('period', '=', period.period)
    .where('return_kind', '=', 'fct_01_ntnn')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();

  const receipt = receiptRow
    ? {
        receiptId: receiptRow.id,
        fileId: receiptRow.file_id,
        fileName: receiptRow.file_name,
        receiptNumber: receiptRow.receipt_number,
        submittedOn: String(receiptRow.submitted_on).slice(0, 10),
        createdAt: isoString(receiptRow.created_at),
      }
    : null;

  const candidateRows = await ctx.trx
    .selectFrom('ludy_finance.purchase_document as d')
    .innerJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'd.org_id').onRef('p.id', '=', 'd.party_id'))
    .select([
      'd.id',
      'd.party_id',
      'p.name as party_name',
      'p.tax_code as party_tax_code',
      'd.invoice_series',
      'd.invoice_number',
      'd.invoice_date',
      'd.currency',
      'd.foreign_total',
      'd.exchange_rate',
      'd.total',
    ])
    .where('d.org_id', '=', ctx.orgId)
    .where('d.legal_entity_id', '=', legalEntityId)
    .where('d.direction', '=', 'purchase')
    .where('d.currency', '<>', 'VND')
    .where('d.invoice_date', '>=', period.from)
    .where('d.invoice_date', '<=', period.to)
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM ludy_finance.purchase_document_void v WHERE v.org_id = d.org_id AND v.document_id = d.id)`)
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM ludy_finance.fct_assessment fa WHERE fa.org_id = d.org_id AND fa.purchase_document_id = d.id AND fa.status <> 'voided')`)
    .orderBy('d.invoice_date', 'desc')
    .orderBy('d.id', 'desc')
    .limit(FCT_CANDIDATE_LIMIT)
    .execute();

  const candidates: FctCandidateDocumentContract[] = candidateRows.map((c) => ({
    documentId: c.id,
    partyId: c.party_id,
    partyName: c.party_name,
    partyTaxCode: c.party_tax_code,
    invoiceSeries: c.invoice_series,
    invoiceNumber: c.invoice_number,
    invoiceDate: String(c.invoice_date).slice(0, 10),
    currency: c.currency,
    foreignTotal: c.foreign_total ? money(c.foreign_total).toFixed(2) : null,
    exchangeRate: c.exchange_rate ? money(c.exchange_rate).toFixed(6) : null,
    totalVnd: money(c.total).toFixed(0),
  }));

  return {
    legalEntityId,
    period,
    assessments,
    totals: {
      count: draftCount + postedCount,
      draftCount,
      postedCount,
      voidedCount,
      baseVnd: baseVnd.toFixed(0),
      citAmountVnd: citAmountVnd.toFixed(0),
      vatAmountVnd: vatAmountVnd.toFixed(0),
      totalTaxVnd: totalTaxVnd.toFixed(0),
    },
    filingLifecycle: receipt ? 'receipt_stored' : 'not_filed',
    receipt,
    candidates,
  };
}

export const fctPeriodQuery = defineQuery({
  name: 'finance.fct.period',
  input: zFctPeriodInput,
  access: ALL,
  handler: async (ctx, input): Promise<FctPeriodReportContract> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    return loadFctPeriodReport(ctx, input.period, legalEntityId);
  },
});

export const fctDeclarationQuery = defineQuery({
  name: 'finance.fct.declaration',
  input: zFctPeriodInput,
  access: ALL,
  handler: async (ctx, input): Promise<FctDeclaration> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const org = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['tax_code', 'name', 'address'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    if (!org?.tax_code) {
      throw new DomainError('TAX_CODE_REQUIRED', 422, 'Tổ chức chưa có mã số thuế. Nhập mã số thuế trong Cài đặt rồi xuất lại.');
    }
    if (org.name.replace(/\s+/g, ' ').trim() === '') {
      throw new DomainError('TAXPAYER_NAME_REQUIRED', 422, 'Tổ chức chưa có tên. Nhập tên tổ chức trong Cài đặt rồi xuất lại.');
    }
    const report = await loadFctPeriodReport(ctx, input.period, legalEntityId);
    return {
      report,
      taxpayer: { taxCode: org.tax_code, name: org.name, address: org.address },
    };
  },
});

async function lockFctAssessmentKey(ctx: Ctx, assessmentId: string): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`fct_post:${ctx.orgId}:${assessmentId.toLowerCase()}`}, 0))`.execute(ctx.trx);
}

async function standingFctEntry(ctx: Ctx, legalEntityId: string, assessmentId: string): Promise<string | null> {
  const row = await ctx.trx
    .selectFrom('ludy_finance.journal_entry as e')
    .select('e.id')
    .where('e.org_id', '=', ctx.orgId)
    .where('e.legal_entity_id', '=', legalEntityId)
    .where('e.source_type', '=', JOURNAL_VOUCHER_SOURCE)
    .where('e.reverses_entry_id', 'is', null)
    .where(sql<boolean>`pg_catalog.strpos(e.description, ${fctVoucherKey(assessmentId)}) > 0`)
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)`)
    .orderBy('e.entry_date')
    .orderBy('e.id')
    .executeTakeFirst();
  return row?.id ?? null;
}

async function pendingFctProposal(ctx: Ctx, legalEntityId: string, assessmentId: string, ownProposalId?: string): Promise<string | null> {
  let query = ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('kind', '=', JOURNAL_VOUCHER_KIND)
    .where('status', 'in', ['pending', 'approved'])
    .where(sql<boolean>`payload->>'legalEntityId' = ${legalEntityId}`)
    .where(sql<boolean>`pg_catalog.strpos(payload->>'description', ${fctVoucherKey(assessmentId)}) > 0`)
    .orderBy('created_at')
    .orderBy('id');
  if (ownProposalId) query = query.where('id', '<>', ownProposalId);
  return (await query.executeTakeFirst())?.id ?? null;
}

export const fctUpsert = defineCommand({
  name: 'finance.fct.upsert',
  input: zFctUpsertInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input): Promise<FctAssessmentViewContract> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới lập hoặc sửa tờ tính thuế nhà thầu');
    }
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const period = vatPeriod(input.period).period;

    let partyId = input.partyId ?? null;
    const purchaseDocumentId = input.purchaseDocumentId ?? null;

    if (purchaseDocumentId) {
      const doc = await ctx.trx
        .selectFrom('ludy_finance.purchase_document as d')
        .select(['d.id', 'd.party_id', 'd.legal_entity_id', 'd.direction'])
        .where('d.org_id', '=', ctx.orgId)
        .where('d.id', '=', purchaseDocumentId)
        .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM ludy_finance.purchase_document_void v WHERE v.org_id = d.org_id AND v.document_id = d.id)`)
        .executeTakeFirst();
      if (!doc || doc.legal_entity_id !== legalEntityId || doc.direction !== 'purchase') {
        throw new DomainError('PURCHASE_DOCUMENT_NOT_FOUND', 404, 'Không tìm thấy chứng từ mua vào hợp lệ thuộc đơn vị này');
      }
      if (!partyId) partyId = doc.party_id;
    }

    if (partyId) {
      const party = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', partyId)
        .executeTakeFirst();
      if (!party) {
        throw new DomainError('PARTY_NOT_FOUND', 422, 'Không tìm thấy đối tượng nhà thầu đã chọn');
      }
    }

    const calc = calculateFct({
      contractMode: input.contractMode,
      serviceCategory: input.serviceCategory,
      foreignAmount: input.foreignAmount,
      exchangeRate: input.exchangeRate,
    });
    if (
      money(calc.baseVnd).gt(HTKK_AMOUNT_LIMIT) ||
      money(calc.citTaxableVnd).gt(HTKK_AMOUNT_LIMIT) ||
      money(calc.vatTaxableVnd).gt(HTKK_AMOUNT_LIMIT)
    ) {
      throw new DomainError('FCT_AMOUNT_TOO_LARGE', 422, 'Giá trị quy đổi hoặc doanh thu tính thuế vượt quá giới hạn 14 chữ số của HTKK');
    }
    const deductibleVat = input.deductibleVat ?? true;

    let savedId: string;
    if (input.id) {
      await lockFctAssessmentKey(ctx, input.id);
      const existing = await ctx.trx
        .selectFrom('ludy_finance.fct_assessment')
        .select(['id', 'legal_entity_id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.id)
        .forUpdate()
        .executeTakeFirst();
      if (!existing || existing.legal_entity_id !== legalEntityId) {
        throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy bản tính thuế nhà thầu');
      }
      if (existing.status !== 'draft') {
        throw new DomainError('FCT_NOT_DRAFT', 409, 'Chỉ được sửa bản tính thuế nhà thầu ở trạng thái nháp');
      }
      if (await pendingFctProposal(ctx, legalEntityId, existing.id)) {
        throw new DomainError('FCT_PROPOSAL_PENDING', 409, 'Đang có đề xuất hạch toán chờ duyệt cho bản tính này; hãy xử lý đề xuất trước khi sửa');
      }
      try {
        await ctx.trx
          .updateTable('ludy_finance.fct_assessment')
          .set({
            period,
            purchase_document_id: purchaseDocumentId,
            party_id: partyId,
            contract_mode: input.contractMode,
            service_category: input.serviceCategory,
            currency: input.currency,
            foreign_amount: input.foreignAmount,
            exchange_rate: input.exchangeRate,
            base_vnd: calc.baseVnd,
            cit_rate: calc.citRate,
            vat_rate: calc.vatRate,
            cit_taxable_vnd: calc.citTaxableVnd,
            cit_amount_vnd: calc.citAmountVnd,
            vat_taxable_vnd: calc.vatTaxableVnd,
            vat_amount_vnd: calc.vatAmountVnd,
            deductible_vat: deductibleVat,
            updated_at: sql`pg_catalog.clock_timestamp()`,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.id)
          .execute();
      } catch (error) {
        if ((error as { code?: string })?.code === '23505') {
          throw new DomainError('FCT_DOCUMENT_ALREADY_ASSESSED', 409, 'Chứng từ mua vào này đã có bản tính thuế nhà thầu đang hiệu lực');
        }
        throw error;
      }
      savedId = existing.id;
    } else {
      try {
        const inserted = await ctx.trx
          .insertInto('ludy_finance.fct_assessment')
          .values({
            org_id: ctx.orgId,
            legal_entity_id: legalEntityId,
            period,
            purchase_document_id: purchaseDocumentId,
            party_id: partyId,
            contract_mode: input.contractMode,
            service_category: input.serviceCategory,
            currency: input.currency,
            foreign_amount: input.foreignAmount,
            exchange_rate: input.exchangeRate,
            base_vnd: calc.baseVnd,
            cit_rate: calc.citRate,
            vat_rate: calc.vatRate,
            cit_taxable_vnd: calc.citTaxableVnd,
            cit_amount_vnd: calc.citAmountVnd,
            vat_taxable_vnd: calc.vatTaxableVnd,
            vat_amount_vnd: calc.vatAmountVnd,
            deductible_vat: deductibleVat,
            status: 'draft',
            created_by: ctx.actor.userId,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        savedId = inserted.id;
      } catch (error) {
        if ((error as { code?: string })?.code === '23505') {
          throw new DomainError('FCT_DOCUMENT_ALREADY_ASSESSED', 409, 'Chứng từ mua vào này đã có bản tính thuế nhà thầu đang hiệu lực');
        }
        throw error;
      }
    }

    ctx.audit({
      assessment_id: savedId,
      legal_entity_id: legalEntityId,
      period,
      contract_mode: input.contractMode,
      service_category: input.serviceCategory,
      currency: input.currency,
      action: input.id ? 'update' : 'create',
    });

    const view = await loadAssessmentViewById(ctx, savedId);
    if (!view) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy bản tính thuế nhà thầu vừa lưu');
    return view;
  },
});

export const fctVoid = defineCommand({
  name: 'finance.fct.void',
  input: zFctVoidInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input): Promise<FctVoidResultContract> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới hủy được bản tính thuế nhà thầu');
    }
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    await lockFctAssessmentKey(ctx, input.id);
    const existing = await ctx.trx
      .selectFrom('ludy_finance.fct_assessment')
      .select(['id', 'legal_entity_id', 'period', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing || existing.legal_entity_id !== legalEntityId) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy bản tính thuế nhà thầu');
    }
    if (existing.status !== 'draft') {
      throw new DomainError('FCT_NOT_DRAFT', 409, 'Chỉ được hủy bản tính thuế nhà thầu ở trạng thái nháp');
    }
    if (await pendingFctProposal(ctx, legalEntityId, existing.id)) {
      throw new DomainError('FCT_PROPOSAL_PENDING', 409, 'Đang có đề xuất hạch toán chờ duyệt cho bản tính này; hãy từ chối đề xuất trước khi hủy');
    }
    await ctx.trx
      .updateTable('ludy_finance.fct_assessment')
      .set({ status: 'voided', updated_at: sql`pg_catalog.clock_timestamp()` })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({ assessment_id: existing.id, legal_entity_id: legalEntityId, period: existing.period, status: 'voided' });
    return { id: existing.id, status: 'voided' };
  },
});

export const fctExport = defineCommand({
  name: 'finance.fct.export',
  input: z.object({
    period: zVatPeriod,
    legalEntityId: zId.optional(),
    assessments: z.number().int().nonnegative().max(FCT_ASSESSMENT_LIMIT),
    format: z.enum(FCT_EXPORT_FORMATS),
  }),
  risk: 'R0',
  sideEffect: 'none',
  access: ALL,
  handler: async (ctx, input) => {
    ctx.audit({
      period: input.period,
      assessments: input.assessments,
      format: input.format,
      ...(input.legalEntityId ? { legal_entity_id: input.legalEntityId } : {}),
    });
    return { ok: true as const };
  },
});

// ---------------------------------------------------------------------------
// R3 Posting via finance.journal_voucher.prepare / finance.journal_voucher.record
// ---------------------------------------------------------------------------
export const fctKeyReserved = () =>
  new DomainError('FCT_KEY_RESERVED', 422, 'Nhãn [fct:<id>] chỉ do đề xuất hạch toán thuế nhà thầu tạo ra; hãy dùng đề xuất thuế nhà thầu thay vì tự gõ nhãn');

export async function refuseSecondFctEntry(
  ctx: Ctx,
  legalEntityId: string,
  description: string,
  ownProposalId?: string,
): Promise<void> {
  const assessmentId = parseFctKey(description);
  if (assessmentId === null) return;
  await lockFctAssessmentKey(ctx, assessmentId);
  const standing = await standingFctEntry(ctx, legalEntityId, assessmentId);
  if (standing) {
    throw new DomainError(
      'FCT_ALREADY_POSTED',
      409,
      'Bản tính thuế nhà thầu này đã được hạch toán vào TK 33382; không thể hạch toán trùng',
      { entryId: standing, assessmentId },
    );
  }
  if (await pendingFctProposal(ctx, legalEntityId, assessmentId, ownProposalId)) {
    throw new DomainError(
      'FCT_PROPOSAL_PENDING',
      409,
      'Đã có đề xuất hạch toán thuế nhà thầu đang chờ duyệt cho bản tính này; hãy duyệt hoặc từ chối đề xuất đó trước',
      { assessmentId },
    );
  }
}

export async function fctVoucherRequest(ctx: QueryContext, request: FctProposalRequest): Promise<JournalVoucherRequest> {
  const legalEntityId = await resolveLegalEntity(ctx, request.fct.legalEntityId);
  const row = await ctx.trx
    .selectFrom('ludy_finance.fct_assessment as a')
    .leftJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'a.org_id').onRef('p.id', '=', 'a.party_id'))
    .select([
      'a.id',
      'a.legal_entity_id',
      'a.period',
      'a.party_id',
      'p.name as party_name',
      'a.contract_mode',
      'a.cit_amount_vnd',
      'a.vat_amount_vnd',
      'a.deductible_vat',
      'a.status',
      'a.journal_entry_id',
    ])
    .where('a.org_id', '=', ctx.orgId)
    .where('a.id', '=', request.fct.assessmentId)
    .executeTakeFirst();
  if (!row || row.legal_entity_id !== legalEntityId) {
    throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy bản tính thuế nhà thầu thuộc đơn vị này');
  }
  if (row.status !== 'draft' || row.journal_entry_id !== null) {
    throw new DomainError('FCT_NOT_DRAFT', 409, 'Chỉ được đề xuất hạch toán bản tính thuế nhà thầu ở trạng thái nháp');
  }
  if (row.contract_mode === 'gross' && !row.party_id) {
    throw new DomainError('FCT_PARTY_REQUIRED', 422, 'Hợp đồng GROSS hạch toán Nợ 331 cần chọn đối tượng nhà thầu trước khi đề xuất ghi sổ');
  }

  const date = request.fct.date ?? vatPeriod(row.period).to;
  const books = await booksOn(ctx, legalEntityId, date);
  const lines = buildFctJournalLines({
    contractMode: row.contract_mode,
    citAmountVnd: row.cit_amount_vnd,
    vatAmountVnd: row.vat_amount_vnd,
    deductibleVat: row.deductible_vat,
    partyId: row.party_id,
    regime: books.regime,
  });
  if (lines.length === 0) {
    throw new DomainError('FCT_ZERO_TAX', 422, 'Tổng thuế nhà thầu phải nộp bằng 0 nên không cần lập bút toán');
  }

  const description = fctVoucherDescription(row.period, row.id, row.party_name);
  await refuseSecondFctEntry(ctx, legalEntityId, description);

  return {
    date,
    description,
    legalEntityId,
    lines: lines.map((l) => ({
      account: l.account,
      partyId: l.partyId,
      debit: l.debit,
      credit: l.credit,
      memo: l.memo,
    })),
  };
}

export async function checkFctVoucher(ctx: CommandContext, payload: JournalVoucherProposal): Promise<{ assessmentId: string } | null> {
  const assessmentId = parseFctKey(payload.description);
  if (assessmentId === null) return null;
  const stale = () =>
    new DomainError('FCT_VOUCHER_STALE', 409, 'Dữ liệu bản tính thuế nhà thầu hoặc chế độ sổ sách đã thay đổi từ khi lập đề xuất; hãy từ chối và lập lại đề xuất');
  if (!payload.legalEntityId) throw stale();

  await lockFctAssessmentKey(ctx, assessmentId);
  const row = await ctx.trx
    .selectFrom('ludy_finance.fct_assessment')
    .select([
      'id',
      'legal_entity_id',
      'party_id',
      'contract_mode',
      'cit_amount_vnd',
      'vat_amount_vnd',
      'deductible_vat',
      'status',
      'journal_entry_id',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', assessmentId)
    .forUpdate()
    .executeTakeFirst();

  if (!row || row.legal_entity_id !== payload.legalEntityId || row.status !== 'draft' || row.journal_entry_id !== null) {
    throw stale();
  }
  if (row.contract_mode === 'gross' && !row.party_id) throw stale();

  const books = await booksOn(ctx, payload.legalEntityId, payload.date);
  const lines = buildFctJournalLines({
    contractMode: row.contract_mode,
    citAmountVnd: row.cit_amount_vnd,
    vatAmountVnd: row.vat_amount_vnd,
    deductibleVat: row.deductible_vat,
    partyId: row.party_id,
    regime: books.regime,
  });
  if (lines.length === 0) throw stale();
  const total = journalVoucherTotal(lines);
  if (!isFctVoucher(payload, { assessmentId: row.id, date: payload.date, lines, total })) {
    throw stale();
  }
  return { assessmentId: row.id };
}

export async function markFctAssessmentPosted(ctx: CommandContext, assessmentId: string, journalEntryId: string): Promise<void> {
  const updated = await ctx.trx
    .updateTable('ludy_finance.fct_assessment')
    .set({
      status: 'posted',
      journal_entry_id: journalEntryId,
      updated_at: sql`pg_catalog.clock_timestamp()`,
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', assessmentId)
    .where('status', '=', 'draft')
    .returning('id')
    .executeTakeFirst();
  if (!updated) {
    throw new DomainError('FCT_NOT_DRAFT', 409, 'Bản tính thuế nhà thầu không còn ở trạng thái nháp để cập nhật đã hạch toán');
  }
}

export function toFctExportInput(report: FctPeriodReportContract, orgName: string): FctExportInput {
  return {
    period: report.period,
    orgName,
    assessments: report.assessments.map((a) => ({
      id: a.id,
      contractorName: a.partyName ?? 'Nhà thầu nước ngoài',
      contractorTaxCode: a.partyTaxCode,
      invoiceRef: a.invoiceNumber ? `${a.invoiceSeries ? `${a.invoiceSeries}-` : ''}${a.invoiceNumber}` : null,
      contractMode: a.contractMode,
      serviceCategory: a.serviceCategory,
      currency: a.currency,
      foreignAmount: a.foreignAmount,
      exchangeRate: a.exchangeRate,
      baseVnd: a.baseVnd,
      citRate: a.citRate,
      vatRate: a.vatRate,
      citTaxableVnd: a.citTaxableVnd,
      citAmountVnd: a.citAmountVnd,
      vatTaxableVnd: a.vatTaxableVnd,
      vatAmountVnd: a.vatAmountVnd,
      totalTaxVnd: a.totalTaxVnd,
      deductibleVat: a.deductibleVat,
      status: a.status,
    })),
    totals: {
      count: report.totals.count,
      draftCount: report.totals.draftCount,
      postedCount: report.totals.postedCount,
      baseVnd: report.totals.baseVnd,
      citAmountVnd: report.totals.citAmountVnd,
      vatAmountVnd: report.totals.vatAmountVnd,
      totalTaxVnd: report.totals.totalTaxVnd,
    },
  };
}

export function buildFct01NtnnXml(declaration: FctDeclaration, today: string = vietnamToday()): string {
  const rows: Fct01NtnnRow[] = declaration.report.assessments
    .filter((a) => a.status !== 'voided')
    .map((a) => ({
      id: a.id,
      contractorName: a.partyName ?? 'Nhà thầu nước ngoài',
      contractorTaxCode: a.partyTaxCode,
      contractMode: a.contractMode,
      serviceCategory: a.serviceCategory,
      currency: a.currency,
      foreignAmount: a.foreignAmount,
      exchangeRate: a.exchangeRate,
      baseVnd: a.baseVnd,
      citRate: a.citRate,
      vatRate: a.vatRate,
      citTaxableVnd: a.citTaxableVnd,
      citAmountVnd: a.citAmountVnd,
      vatTaxableVnd: a.vatTaxableVnd,
      vatAmountVnd: a.vatAmountVnd,
    }));
  try {
    return buildForm01NtnnXml({ period: declaration.report.period, rows }, declaration.taxpayer, { today });
  } catch (error) {
    if (error instanceof HtkkAmountError) {
      throw new DomainError('INVALID', 422, `Chỉ tiêu [${error.code}] vượt quá 14 chữ số, mức HTKK nhận được; hãy kiểm tra lại các khoản thuế nhà thầu`);
    }
    throw error;
  }
}

export { FCT_KEY_PREFIX };
export const fctCommands = [fctUpsert, fctVoid, fctExport];
export const fctQueries = [fctPeriodQuery, fctDeclarationQuery];
