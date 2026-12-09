// SPDX-License-Identifier: AGPL-3.0-only
// Stage 16C (#7408, S16-3): Contractor PIT & payout compliance AI source query and audit command.
// Computes deterministic compliance flags & C1..Cn aliases without opening sealed PII or exposing VND amounts to any LLM.
import { sql } from 'kysely';
import {
  HR_CONTRACTOR_AI_STATES,
  zHrContractorAiCheckAsk,
  zHrContractorAiCheckAudit,
  type HrContractorAiCheckCounts,
  type HrContractorAiCheckItem,
  type HrContractorAiState,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { MANAGERS, assertLegalEntityAllowed, legalEntityScopeSql, userOf, vietnamDay } from './employees.ts';

const THRESHOLD_2M = money('2000000');
const CONTRACTOR_FETCH_LIMIT = 1000;

export interface HrContractorAiSource {
  taxYear: number;
  todayVn: string;
  counts: HrContractorAiCheckCounts;
  contractors: HrContractorAiCheckItem[];
  forbiddenNames: string[];
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

export const contractorAiCheckSource = defineQuery({
  name: 'hr.contractor.ai_check_source',
  input: zHrContractorAiCheckAsk,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrContractorAiSource> => {
    userOf(ctx.actor);
    if (input.legalEntityId !== undefined) {
      await assertLegalEntityAllowed(ctx, input.legalEntityId);
    }

    const todayVn = vietnamDay(new Date());
    const taxYear = input.taxYear ?? Number(todayVn.slice(0, 4));
    const fromMonth = `${taxYear}-01`;
    const toMonth = `${taxYear}-12`;

    let contractorQ = ctx.trx
      .selectFrom('ludy_hr.contractor as c')
      .select([
        'c.id',
        'c.legal_entity_id',
        'c.display_name',
        'c.residency_status',
        'c.service_category',
        'c.email',
        'c.phone',
        'c.notes',
        'c.status',
        'c.erased_at',
        'c.has_tax_code',
        sql<boolean>`c.tax_code_sealed IS NOT NULL`.as('has_tax_code_sealed'),
        sql<boolean>`c.national_id_sealed IS NOT NULL`.as('has_national_id_sealed'),
      ])
      .where('c.org_id', '=', ctx.orgId)
      .where(legalEntityScopeSql('c.legal_entity_id'));
    if (input.legalEntityId !== undefined) {
      contractorQ = contractorQ.where('c.legal_entity_id', '=', input.legalEntityId);
    }

    let countQ = ctx.trx
      .selectFrom('ludy_hr.contractor as c')
      .select(sql<string>`COUNT(*)::text`.as('cnt'))
      .where('c.org_id', '=', ctx.orgId)
      .where(legalEntityScopeSql('c.legal_entity_id'));
    if (input.legalEntityId !== undefined) {
      countQ = countQ.where('c.legal_entity_id', '=', input.legalEntityId);
    }

    const [countRow, contractorRows] = await Promise.all([
      countQ.executeTakeFirst(),
      contractorQ
        .orderBy('c.display_name', 'asc')
        .orderBy('c.id', 'asc')
        .limit(CONTRACTOR_FETCH_LIMIT)
        .execute(),
    ]);
    const totalMatchingContractors = Math.max(
      contractorRows.length,
      Number(countRow?.cnt ?? contractorRows.length),
    );
    const contractorIds = contractorRows.map((c) => c.id);

    let payoutQ = ctx.trx
      .selectFrom('ludy_hr.contractor_payout as p')
      .select([
        'p.contractor_id',
        'p.payout_month',
        'p.gross_amount',
        'p.pit_rate',
        'p.pit_amount',
        'p.net_amount',
        'p.exemption_commitment_id',
        'p.split_payment_warning',
        'p.status',
        'p.description',
        'p.notes',
      ])
      .where('p.org_id', '=', ctx.orgId)
      .where(legalEntityScopeSql('p.legal_entity_id'))
      .where('p.status', 'in', ['draft', 'approved', 'paid'])
      .where('p.payout_month', '>=', fromMonth)
      .where('p.payout_month', '<=', toMonth);
    if (input.legalEntityId !== undefined) {
      payoutQ = payoutQ.where('p.legal_entity_id', '=', input.legalEntityId);
    }

    const [entityRows, payoutRows, commitmentRows, { rows: aiRows }] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id', 'name'])
        .where('org_id', '=', ctx.orgId)
        .execute(),
      contractorIds.length === 0
        ? Promise.resolve([])
        : payoutQ.where('p.contractor_id', 'in', contractorIds).execute(),
      contractorIds.length === 0
        ? Promise.resolve([])
        : ctx.trx
            .selectFrom('ludy_hr.contractor_commitment')
            .select(['id', 'contractor_id'])
            .where('org_id', '=', ctx.orgId)
            .where('contractor_id', 'in', contractorIds)
            .where('tax_year', '=', taxYear)
            .where('status', '=', 'active')
            .execute(),
      sql<{ ai_stopped: boolean; budget_spent: boolean }>`
        SELECT
          (
            ludy_kernel.global_kill_switch_on('ai')
            OR EXISTS (
              SELECT 1 FROM ludy_kernel.kill_switch k
               WHERE k.org_id = ${ctx.orgId}::uuid
                 AND k.released_at IS NULL
                 AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'hr'))
            )
          ) AS ai_stopped,
          ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'hr', NULL::uuid) AS budget_spent
      `.execute(ctx.trx),
    ]);

    const activeCommitmentsByContractor = new Set(commitmentRows.map((c) => c.contractor_id));
    const activeCommitmentIds = new Set(commitmentRows.map((c) => c.id));
    const residencyById = new Map(contractorRows.map((c) => [c.id, c.residency_status]));

    const statsByContractor = new Map<
      string,
      {
        payoutCount: number;
        draftPayoutCount: number;
        over2MTaxableWithoutExemptionCount: number;
        nonResidentZeroPitCount: number;
        hasSplitFlag: boolean;
        monthlySmallPayouts: Map<string, { count: number; total: ReturnType<typeof money> }>;
      }
    >();

    const forbiddenSet = new Set<string>();
    for (const ent of entityRows) {
      if (ent.name.trim().length > 1) forbiddenSet.add(ent.name.trim());
    }

    const addForbidden = (raw: string | null | undefined) => {
      const trimmed = raw?.trim();
      if (trimmed && trimmed.length > 1 && trimmed !== String(taxYear)) {
        forbiddenSet.add(trimmed);
      }
    };

    const addForbiddenAmount = (raw: string | null | undefined) => {
      const trimmed = raw?.trim();
      if (!trimmed || trimmed === String(taxYear)) return;
      // Add numeric money tokens >= 5 digits (e.g. >= 10,000 VND) so small counts or taxYear never collide.
      if (/^\d{5,}$/.test(trimmed)) forbiddenSet.add(trimmed);
    };

    for (const p of payoutRows) {
      addForbidden(p.description);
      addForbidden(p.notes);
      addForbiddenAmount(p.gross_amount);
      addForbiddenAmount(p.pit_amount);
      addForbiddenAmount(p.net_amount);

      const residency = residencyById.get(p.contractor_id);
      if (!residency) continue;

      const s = statsByContractor.get(p.contractor_id) ?? {
        payoutCount: 0,
        draftPayoutCount: 0,
        over2MTaxableWithoutExemptionCount: 0,
        nonResidentZeroPitCount: 0,
        hasSplitFlag: false,
        monthlySmallPayouts: new Map(),
      };

      const isSettled = p.status === 'approved' || p.status === 'paid';
      if (isSettled) {
        s.payoutCount += 1;
      } else {
        s.draftPayoutCount += 1;
      }
      if (isSettled && p.split_payment_warning) s.hasSplitFlag = true;

      const gross = money(p.gross_amount);
      const pit = money(p.pit_amount);

      if (residency === 'non_resident') {
        const expectedPit = gross.times('0.2').toDecimalPlaces(0);
        if (isSettled && gross.gt(0) && pit.lt(expectedPit)) {
          s.nonResidentZeroPitCount += 1;
        }
      } else {
        const hasValidCommitment =
          p.exemption_commitment_id !== null && activeCommitmentIds.has(p.exemption_commitment_id);
        const expectedPit = gross.times('0.1').toDecimalPlaces(0);
        if (isSettled && gross.gte(THRESHOLD_2M) && !hasValidCommitment && pit.lt(expectedPit)) {
          s.over2MTaxableWithoutExemptionCount += 1;
        }
        if (isSettled && gross.gt(0) && gross.lt(THRESHOLD_2M)) {
          const m = s.monthlySmallPayouts.get(p.payout_month) ?? { count: 0, total: money(0) };
          m.count += 1;
          m.total = m.total.plus(gross);
          s.monthlySmallPayouts.set(p.payout_month, m);
        }
      }

      statsByContractor.set(p.contractor_id, s);
    }

    const counts: HrContractorAiCheckCounts = {
      totalContractors: contractorRows.length,
      activeContractors: 0,
      residentCount: 0,
      nonResidentCount: 0,
      missingTaxCodeCount: 0,
      missingNationalIdCount: 0,
      active08CkCount: 0,
      over2MTaxableWithoutExemptionCount: 0,
      nonResidentZeroPitCount: 0,
      monthlySplitWarningCount: 0,
      totalApprovedOrPaidPayouts: 0,
      draftPayoutCount: 0,
      totalMatchingContractors,
      truncated: totalMatchingContractors > contractorRows.length,
    };

    const rawItems: Array<{
      priority: number;
      item: Omit<HrContractorAiCheckItem, 'alias'>;
    }> = [];

    for (const c of contractorRows) {
      const erased = c.erased_at !== null;
      if (!erased) {
        addForbidden(c.display_name);
        addForbidden(c.email);
        addForbidden(c.phone);
        addForbidden(c.service_category);
        addForbidden(c.notes);
      }

      const residencyStatus = c.residency_status as 'resident' | 'non_resident';
      const status = c.status as 'active' | 'ended';
      const missingTaxCode = !erased && !(c.has_tax_code && c.has_tax_code_sealed);
      const missingNationalId = !erased && !c.has_national_id_sealed;
      const hasActive08Ck = !erased && activeCommitmentsByContractor.has(c.id);
      const s = statsByContractor.get(c.id);

      let hasMonthlySplitWarning = Boolean(s?.hasSplitFlag);
      if (!hasMonthlySplitWarning && s) {
        for (const m of s.monthlySmallPayouts.values()) {
          if (m.count >= 2 && m.total.gte(THRESHOLD_2M)) {
            hasMonthlySplitWarning = true;
            break;
          }
        }
      }

      const payoutCount = s?.payoutCount ?? 0;
      const draftPayoutCount = s?.draftPayoutCount ?? 0;
      const over2MTaxableWithoutExemptionCount = s?.over2MTaxableWithoutExemptionCount ?? 0;
      const nonResidentZeroPitCount = s?.nonResidentZeroPitCount ?? 0;

      if (status === 'active') counts.activeContractors += 1;
      if (residencyStatus === 'non_resident') counts.nonResidentCount += 1;
      else counts.residentCount += 1;
      if (missingTaxCode) counts.missingTaxCodeCount += 1;
      if (missingNationalId) counts.missingNationalIdCount += 1;
      if (hasActive08Ck) counts.active08CkCount += 1;
      counts.over2MTaxableWithoutExemptionCount += over2MTaxableWithoutExemptionCount;
      counts.nonResidentZeroPitCount += nonResidentZeroPitCount;
      if (hasMonthlySplitWarning) counts.monthlySplitWarningCount += 1;
      counts.totalApprovedOrPaidPayouts += payoutCount;
      counts.draftPayoutCount += draftPayoutCount;

      const priority =
        (over2MTaxableWithoutExemptionCount > 0 || nonResidentZeroPitCount > 0 ? 4 : 0) +
        (hasMonthlySplitWarning ? 2 : 0) +
        (missingTaxCode || missingNationalId ? 1 : 0);

      rawItems.push({
        priority,
        item: {
          contractorId: c.id,
          displayName: c.display_name,
          residencyStatus,
          status,
          missingTaxCode,
          missingNationalId,
          hasActive08Ck,
          hasMonthlySplitWarning,
          payoutCount,
          draftPayoutCount,
          over2MTaxableWithoutExemptionCount,
          nonResidentZeroPitCount,
          erased,
        },
      });
    }

    // Prioritize flagged contractors before assigning C1..Cn so the 60-item prompt window never hides compliance gaps.
    rawItems.sort((a, b) => b.priority - a.priority);
    const items: HrContractorAiCheckItem[] = rawItems.map((entry, idx) => ({
      alias: `C${idx + 1}`,
      ...entry.item,
    }));

    return {
      taxYear,
      todayVn,
      counts,
      contractors: items,
      forbiddenNames: [...forbiddenSet],
      aiStopped: aiRows[0]?.ai_stopped === true,
      aiBudgetSpent: aiRows[0]?.budget_spent === true,
    };
  },
});

export const contractorAiCheckAudit = defineCommand({
  name: 'hr.contractor.ai_check',
  input: zHrContractorAiCheckAudit,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  handler: async (ctx, input): Promise<{ ok: true }> => {
    const aiStatus = (HR_CONTRACTOR_AI_STATES as readonly string[]).includes(input.aiStatus)
      ? (input.aiStatus as HrContractorAiState)
      : 'failed';
    ctx.audit({
      taxYear: input.taxYear,
      aiStatus,
      totalContractors: input.totalContractors,
      missingTaxCodeCount: input.missingTaxCodeCount,
      missingNationalIdCount: input.missingNationalIdCount,
      over2MTaxableWithoutExemptionCount: input.over2MTaxableWithoutExemptionCount,
      monthlySplitWarningCount: input.monthlySplitWarningCount,
    });
    return { ok: true };
  },
});

export const hrContractorAiCommands = [contractorAiCheckAudit];
export const hrContractorAiQueries = [contractorAiCheckSource];
