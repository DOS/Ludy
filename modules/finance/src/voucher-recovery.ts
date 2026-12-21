// SPDX-License-Identifier: AGPL-3.0-only
// Read-only kernel query for Reversed & Voided Voucher Recovery Hub (Wave 70c, Issue #8127).
// Strictly scoped by org_id + legal_entity_id via resolveLegalEntity and RLS; bounded LIMIT 200; never writes.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  journalVoucherCode,
  voucherCode,
  zFinanceRecoveryVoidedListInput,
  type DocumentDirection,
  type FinanceRecoveryVoidedListInput,
  type FinanceRecoveryVoidedListResult,
  type VoucherType,
} from '@ludy/kernel-contract';
import { defineQuery } from '@ludy/kernel-runtime';
import { orgBookCurrency } from './book-currency.ts';
import { VOUCHER_SOURCE } from './domain/cash-voucher.ts';
import { JOURNAL_VOUCHER_SOURCE } from './domain/journal-voucher.ts';
import {
  VOUCHER_RECOVERY_DEFAULT_DAYS,
  VOUCHER_RECOVERY_DEFAULT_LIMIT,
  VOUCHER_RECOVERY_MAX_LIMIT,
  buildVoucherRecoveryResult,
  formatDocumentReference,
  type RawVoucherRecoveryRow,
} from './domain/voucher-recovery.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { latestRevision } from './source-entry.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

function toIsoTimestamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

interface VoidedDocumentRow {
  id: string;
  direction: DocumentDirection;
  party_id: string;
  party_name: string | null;
  invoice_series: string;
  invoice_number: string;
  invoice_date: string;
  currency: string;
  total: string;
  reversal_entry_id: string;
  original_entry_id: string | null;
  reversed_date: string;
  reversed_at: Date | string;
  reason: string;
  original_memo: string | null;
}

interface ReversedCashVoucherRow {
  id: string;
  voucher_type: VoucherType;
  number: number;
  voucher_date: string;
  cash_account: string;
  party_id: string | null;
  party_name: string | null;
  person_name: string | null;
  description: string;
  amount: string;
  original_entry_id: string;
  reversal_entry_id: string;
  reversed_date: string;
  reversed_at: Date | string;
  reversal_reason: string;
}

interface ReversedJournalVoucherRow {
  id: string;
  number: number;
  voucher_date: string;
  description: string;
  amount: string;
  original_entry_id: string;
  reversal_entry_id: string;
  reversed_date: string;
  reversed_at: Date | string;
  reversal_reason: string;
}

