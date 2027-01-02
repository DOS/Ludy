// SPDX-License-Identifier: AGPL-3.0-only
// finance.bank.reconciliation_summary (#14426): how well bank reconciliation works for one legal entity, over the lines
// imported in the last 30, 60 or 90 days. Read only, no model call, nothing stored: open lines are sorted by the rule of
// the match groups (classifyOpenLines), settled ones are read from their vouchers, and the counting is pure
// (domain/bank-reconciliation-metrics.ts). Counts and rates only leave it: no memo, party or account number.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  VOUCHER_COMMAND,
  zBankMatchedBy,
  zBankReconciliationSummaryInput,
  type BankReconciliationBrief,
  type BankReconciliationSummary,
} from '@ludy/kernel-contract';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { classifyOpenLines } from './bank-groups.ts';
import {
  BANK_LINE_PENDING_COMMANDS,
  BANK_SUGGESTIONS_MAX,
  bankLineStates,
  findBankLines,
  lineMatchesFor,
  readParties,
  type StoredBankLine,
} from './bank-match.ts';
import { notFeedRemovedBankLine } from './bank-open-line.ts';
import { orgBookCurrency } from './book-currency.ts';
import { CLEAN_REASONS } from './domain/bank-groups.ts';
import {
  computeReconciliationMetrics,
  costPerLine,
  hasStructuredReference,
  isTextSuggestion,
  overrodeSuggestion,
  TEXT_REASONS,
  type MatchRecord,
  type ReconciliationLine,
  type Rematch,
} from './domain/bank-reconciliation-metrics.ts';
import { numbersIn } from './domain/bank-match.ts';
import { JOURNAL_VOUCHER_SOURCE } from './domain/journal-voucher.ts';
import { VOUCHER_SOURCE } from './domain/cash-voucher.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { latestRevision, reversedSource } from './source-entry.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

// The newest lines one read takes; past it the answer says `truncated`. Two batches of the matcher's own bound.
export const BANK_RECONCILIATION_LINE_LIMIT = 2 * BANK_SUGGESTIONS_MAX;
// The AI features that read a bank line: one sentence on it, or an account for it. Neither picks a match.
const BANK_LINE_AI_FEATURES: readonly string[] = ['finance.bank_match_explain', 'finance.bank_line_account'];

const DAY_MS = 24 * 60 * 60 * 1000;

interface SettlementRow {
  line_id: string;
  party_id: string | null;
  settled_at: Date;
  matched_by: unknown;
  // A person's voucher for this one line, not a payroll payment, a transfer pair, a link or a payout.
  by_hand: boolean;
  reversed: boolean;
}

// Every voucher that settles or settled one of the lines: as its own line, as the counter line of a pair, through an
// active link, or as a marketplace payout. The rules are those of bankLineStates; a reversed voucher is listed as such.
async function settlementsOf(ctx: QueryContext, ids: readonly string[]): Promise<SettlementRow[]> {
  const { rows } = await sql<SettlementRow>`
    WITH line AS (SELECT pg_catalog.unnest(${ids}::uuid[]) AS id),
    settled AS (
      SELECT line.id AS line_id, v.id AS voucher_id, v.created_at AS settled_at, v.counter_bank_line_id IS NULL AS own
        FROM line JOIN ludy_finance.cash_voucher v ON v.org_id = ${ctx.orgId}::uuid AND v.bank_line_id = line.id
      UNION ALL
      SELECT line.id, v.id, v.created_at, false
        FROM line JOIN ludy_finance.cash_voucher v ON v.org_id = ${ctx.orgId}::uuid AND v.counter_bank_line_id = line.id
      UNION ALL
      SELECT line.id, bl.voucher_id, bl.linked_at, false
        FROM line JOIN ludy_finance.bank_line_voucher_link bl ON bl.org_id = ${ctx.orgId}::uuid AND bl.bank_line_id = line.id AND bl.unlinked_at IS NULL
    )
    SELECT s.line_id::text AS line_id, v.party_id::text AS party_id, s.settled_at, p.payload -> 'matchedBy' AS matched_by,
           s.own AND coalesce(p.command, ${VOUCHER_COMMAND}) = ${VOUCHER_COMMAND} AS by_hand, r.id IS NOT NULL AS reversed
      FROM settled s
      JOIN ludy_finance.cash_voucher v ON v.org_id = ${ctx.orgId}::uuid AND v.id = s.voucher_id
      JOIN ludy_finance.journal_entry e ON e.org_id = v.org_id AND e.source_id = v.id AND e.source_type = ${VOUCHER_SOURCE} AND e.reverses_entry_id IS NULL AND ${latestRevision('e')}
      LEFT JOIN ludy_finance.journal_entry r ON r.org_id = e.org_id AND r.reverses_entry_id = e.id
      LEFT JOIN ludy_kernel.proposal p ON p.org_id = v.org_id AND p.id = v.proposal_id
    UNION ALL
    SELECT line.id::text, NULL::text, j.created_at, NULL::jsonb, false, ${reversedSource('j', JOURNAL_VOUCHER_SOURCE)}
      FROM line JOIN ludy_finance.journal_voucher j ON j.org_id = ${ctx.orgId}::uuid AND j.payout_bank_line_id = line.id`.execute(ctx.trx);
  return rows;
}

