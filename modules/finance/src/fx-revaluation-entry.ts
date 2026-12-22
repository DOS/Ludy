// SPDX-License-Identifier: AGPL-3.0-only
// The year-end revaluation entry (#6934, slice 2 of #6896): one for a legal entity and a reporting date at a time. The entry is an ordinary general journal voucher a person fills from the worksheet (apps/app) and an owner
// approves in the Inbox, so every gate of a posting applies unchanged; the one rule added here is the one the CIT entry and the VAT offset have (cit-proposal.ts, vat-offset.ts): its key, a tag in the description
// (fxRevalKey in the contract), is asked when the voucher is prepared and again when it is approved. A second revaluation of the same date is a money error (the exchange difference booked twice), so:
// - one that still stands (an original on the voucher source, carrying the key and touching 413, 515 or 635, with no reversal dated on or before the reporting date) refuses a second (FX_REVALUATION_EXISTS); a tag on a
//   voucher that touches none of them is no revaluation and does not count. A reversal dated AFTER the reporting date does not take the entry out of the books of that date (as for the VAT offset), so the date stays taken:
//   the second entry would carry the difference twice in the statements of the date. Reverse it on or before the reporting date to make it again;
// - one waiting for approval, or approved and not yet run, refuses another request (FX_REVALUATION_PENDING);
// - once the standing entry is reversed on or before the reporting date, the date can be revalued again.
// A description with no key is none of this module's business. The lines are not recomputed here: the rates are typed, so the server cannot know them; the key only stops the same date being booked twice.
import { sql } from 'kysely';
import { JOURNAL_VOUCHER_KIND, parseFxRevalKey, fxRevalKey } from '@ludy/kernel-contract';
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { booksOn, regimeOf } from './books.ts';
import { accountFor, isInternationalRegime } from './domain/account-map.ts';

type Ctx = Pick<QueryContext, 'trx' | 'orgId'>;

const VOUCHER_SOURCE = 'finance.journal_voucher';

export interface StandingFxRevaluationEntry {
  entryId: string;
  entryDate: string;
  reversedOn: string | null;
}

// The entries of an entity that carry the key of a date and still stand in the books of that date: an original (not a reversal) on the voucher source with no reversal dated on or before the date, with a line on 413, 515 or 635
// (or a sub-account of them). `reversedOn` is the date of a reversal that came after it, null when there is none.
export async function standingFxRevaluationEntries(ctx: Ctx, legalEntityId: string, asOf: string): Promise<StandingFxRevaluationEntry[]> {
  const regime = regimeOf(await booksOn(ctx, legalEntityId, asOf));
  const [reserveAcc, gainAcc, lossAcc] = isInternationalRegime(regime)
    ? [accountFor(regime, 'fx_translation_reserve'), accountFor(regime, 'fx_gain'), accountFor(regime, 'fx_loss')]
    : ['413', '515', '635'];
  const rows = await ctx.trx
    .selectFrom('ludy_finance.journal_entry as e')
    .select(['e.id', sql<string>`e.entry_date::text`.as('entry_date'), sql<string | null>`(SELECT pg_catalog.min(r.entry_date)::text FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)`.as('reversed_on')])
    .where('e.org_id', '=', ctx.orgId)
    .where('e.legal_entity_id', '=', legalEntityId)
    .where('e.source_type', '=', VOUCHER_SOURCE)
    .where('e.reverses_entry_id', 'is', null)
    .where(sql<boolean>`pg_catalog.strpos(e.description, ${fxRevalKey(asOf)}) > 0`)
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id AND r.entry_date <= ${asOf}::date)`)
    .where(
      sql<boolean>`EXISTS (SELECT 1 FROM ludy_finance.journal_line l WHERE l.org_id = e.org_id AND l.legal_entity_id = e.legal_entity_id AND l.entry_id = e.id AND (${prefixConditionSql(sql.ref('l.account_code'), reserveAcc)} OR ${prefixConditionSql(sql.ref('l.account_code'), gainAcc)} OR ${prefixConditionSql(sql.ref('l.account_code'), lossAcc)}))`,
    )
    .orderBy('e.entry_date')
    .orderBy('e.id')
    .execute();
  return rows.map((r) => ({ entryId: r.id, entryDate: String(r.entry_date).slice(0, 10), reversedOn: r.reversed_on ? String(r.reversed_on).slice(0, 10) : null }));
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
    throw new DomainError(
      'FX_REVALUATION_EXISTS',
      409,
      `Đã có bút toán đánh giá lại chênh lệch tỷ giá ngày ${asOf} còn hiệu lực trong sổ ngày đó (chưa đảo, hoặc đảo bằng bút toán ghi sau ngày ${asOf}): hãy đảo bút toán đó bằng bút toán ghi ngày không muộn hơn ${asOf} trước khi lập bút toán mới`,
      { entryId: standing.entryId, reversedOn: standing.reversedOn },
    );
  }
  if (await pendingFxRevaluationProposal(ctx, legalEntityId, asOf, ownProposalId)) {
    throw new DomainError('FX_REVALUATION_PENDING', 409, `Đã có đề xuất bút toán đánh giá lại chênh lệch tỷ giá ngày ${asOf} đang chờ duyệt: hãy duyệt hoặc từ chối đề xuất đó`);
  }
}
