// SPDX-License-Identifier: AGPL-3.0-only
// finance.party.balance_confirmation (#6815): audited command producing a balance confirmation letter
// (bien ban doi chieu cong no) for one customer (131) or supplier (331) over a date range.
// Computes opening balance, period debit/credit turnover, closing balance, open invoices as of asOfDate,
// two signature blocks, and Vietnamese practice wording. Records an audit event because the letter
// exposes counterparty name and balance.
import { sql } from 'kysely';
import {
  zPartyBalanceConfirmationInput,
  type LocalizationPack,
  type PartyBalanceConfirmation,
  type PartyBalanceConfirmationAccount,
  type PartyBalanceConfirmationInput,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, PAYABLE_ACCOUNT, RECEIVABLE_ACCOUNT } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { mergeGroupRows, readCollectionSetting } from './collection-settings.ts';
import { accountFor, isInternationalRegime } from './domain/account-map.ts';
import type { PayableDocument } from './domain/cash-forecast.ts';
import { canonical } from './domain/money.ts';
import {
  buildConfirmationOpenInvoices,
  buildConfirmationWording,
  computeBalanceSummary,
  derivePartyRole,
  resolveConfirmationAccount,
} from './domain/party-balance-confirmation.ts';
import { settledFxAmountsByDocument } from './fx-settlement.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { namedReceiptsByDocument } from './named-receipts.ts';
import { effectiveBooksRegime } from './statements-regime.ts';

const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MAX_OPEN_DOCUMENTS = 500;

interface PartyActivityRow {
  has_ar_lines: boolean;
  has_ap_lines: boolean;
  ar_closing: string | null;
  ap_closing: string | null;
  has_sales_doc: boolean;
  has_purchase_doc: boolean;
}

interface AccountTotalsRow {
  opening_debit: string;
  opening_credit: string;
  period_debit: string;
  period_credit: string;
  closing_debit: string;
  closing_credit: string;
}

async function resolveKeptParty(ctx: QueryContext, partyId: string) {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'name', 'tax_code', 'address', 'duplicate_of'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', partyId)
    .where('erased_at', 'is', null)
    .executeTakeFirst();
  if (!row) {
    throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy đối tác này');
  }
  if (!row.duplicate_of) return row;
  const kept = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'name', 'tax_code', 'address', 'duplicate_of'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', row.duplicate_of)
    .where('erased_at', 'is', null)
    .executeTakeFirst();
  if (!kept) {
    throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy đối tác này');
  }
  return kept;
}

