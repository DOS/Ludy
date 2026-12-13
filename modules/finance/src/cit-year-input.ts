// SPDX-License-Identifier: AGPL-3.0-only
// What a person tells Ludy about one entity and tax year for the CIT estimate (#6774): the founding date (only in the year it names), the revenue of the filed return, the revenue expected in a first period and
// whether the company is related to one that does not qualify for the reduced rates. finance.cit.year_input.set writes the row of one (entity, year) as sent (null clears a fact): R1 (nothing is posted, paid or sent),
// owners and admins, a user only (an agent, Vy or an MCP client writes none). It audits every change, the facts and the ones it replaced (ids, year, dates, amounts and the flag; no name, no free text). The estimate
// (cit-estimate.ts) reads the rows of the year and the year before; without any, it works as before. The table is ludy_finance.cit_year_input, unique per (org, entity, year), written under an advisory lock per entity and year.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import { zCitYearInputSet, type CitYearInputSaved, type CitYearInputSet } from '@ludy/kernel-contract';
import { DomainError, defineCommand } from '@ludy/kernel-runtime';
import { citNotForCompany, readYearInputs } from './cit-estimate.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

export const citFoundedFuture = () => new DomainError('CIT_FOUNDED_FUTURE', 422, 'Ngày thành lập không được ở tương lai');
const usersOnly = () => new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới nhập được thông tin để tính thuế suất thuế TNDN');

const citYearInputSet = defineCommand({
  name: 'finance.cit.year_input.set',
  input: zCitYearInputSet,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input: CitYearInputSet): Promise<CitYearInputSaved> => {
    if (ctx.actor.type !== 'user') throw usersOnly();
    const userId = ctx.actor.userId;
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    const entityRow = await ctx.trx.selectFrom('ludy_kernel.legal_entity').select('kind').where('org_id', '=', ctx.orgId).where('id', '=', entity).executeTakeFirstOrThrow();
    // A household pays no CIT, so it has no estimate to give facts to.
    if (entityRow.kind === 'household') throw citNotForCompany();
    if (input.foundedOn !== null && input.foundedOn > (await databaseToday(ctx.trx))) throw citFoundedFuture();
    // Two writers of one entity and year wait for each other, so the audit names what the first left, not what the second read before.
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`finance.cit_year_input:${ctx.orgId}:${entity}:${input.year}`}, 0))`.execute(ctx.trx);
    const before = (await readYearInputs(ctx, entity, input.year)).thisYear;
    const hasRelatedPartyTransactions = input.hasRelatedPartyTransactions ?? before.hasRelatedPartyTransactions;
    const priorDisallowedInterestCarryforward =
      input.priorDisallowedInterestCarryforward ?? before.priorDisallowedInterestCarryforward;
    const registeredCharterCapital =
      input.registeredCharterCapital !== undefined ? input.registeredCharterCapital : before.registeredCharterCapital;
    const values = {
      founded_on: input.foundedOn,
      filed_revenue: input.filedRevenue,
      expected_revenue: input.expectedRevenue,
      related_company: input.relatedCompany,
      has_related_party_transactions: hasRelatedPartyTransactions,
      prior_disallowed_interest_carryforward: JSON.stringify(priorDisallowedInterestCarryforward),
      registered_charter_capital: registeredCharterCapital,
    };
    await ctx.trx
      .insertInto('ludy_finance.cit_year_input')
      .values({ org_id: ctx.orgId, legal_entity_id: entity, tax_year: input.year, ...values, updated_by: userId })
      .onConflict((oc) => oc.columns(['org_id', 'legal_entity_id', 'tax_year']).doUpdateSet({ ...values, updated_by: userId, updated_at: ctx.now }))
      .execute();
    ctx.audit({
      legal_entity_id: entity,
      year: input.year,
      founded_on: input.foundedOn,
      filed_revenue: input.filedRevenue,
      expected_revenue: input.expectedRevenue,
      related_company: input.relatedCompany,
      has_related_party_transactions: hasRelatedPartyTransactions,
      prior_disallowed_interest_carryforward_count: priorDisallowedInterestCarryforward.length,
      registered_charter_capital: registeredCharterCapital,
      previous_founded_on: before.foundedOn,
      previous_filed_revenue: before.filedRevenue,
      previous_expected_revenue: before.expectedRevenue,
      previous_related_company: before.relatedCompany,
      previous_has_related_party_transactions: before.hasRelatedPartyTransactions,
      previous_prior_disallowed_interest_carryforward_count: before.priorDisallowedInterestCarryforward.length,
      previous_registered_charter_capital: before.registeredCharterCapital,
    });
    return { year: input.year, legalEntityId: entity };
  },
});

export const citYearInputCommands = [citYearInputSet];