// The lines with a rejected voucher proposal that had taken the matcher's suggestion. A proposal is never older than its line.
async function rejectedSuggestions(ctx: QueryContext, ids: readonly string[], since: Date): Promise<Set<string>> {
  const { rows } = await sql<{ line_id: string }>`
    SELECT DISTINCT pg_catalog.lower(p.payload ->> 'bankLineId') AS line_id
      FROM ludy_kernel.proposal p
     WHERE p.org_id = ${ctx.orgId}::uuid AND p.status = 'rejected' AND p.created_at >= ${since}
       AND p.command IN (${sql.join(BANK_LINE_PENDING_COMMANDS)})
       AND p.payload #>> '{matchedBy,kind}' = 'suggested'
       AND p.payload #>> '{matchedBy,reason}' = ANY (${[...TEXT_REASONS]}::text[])
       AND pg_catalog.lower(p.payload ->> 'bankLineId') = ANY (${ids}::text[])`.execute(ctx.trx);
  return new Set(rows.map((r) => r.line_id));
}

// The meter counts per org, not per legal entity, so the cost is this entity's only when the org has one and the caller sees the whole org.
async function bankLineAiCost(ctx: QueryContext, since: Date, reconciled: number): Promise<BankReconciliationSummary['aiCost']> {
  const hidden = { visible: false, calls: null, total: null, perReconciledLine: null };
  if (ctx.role !== 'owner' && ctx.role !== 'admin') return hidden;
  const { rows: seen } = await sql<{ whole: boolean; entities: number }>`
    SELECT coalesce('*' = ANY (ludy_kernel.ctx_le_scope()::text[]), false) AS whole,
           (SELECT pg_catalog.count(*)::int FROM ludy_kernel.legal_entity WHERE org_id = ${ctx.orgId}::uuid) AS entities`.execute(ctx.trx);
  if (seen[0]?.whole !== true || seen[0].entities !== 1) return hidden;
  const { rows } = await sql<{ calls: number; total: string }>`
    SELECT pg_catalog.count(*)::int AS calls, coalesce(pg_catalog.sum(u.amount), 0)::text AS total
      FROM ludy_kernel.org_usage u
     WHERE u.org_id = ${ctx.orgId}::uuid AND u.metric = 'ai_cost' AND u.created_at >= ${since}
       AND u.feature = ANY (${[...BANK_LINE_AI_FEATURES]}::text[])`.execute(ctx.trx);
  const total = rows[0]?.total ?? '0';
  return { visible: true, calls: rows[0]?.calls ?? 0, total: costPerLine(total, 1), perReconciledLine: costPerLine(total, reconciled) };
}

const matchRecord = (raw: unknown): MatchRecord | null => {
  const parsed = zBankMatchedBy.safeParse(raw);
  return parsed.success ? parsed.data : null;
};