async function loadPartyActivity(
  ctx: QueryContext,
  legalEntityId: string,
  keptPartyId: string,
  asOfDate: string,
  arAccountPrefix: string = RECEIVABLE_ACCOUNT,
  apAccountPrefix: string = PAYABLE_ACCOUNT,
): Promise<PartyActivityRow> {
  const { rows } = await sql<PartyActivityRow>`
    SELECT
      EXISTS (
        SELECT 1
          FROM ludy_finance.journal_line l
          JOIN ludy_finance.journal_entry j ON j.org_id = l.org_id AND j.id = l.entry_id
          JOIN ludy_kernel.party x ON x.org_id = l.org_id AND x.id = l.party_id
         WHERE l.org_id = ${ctx.orgId}::uuid
           AND l.legal_entity_id = ${legalEntityId}::uuid
           AND ${prefixConditionSql(sql.ref('l.account_code'), arAccountPrefix)}
           AND j.entry_date <= ${asOfDate}::date
           AND coalesce(x.duplicate_of, x.id) = ${keptPartyId}::uuid
      ) AS has_ar_lines,
      EXISTS (
        SELECT 1
          FROM ludy_finance.journal_line l
          JOIN ludy_finance.journal_entry j ON j.org_id = l.org_id AND j.id = l.entry_id
          JOIN ludy_kernel.party x ON x.org_id = l.org_id AND x.id = l.party_id
         WHERE l.org_id = ${ctx.orgId}::uuid
           AND l.legal_entity_id = ${legalEntityId}::uuid
           AND ${prefixConditionSql(sql.ref('l.account_code'), apAccountPrefix)}
           AND j.entry_date <= ${asOfDate}::date
           AND coalesce(x.duplicate_of, x.id) = ${keptPartyId}::uuid
      ) AS has_ap_lines,
      (
        SELECT pg_catalog.sum(l.debit - l.credit)::text
          FROM ludy_finance.journal_line l
          JOIN ludy_finance.journal_entry j ON j.org_id = l.org_id AND j.id = l.entry_id
          JOIN ludy_kernel.party x ON x.org_id = l.org_id AND x.id = l.party_id
         WHERE l.org_id = ${ctx.orgId}::uuid
           AND l.legal_entity_id = ${legalEntityId}::uuid
           AND ${prefixConditionSql(sql.ref('l.account_code'), arAccountPrefix)}
           AND j.entry_date <= ${asOfDate}::date
           AND coalesce(x.duplicate_of, x.id) = ${keptPartyId}::uuid
      ) AS ar_closing,
      (
        SELECT pg_catalog.sum(l.debit - l.credit)::text
          FROM ludy_finance.journal_line l
          JOIN ludy_finance.journal_entry j ON j.org_id = l.org_id AND j.id = l.entry_id
          JOIN ludy_kernel.party x ON x.org_id = l.org_id AND x.id = l.party_id
         WHERE l.org_id = ${ctx.orgId}::uuid
           AND l.legal_entity_id = ${legalEntityId}::uuid
           AND ${prefixConditionSql(sql.ref('l.account_code'), apAccountPrefix)}
           AND j.entry_date <= ${asOfDate}::date
           AND coalesce(x.duplicate_of, x.id) = ${keptPartyId}::uuid
      ) AS ap_closing,
      EXISTS (
        SELECT 1
          FROM ludy_finance.purchase_document d
          JOIN ludy_kernel.party x ON x.org_id = d.org_id AND x.id = d.party_id
          LEFT JOIN ludy_finance.purchase_document_void v ON v.org_id = d.org_id AND v.document_id = d.id
          LEFT JOIN ludy_finance.journal_entry rv ON rv.org_id = v.org_id AND rv.id = v.reversal_entry_id
         WHERE d.org_id = ${ctx.orgId}::uuid
           AND d.legal_entity_id = ${legalEntityId}::uuid
           AND d.direction = 'sale'
           AND d.invoice_date <= ${asOfDate}::date
           AND (v.document_id IS NULL OR rv.entry_date > ${asOfDate}::date)
           AND coalesce(x.duplicate_of, x.id) = ${keptPartyId}::uuid
      ) AS has_sales_doc,
      EXISTS (
        SELECT 1
          FROM ludy_finance.purchase_document d
          JOIN ludy_kernel.party x ON x.org_id = d.org_id AND x.id = d.party_id
          LEFT JOIN ludy_finance.purchase_document_void v ON v.org_id = d.org_id AND v.document_id = d.id
          LEFT JOIN ludy_finance.journal_entry rv ON rv.org_id = v.org_id AND rv.id = v.reversal_entry_id
         WHERE d.org_id = ${ctx.orgId}::uuid
           AND d.legal_entity_id = ${legalEntityId}::uuid
           AND d.direction = 'purchase'
           AND d.invoice_date <= ${asOfDate}::date
           AND (v.document_id IS NULL OR rv.entry_date > ${asOfDate}::date)
           AND coalesce(x.duplicate_of, x.id) = ${keptPartyId}::uuid
      ) AS has_purchase_doc`.execute(ctx.trx);
  return (
    rows[0] ?? {
      has_ar_lines: false,
      has_ap_lines: false,
      ar_closing: null,
      ap_closing: null,
      has_sales_doc: false,
      has_purchase_doc: false,
    }
  );
}

async function loadAccountTotals(
  ctx: QueryContext,
  legalEntityId: string,
  keptPartyId: string,
  ledgerAccountPrefix: string,
  fromDate: string,
  asOfDate: string,
): Promise<AccountTotalsRow> {
  const { rows } = await sql<AccountTotalsRow>`
    SELECT
      coalesce(pg_catalog.sum(l.debit) FILTER (WHERE j.entry_date < ${fromDate}::date), 0)::text AS opening_debit,
      coalesce(pg_catalog.sum(l.credit) FILTER (WHERE j.entry_date < ${fromDate}::date), 0)::text AS opening_credit,
      coalesce(pg_catalog.sum(l.debit) FILTER (WHERE j.entry_date >= ${fromDate}::date AND j.entry_date <= ${asOfDate}::date), 0)::text AS period_debit,
      coalesce(pg_catalog.sum(l.credit) FILTER (WHERE j.entry_date >= ${fromDate}::date AND j.entry_date <= ${asOfDate}::date), 0)::text AS period_credit,
      coalesce(pg_catalog.sum(l.debit) FILTER (WHERE j.entry_date <= ${asOfDate}::date), 0)::text AS closing_debit,
      coalesce(pg_catalog.sum(l.credit) FILTER (WHERE j.entry_date <= ${asOfDate}::date), 0)::text AS closing_credit
    FROM ludy_finance.journal_line l
    JOIN ludy_finance.journal_entry j ON j.org_id = l.org_id AND j.id = l.entry_id
    JOIN ludy_kernel.party x ON x.org_id = l.org_id AND x.id = l.party_id
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.legal_entity_id = ${legalEntityId}::uuid
      AND ${prefixConditionSql(sql.ref('l.account_code'), ledgerAccountPrefix)}
      AND j.entry_date <= ${asOfDate}::date
      AND coalesce(x.duplicate_of, x.id) = ${keptPartyId}::uuid`.execute(ctx.trx);
  return (
    rows[0] ?? {
      opening_debit: '0',
      opening_credit: '0',
      period_debit: '0',
      period_credit: '0',
      closing_debit: '0',
      closing_credit: '0',
    }
  );
}

