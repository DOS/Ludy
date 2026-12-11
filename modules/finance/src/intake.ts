// SPDX-License-Identifier: AGPL-3.0-only
// Universal Multi-File Intake Dropzone & 3-Tier Classifier commands/queries (Wave 66a, issue #7989, Refs #7895).
// - All persistent writes go strictly through Runtime.execute().
// - Tier 1 (deterministic) and Tier 1.5 (org-learned intake_classification_rule, LIMIT 500) run inside DB commands.
// - Tier 2 (Ly AI) runs strictly outside any DB transaction at the API edge via packages/agent and writes back via
//   finance.intake.item_apply_ai.
// - Batch approval (finance.intake.approve_batch) is bounded to 100 clean high-confidence items and NEVER auto-posts
//   to journal_entry.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  zDocumentDirection,
  zId,
  zIntakeExtractedPreview,
  zIntakeRuleMatchKind,
  zIntakeRuleTargetKind,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type CommandDef,
  type QueryContext,
  type QueryDef,
} from '@ludy/kernel-runtime';

// oxlint-disable-next-line typescript/no-explicit-any -- collapses TS2590 union explosion in modules/finance/src/index.ts.
export type FinanceCommandList = CommandDef<any, any>[];
// oxlint-disable-next-line typescript/no-explicit-any -- collapses TS2590 union explosion in modules/finance/src/index.ts.
export type FinanceQueryList = QueryDef<any, any>[];
import {
  INTAKE_UNRESOLVED_REASON_VI,
  classifyIntakeTier1,
  classifyIntakeTier1_5,
  isCleanHighConfidenceItem,
  normalizeIntakeMatchText,
  normalizeIntakeTaxCode,
  routedCommandForTargetKind,
  type IntakeConfidenceTier,
  type IntakeExtractedPreview,
  type IntakeRuleRow,
  type IntakeRuleTargetKind,
  type IntakeTargetKind,
} from './domain/intake-classifier.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { loadOwnTaxCodes } from './own-tax-code.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

export const INTAKE_RULE_LIMIT = 500;
export const INTAKE_BATCH_LIST_LIMIT = 50;
export const INTAKE_ITEM_LIST_LIMIT = 200;
export const INTAKE_APPROVE_BATCH_MAX = 100;

function actorUserId(ctx: CommandContext): string {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('USER_ACTOR_REQUIRED', 403, 'Chỉ tài khoản người dùng mới được thực hiện thao tác này');
  }
  return ctx.actor.userId;
}

function parseWarningsJson(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === 'string');
}

function parsePreviewJson(raw: unknown): IntakeExtractedPreview | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const checked = zIntakeExtractedPreview.safeParse(raw);
  return checked.success ? checked.data : null;
}

