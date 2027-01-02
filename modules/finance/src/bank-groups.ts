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
import { voucherCode, zAccountCode, zId, zLedgerPeriod, zBankMatchedBy, type AccountingRegime, type BankLineVoucher, type BankLookWhy, type BankMatchGroups, type BankMatched, type BankMatchLine, type VoucherType } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { openBankLine } from './bank-open-line.ts';
import { BANK_LINE_PENDING_COMMANDS, BANK_SUGGESTIONS_MAX, bankLineStates, bankLineView, findBankLines, lineMatchesFor, readParties, settledMatchedInvoices, type LineMatchResult, type StoredBankLine } from './bank-match.ts';
import { orgBookCurrency } from './book-currency.ts';
import { linesWithLinkableVouchers } from './bank-voucher-link.ts';
import { numbersIn } from './domain/bank-match.ts';
import { classifyLine, invoiceKey, sharedInvoices, type Classified } from './domain/bank-groups.ts';
import { VOUCHER_SOURCE } from './domain/cash-voucher.ts';
import { ledgerPeriod } from './domain/ledger-reports.ts';
import { fiscalYearEndMonthForPeriod } from './fiscal-year.ts';
import { openForeignInvoicesByNumbers } from './fx-settlement.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { latestRevision } from './source-entry.ts';
import { booksOn, regimeOf } from './books.ts';
import { accountFor, isInternationalRegime } from './domain/account-map.ts';
import { databaseToday } from './period-lock.ts';

const REQUESTERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
// The most matched lines one read lists.
export const BANK_MATCHED_MAX = 500;

// Batched party open balances on a side (receivable 131 for money in, payable 331 for money out) as the books stand now (#8170):
// an invoice already settled by a voucher leaves no balance for a line, and one whose voucher was reversed has it back.
async function openBalancesBatch(
  ctx: QueryContext,
  legalEntityId: string,
  inflow: boolean,
  partyIds: readonly string[],
  regime?: AccountingRegime,
): Promise<Map<string, DecimalValue>> {
  const out = new Map<string, DecimalValue>();
  if (partyIds.length === 0) return out;
  const resolvedRegime = regime ?? regimeOf(await booksOn(ctx, legalEntityId, await databaseToday(ctx.trx)));
  const controlPrefix = isInternationalRegime(resolvedRegime)
    ? accountFor(resolvedRegime, inflow ? 'accounts_receivable' : 'accounts_payable')
    : inflow
      ? '131'
      : '331';
  const side = inflow ? sql<string>`pg_catalog.sum(l.debit) - pg_catalog.sum(l.credit)` : sql<string>`pg_catalog.sum(l.credit) - pg_catalog.sum(l.debit)`;
  const rows = await ctx.trx
    .selectFrom('ludy_finance.journal_line as l')
    .select(['l.party_id', side.as('balance')])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.legal_entity_id', '=', legalEntityId)
    .where('l.party_id', 'in', [...partyIds])
    .where('l.account_code', 'like', `${controlPrefix}%`)
    .groupBy('l.party_id')
    .execute();
  for (const row of rows) {
    if (row.party_id && row.balance != null) out.set(row.party_id, new Decimal(row.balance));
  }
  return out;
}

function settledInvoiceKey(partyId: string, invoice: { series: string; number: string }, inflow: boolean): string {
  return `${invoiceKey(partyId, invoice)}:${inflow ? 'in' : 'out'}`;
}

// Batched check for whether a voucher this screen's clean group made, and not reversed since, already settles any of
// the candidate (partyId, series, number, inflow) invoices on the matching AR/AP control account (#8170, #13497).
async function settledThroughGroupBatch(
  ctx: QueryContext,
  legalEntityId: string,
  checks: ReadonlyArray<{ partyId: string; series: string; number: string; inflow: boolean }>,
  regime?: AccountingRegime,
): Promise<Set<string>> {
  const out = new Set<string>();
  const rows = await settledMatchedInvoices(ctx, legalEntityId, checks, regime);
  for (const r of rows) {
    out.add(settledInvoiceKey(r.partyId, { series: r.series, number: r.number }, r.inflow));
  }
  return out;
}