async function loadPartyDocumentsForOpenInvoices(
  ctx: QueryContext,
  legalEntityId: string,
  keptPartyId: string,
  accountCode: PartyBalanceConfirmationAccount,
  asOfDate: string,
  arAccountPrefix: string = RECEIVABLE_ACCOUNT,
): Promise<{ documents: PayableDocument[]; receivableTermsDays?: number | undefined }> {
  const direction = accountCode === '131' ? 'sale' : 'purchase';
  const rows = await ctx.trx
    .selectFrom('ludy_finance.purchase_document as d')
    .innerJoin('ludy_kernel.party as x', (join) => join.onRef('x.org_id', '=', 'd.org_id').onRef('x.id', '=', 'd.party_id'))
    .leftJoin('ludy_finance.purchase_document_void as v', (join) => join.onRef('v.org_id', '=', 'd.org_id').onRef('v.document_id', '=', 'd.id'))
    .leftJoin('ludy_finance.journal_entry as rv', (join) => join.onRef('rv.org_id', '=', 'v.org_id').onRef('rv.id', '=', 'v.reversal_entry_id'))
    .select(['d.id', 'd.invoice_series', 'd.invoice_number', 'd.invoice_date', 'd.due_date', 'd.total', 'd.currency', 'd.foreign_total'])
    .where('d.org_id', '=', ctx.orgId)
    .where('d.legal_entity_id', '=', legalEntityId)
    .where('d.direction', '=', direction)
    .where('d.invoice_date', '<=', asOfDate)
    .where(
      sql<boolean>`exists (select 1 from ludy_finance.journal_entry e where e.org_id = d.org_id and e.source_type = 'finance.purchase_document' and e.source_id = d.id and e.entry_date <= ${asOfDate}::date)`,
    )
    .where(sql<boolean>`(v.document_id IS NULL OR rv.entry_date > ${asOfDate}::date)`)
    .where(sql<boolean>`coalesce(x.duplicate_of, x.id) = ${keptPartyId}::uuid`)
    .orderBy('d.invoice_date', 'desc')
    .orderBy('d.id')
    .limit(MAX_OPEN_DOCUMENTS)
    .execute();

  const docIds = rows.map((r) => r.id);
  const fxSettled = await settledFxAmountsByDocument(ctx, docIds, asOfDate);
  const namedReceipts =
    accountCode === '131' ? await namedReceiptsByDocument(ctx, docIds, asOfDate, arAccountPrefix) : new Map();

  const documents: PayableDocument[] = rows.map((r) => {
    const key = r.id.toLowerCase();
    const fx = fxSettled.get(key);
    const named = namedReceipts.get(key);
    const settledBook = fx ? fx.settledBookVnd : named;
    return {
      id: r.id,
      series: r.invoice_series,
      number: r.invoice_number,
      date: r.invoice_date,
      dueDate: r.due_date,
      total: r.total,
      currency: r.currency,
      foreignTotal: r.foreign_total,
      ...(settledBook ? { settledBookVnd: canonical(settledBook) } : {}),
      ...(fx ? { settledForeign: canonical(fx.settledForeign) } : {}),
    };
  });

  if (accountCode !== '131') {
    return { documents };
  }

  const orgSetting = await readCollectionSetting(ctx);
  const kept = sql<string>`coalesce(x.duplicate_of, x.id)`;
  const collectionRows = await ctx.trx
    .selectFrom('ludy_finance.customer_collection as c')
    .innerJoin('ludy_kernel.party as x', (join) => join.onRef('x.org_id', '=', 'c.org_id').onRef('x.id', '=', 'c.party_id'))
    .select([kept.as('group_id'), 'c.party_id', 'c.terms_days', 'c.paused_until'])
    .where('c.org_id', '=', ctx.orgId)
    .where(sql<boolean>`coalesce(x.duplicate_of, x.id) = ${keptPartyId}::uuid`)
    .orderBy('c.party_id')
    .execute();
  const merged = mergeGroupRows(collectionRows, keptPartyId);
  return {
    documents,
    receivableTermsDays: merged?.terms_days ?? orgSetting.termsDays,
  };
}