export async function loadBankReconciliationSummary(ctx: QueryContext, legalEntityId: string, windowDays: 30 | 60 | 90): Promise<BankReconciliationSummary> {
  const since = new Date(Date.now() - windowDays * DAY_MS);
  const found = await ctx.trx
    .selectFrom('ludy_finance.bank_line as l')
    .select(['l.id', 'l.created_at', 'l.import_id', 'l.position', 'l.value_date'])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.legal_entity_id', '=', legalEntityId)
    .where('l.created_at', '>=', since)
    .where(notFeedRemovedBankLine('l'))
    .orderBy('l.created_at', 'desc')
    .orderBy('l.id', 'desc')
    .limit(BANK_RECONCILIATION_LINE_LIMIT + 1)
    .execute();
  const truncated = found.length > BANK_RECONCILIATION_LINE_LIMIT;
  // Statement order, as the match groups take the lines: a party's first lines use up its open balance first.
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const taken = found
    .slice(0, BANK_RECONCILIATION_LINE_LIMIT)
    .sort((a, b) => order(a.value_date, b.value_date) || order(a.import_id, b.import_id) || a.position - b.position);
  const ids = taken.map((l) => l.id);

  const states = await bankLineStates(ctx, ids);
  const byId = new Map((await findBankLines(ctx, ids)).map((l) => [l.id, l]));
  const settlements = ids.length === 0 ? [] : await settlementsOf(ctx, ids);
  const rejected = ids.length === 0 ? new Set<string>() : await rejectedSuggestions(ctx, ids, since);

  const standing = new Map<string, SettlementRow & { match: MatchRecord | null }>();
  const reversed = new Set<string>();
  for (const row of settlements) {
    const match = matchRecord(row.matched_by);
    if (!row.reversed) standing.set(row.line_id, { ...row, match });
    else if (isTextSuggestion(match)) reversed.add(row.line_id);
  }

  const bookCurrency = await orgBookCurrency(ctx);
  const linesWhere = (keep: (id: string) => boolean): StoredBankLine[] =>
    ids.flatMap((id) => {
      const line = byId.get(id);
      return line && keep(id) ? [line] : [];
    });

  const open = linesWhere((id) => states.get(id)?.status === 'open');
  const classified = new Map((open.length === 0 ? [] : await classifyOpenLines(ctx, legalEntityId, open, bookCurrency)).map((r) => [r.id, r]));

  // The settled lines a person may have settled another way than suggested are matched again: the suggestion itself was never
  // stored. A taken invoice whose number the memo writes was the one suggested, so the common case costs no second match.
  const again = linesWhere((id) => {
    const settled = standing.get(id);
    if (states.get(id)?.status !== 'matched' || !settled?.party_id || !settled.match) return false;
    if (settled.match.kind === 'manual') return true;
    const number = settled.match.invoice?.number.replace(/^0+(?=[0-9])/, '');
    return settled.match.reason === 'invoice' && number !== undefined && !numbersIn(byId.get(id)?.description ?? '').has(number);
  });
  const rematched = new Map<string, Rematch>();
  const parties = again.length === 0 ? [] : await readParties(ctx);
  for (let from = 0; from < again.length; from += BANK_SUGGESTIONS_MAX) {
    for (const [id, { made }] of await lineMatchesFor(ctx, again.slice(from, from + BANK_SUGGESTIONS_MAX), parties, bookCurrency, false)) {
      if (made.suggested) rematched.set(id, { partyId: made.suggested.party.id, reason: made.suggested.reason, invoice: made.suggested.invoice });
    }
  }

  const lines = taken.flatMap((row): ReconciliationLine[] => {
    const line = byId.get(row.id);
    if (!line) return [];
    const status = states.get(row.id)?.status;
    const state = status === 'matched' ? 'reconciled' : status === 'proposed' ? 'proposed' : 'open';
    const settled = state === 'reconciled' ? standing.get(row.id) : undefined;
    const group = state === 'open' ? classified.get(row.id) : undefined;
    const match = settled?.match ?? null;
    // The matcher having read an invoice or a tax code in the memo settles it, whatever shape the memo wrote it in.
    const reasons = [match?.reason, ...(group?.made.candidates.map((c) => c.reason) ?? [])];
    return [
      {
        state,
        inflow: !line.amount.startsWith('-'),
        memoHasReference: reasons.some((r) => r !== undefined && CLEAN_REASONS.includes(r)) || hasStructuredReference(line.description),
        group: state === 'open' ? (group ? (group.classified.group === 'clean' ? 'clean' : group.classified.why) : 'none') : null,
        match,
        secondsToSettle: settled?.by_hand ? (settled.settled_at.getTime() - row.created_at.getTime()) / 1000 : null,
        overridden: settled ? overrodeSuggestion(match, settled.party_id, rematched.get(row.id) ?? null) : false,
        reversed: reversed.has(row.id),
        rejected: rejected.has(row.id),
      },
    ];
  });

  // A cut read counts fewer lines than the cost covers, so it gives no cost per line.
  const metrics = computeReconciliationMetrics(lines);
  return { legalEntityId, windowDays, ...metrics, aiCost: await bankLineAiCost(ctx, since, truncated ? 0 : metrics.reconciledCount), truncated };
}

// What Vy reports of it, with the pack of unmatched lines (vy-ly-dispatch.ts).
export const reconciliationBrief = (s: BankReconciliationSummary): BankReconciliationBrief => ({
  windowDays: s.windowDays,
  totalLines: s.totalLines,
  reconciledCount: s.reconciledCount,
  autoMatchRatePct: s.autoMatchRatePct,
  falseMatchRatePct: s.falseMatchRatePct,
  medianExceptionSeconds: s.medianExceptionSeconds,
  zeroAiMatchRatePct: s.zeroAiMatchRatePct,
  look: s.look,
  noCandidateCount: s.noCandidateCount,
  missingReferencePct: s.memo.missingReferencePct,
  guidance: s.memo.guidance,
  truncated: s.truncated,
});

export const bankReconciliationSummary = defineQuery({
  name: 'finance.bank.reconciliation_summary',
  input: zBankReconciliationSummaryInput,
  access: ALL,
  handler: async (ctx, input): Promise<BankReconciliationSummary> =>
    loadBankReconciliationSummary(ctx, await resolveLegalEntity(ctx, input.legalEntityId), input.windowDays ?? 30),
});
