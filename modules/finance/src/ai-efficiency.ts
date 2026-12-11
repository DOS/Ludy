// SPDX-License-Identifier: AGPL-3.0-only
// Read-only kernel query for Ly AI Quality & Efficiency Metrics (Wave 68c, Issue #8067).
// Strictly scoped by org_id + legal_entity_id, time window cutoff, and bounded to 2000 rows.
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { zId } from '@ludy/kernel-contract';
import { defineQuery } from '@ludy/kernel-runtime';
import { computeAiEfficiencySummary } from './domain/ai-efficiency-metrics.ts';
import { resolveLegalEntity } from './legal-entity.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export const AI_EFFICIENCY_ITEM_LIMIT = 2000;

export const financeAiEfficiencySummaryQuery = defineQuery({
  name: 'finance.ai_efficiency.summary',
  access: ALL,
  input: z.object({
    legalEntityId: zId.optional(),
    windowDays: z.union([z.literal(30), z.literal(60), z.literal(90)]).default(30),
  }),
  handler: async (ctx, input) => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const windowDays = input.windowDays;
    const cutoff = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);

    const rows = await ctx.trx
      .selectFrom('ludy_finance.intake_item')
      .select(['status', 'classifier_tier', 'reclassified_at', 'created_at', 'approved_at'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('created_at', '>=', cutoff)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(AI_EFFICIENCY_ITEM_LIMIT)
      .execute();

    const ruleCountRow = await ctx.trx
      .selectFrom('ludy_finance.intake_classification_rule')
      .select((eb) => eb.fn.count<string>('id').as('cnt'))
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .executeTakeFirst();

    const learnedRulesCount = Number(ruleCountRow?.cnt ?? 0);
    const summary = computeAiEfficiencySummary(
      rows.map((r) => ({
        status: r.status,
        classifierTier: r.classifier_tier,
        reclassifiedAt: r.reclassified_at,
        createdAt: r.created_at,
        approvedAt: r.approved_at,
      })),
      learnedRulesCount,
      windowDays,
      rows.length >= AI_EFFICIENCY_ITEM_LIMIT,
    );

    return {
      legalEntityId,
      ...summary,
    };
  },
});