export async function computePartyBalanceConfirmationSnapshot(
  ctx: QueryContext,
  input: PartyBalanceConfirmationInput,
): Promise<PartyBalanceConfirmation> {
  const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
  const party = await resolveKeptParty(ctx, input.partyId);

  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select(['id', 'name', 'tax_code', 'is_default'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirstOrThrow();
  const tenant = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select(['name', 'tax_code', 'address', 'base_currency', 'localization_pack'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirstOrThrow();
  const localizationPack: LocalizationPack =
    (tenant.localization_pack ?? 'vn').trim().toLowerCase() === 'global' ? 'global' : 'vn';

  const { regime } = await effectiveBooksRegime(ctx, legalEntityId, input.asOfDate);
  const arAccountPrefix = isInternationalRegime(regime)
    ? accountFor(regime, 'accounts_receivable')
    : RECEIVABLE_ACCOUNT;
  const apAccountPrefix = isInternationalRegime(regime)
    ? accountFor(regime, 'accounts_payable')
    : PAYABLE_ACCOUNT;

  const activity = await loadPartyActivity(
    ctx,
    legalEntityId,
    party.id,
    input.asOfDate,
    arAccountPrefix,
    apAccountPrefix,
  );
  const hasReceivableActivity = activity.has_ar_lines || activity.has_sales_doc;
  const hasPayableActivity = activity.has_ap_lines || activity.has_purchase_doc;
  const role = derivePartyRole({ hasReceivableActivity, hasPayableActivity });
  const accountCode = resolveConfirmationAccount(input.accountCode, {
    hasReceivableActivity,
    hasPayableActivity,
    receivableClosing: activity.ar_closing ?? '0',
    payableClosing: activity.ap_closing ?? '0',
  });
  const ledgerAccountPrefix = accountCode === '131' ? arAccountPrefix : apAccountPrefix;

  const totals = await loadAccountTotals(
    ctx,
    legalEntityId,
    party.id,
    ledgerAccountPrefix,
    input.fromDate,
    input.asOfDate,
  );
  const balanceSummary = computeBalanceSummary({
    openingDebit: totals.opening_debit,
    openingCredit: totals.opening_credit,
    periodDebit: totals.period_debit,
    periodCredit: totals.period_credit,
    closingDebit: totals.closing_debit,
    closingCredit: totals.closing_credit,
  });

  const closingDec = new Decimal(balanceSummary.closingBalance);
  const hasNormalBalance = accountCode === '131' ? closingDec.greaterThan(0) : closingDec.lessThan(0);

  const { openInvoices, unlinkedBalance } = hasNormalBalance
    ? buildConfirmationOpenInvoices({
        accountCode,
        closingBalance: balanceSummary.closingBalance,
        asOfDate: input.asOfDate,
        ...(await loadPartyDocumentsForOpenInvoices(
          ctx,
          legalEntityId,
          party.id,
          accountCode,
          input.asOfDate,
          arAccountPrefix,
        )),
      })
    : { openInvoices: [], unlinkedBalance: '0' };

  const entityTaxCode = entityRow.tax_code ?? (entityRow.is_default ? tenant.tax_code : null);
  const entityAddress = entityRow.is_default ? tenant.address : null;

  const { signatures, wording } = buildConfirmationWording({
    accountCode,
    fromDate: input.fromDate,
    asOfDate: input.asOfDate,
    entityName: entityRow.name,
    partyName: party.name,
    localizationPack,
    regime,
    displayAccountCode: ledgerAccountPrefix,
  });

  return {
    legalEntityId,
    accountCode,
    fromDate: input.fromDate,
    asOfDate: input.asOfDate,
    currency: tenant.base_currency,
    entity: {
      id: entityRow.id,
      name: entityRow.name,
      taxCode: entityTaxCode,
      address: entityAddress,
    },
    party: {
      id: party.id,
      name: party.name,
      taxCode: party.tax_code,
      address: party.address,
      role,
    },
    summary: {
      openingBalance: balanceSummary.openingBalance,
      periodDebit: balanceSummary.periodDebit,
      periodCredit: balanceSummary.periodCredit,
      closingBalance: balanceSummary.closingBalance,
      unlinkedBalance,
    },
    openInvoices,
    signatures,
    wording,
  };
}

export const partyBalanceConfirmation = defineCommand({
  name: 'finance.party.balance_confirmation',
  input: zPartyBalanceConfirmationInput,
  risk: 'R1',
  sideEffect: 'none',
  access: EDITORS,
  handler: async (ctx, input: PartyBalanceConfirmationInput): Promise<PartyBalanceConfirmation> => {
    const confirmation = await computePartyBalanceConfirmationSnapshot(ctx, input);
    const { closingBalance } = confirmation.summary;

    ctx.audit({
      legal_entity_id: confirmation.legalEntityId,
      party_id: confirmation.party.id,
      account_code: confirmation.accountCode,
      from_date: confirmation.fromDate,
      as_of_date: confirmation.asOfDate,
      closing_balance: closingBalance,
      open_invoice_count: confirmation.openInvoices.length,
    });

    return confirmation;
  },
});