async function loadLearnedRules(ctx: QueryContext, legalEntityId: string): Promise<IntakeRuleRow[]> {
  const rows = await ctx.trx
    .selectFrom('ludy_finance.intake_classification_rule')
    .select(['id', 'match_kind', 'match_text', 'target_kind', 'direction'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .orderBy('confirmed_at', 'desc')
    .orderBy('id', 'desc')
    .limit(INTAKE_RULE_LIMIT)
    .execute();
  return rows.map((r) => ({
    id: r.id,
    matchKind: r.match_kind,
    matchText: r.match_text,
    targetKind: r.target_kind,
    direction: r.direction,
  }));
}

function serializeItem(row: {
  id: string;
  batch_id: string;
  legal_entity_id: string;
  file_id: string;
  filename: string;
  content_type: string;
  status: string;
  target_kind: IntakeTargetKind;
  direction: 'purchase' | 'sale' | null;
  confidence_tier: IntakeConfidenceTier;
  classifier_tier: 'tier1_deterministic' | 'tier1_5_memory' | 'tier2_ai' | 'manual';
  reason: string | null;
  warnings: unknown;
  extracted_preview: unknown;
  matched_rule_id: string | null;
  routed_command: string | null;
  routed_entity_id: string | null;
  reclassified_by: string | null;
  reclassified_at: Date | null;
  approved_by: string | null;
  approved_at: Date | null;
  created_at: Date;
  updated_at: Date;
}) {
  const warnings = parseWarningsJson(row.warnings);
  return {
    id: row.id,
    batchId: row.batch_id,
    legalEntityId: row.legal_entity_id,
    fileId: row.file_id,
    filename: row.filename,
    contentType: row.content_type,
    status: row.status as 'pending' | 'classified' | 'approved' | 'routed' | 'rejected' | 'failed',
    targetKind: row.target_kind,
    direction: row.direction,
    confidenceTier: row.confidence_tier,
    classifierTier: row.classifier_tier,
    reason: row.reason,
    warnings,
    extractedPreview: parsePreviewJson(row.extracted_preview),
    matchedRuleId: row.matched_rule_id,
    routedCommand: row.routed_command,
    routedEntityId: row.routed_entity_id,
    cleanHighConfidence: isCleanHighConfidenceItem({
      status: row.status,
      targetKind: row.target_kind,
      confidenceTier: row.confidence_tier,
      warnings,
    }),
    reclassifiedBy: row.reclassified_by,
    reclassifiedAt: row.reclassified_at ? row.reclassified_at.toISOString() : null,
    approvedBy: row.approved_by,
    approvedAt: row.approved_at ? row.approved_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export const createIntakeBatch = defineCommand({
  name: 'finance.intake.batch_create',
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  input: z.object({
    label: z.string().trim().max(200).optional(),
    legalEntityId: zId.optional(),
  }),
  handler: async (ctx, input) => {
    const userId = actorUserId(ctx);
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const id = randomUUID();
    const row = await ctx.trx
      .insertInto('ludy_finance.intake_batch')
      .values({
        org_id: ctx.orgId,
        id,
        legal_entity_id: legalEntityId,
        status: 'open',
        label: input.label ?? null,
        created_by: userId,
      })
      .returning(['id', 'legal_entity_id', 'status', 'label', 'created_at', 'updated_at'])
      .executeTakeFirstOrThrow();

    ctx.audit({
      entity_type: 'finance.intake_batch',
      batch_id: id,
      legal_entity_id: legalEntityId,
    });

    return {
      id: row.id,
      legalEntityId: row.legal_entity_id,
      status: row.status,
      label: row.label,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    };
  },
});

export const addIntakeItem = defineCommand({
  name: 'finance.intake.item_add',
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  input: z.object({
    batchId: zId,
    fileId: zId,
    extractedHeaders: z.array(z.string().max(120)).max(30).optional(),
    extractedSnippet: z.string().max(4000).optional(),
    extractedTaxCodes: z.array(z.string().max(32)).max(20).optional(),
    extractedPreview: zIntakeExtractedPreview.optional(),
  }),
  handler: async (ctx, input) => {
    const userId = actorUserId(ctx);
    const batch = await ctx.trx
      .selectFrom('ludy_finance.intake_batch')
      .select(['id', 'legal_entity_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.batchId)
      .executeTakeFirst();
    if (!batch) {
      throw new DomainError('INTAKE_BATCH_NOT_FOUND', 404, 'Không tìm thấy đợt tải chứng từ này');
    }

    const file = await ctx.trx
      .selectFrom('ludy_kernel.file')
      .select(['id', 'filename', 'content_type'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.fileId)
      .executeTakeFirst();
    if (!file) {
      throw new DomainError('INTAKE_FILE_NOT_FOUND', 404, 'Không tìm thấy tệp chứng từ đã tải lên');
    }

    const own = await loadOwnTaxCodes(ctx);
    const ownTaxCodes = [
      ...(own.tenant ? [own.tenant] : []),
      ...own.entities.flatMap((e) => (e.taxCode ? [e.taxCode] : [])),
    ];

    const classifyInput = {
      filename: file.filename,
      contentType: file.content_type,
      extractedHeaders: input.extractedHeaders,
      extractedSnippet: input.extractedSnippet,
      extractedTaxCodes: input.extractedTaxCodes,
      extractedPreview: input.extractedPreview ?? null,
      ownTaxCodes,
    };

    // Tier 1: Deterministic parser & header rules (zero AI cost)
    let outcome = classifyIntakeTier1(classifyInput);

    // Tier 1.5: Org-scoped learned vendor & pattern memory (zero AI cost)
    if (!outcome) {
      const rules = await loadLearnedRules(ctx, batch.legal_entity_id);
      outcome = classifyIntakeTier1_5(classifyInput, rules);
    }

    const needsAiTier2 = outcome === null;
    const status = outcome ? 'classified' : 'pending';
    const targetKind: IntakeTargetKind = outcome?.targetKind ?? 'unknown';
    const direction = outcome?.direction ?? null;
    const confidenceTier: IntakeConfidenceTier = outcome?.confidenceTier ?? 'low';
    const classifierTier = outcome?.classifierTier ?? 'tier1_deterministic';
    const reason = outcome?.reason ?? INTAKE_UNRESOLVED_REASON_VI;
    const warnings = outcome?.warnings ?? [];
    const matchedRuleId = outcome?.matchedRuleId ?? null;

    const id = randomUUID();
    const row = await ctx.trx
      .insertInto('ludy_finance.intake_item')
      .values({
        org_id: ctx.orgId,
        id,
        legal_entity_id: batch.legal_entity_id,
        batch_id: batch.id,
        file_id: file.id,
        filename: file.filename,
        content_type: file.content_type,
        status,
        target_kind: targetKind,
        direction,
        confidence_tier: confidenceTier,
        classifier_tier: classifierTier,
        reason,
        warnings: JSON.stringify(warnings),
        extracted_preview: input.extractedPreview ? JSON.stringify(input.extractedPreview) : null,
        matched_rule_id: matchedRuleId,
        created_by: userId,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    const item = serializeItem(row);
    ctx.audit({
      entity_type: 'finance.intake_item',
      item_id: id,
      batch_id: batch.id,
      target_kind: targetKind,
      confidence_tier: confidenceTier,
      classifier_tier: classifierTier,
    });

    return {
      item,
      needsAiTier2,
      ownTaxCodes,
    };
  },
});

export const applyIntakeItemAi = defineCommand({
  name: 'finance.intake.item_apply_ai',
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  input: z.object({
    itemId: zId,
    targetKind: zIntakeRuleTargetKind,
    direction: zDocumentDirection.nullable(),
    confidenceTier: z.enum(['high', 'medium', 'low']),
    reason: z.string().trim().min(1).max(300),
  }),
  handler: async (ctx, input) => {
    actorUserId(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_finance.intake_item')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.itemId)
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('INTAKE_ITEM_NOT_FOUND', 404, 'Không tìm thấy mục chứng từ này');
    }
    if (existing.reclassified_by !== null || (existing.status !== 'pending' && existing.status !== 'classified')) {
      return serializeItem(existing);
    }

    const row = await ctx.trx
      .updateTable('ludy_finance.intake_item')
      .set({
        status: 'classified',
        target_kind: input.targetKind,
        direction: input.direction,
        confidence_tier: input.confidenceTier,
        classifier_tier: 'tier2_ai',
        reason: input.reason,
        updated_at: new Date(),
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.itemId)
      .where('reclassified_by', 'is', null)
      .where('status', 'in', ['pending', 'classified'])
      .returningAll()
      .executeTakeFirst();

    if (!row) {
      const latest = await ctx.trx
        .selectFrom('ludy_finance.intake_item')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.itemId)
        .executeTakeFirstOrThrow();
      return serializeItem(latest);
    }

    ctx.audit({
      entity_type: 'finance.intake_item',
      item_id: input.itemId,
      target_kind: input.targetKind,
      confidence_tier: input.confidenceTier,
      classifier_tier: 'tier2_ai',
    });

    return serializeItem(row);
  },
});

export const reclassifyIntakeItem = defineCommand({
  name: 'finance.intake.reclassify',
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  input: z.object({
    itemId: zId,
    targetKind: zIntakeRuleTargetKind,
    direction: zDocumentDirection.nullable().optional(),
    reason: z.string().trim().max(300).optional(),
    teachRule: z
      .object({
        matchKind: zIntakeRuleMatchKind,
        matchText: z.string().trim().min(1).max(200),
      })
      .optional(),
  }),
  handler: async (ctx, input) => {
    const userId = actorUserId(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_finance.intake_item')
      .select(['id', 'legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.itemId)
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('INTAKE_ITEM_NOT_FOUND', 404, 'Không tìm thấy mục chứng từ này');
    }

    const direction =
      input.direction !== undefined
        ? input.direction
        : input.targetKind === 'purchase_invoice'
          ? 'purchase'
          : input.targetKind === 'sale_invoice'
            ? 'sale'
            : null;

    let learnedRuleId: string | null = null;
    if (input.teachRule) {
      const normalized =
        input.teachRule.matchKind === 'tax_code'
          ? normalizeIntakeTaxCode(input.teachRule.matchText)
          : normalizeIntakeMatchText(input.teachRule.matchText);
      if (!normalized) {
        throw new DomainError('INTAKE_RULE_TEXT_EMPTY', 400, 'Từ khóa học quy tắc không hợp lệ');
      }
      const now = new Date();
      const ruleId = randomUUID();
      const saved = await ctx.trx
        .insertInto('ludy_finance.intake_classification_rule')
        .values({
          org_id: ctx.orgId,
          id: ruleId,
          legal_entity_id: existing.legal_entity_id,
          match_kind: input.teachRule.matchKind,
          match_text: normalized,
          target_kind: input.targetKind,
          direction,
          confirmed_by: userId,
          confirmed_at: now,
          source_item_id: existing.id,
        })
        .onConflict((oc) =>
          oc.columns(['org_id', 'legal_entity_id', 'match_kind', 'match_text']).doUpdateSet({
            target_kind: input.targetKind,
            direction,
            confirmed_by: userId,
            confirmed_at: now,
            source_item_id: existing.id,
            updated_at: now,
          }),
        )
        .returning(['id'])
        .executeTakeFirstOrThrow();
      learnedRuleId = saved.id;
    }

    const now = new Date();
    const row = await ctx.trx
      .updateTable('ludy_finance.intake_item')
      .set({
        status: 'classified',
        target_kind: input.targetKind,
        direction,
        confidence_tier: 'high',
        classifier_tier: 'manual',
        reason: input.reason ?? 'Người dùng phân loại lại',
        matched_rule_id: learnedRuleId,
        reclassified_by: userId,
        reclassified_at: now,
        updated_at: now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.itemId)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({
      entity_type: 'finance.intake_item',
      item_id: input.itemId,
      target_kind: input.targetKind,
      taught_rule: Boolean(learnedRuleId),
    });

    return {
      item: serializeItem(row),
      learnedRuleId,
    };
  },
});

export const approveIntakeBatch = defineCommand({
  name: 'finance.intake.approve_batch',
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  input: z.object({
    batchId: zId,
    itemIds: z.array(zId).min(1).max(INTAKE_APPROVE_BATCH_MAX).optional(),
  }),
  handler: async (ctx, input) => {
    const userId = actorUserId(ctx);
    const batch = await ctx.trx
      .selectFrom('ludy_finance.intake_batch')
      .select(['id', 'legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.batchId)
      .executeTakeFirst();
    if (!batch) {
      throw new DomainError('INTAKE_BATCH_NOT_FOUND', 404, 'Không tìm thấy đợt tải chứng từ này');
    }

    const requestedIds = input.itemIds ? [...new Set(input.itemIds)] : null;

    let query = ctx.trx
      .selectFrom('ludy_finance.intake_item')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('batch_id', '=', batch.id);

    if (requestedIds) {
      query = query.where('id', 'in', requestedIds);
    } else {
      query = query
        .where('status', '=', 'classified')
        .where('confidence_tier', '=', 'high')
        .where('target_kind', '!=', 'unknown')
        .where(sql<boolean>`pg_catalog.jsonb_array_length(warnings) = 0`)
        .limit(INTAKE_APPROVE_BATCH_MAX);
    }

    const candidates = await query.orderBy('created_at', 'asc').orderBy('id', 'asc').execute();

    if (requestedIds && candidates.length !== requestedIds.length) {
      throw new DomainError('INTAKE_ITEM_NOT_FOUND', 404, 'Một hoặc nhiều mục chứng từ không tồn tại trong đợt này');
    }

    const cleanItems = candidates.filter((row) =>
      isCleanHighConfidenceItem({
        status: row.status,
        targetKind: row.target_kind,
        confidenceTier: row.confidence_tier,
        warnings: parseWarningsJson(row.warnings),
      }),
    );

    if (requestedIds && cleanItems.length !== candidates.length) {
      throw new DomainError(
        'INTAKE_ITEM_NOT_CLEAN',
        409,
        'Chỉ được duyệt nhanh các chứng từ độ tin cậy cao và không có cảnh báo chặn',
      );
    }

    const now = new Date();
    const approvedIds: string[] = [];
    const routedCommands: Record<string, string> = {};

    for (const row of cleanItems) {
      const targetKind = row.target_kind as IntakeRuleTargetKind;
      const command = routedCommandForTargetKind(targetKind);
      await ctx.trx
        .updateTable('ludy_finance.intake_item')
        .set({
          status: 'approved',
          routed_command: command,
          approved_by: userId,
          approved_at: now,
          updated_at: now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
      approvedIds.push(row.id);
      routedCommands[row.id] = command;
    }

    const remaining = await ctx.trx
      .selectFrom('ludy_finance.intake_item')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('batch_id', '=', batch.id)
      .where('status', 'in', ['pending', 'classified'])
      .limit(1)
      .executeTakeFirst();

    if (!remaining && approvedIds.length > 0) {
      await ctx.trx
        .updateTable('ludy_finance.intake_batch')
        .set({ status: 'completed', updated_at: now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', batch.id)
        .execute();
    }

    const batchCompleted = !remaining && approvedIds.length > 0;
    ctx.audit({
      entity_type: 'finance.intake_batch',
      batch_id: batch.id,
      approved_count: approvedIds.length,
      batch_completed: batchCompleted,
    });

    return {
      batchId: batch.id,
      approvedIds,
      routedCommands,
      batchCompleted,
    };
  },
});

export const deleteIntakeRule = defineCommand({
  name: 'finance.intake.rule_delete',
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  input: z.object({ id: zId }),
  handler: async (ctx, input) => {
    actorUserId(ctx);
    const deleted = await ctx.trx
      .deleteFrom('ludy_finance.intake_classification_rule')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returning(['id'])
      .executeTakeFirst();
    if (!deleted) {
      throw new DomainError('INTAKE_RULE_NOT_FOUND', 404, 'Không tìm thấy quy tắc phân loại này');
    }
    ctx.audit({
      entity_type: 'finance.intake_classification_rule',
      rule_id: deleted.id,
    });
    return { id: deleted.id };
  },
});

export const listIntakeBatches = defineQuery({
  name: 'finance.intake.batch_list',
  access: ALL,
  input: z.object({ legalEntityId: zId.optional() }),
  handler: async (ctx, input) => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const batches = await ctx.trx
      .selectFrom('ludy_finance.intake_batch')
      .select(['id', 'legal_entity_id', 'status', 'label', 'created_by', 'created_at', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(INTAKE_BATCH_LIST_LIMIT)
      .execute();

    return batches.map((b) => ({
      id: b.id,
      legalEntityId: b.legal_entity_id,
      status: b.status,
      label: b.label,
      createdBy: b.created_by,
      createdAt: b.created_at.toISOString(),
      updatedAt: b.updated_at.toISOString(),
    }));
  },
});

export const getIntakeBatch = defineQuery({
  name: 'finance.intake.batch_get',
  access: ALL,
  input: z.object({ batchId: zId }),
  handler: async (ctx, input) => {
    const batch = await ctx.trx
      .selectFrom('ludy_finance.intake_batch')
      .select(['id', 'legal_entity_id', 'status', 'label', 'created_by', 'created_at', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.batchId)
      .executeTakeFirst();
    if (!batch) {
      throw new DomainError('INTAKE_BATCH_NOT_FOUND', 404, 'Không tìm thấy đợt tải chứng từ này');
    }

    const rows = await ctx.trx
      .selectFrom('ludy_finance.intake_item')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('batch_id', '=', batch.id)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(INTAKE_ITEM_LIST_LIMIT)
      .execute();

    const items = rows.map(serializeItem);
    const cleanHighCount = items.filter((i) => i.cleanHighConfidence).length;

    return {
      batch: {
        id: batch.id,
        legalEntityId: batch.legal_entity_id,
        status: batch.status,
        label: batch.label,
        createdBy: batch.created_by,
        createdAt: batch.created_at.toISOString(),
        updatedAt: batch.updated_at.toISOString(),
      },
      items,
      cleanHighCount,
    };
  },
});

export const listIntakeRules = defineQuery({
  name: 'finance.intake.rule_list',
  access: ALL,
  input: z.object({ legalEntityId: zId.optional() }),
  handler: async (ctx, input) => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const rows = await ctx.trx
      .selectFrom('ludy_finance.intake_classification_rule')
      .select(['id', 'legal_entity_id', 'match_kind', 'match_text', 'target_kind', 'direction', 'confirmed_by', 'confirmed_at', 'source_item_id'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .orderBy('confirmed_at', 'desc')
      .orderBy('id', 'desc')
      .limit(INTAKE_RULE_LIMIT)
      .execute();

    return rows.map((r) => ({
      id: r.id,
      legalEntityId: r.legal_entity_id,
      matchKind: r.match_kind,
      matchText: r.match_text,
      targetKind: r.target_kind,
      direction: r.direction,
      confirmedBy: r.confirmed_by,
      confirmedAt: r.confirmed_at.toISOString(),
      sourceItemId: r.source_item_id,
    }));
  },
});

export function intakeCommands() {
  return [
    createIntakeBatch,
    addIntakeItem,
    applyIntakeItemAi,
    reclassifyIntakeItem,
    approveIntakeBatch,
    deleteIntakeRule,
  ];
}

export function intakeQueries() {
  return [listIntakeBatches, getIntakeBatch, listIntakeRules];
}