export interface ClassifiedOpenLine {
  id: string;
  made: BankMatchLine;
  partyId: string | null;
  classified: Classified;
  amount: DecimalValue;
  inflow: boolean;
}

// Sorts open lines of one legal entity, given in statement order, into the clean group and the lines that need a look. A line with no
// voucher to make or no party in sight is left out. finance.bank.match_groups and finance.bank.reconciliation_summary (#14426) share it.
export async function classifyOpenLines(
  ctx: QueryContext,
  legalEntityId: string,
  orderedOpen: readonly StoredBankLine[],
  bookCurrency: string,
): Promise<ClassifiedOpenLine[]> {
  const parties = await readParties(ctx);
  const numbersByBucket = new Map<string, Set<string>>();
  for (const line of orderedOpen) {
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
  const hasExistingVoucher = await linesWithLinkableVouchers(ctx, orderedOpen);
  // In batches of the size the month's screen reads, so the invoice read's own bound holds for a longer list too.
  const matchedByLine = new Map<string, LineMatchResult>();
  for (let from = 0; from < orderedOpen.length; from += BANK_SUGGESTIONS_MAX) {
    for (const [id, match] of await lineMatchesFor(ctx, orderedOpen.slice(from, from + BANK_SUGGESTIONS_MAX), parties, bookCurrency)) matchedByLine.set(id, match);
  }

  type PreparedRow = {
    id: string;
    line: (typeof orderedOpen)[number];
    made: BankLineVoucher;
    truncated: boolean;
    partyId: string | null;
    exactInvoices: Array<{ series: string; number: string }>;
    only: { series: string; number: string } | undefined;
    singleIsForeign: boolean;
    needsCoverageCheck: boolean;
    amount: DecimalValue;
    inflow: boolean;
  };
  const preparedRows: PreparedRow[] = [];
  const inflowPartyIds = new Set<string>();
  const outflowPartyIds = new Set<string>();
  const settledChecks: Array<{ partyId: string; series: string; number: string; inflow: boolean }> = [];

  for (const line of orderedOpen) {
    const result = matchedByLine.get(line.id);
    if (!result) continue;
    const { made, invoices, truncated } = result;
    // A line with no voucher to make (fractions of a dong) or no party in sight stays an Inbox exception.
    if (!made.voucher || made.candidates.length === 0) continue;
    const partyId = made.suggested?.party.id ?? null;
    const exactAll = partyId ? invoices.filter((i) => i.partyId === partyId) : [];
    const exactInvoices = exactAll.map((i) => ({ series: i.series, number: i.number }));
    const strong = made.suggested !== null && (made.suggested.reason === 'tax_code' || made.suggested.reason === 'invoice');
    const amount = new Decimal(line.amount).abs();
    const inflow = new Decimal(line.amount).isPositive();
    const only = exactInvoices.length === 1 ? exactInvoices[0] : undefined;
    let singleIsForeign = exactAll.length === 1 && exactAll[0]!.currency !== bookCurrency;
    if (partyId && strong && only && !singleIsForeign && made.candidates.length === 1 && !line.ambiguous) {
      const mentioned = numbersIn(line.description);
      if (mentioned.size > 0) {
        const hits = foreignHitsByBucket.get(`${line.legalEntityId}:${inflow ? 'sale' : 'purchase'}`) ?? [];
        if (hits.some((h) => (h.partyId === partyId || h.partyGroupId === partyId) && h.issueDate <= line.date && mentioned.has(h.normalizedNumber))) {
          singleIsForeign = true;
        }
      }
    }
    const needsCoverageCheck = Boolean(partyId && strong && only && !singleIsForeign && made.candidates.length === 1 && !line.ambiguous);
    if (needsCoverageCheck && partyId && only) {
      if (inflow) inflowPartyIds.add(partyId);
      else outflowPartyIds.add(partyId);
      settledChecks.push({ partyId, series: only.series, number: only.number, inflow });
    }
    preparedRows.push({ id: line.id, line, made, truncated, partyId, exactInvoices, only, singleIsForeign, needsCoverageCheck, amount, inflow });
  }

  const balances = new Map<string, DecimalValue | null>();
  const regime =
    inflowPartyIds.size > 0 || outflowPartyIds.size > 0 || settledChecks.length > 0
      ? regimeOf(await booksOn(ctx, legalEntityId, await databaseToday(ctx.trx)))
      : undefined;
  if (inflowPartyIds.size > 0) {
    const inflowBalances = await openBalancesBatch(ctx, legalEntityId, true, [...inflowPartyIds], regime);
    for (const partyId of inflowPartyIds) balances.set(`${partyId}:true`, inflowBalances.get(partyId) ?? null);
  }
  if (outflowPartyIds.size > 0) {
    const outflowBalances = await openBalancesBatch(ctx, legalEntityId, false, [...outflowPartyIds], regime);
    for (const partyId of outflowPartyIds) balances.set(`${partyId}:false`, outflowBalances.get(partyId) ?? null);
  }
  const settledInvoices = await settledThroughGroupBatch(ctx, legalEntityId, settledChecks, regime);

  const rows: ClassifiedOpenLine[] = [];
  for (const item of preparedRows) {
    let covers: boolean | null = null;
    if (item.needsCoverageCheck && item.partyId && item.only) {
      const balance = balances.get(`${item.partyId}:${item.inflow}`) ?? null;
      covers = balance !== null && balance.greaterThanOrEqualTo(item.amount) && !settledInvoices.has(settledInvoiceKey(item.partyId, item.only, item.inflow));
    }
    // At the size of the invoice read's cut, a party's second invoice of the amount may have been left out: not clean.
    // Single foreign-currency matches are also excluded from clean auto-approve so settlement FX rates & 515/635 are reviewed.
    const classified = item.truncated
      ? ({ group: 'look', why: 'several' } as const)
      : classifyLine({
          suggested: item.made.suggested ? { reason: item.made.suggested.reason } : null,
          candidates: item.made.candidates.length,
          flaggedAtImport: item.line.ambiguous,
          exactInvoices: item.singleIsForeign ? [] : item.exactInvoices,
          balanceCovers: covers,
        });
    rows.push({ id: item.id, made: { ...item.made, group: classified.group, why: classified.why }, partyId: item.partyId, classified, amount: item.amount, inflow: item.inflow });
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
  return rows;
}

export const bankMatchGroups = defineQuery({
  name: 'finance.bank.match_groups',
  input: z.object({ bankAccount: zAccountCode, period: zLedgerPeriod, legalEntityId: zId.optional() }),
  access: REQUESTERS,
  handler: async (ctx, input): Promise<BankMatchGroups> => {
    const bookCurrency = await orgBookCurrency(ctx);
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const period = ledgerPeriod(input.period, await fiscalYearEndMonthForPeriod(ctx, input.period, legalEntityId));
    // The open lines only, in statement order, one more than the bound to tell whether the period holds more (#8167): the open rule is applied BEFORE the limit, so booked lines never use up the bound.
    const found = await ctx.trx
      .selectFrom('ludy_finance.bank_line as l')
      .select('l.id')
      .where('l.org_id', '=', ctx.orgId)
      .where('l.legal_entity_id', '=', legalEntityId)
      .where('l.bank_account', '=', input.bankAccount)
      .where('l.value_date', '>=', period.from)
      .where('l.value_date', '<=', period.to)
      .where(openBankLine('l', BANK_LINE_PENDING_COMMANDS))
      .orderBy('l.value_date')
      .orderBy('l.import_id')
      .orderBy('l.position')
      .limit(BANK_SUGGESTIONS_MAX + 1)
      .execute();
    const more = found.length > BANK_SUGGESTIONS_MAX;
    const ids = found.slice(0, BANK_SUGGESTIONS_MAX);
    const states = await bankLineStates(ctx, ids.map((r) => r.id));
    const open = await findBankLines(ctx, ids.filter((r) => states.get(r.id)?.status === 'open').map((r) => r.id));
    const byId = new Map(open.map((l) => [l.id, l]));
    const orderedOpen = ids.flatMap(({ id }) => {
      const line = byId.get(id);
      return line ? [line] : [];
    });
    const rows = await classifyOpenLines(ctx, legalEntityId, orderedOpen, bookCurrency);
    const out: BankMatchGroups = { clean: [], look: [], more };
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
               COALESCE(bl.linked_by, pr.decided_by)::text AS decided_by,
               COALESCE(bl.linked_at, pr.decided_at) AS decided_at,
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
