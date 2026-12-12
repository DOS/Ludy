// SPDX-License-Identifier: AGPL-3.0-only
// The matches of bank lines, in groups, and the lines already matched (#2385). Two reads on top of the bank matching of
// #326 (bank-match.ts), no write and no model call:
//
// - finance.bank.match_groups sorts the open lines of an account and period into a clean group (one exact candidate, no
//   warning: ask for and approve them together) and lines that need a look, each with the first reason it is not clean
//   (domain/bank-groups.ts). The screen asks for a voucher per clean line through kernel.proposal.request, as it does for
//   a single line, and approves them with kernel.proposal.approve_many: one step-up per batch, each voucher checked
//   one by one, four-eyes as the org's policy says. The grouping only decides what the screen offers in one action.
// - finance.bank.matched lists the lines a voucher settles: the voucher, who approved it, how its party was found
//   (`matchedBy` of the voucher's proposal) and whether it was reversed since. Undoing is the ordinary reversal, never
//   an edit of a posting.
import { sql } from 'kysely';
import { z } from 'zod';
import { voucherCode, zAccountCode, zId, zLedgerPeriod, zBankMatchedBy, type BankLookWhy, type BankMatchGroups, type BankMatched, type BankMatchLine, type VoucherType } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { BANK_SUGGESTIONS_MAX, bankLineStates, bankLineView, findBankLines, lineMatchFor, readParties } from './bank-match.ts';
import { linesWithLinkableVouchers } from './bank-voucher-link.ts';
import { numbersIn } from './domain/bank-match.ts';
import { classifyLine, invoiceKey, sharedInvoices, type Classified } from './domain/bank-groups.ts';
import { VOUCHER_SOURCE } from './domain/cash-voucher.ts';
import { ledgerPeriod } from './domain/ledger-reports.ts';
import { fiscalYearEndMonthForPeriod } from './fiscal-year.ts';
import { openForeignInvoicesByNumbers } from './fx-settlement.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { latestRevision } from './source-entry.ts';

const REQUESTERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
// The most matched lines one read lists.
export const BANK_MATCHED_MAX = 500;

// The party's open balance on a side (receivable 131 for money in, payable 331 for money out) as the books stand now: an
// invoice already settled by a voucher leaves no balance for a line, and one whose voucher was reversed has it back (the
// reversal may be dated after the line, so no date cut-off is applied). Null when the party has no entry on that side.
async function openBalance(ctx: QueryContext, legalEntityId: string, inflow: boolean, partyId: string): Promise<DecimalValue | null> {
  const side = inflow ? sql<string>`pg_catalog.sum(l.debit) - pg_catalog.sum(l.credit)` : sql<string>`pg_catalog.sum(l.credit) - pg_catalog.sum(l.debit)`;
  const row = await ctx.trx
    .selectFrom('ludy_finance.journal_line as l')
    .select(side.as('balance'))
    .where('l.org_id', '=', ctx.orgId)
    .where('l.legal_entity_id', '=', legalEntityId)
    .where('l.party_id', '=', partyId)
    .where('l.account_code', 'like', inflow ? '131%' : '331%')
    .executeTakeFirst();
  return row?.balance == null ? null : new Decimal(row.balance);
}

// Whether a voucher this screen's clean group made, and not reversed since, already settles this invoice of the party: its
// proposal recorded the invoice in `matchedBy`. The books keep no link between an invoice and its payment, so this catches
// a second payment of an invoice paid through a clean group, which the party's balance alone would let through when
// another invoice of the party is still open.
async function settledThroughGroup(ctx: QueryContext, partyId: string, invoice: { series: string; number: string }): Promise<boolean> {
  const { rows } = await sql<{ n: string }>`
    SELECT pg_catalog.count(*)::text AS n
    FROM ludy_finance.cash_voucher v
    JOIN ludy_finance.journal_entry j ON j.org_id = v.org_id AND j.source_id = v.id AND j.source_type = ${VOUCHER_SOURCE} AND j.reverses_entry_id IS NULL AND ${latestRevision('j')}
    JOIN ludy_kernel.proposal p ON p.org_id = v.org_id AND p.id = v.proposal_id
    WHERE v.org_id = ${ctx.orgId} AND v.party_id = ${partyId}
      AND p.payload #>> '{matchedBy,invoice,number}' = ${invoice.number}
      AND p.payload #>> '{matchedBy,invoice,series}' = ${invoice.series}
      AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = j.org_id AND r.reverses_entry_id = j.id)`.execute(ctx.trx);
  return Number(rows[0]?.n ?? 0) > 0;
}

