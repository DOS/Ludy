// SPDX-License-Identifier: AGPL-3.0-only
// The year-end revaluation entry (#6934, slice 2 of #6896): one for a legal entity and a reporting date at a time. The entry is an ordinary general journal voucher a person fills from the worksheet (apps/app) and an owner
// approves in the Inbox, so every gate of a posting applies unchanged; the one rule added here is the one the CIT entry and the VAT offset have (cit-proposal.ts, vat-offset.ts): its key, a tag in the description
// (fxRevalKey in the contract), is asked when the voucher is prepared and again when it is approved. A second revaluation of the same date is a money error (the exchange difference booked twice), so:
// - one that still stands (an original, not reversed, on the voucher source, carrying the key and touching 413, 515 or 635) refuses a second (FX_REVALUATION_EXISTS); a tag on a voucher that touches none of them is
//   no revaluation and does not count;
// - one waiting for approval, or approved and not yet run, refuses another request (FX_REVALUATION_PENDING);
// - once the standing entry is reversed (whatever the date of the reversal) the date can be revalued again, as for the CIT entry.
// A description with no key is none of this module's business. The lines are not recomputed here: the rates are typed, so the server cannot know them; the key only stops the same date being booked twice.
import { sql } from 'kysely';
import { JOURNAL_VOUCHER_KIND, parseFxRevalKey, fxRevalKey } from '@ludy/kernel-contract';
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';

type Ctx = Pick<QueryContext, 'trx' | 'orgId'>;

const VOUCHER_SOURCE = 'finance.journal_voucher';

export interface StandingFxRevaluationEntry {
  entryId: string;
  entryDate: string;
}

// The entries of an entity that carry the key of a date and still stand: an original (not a reversal) with no reversal, on the voucher source, with a line on 413, 515 or 635 (or a sub-account of them).
export async function standingFxRevaluationEntries(ctx: Ctx, legalEntityId: string, asOf: string): Promise<StandingFxRevaluationEntry[]> {
  const rows = await ctx.trx
    .selectFrom('ludy_finance.journal_entry as e')
    .select(['e.id', 'e.entry_date'])
    .where('e.org_id', '=', ctx.orgId)
    .where('e.legal_entity_id', '=', legalEntityId)
    .where('e.source_type', '=', VOUCHER_SOURCE)
    .where('e.reverses_entry_id', 'is', null)
    .where(sql<boolean>`pg_catalog.strpos(e.description, ${fxRevalKey(asOf)}) > 0`)
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)`)
    .where(
      sql<boolean>`EXISTS (SELECT 1 FROM ludy_finance.journal_line l WHERE l.org_id = e.org_id AND l.entry_id = e.id AND (l.account_code LIKE '413%' OR l.account_code LIKE '515%' OR l.account_code LIKE '635%'))`,
    )
    .orderBy('e.entry_date')
    .orderBy('e.id')
    .execute();
  return rows.map((r) => ({ entryId: r.id, entryDate: String(r.entry_date).slice(0, 10) }));
}

// The id of a proposal for that date's entry waiting for approval (or approved and not yet run), other than `ownProposalId`.
export async function pendingFxRevaluationProposal(ctx: Ctx, legalEntityId: string, asOf: string, ownProposalId?: string): Promise<string | null> {
  let query = ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('kind', '=', JOURNAL_VOUCHER_KIND)
    .where('status', 'in', ['pending', 'approved'])
    .where(sql<boolean>`payload->>'legalEntityId' = ${legalEntityId}`)
    .where(sql<boolean>`pg_catalog.strpos(payload->>'description', ${fxRevalKey(asOf)}) > 0`)
    .orderBy('created_at')
    .orderBy('id');
  if (ownProposalId) query = query.where('id', '<>', ownProposalId);
  return (await query.executeTakeFirst())?.id ?? null;
}

// The rule, asked when a general journal voucher is requested and again when it is approved (`ownProposalId`: the proposal being approved, which is not "another"). The entity and date's lock serializes two requests at once.
export async function refuseSecondFxRevaluation(ctx: Ctx, legalEntityId: string, description: string, ownProposalId?: string): Promise<void> {
  const asOf = parseFxRevalKey(description);
  if (asOf === null) return;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`fx_revaluation:${ctx.orgId}:${legalEntityId}:${asOf}`}, 0))`.execute(ctx.trx);
  const standing = (await standingFxRevaluationEntries(ctx, legalEntityId, asOf))[0];
  if (standing) {
    throw new DomainError('FX_REVALUATION_EXISTS', 409, `Đã có bút toán đánh giá lại chênh lệch tỷ giá ngày ${asOf} chưa đảo: hãy đảo bút toán đó trước khi lập bút toán mới`, { entryId: standing.entryId });
  }
  if (await pendingFxRevaluationProposal(ctx, legalEntityId, asOf, ownProposalId)) {
    throw new DomainError('FX_REVALUATION_PENDING', 409, `Đã có đề xuất bút toán đánh giá lại chênh lệch tỷ giá ngày ${asOf} đang chờ duyệt: hãy duyệt hoặc từ chối đề xuất đó`);
  }
}