export const financeRecoveryVoidedListQuery = defineQuery({
  name: 'finance.recovery.voided_list',
  access: ALL,
  input: zFinanceRecoveryVoidedListInput,
  handler: async (
    ctx,
    input: FinanceRecoveryVoidedListInput,
  ): Promise<FinanceRecoveryVoidedListResult> => {
    const [legalEntityId, bookCurrency] = await Promise.all([
      resolveLegalEntity(ctx, input.legalEntityId),
      orgBookCurrency(ctx),
    ]);
    const days = input.days ?? VOUCHER_RECOVERY_DEFAULT_DAYS;
    const kind = input.kind ?? 'all';
    const limit = Math.min(input.limit ?? VOUCHER_RECOVERY_DEFAULT_LIMIT, VOUCHER_RECOVERY_MAX_LIMIT);

    const rawItems: RawVoucherRecoveryRow[] = [];

    if (kind === 'all' || kind === 'document') {
      const docResult = await sql<VoidedDocumentRow>`
        SELECT
          d.id,
          d.direction,
          d.party_id,
          p.name AS party_name,
          d.invoice_series,
          d.invoice_number,
          d.invoice_date::text AS invoice_date,
          d.currency,
          d.total::text AS total,
          v.reversal_entry_id,
          r.reverses_entry_id AS original_entry_id,
          r.entry_date::text AS reversed_date,
          v.created_at AS reversed_at,
          v.reason,
          o.description AS original_memo
        FROM ludy_finance.purchase_document_void v
        INNER JOIN ludy_finance.purchase_document d
          ON d.org_id = v.org_id AND d.id = v.document_id
        INNER JOIN ludy_finance.journal_entry r
          ON r.org_id = v.org_id AND r.id = v.reversal_entry_id
        LEFT JOIN ludy_finance.journal_entry o
          ON o.org_id = r.org_id AND o.id = r.reverses_entry_id
        LEFT JOIN ludy_kernel.party p
          ON p.org_id = d.org_id AND p.id = d.party_id
        WHERE v.org_id = ${ctx.orgId}
          AND v.legal_entity_id = ${legalEntityId}
          AND r.entry_date >= (CURRENT_DATE - ${days}::int)
        ORDER BY r.entry_date DESC, v.created_at DESC, d.id ASC
        LIMIT ${limit}
      `.execute(ctx.trx);

      for (const row of docResult.rows) {
        rawItems.push({
          id: row.id,
          kind: 'document',
          reference: formatDocumentReference(row.invoice_series, row.invoice_number),
          voucherDate: row.invoice_date,
          reversedDate: row.reversed_date,
          reversedAt: toIsoTimestamp(row.reversed_at),
          reversalEntryId: row.reversal_entry_id,
          originalEntryId: row.original_entry_id,
          amount: row.total,
          currency: row.currency,
          partyId: row.party_id,
          partyName: row.party_name,
          originalMemo: row.original_memo,
          reason: row.reason,
          direction: row.direction,
          voucherType: null,
          cashAccount: null,
        });
      }
    }

    if (kind === 'all' || kind === 'cash_voucher') {
      const cashResult = await sql<ReversedCashVoucherRow>`
        SELECT
          cv.id,
          cv.voucher_type,
          cv.number,
          cv.voucher_date::text AS voucher_date,
          cv.cash_account,
          cv.party_id,
          p.name AS party_name,
          cv.person_name,
          cv.description,
          cv.amount::text AS amount,
          o.id AS original_entry_id,
          r.id AS reversal_entry_id,
          r.entry_date::text AS reversed_date,
          r.created_at AS reversed_at,
          r.description AS reversal_reason
        FROM ludy_finance.cash_voucher cv
        INNER JOIN ludy_finance.journal_entry o
          ON o.org_id = cv.org_id
         AND o.source_type = ${VOUCHER_SOURCE}
         AND o.source_id = cv.id
         AND o.reverses_entry_id IS NULL
         AND ${latestRevision('o')}
        INNER JOIN ludy_finance.journal_entry r
          ON r.org_id = o.org_id
         AND r.reverses_entry_id = o.id
        LEFT JOIN ludy_kernel.party p
          ON p.org_id = cv.org_id AND p.id = cv.party_id
        WHERE cv.org_id = ${ctx.orgId}
          AND cv.legal_entity_id = ${legalEntityId}
          AND r.entry_date >= (CURRENT_DATE - ${days}::int)
        ORDER BY r.entry_date DESC, r.created_at DESC, cv.id ASC
        LIMIT ${limit}
      `.execute(ctx.trx);

      for (const row of cashResult.rows) {
        rawItems.push({
          id: row.id,
          kind: 'cash_voucher',
          reference: voucherCode(row.voucher_type, row.number),
          voucherDate: row.voucher_date,
          reversedDate: row.reversed_date,
          reversedAt: toIsoTimestamp(row.reversed_at),
          reversalEntryId: row.reversal_entry_id,
          originalEntryId: row.original_entry_id,
          amount: row.amount,
          currency: bookCurrency,
          partyId: row.party_id,
          partyName: row.party_name ?? row.person_name,
          originalMemo: row.description,
          reason: row.reversal_reason,
          direction: null,
          voucherType: row.voucher_type,
          cashAccount: row.cash_account,
        });
      }
    }

    if (kind === 'all' || kind === 'journal_voucher') {
      const jvResult = await sql<ReversedJournalVoucherRow>`
        SELECT
          jv.id,
          jv.number,
          jv.voucher_date::text AS voucher_date,
          jv.description,
          COALESCE(
            (
              SELECT pg_catalog.sum(jl.debit)::text
              FROM ludy_finance.journal_line jl
              WHERE jl.org_id = o.org_id AND jl.entry_id = o.id
            ),
            '0'
          ) AS amount,
          o.id AS original_entry_id,
          r.id AS reversal_entry_id,
          r.entry_date::text AS reversed_date,
          r.created_at AS reversed_at,
          r.description AS reversal_reason
        FROM ludy_finance.journal_voucher jv
        INNER JOIN ludy_finance.journal_entry o
          ON o.org_id = jv.org_id
         AND o.source_type = ${JOURNAL_VOUCHER_SOURCE}
         AND o.source_id = jv.id
         AND o.reverses_entry_id IS NULL
         AND ${latestRevision('o')}
        INNER JOIN ludy_finance.journal_entry r
          ON r.org_id = o.org_id
         AND r.reverses_entry_id = o.id
        WHERE jv.org_id = ${ctx.orgId}
          AND jv.legal_entity_id = ${legalEntityId}
          AND r.entry_date >= (CURRENT_DATE - ${days}::int)
        ORDER BY r.entry_date DESC, r.created_at DESC, jv.id ASC
        LIMIT ${limit}
      `.execute(ctx.trx);

      for (const row of jvResult.rows) {
        rawItems.push({
          id: row.id,
          kind: 'journal_voucher',
          reference: journalVoucherCode(row.number),
          voucherDate: row.voucher_date,
          reversedDate: row.reversed_date,
          reversedAt: toIsoTimestamp(row.reversed_at),
          reversalEntryId: row.reversal_entry_id,
          originalEntryId: row.original_entry_id,
          amount: row.amount,
          currency: bookCurrency,
          partyId: null,
          partyName: null,
          originalMemo: row.description,
          reason: row.reversal_reason,
          direction: null,
          voucherType: null,
          cashAccount: null,
        });
      }
    }

    return buildVoucherRecoveryResult(rawItems, {
      legalEntityId,
      days,
      kind,
      limit,
    });
  },
});