export const bankMatchGroups = defineQuery({
  name: 'finance.bank.match_groups',
  input: z.object({ bankAccount: zAccountCode, period: zLedgerPeriod, legalEntityId: zId.optional() }),
  access: REQUESTERS,
  handler: async (ctx, input): Promise<BankMatchGroups> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const period = ledgerPeriod(input.period, await fiscalYearEndMonthForPeriod(ctx, input.period, legalEntityId));
    const ids = await ctx.trx
      .selectFrom('ludy_finance.bank_line')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('bank_account', '=', input.bankAccount)
      .where('value_date', '>=', period.from)
      .where('value_date', '<=', period.to)
      .orderBy('value_date')
      .orderBy('import_id')
      .orderBy('position')
      .limit(BANK_SUGGESTIONS_MAX)
      .execute();
    const states = await bankLineStates(ctx, ids.map((r) => r.id));
    const open = await findBankLines(ctx, ids.filter((r) => states.get(r.id)?.status === 'open').map((r) => r.id));
    const byId = new Map(open.map((l) => [l.id, l]));
    const parties = await readParties(ctx);
    const numbersByBucket = new Map<string, Set<string>>();
    for (const line of open) {
      const nums = numbersIn(line.description);
      if (nums.size === 0) continue;
      const key = `${line.legalEntityId}:${new Decimal(line.amount).isPositive() ? 'sale' : 'purchase'}`;
      let set = numbersByBucket.get(key);
      if (!set) {
        set = new Set();
        numbersByBucket.set(key, set);
      }
      for (const n of nums) set.add(n);
    }
    const foreignHitsByBucket = new Map<string, Awaited<ReturnType<typeof openForeignInvoicesByNumbers>>>();
    for (const [key, nums] of numbersByBucket) {
      const [legalEntityId, direction] = key.split(':') as [string, 'sale' | 'purchase'];
      foreignHitsByBucket.set(key, await openForeignInvoicesByNumbers(ctx, legalEntityId, direction, [...nums]));
    }
    const hasExistingVoucher = await linesWithLinkableVouchers(ctx, open);
    const rows: Array<{ id: string; made: BankMatchLine; partyId: string | null; classified: Classified; amount: DecimalValue; inflow: boolean }> = [];
    const balances = new Map<string, DecimalValue | null>();
    for (const { id } of ids) {
      const line = byId.get(id);
      if (!line) continue;
      const { made, invoices, truncated } = await lineMatchFor(ctx, line, { status: 'open' }, parties, false);
      // A line with no voucher to make (fractions of a dong) or no party in sight stays an Inbox exception.
      if (!made.voucher || made.candidates.length === 0) continue;
      const partyId = made.suggested?.party.id ?? null;
      const exactAll = partyId ? invoices.filter((i) => i.partyId === partyId) : [];
      const exactInvoices = exactAll.map((i) => ({ series: i.series, number: i.number }));
      const strong = made.suggested !== null && (made.suggested.reason === 'tax_code' || made.suggested.reason === 'invoice');
      const amount = new Decimal(line.amount).abs();
      const inflow = new Decimal(line.amount).isPositive();
      const only = exactInvoices.length === 1 ? exactInvoices[0] : undefined;
      let singleIsForeign = exactAll.length === 1 && exactAll[0]!.currency !== 'VND';
      let covers: boolean | null = null;
      if (partyId && strong && only && !singleIsForeign && made.candidates.length === 1 && !line.ambiguous) {
        const mentioned = numbersIn(line.description);
        if (mentioned.size > 0) {
          const hits = foreignHitsByBucket.get(`${line.legalEntityId}:${inflow ? 'sale' : 'purchase'}`) ?? [];
          if (hits.some((h) => (h.partyId === partyId || h.partyGroupId === partyId) && h.issueDate <= line.date && mentioned.has(h.normalizedNumber))) {
            singleIsForeign = true;
          }
        }
      }
      if (partyId && strong && only && !singleIsForeign && made.candidates.length === 1 && !line.ambiguous) {
        const key = `${partyId}:${inflow}`;
        if (!balances.has(key)) balances.set(key, await openBalance(ctx, line.legalEntityId, inflow, partyId));
        const balance = balances.get(key) ?? null;
        covers = balance !== null && balance.greaterThanOrEqualTo(amount) && !(await settledThroughGroup(ctx, partyId, only));
      }
      // At the size of the invoice read's cut, a party's second invoice of the amount may have been left out: not clean.
      // Single foreign-currency matches are also excluded from clean auto-approve so settlement FX rates & 515/635 are reviewed.
      const classified = truncated
        ? ({ group: 'look', why: 'several' } as const)
        : classifyLine({
            suggested: made.suggested ? { reason: made.suggested.reason } : null,
            candidates: made.candidates.length,
            flaggedAtImport: line.ambiguous,
            exactInvoices: singleIsForeign ? [] : exactInvoices,
            balanceCovers: covers,
          });
      rows.push({ id, made: { ...made, group: classified.group, why: classified.why }, partyId, classified, amount, inflow });
    }
    const demote = (r: (typeof rows)[number], why: BankLookWhy) => {
      r.classified = { group: 'look', why };
      r.made = { ...r.made, group: 'look', why };
    };
    // Two clean lines naming one invoice are a double payment: both leave the clean group.
    const shared = sharedInvoices(rows.flatMap((r) => (r.classified.group === 'clean' && r.partyId ? ([[r.id, invoiceKey(r.partyId, r.classified.invoice)]] as const) : [])));
    for (const r of rows) if (shared.has(r.id)) demote(r, 'duplicate');
    // An open line that already matches an unlinked posted bank voucher (#8168) leaves the clean group so bulk-approve never double-posts.
    for (const r of rows) if (r.classified.group === 'clean' && hasExistingVoucher.has(r.id)) demote(r, 'duplicate');
    // The clean lines of one party, taken in statement order, must together fit its open balance: the first lines stay clean
    // and a line past the balance needs a look.
    const taken = new Map<string, DecimalValue>();
    for (const r of rows) {
      if (r.classified.group !== 'clean' || !r.partyId) continue;
      const key = `${r.partyId}:${r.inflow}`;
      const balance = balances.get(key) ?? null;
      const sum = (taken.get(key) ?? new Decimal(0)).plus(r.amount);
      if (balance === null || sum.greaterThan(balance)) demote(r, 'no_invoice');
      else taken.set(key, sum);
    }
    const out: BankMatchGroups = { clean: [], look: [], more: ids.length >= BANK_SUGGESTIONS_MAX };
    for (const r of rows) {
      if (r.classified.group === 'clean') {
        // The clean line shows the invoice it settles, whatever reason found its party.
        const suggested = r.made.suggested ? { ...r.made.suggested, invoice: r.classified.invoice } : null;
        out.clean.push({ ...r.made, suggested });
      } else {
        out.look.push(r.made);
      }
    }
    return out;
  },
});

