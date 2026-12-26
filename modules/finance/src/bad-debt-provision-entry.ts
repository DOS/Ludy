// SPDX-License-Identifier: AGPL-3.0-only
// The year-end bad-debt provision entry (#8159, slice 1): one for a legal entity and a reporting date at a time. The entry is an ordinary general journal voucher a person fills from the worksheet (apps/app) and an owner
// approves in the Inbox, so every gate of a posting applies unchanged; the one rule added here is the one the FX revaluation has (fx-revaluation-entry.ts, #6934): its key, a tag in the description (badDebtKey in the
// contract), is asked when the voucher is prepared and again when it is approved. A second provision entry for the same date is a money error (the provision booked twice), so:
// - one that still stands (an original on the voucher source, carrying the key and touching 2293, with no reversal dated on or before the reporting date) refuses a second (BAD_DEBT_EXISTS); a tag on a voucher that
//   touches no 2293 line is no provision entry and does not count. A reversal dated AFTER the reporting date does not take the entry out of the books of that date, so the date stays taken: reverse it on or before the
//   reporting date to make it again;
// - one waiting for approval, or approved and not yet run, refuses another request (BAD_DEBT_PENDING);
// - once the standing entry is reversed on or before the reporting date, the date can be provided for again.
// A description with no key is none of this module's business. The lines are not recomputed here: the shares may be overridden by the person, so the server cannot know them; the key only stops the same date being booked twice.
import { sql } from 'kysely';
import { JOURNAL_VOUCHER_KIND, badDebtKey, parseBadDebtKey } from '@ludy/kernel-contract';
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { badDebtAccountsFor } from './domain/bad-debt-provision.ts';
import { effectiveBooksRegime } from './statements-regime.ts';

type Ctx = Pick<QueryContext, 'trx' | 'orgId'>;

const VOUCHER_SOURCE = 'finance.journal_voucher';

export interface StandingBadDebtEntry {
  entryId: string;
  entryDate: string;
  reversedOn: string | null;
}

// The entries of an entity that carry the key of a date and still stand in the books of that date: an original (not a reversal) on the voucher source with no reversal dated on or before the date, with a line on the
// entity's regime provision account (1110 for international regimes, 2293 for Vietnam TT133/TT99, or a sub-account). `reversedOn` is the date of a reversal that came after it, null when there is none.
export async function standingBadDebtEntries(
  ctx: Ctx,
  legalEntityId: string,
  asOf: string,
  provisionAccount?: string,
): Promise<StandingBadDebtEntry[]> {
  const account =
    provisionAccount ??
    badDebtAccountsFor((await effectiveBooksRegime(ctx as QueryContext, legalEntityId, asOf)).regime).provision;
  const rows = await ctx.trx
    .selectFrom(
      ctx.trx
        .selectFrom('ludy_finance.journal_line as l')
        .select('l.entry_id')
        .distinct()
        .where('l.org_id', '=', ctx.orgId)
        .where('l.legal_entity_id', '=', legalEntityId)
        .where(prefixConditionSql(sql.ref('l.account_code'), account))
        .as('pl'),
    )
    .innerJoin('ludy_finance.journal_entry as e', (join) => join.on('e.org_id', '=', ctx.orgId).onRef('e.id', '=', 'pl.entry_id'))
    .select(['e.id', sql<string>`e.entry_date::text`.as('entry_date'), sql<string | null>`(SELECT pg_catalog.min(r.entry_date)::text FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)`.as('reversed_on')])
    .where('e.org_id', '=', ctx.orgId)
    .where('e.legal_entity_id', '=', legalEntityId)
    .where('e.source_type', '=', VOUCHER_SOURCE)
    .where('e.reverses_entry_id', 'is', null)
    .where(sql<boolean>`pg_catalog.strpos(e.description, ${badDebtKey(asOf)}) > 0`)
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id AND r.entry_date <= ${asOf}::date)`)
    .orderBy('e.entry_date')
    .orderBy('e.id')
    .execute();
  return rows.map((r) => ({ entryId: r.id, entryDate: String(r.entry_date).slice(0, 10), reversedOn: r.reversed_on ? String(r.reversed_on).slice(0, 10) : null }));
}

// The id of a proposal for that date's entry waiting for approval (or approved and not yet run), other than `ownProposalId`.
export async function pendingBadDebtProposal(ctx: Ctx, legalEntityId: string, asOf: string, ownProposalId?: string): Promise<string | null> {
  let query = ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('kind', '=', JOURNAL_VOUCHER_KIND)
    .where('status', 'in', ['pending', 'approved'])
    .where(sql<boolean>`pg_catalog.strpos(payload->>'description', ${badDebtKey(asOf)}) > 0`)
    .orderBy('created_at')
    .orderBy('id');
  if (ownProposalId) query = query.where('id', '<>', ownProposalId);
  return (await query.executeTakeFirst())?.id ?? null;
}

// The rule, asked when a general journal voucher is requested and again when it is approved (`ownProposalId`: the proposal being approved, which is not "another"). The entity and date's lock serializes two requests at once.
export async function refuseSecondBadDebtProvision(ctx: Ctx, legalEntityId: string, description: string, ownProposalId?: string): Promise<void> {
  const asOf = parseBadDebtKey(description);
  if (asOf === null) return;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`bad_debt_provision:${ctx.orgId}:${legalEntityId}:${asOf}`}, 0))`.execute(ctx.trx);
  const { regime } = await effectiveBooksRegime(ctx as QueryContext, legalEntityId, asOf);
  const { provision } = badDebtAccountsFor(regime);
  const standing = (await standingBadDebtEntries(ctx, legalEntityId, asOf, provision))[0];
  if (standing) {
    throw new DomainError(
      'BAD_DEBT_EXISTS',
      409,
      `Đã có bút toán trích lập dự phòng phải thu khó đòi ngày ${asOf} còn hiệu lực trong sổ ngày đó (chưa đảo, hoặc đảo bằng bút toán ghi sau ngày ${asOf}): hãy đảo bút toán đó bằng bút toán ghi ngày không muộn hơn ${asOf} trước khi lập bút toán mới`,
      { entryId: standing.entryId, reversedOn: standing.reversedOn },
    );
  }
  if (await pendingBadDebtProposal(ctx, legalEntityId, asOf, ownProposalId)) {
    throw new DomainError('BAD_DEBT_PENDING', 409, `Đã có đề xuất bút toán trích lập dự phòng phải thu khó đòi ngày ${asOf} đang chờ duyệt: hãy duyệt hoặc từ chối đề xuất đó`);
  }
}