interface MatchedRow {
  line_id: string;
  voucher_id: string;
  voucher_type: string;
  number: number;
  voucher_date: string;
  amount: string;
  proposal_id: string | null;
  entry_id: string;
  party_id: string | null;
  party_name: string | null;
  decided_by: string | null;
  decided_at: Date | null;
  matched_by: unknown;
  reversal_id: string | null;
  reversal_date: string | null;
  link_id: string | null;
}

// The lines of an account (all accounts when none is named) and period that a voucher settles, oldest first, with the
// voucher, who approved it and how its party was found. A voucher reversed since stays listed as reversed: the line is
// open again and may be matched anew. Names are those of members only (member_profiles).
export const bankMatched = defineQuery({
  name: 'finance.bank.matched',
  input: z.object({ bankAccount: zAccountCode.optional(), period: zLedgerPeriod, legalEntityId: zId.optional() }),
  access: ALL,
  handler: async (ctx, input): Promise<BankMatched> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const period = ledgerPeriod(input.period, await fiscalYearEndMonthForPeriod(ctx, input.period, legalEntityId));
    const { rows } = await sql<MatchedRow>`
      SELECT m.line_id, m.voucher_id, m.voucher_type, m.number, m.voucher_date, m.amount,
             m.proposal_id, m.entry_id, m.party_id, m.party_name,
             m.decided_by, m.decided_at, m.matched_by, m.reversal_id, m.reversal_date, m.link_id
      FROM (
        SELECT l.id::text AS line_id, v.id::text AS voucher_id, v.voucher_type, v.number,
               pg_catalog.to_char(v.voucher_date, 'YYYY-MM-DD') AS voucher_date, v.amount::text AS amount,
               v.proposal_id::text AS proposal_id, j.id::text AS entry_id,
               v.party_id::text AS party_id, pa.name AS party_name,
               pr.decided_by::text AS decided_by, pr.decided_at, pr.payload -> 'matchedBy' AS matched_by,
               r.id::text AS reversal_id, pg_catalog.to_char(r.entry_date, 'YYYY-MM-DD') AS reversal_date,
               NULL::text AS link_id,
               l.value_date, l.import_id, l.position, v.created_at AS sort_ts
        FROM ludy_finance.cash_voucher v
        JOIN ludy_finance.bank_line l ON l.org_id = v.org_id AND (l.id = v.bank_line_id OR l.id = v.counter_bank_line_id)
        JOIN ludy_finance.journal_entry j ON j.org_id = v.org_id AND j.source_id = v.id AND j.source_type = ${VOUCHER_SOURCE} AND j.reverses_entry_id IS NULL AND ${latestRevision('j')}
        LEFT JOIN ludy_finance.journal_entry r ON r.org_id = j.org_id AND r.reverses_entry_id = j.id
        LEFT JOIN ludy_kernel.party pa ON pa.org_id = v.org_id AND pa.id = v.party_id
        LEFT JOIN ludy_kernel.proposal pr ON pr.org_id = v.org_id AND pr.id = v.proposal_id
        WHERE v.org_id = ${ctx.orgId}
          AND l.legal_entity_id = ${legalEntityId}
          AND l.value_date >= ${period.from}::date AND l.value_date <= ${period.to}::date
          ${input.bankAccount ? sql`AND l.bank_account = ${input.bankAccount}` : sql``}
        UNION ALL
        SELECT l.id::text AS line_id, v.id::text AS voucher_id, v.voucher_type, v.number,
               pg_catalog.to_char(v.voucher_date, 'YYYY-MM-DD') AS voucher_date, v.amount::text AS amount,
               v.proposal_id::text AS proposal_id, j.id::text AS entry_id,
               v.party_id::text AS party_id, pa.name AS party_name,
               pg_catalog.coalesce(bl.linked_by, pr.decided_by)::text AS decided_by,
               pg_catalog.coalesce(bl.linked_at, pr.decided_at) AS decided_at,
               pr.payload -> 'matchedBy' AS matched_by,
               r.id::text AS reversal_id, pg_catalog.to_char(r.entry_date, 'YYYY-MM-DD') AS reversal_date,
               bl.id::text AS link_id,
               l.value_date, l.import_id, l.position, bl.linked_at AS sort_ts
        FROM ludy_finance.bank_line_voucher_link bl
        JOIN ludy_finance.cash_voucher v ON v.org_id = bl.org_id AND v.id = bl.voucher_id
        JOIN ludy_finance.bank_line l ON l.org_id = bl.org_id AND l.id = bl.bank_line_id
        JOIN ludy_finance.journal_entry j ON j.org_id = v.org_id AND j.source_id = v.id AND j.source_type = ${VOUCHER_SOURCE} AND j.reverses_entry_id IS NULL AND ${latestRevision('j')}
        LEFT JOIN ludy_finance.journal_entry r ON r.org_id = j.org_id AND r.reverses_entry_id = j.id
        LEFT JOIN ludy_kernel.party pa ON pa.org_id = v.org_id AND pa.id = v.party_id
        LEFT JOIN ludy_kernel.proposal pr ON pr.org_id = v.org_id AND pr.id = v.proposal_id
        WHERE bl.org_id = ${ctx.orgId}
          AND bl.unlinked_at IS NULL
          AND l.legal_entity_id = ${legalEntityId}
          AND l.value_date >= ${period.from}::date AND l.value_date <= ${period.to}::date
          ${input.bankAccount ? sql`AND l.bank_account = ${input.bankAccount}` : sql``}
      ) m
      ORDER BY m.value_date, m.import_id, m.position, m.sort_ts
      LIMIT ${BANK_MATCHED_MAX + 1}`.execute(ctx.trx);
    const more = rows.length > BANK_MATCHED_MAX;
    const shown = rows.slice(0, BANK_MATCHED_MAX);
    const lines = await findBankLines(ctx, [...new Set(shown.map((r) => r.line_id))]);
    const lineById = new Map(lines.map((l) => [l.id, l]));
    const deciders = [...new Set(shown.flatMap((r) => (r.decided_by ? [r.decided_by] : [])))];
    const names = new Map<string, string>();
    if (deciders.length > 0) {
      const { rows: people } = await sql<{ user_id: string; email: string; display_name: string | null }>`SELECT user_id, email, display_name FROM ludy_kernel.member_profiles(${deciders}::uuid[])`.execute(ctx.trx);
      for (const p of people) names.set(p.user_id, p.display_name ?? p.email);
    }
    const items: BankMatched['items'] = [];
    for (const r of shown) {
      const line = lineById.get(r.line_id);
      if (!line) continue;
      const matchedBy = zBankMatchedBy.safeParse(r.matched_by);
      const approverName = r.decided_by ? names.get(r.decided_by) : undefined;
      items.push({
        line: bankLineView(
          line,
          r.reversal_id
            ? { status: 'open' }
            : {
                status: 'matched',
                voucherId: r.voucher_id,
                code: voucherCode(r.voucher_type as VoucherType, r.number),
                ...(r.link_id ? { linkId: r.link_id } : {}),
              },
        ),
        voucher: { id: r.voucher_id, code: voucherCode(r.voucher_type as VoucherType, r.number), type: r.voucher_type as VoucherType, date: r.voucher_date, amount: new Decimal(r.amount).toFixed(), journalEntryId: r.entry_id },
        party: r.party_id && r.party_name !== null ? { id: r.party_id, name: r.party_name } : null,
        proposalId: r.proposal_id,
        approvedBy: approverName ? { name: approverName } : null,
        approvedAt: r.decided_at ? r.decided_at.toISOString() : null,
        matchedBy: matchedBy.success ? matchedBy.data : null,
        reversal: r.reversal_id && r.reversal_date ? { id: r.reversal_id, entryDate: r.reversal_date } : null,
        ...(r.link_id ? { linkId: r.link_id } : {}),
      });
    }
    return { items, more };
  },
});

// Registered together by the module.
export const bankGroupQueries = [bankMatchGroups, bankMatched];
