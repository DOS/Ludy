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
import { readAccessibleOrgFile, type AccessibleOrgFile } from '@ludy/kernel';
import {
  MAX_UPLOAD_BYTES,
  zDocumentDirection,
  zId,
  zIntakeApproveBatchInput,
  zIntakeExtractedPreview,
  zIntakeMovePeriodInput,
  zIntakeRuleMatchKind,
  zIntakeRuleTargetKind,
  zPeriodMonth,
} from '@ludy/kernel-contract';
import { validateBatchSpotCheck, type BatchSpotCheckAuditRecord } from '@ludy/l10n-vn';
import {
  DomainError,
  defineCommand,
  defineQuery,
  fileKey,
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
  INTAKE_ALLOWED_FILE_SOURCES,
  INTAKE_UNRESOLVED_REASON_VI,
  canManageIntakeRules,
  classifyIntakeTier1,
  classifyIntakeTier1_5,
  clearPeriodMismatchWarnings,
  detectIntakePeriodMismatch,
  getIntakeItemMoveBlockReason,
  isAllowedIntakeFileSource,
  isCleanHighConfidenceItem,
  isPeriodLockedByThrough,
  isValidIntakeAiReason,
  isValidIntakeSha256,
  isValidIntakeTargetDirection,
  normalizeIntakeMatchText,
  normalizeIntakeTaxCode,
  normalizePeriodYm,
  routedCommandForTargetKind,
  type IntakeConfidenceTier,
  type IntakeExtractedPreview,
  type IntakeRuleRow,
  type IntakeRuleTargetKind,
  type IntakeTargetKind,
} from './domain/intake-classifier.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { isFinanceAiKillSwitchStopped } from './ly-ops-tools.ts';
import { loadOwnTaxCodes } from './own-tax-code.ts';
import { periodLockedThrough } from './period-lock.ts';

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

function periodMonthLabel(periodYm: string): string {
  return `${periodYm.slice(5, 7)}/${periodYm.slice(0, 4)}`;
}

export interface IntakeAiApplyGrant {
  orgId: string;
  userId: string;
  itemId: string;
  targetKind: IntakeRuleTargetKind;
  direction: 'purchase' | 'sale' | null;
  confidenceTier: IntakeConfidenceTier;
  reason: string;
}

interface IntakeAiApplyGrantState extends IntakeAiApplyGrant {
  consumed: boolean;
}

// Single-use in-process capability scope bound to one verified Tier 2 Ly AI classification result (#8276).
// Prevents direct calls to finance.intake.item_apply_ai from bypassing runIntakeTier2Ai, DraftBudget,
// the AI budget meter, or the kill switch.
const intakeAiApplyGrants = new Map<string, IntakeAiApplyGrantState>();

function intakeAiApplyGrantKey(orgId: string, userId: string, itemId: string): string {
  return `${orgId.toLowerCase()}:${userId.toLowerCase()}:${itemId.toLowerCase()}`;
}

export async function withIntakeAiApplyAuth<T>(grant: IntakeAiApplyGrant, fn: () => Promise<T>): Promise<T> {
  const key = intakeAiApplyGrantKey(grant.orgId, grant.userId, grant.itemId);
  if (intakeAiApplyGrants.has(key)) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ luồng phân loại AI hợp lệ của hệ thống mới được áp dụng kết quả phân loại chứng từ',
    );
  }
  const state: IntakeAiApplyGrantState = { ...grant, consumed: false };
  intakeAiApplyGrants.set(key, state);
  try {
    return await fn();
  } finally {
    if (intakeAiApplyGrants.get(key) === state) {
      intakeAiApplyGrants.delete(key);
    }
  }
}

function consumeIntakeAiApplyAuth(
  orgId: string,
  userId: string,
  input: {
    itemId: string;
    targetKind: IntakeRuleTargetKind;
    direction: 'purchase' | 'sale' | null;
    confidenceTier: IntakeConfidenceTier;
    reason: string;
  },
): void {
  const key = intakeAiApplyGrantKey(orgId, userId, input.itemId);
  const grant = intakeAiApplyGrants.get(key);
  if (
    !grant ||
    grant.consumed ||
    grant.orgId.toLowerCase() !== orgId.toLowerCase() ||
    grant.userId.toLowerCase() !== userId.toLowerCase() ||
    grant.itemId.toLowerCase() !== input.itemId.toLowerCase() ||
    grant.targetKind !== input.targetKind ||
    grant.direction !== input.direction ||
    grant.confidenceTier !== input.confidenceTier ||
    grant.reason !== input.reason
  ) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ luồng phân loại AI hợp lệ của hệ thống mới được áp dụng kết quả phân loại chứng từ',
    );
  }
  grant.consumed = true;
  intakeAiApplyGrants.delete(key);
}

async function isPromotedExpenseReceipt(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  fileId: string,
): Promise<boolean> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.file')
    .select('promoted_at')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', fileId)
    .executeTakeFirst();
  return row?.promoted_at != null;
}

const intakeEligibleFileSourceSql = () => sql<boolean>`(
  f.source = ANY(${[...INTAKE_ALLOWED_FILE_SOURCES]}::text[])
  OR (f.source = 'expense_receipt' AND f.promoted_at IS NOT NULL)
)`;

async function assertValidIntakeFile(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  fileId: string,
  expectedCreatorId: string,
  legalEntityId: string,
): Promise<AccessibleOrgFile> {
  // Enforce the exact kernel.file.get gate (org ownership, sealed HR/eSign file 404 parity,
  // and original_deleted_at 409) before checking upload source, creator, entity, and integrity (#8276).
  const file = await readAccessibleOrgFile(ctx, fileId);
  if (file.id.toLowerCase() !== fileId.toLowerCase()) {
    throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp');
  }
  const sourceAllowed =
    isAllowedIntakeFileSource(file.source) ||
    (file.source === 'expense_receipt' && (await isPromotedExpenseReceipt(ctx, file.id)));
  if (!sourceAllowed) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ được gắn tệp chứng từ đã tải lên trực tiếp vào hàng đợi tiếp nhận',
    );
  }
  if (!file.created_by || file.created_by.toLowerCase() !== expectedCreatorId.toLowerCase()) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ người đã tải tệp lên mới được gắn tệp đó vào đợt tiếp nhận chứng từ',
    );
  }
  if (file.upload_entity_id !== null && file.upload_entity_id.toLowerCase() !== legalEntityId.toLowerCase()) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Tệp đã tải lên thuộc pháp nhân khác với đợt tiếp nhận chứng từ',
    );
  }
  if (!isValidIntakeSha256(file.sha256)) {
    throw new DomainError('INVALID', 422, 'Mã băm SHA-256 của tệp chứng từ không hợp lệ');
  }
  if (file.storage_key !== fileKey(ctx.orgId.toLowerCase(), file.sha256.toLowerCase())) {
    throw new DomainError('INVALID', 422, 'Khóa lưu trữ của tệp chứng từ không khớp với bản đã tải lên');
  }
  const sizeBytes = Number(file.size_bytes);
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_UPLOAD_BYTES) {
    throw new DomainError('INVALID', 422, 'Kích thước tệp chứng từ không hợp lệ');
  }
  return file;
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
    accountingPeriod: zPeriodMonth.optional(),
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

    const file = await assertValidIntakeFile(ctx, input.fileId, userId, batch.legal_entity_id);

    const own = await loadOwnTaxCodes(ctx);
    const ownTaxCodes = [
      ...(own.tenant ? [own.tenant] : []),
      ...own.entities.flatMap((e) => (e.taxCode ? [e.taxCode] : [])),
    ];

    const effectiveAccountingPeriod = input.accountingPeriod ?? input.extractedPreview?.accountingPeriod;
    const lockedThrough = effectiveAccountingPeriod ? await periodLockedThrough(ctx, batch.legal_entity_id) : null;

    const classifyInput = {
      filename: file.filename,
      contentType: file.content_type,
      extractedHeaders: input.extractedHeaders,
      extractedSnippet: input.extractedSnippet,
      extractedTaxCodes: input.extractedTaxCodes,
      extractedPreview: input.extractedPreview ?? null,
      ownTaxCodes,
      accountingPeriod: effectiveAccountingPeriod,
      lockedThrough,
    };

    // Tier 1: Deterministic parser & header rules (zero AI cost)
    let outcome = classifyIntakeTier1(classifyInput);

    // Tier 1.5: Org-scoped learned vendor & pattern memory (zero AI cost)
    if (!outcome) {
      const rules = await loadLearnedRules(ctx, batch.legal_entity_id);
      outcome = classifyIntakeTier1_5(classifyInput, rules);
    }

    const mismatch = effectiveAccountingPeriod
      ? detectIntakePeriodMismatch({
          accountingPeriod: effectiveAccountingPeriod,
          extractedPreview: input.extractedPreview ?? null,
          filename: file.filename,
          extractedSnippet: input.extractedSnippet,
          lockedThrough,
        })
      : null;

    const needsAiTier2 = outcome === null;
    const status = outcome ? 'classified' : 'pending';
    const targetKind: IntakeTargetKind = outcome?.targetKind ?? 'unknown';
    const direction = outcome?.direction ?? null;
    const confidenceTier: IntakeConfidenceTier = outcome?.confidenceTier ?? 'low';
    const classifierTier = outcome?.classifierTier ?? 'tier1_deterministic';
    const reason = outcome?.reason ?? INTAKE_UNRESOLVED_REASON_VI;
    const warnings = [...(outcome?.warnings ?? [])];
    for (const w of mismatch?.warnings ?? []) {
      if (!warnings.includes(w)) warnings.push(w);
    }
    const matchedRuleId = outcome?.matchedRuleId ?? null;
    const sanitizedInputPreview: IntakeExtractedPreview | null = input.extractedPreview
      ? (() => {
          const { mismatchedPeriods: _ignored, ...rest } = input.extractedPreview;
          return rest;
        })()
      : null;
    let previewToStore: IntakeExtractedPreview | null = sanitizedInputPreview;
    if (mismatch) {
      const next: IntakeExtractedPreview = sanitizedInputPreview ? { ...sanitizedInputPreview } : {};
      if (mismatch.accountingPeriod) next.accountingPeriod = mismatch.accountingPeriod;
      if (mismatch.detectedPeriods.length > 0) next.detectedPeriods = mismatch.detectedPeriods;
      next.mismatchedPeriods = mismatch.mismatchedPeriods;
      previewToStore = next;
    }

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
        extracted_preview: previewToStore ? JSON.stringify(previewToStore) : null,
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
    reason: z.string().min(1).max(300),
  }),
  handler: async (ctx, input) => {
    const userId = actorUserId(ctx);
    consumeIntakeAiApplyAuth(ctx.orgId, userId, input);
    if (!isValidIntakeTargetDirection(input.targetKind, input.direction)) {
      throw new DomainError('INVALID', 422, 'Chiều chứng từ không khớp với loại chứng từ được phân loại');
    }
    if (!isValidIntakeAiReason(input.reason)) {
      throw new DomainError('INVALID', 422, 'Lý do phân loại AI chứa ký tự không hợp lệ');
    }
    if (await isFinanceAiKillSwitchStopped(ctx, userId)) {
      throw new DomainError('FORBIDDEN', 403, 'Tính năng AI kế toán đang tạm dừng', { reason: 'kill_switch' });
    }

    const existing = await ctx.trx
      .selectFrom('ludy_finance.intake_item')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.itemId)
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('INTAKE_ITEM_NOT_FOUND', 404, 'Không tìm thấy mục chứng từ này');
    }
    if (existing.created_by.toLowerCase() !== userId.toLowerCase()) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người tạo mục tiếp nhận mới được áp dụng phân loại AI cho mục này');
    }
    await assertValidIntakeFile(ctx, existing.file_id, existing.created_by, existing.legal_entity_id);

    // Tier 2 AI only classifies unresolved pending items; never overwrites deterministic Tier 1, Tier 1.5, or manual results.
    if (existing.reclassified_by !== null || existing.status !== 'pending' || existing.target_kind !== 'unknown') {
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
        reason: input.reason.trim(),
        updated_at: new Date(),
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.itemId)
      .where('created_by', '=', existing.created_by)
      .where('reclassified_by', 'is', null)
      .where('status', '=', 'pending')
      .where('target_kind', '=', 'unknown')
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
    if (input.teachRule && !canManageIntakeRules(ctx.role)) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ chủ sở hữu hoặc quản trị viên mới được tạo hoặc cập nhật quy tắc phân loại của tổ chức',
      );
    }

    const existing = await ctx.trx
      .selectFrom('ludy_finance.intake_item')
      .select(['id', 'legal_entity_id', 'file_id', 'created_by', 'status', 'routed_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.itemId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('INTAKE_ITEM_NOT_FOUND', 404, 'Không tìm thấy mục chứng từ này');
    }
    if ((existing.status !== 'pending' && existing.status !== 'classified') || existing.routed_entity_id !== null) {
      throw new DomainError(
        'CONFLICT',
        409,
        'Chỉ được phân loại lại chứng từ đang chờ hoặc đã phân loại chưa duyệt',
      );
    }
    await assertValidIntakeFile(ctx, existing.file_id, existing.created_by, existing.legal_entity_id);

    const direction =
      input.direction !== undefined
        ? input.direction
        : input.targetKind === 'purchase_invoice'
          ? 'purchase'
          : input.targetKind === 'sale_invoice'
            ? 'sale'
            : null;
    if (!isValidIntakeTargetDirection(input.targetKind, direction)) {
      throw new DomainError('INVALID', 422, 'Chiều chứng từ không khớp với loại chứng từ đã chọn');
    }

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
      .where('status', 'in', ['pending', 'classified'])
      .where('routed_entity_id', 'is', null)
      .returningAll()
      .executeTakeFirst();
    if (!row) {
      throw new DomainError(
        'CONFLICT',
        409,
        'Trạng thái chứng từ đã thay đổi đồng thời; vui lòng tải lại trước khi phân loại lại',
      );
    }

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

export const moveIntakeItemPeriod = defineCommand({
  name: 'finance.intake.move_period',
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  input: zIntakeMovePeriodInput,
  handler: async (ctx, input) => {
    actorUserId(ctx);
    if (input.reason !== undefined && !isValidIntakeAiReason(input.reason)) {
      throw new DomainError('INVALID', 422, 'Lý do chuyển kỳ chứa ký tự không hợp lệ');
    }

    const initial = await ctx.trx
      .selectFrom('ludy_finance.intake_item')
      .select(['id', 'legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.itemId)
      .executeTakeFirst();
    if (!initial) {
      throw new DomainError('INTAKE_ITEM_NOT_FOUND', 404, 'Không tìm thấy mục chứng từ này');
    }

    // Lock order: period_lock FOR SHARE -> intake_item FOR UPDATE so a concurrent finance.period.lock
    // cannot close the source or target month between the lock check and the update.
    const lockResult = await sql<{ locked_through: string | null }>`
      SELECT ludy_finance.period_lock_share(${initial.legal_entity_id}::uuid) AS locked_through
    `.execute(ctx.trx);
    const lockedThrough = lockResult.rows[0]?.locked_through ?? null;

    const existing = await ctx.trx
      .selectFrom('ludy_finance.intake_item')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.itemId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('INTAKE_ITEM_NOT_FOUND', 404, 'Không tìm thấy mục chứng từ này');
    }

    await assertValidIntakeFile(ctx, existing.file_id, existing.created_by, existing.legal_entity_id);

    const preview = parsePreviewJson(existing.extracted_preview);
    const warnings = parseWarningsJson(existing.warnings);
    const blockReason = getIntakeItemMoveBlockReason({
      status: existing.status,
      routedEntityId: existing.routed_entity_id,
      warnings,
      extractedPreview: preview,
    });
    if (blockReason === 'posted') {
      throw new DomainError(
        'INTAKE_ITEM_ALREADY_POSTED',
        409,
        'Không thể chuyển kỳ chứng từ đã duyệt hoặc đã hạch toán',
      );
    }
    if (blockReason === 'protected') {
      throw new DomainError(
        'INTAKE_ITEM_PROTECTED',
        409,
        'Chứng từ được bảo vệ hoặc ở trạng thái lỗi, không thể chuyển kỳ',
      );
    }
    if (blockReason === 'ambiguous') {
      throw new DomainError(
        'PERIOD_MISMATCH_AMBIGUOUS',
        409,
        'Chứng từ có dữ liệu thuộc nhiều kỳ kế toán nên không thể tự động chuyển kỳ; vui lòng tách tệp hoặc xử lý thủ công',
      );
    }

    const fromPeriod = normalizePeriodYm(preview?.accountingPeriod);
    if (fromPeriod === input.targetPeriod) {
      throw new DomainError('SAME_PERIOD', 422, 'Kỳ đích phải khác kỳ kế toán hiện tại');
    }

    if (fromPeriod && isPeriodLockedByThrough(fromPeriod, lockedThrough)) {
      throw new DomainError(
        'PERIOD_LOCKED',
        409,
        `Kỳ nguồn ${periodMonthLabel(fromPeriod)} đã khóa sổ; vui lòng mở khóa trước khi chuyển kỳ chứng từ`,
        { period: fromPeriod, lockedThrough, side: 'source' },
      );
    }
    if (isPeriodLockedByThrough(input.targetPeriod, lockedThrough)) {
      throw new DomainError(
        'PERIOD_LOCKED',
        409,
        `Kỳ đích ${periodMonthLabel(input.targetPeriod)} đã khóa sổ; vui lòng chọn kỳ khác hoặc mở khóa sổ`,
        { period: input.targetPeriod, lockedThrough, side: 'target' },
      );
    }

    const nextBasePreview: IntakeExtractedPreview = preview
      ? { ...preview, accountingPeriod: input.targetPeriod }
      : { accountingPeriod: input.targetPeriod };
    const recomputed = detectIntakePeriodMismatch({
      accountingPeriod: input.targetPeriod,
      extractedPreview: nextBasePreview,
      filename: existing.filename,
      lockedThrough,
    });
    const nextPreview: IntakeExtractedPreview = {
      ...nextBasePreview,
      ...(recomputed.detectedPeriods.length > 0 ? { detectedPeriods: recomputed.detectedPeriods } : {}),
      mismatchedPeriods: recomputed.mismatchedPeriods,
    };
    const baseWarnings = clearPeriodMismatchWarnings(warnings);
    const nextWarnings = [...baseWarnings];
    for (const w of recomputed.warnings) {
      if (!nextWarnings.includes(w)) nextWarnings.push(w);
    }
    const clearedWarnings = warnings.filter((w) => !nextWarnings.includes(w));
    const now = new Date();

    const updated = await ctx.trx
      .updateTable('ludy_finance.intake_item')
      .set({
        extracted_preview: JSON.stringify(nextPreview),
        warnings: JSON.stringify(nextWarnings),
        updated_at: now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.itemId)
      .where('status', 'in', ['pending', 'classified'])
      .where('routed_entity_id', 'is', null)
      .returningAll()
      .executeTakeFirst();

    if (!updated) {
      throw new DomainError(
        'CONFLICT',
        409,
        'Trạng thái chứng từ đã thay đổi đồng thời; vui lòng tải lại trước khi chuyển kỳ',
      );
    }

    ctx.audit({
      entity_type: 'finance.intake_item',
      item_id: existing.id,
      batch_id: existing.batch_id,
      legal_entity_id: existing.legal_entity_id,
      action: 'move_period',
      from_period: fromPeriod,
      to_period: input.targetPeriod,
      cleared_warnings: clearedWarnings,
      has_reason: Boolean(input.reason),
    });

    return {
      item: serializeItem(updated),
      fromPeriod,
      toPeriod: input.targetPeriod,
      clearedWarnings,
    };
  },
});

export const approveIntakeBatch = defineCommand({
  name: 'finance.intake.approve_batch',
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  input: zIntakeApproveBatchInput,
  handler: async (ctx, input) => {
    const userId = actorUserId(ctx);
    const batch = await ctx.trx
      .selectFrom('ludy_finance.intake_batch')
      .select(['id', 'legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.batchId)
      .forUpdate()
      .executeTakeFirst();
    if (!batch) {
      throw new DomainError('INTAKE_BATCH_NOT_FOUND', 404, 'Không tìm thấy đợt tải chứng từ này');
    }

    const requestedIds = input.itemIds ? [...new Set(input.itemIds)] : null;

    let query = ctx.trx
      .selectFrom('ludy_finance.intake_item as i')
      .innerJoin('ludy_kernel.file as f', (join) =>
        join.onRef('f.org_id', '=', 'i.org_id').onRef('f.id', '=', 'i.file_id'),
      )
      .selectAll('i')
      .where('i.org_id', '=', ctx.orgId)
      .where('i.batch_id', '=', batch.id)
      .where(intakeEligibleFileSourceSql())
      .where('f.created_by', 'is not', null)
      .where((eb) => eb('f.created_by', '=', eb.ref('i.created_by')))
      .where('f.original_deleted_at', 'is', null)
      .where(sql<boolean>`f.size_bytes > 0 AND f.size_bytes <= ${MAX_UPLOAD_BYTES}`)
      .where(sql<boolean>`f.sha256 ~ '^[0-9a-fA-F]{64}$'`)
      .where(sql<boolean>`f.storage_key = 'org/' || lower(i.org_id::text) || '/' || lower(f.sha256)`)
      .where((eb) =>
        eb.or([
          eb('f.upload_entity_id', 'is', null),
          eb('f.upload_entity_id', '=', eb.ref('i.legal_entity_id')),
        ]),
      );

    if (requestedIds) {
      query = query.where('i.id', 'in', requestedIds);
    } else {
      query = query
        .where('i.status', '=', 'classified')
        .where('i.confidence_tier', '=', 'high')
        .where('i.target_kind', '!=', 'unknown')
        .where(sql<boolean>`pg_catalog.jsonb_array_length(i.warnings) = 0`)
        .limit(INTAKE_APPROVE_BATCH_MAX);
    }

    const candidates = await query
      .orderBy('i.created_at', 'asc')
      .orderBy('i.id', 'asc')
      .forUpdate('i')
      .execute();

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

    let validatedSpotCheck: BatchSpotCheckAuditRecord | null = null;
    if (input.spotCheck) {
      const check = validateBatchSpotCheck(
        input.spotCheck,
        cleanItems.map((row) => row.id),
      );
      if (!check.ok) {
        throw new DomainError('INTAKE_SPOT_CHECK_INVALID', 400, check.messageVi, {
          reason: check.code,
        });
      }
      validatedSpotCheck = check.audit;
    }

    const now = new Date();
    const approvedIds: string[] = [];
    const routedCommands: Record<string, string> = {};

    for (const row of cleanItems) {
      const targetKind = row.target_kind as IntakeRuleTargetKind;
      const command = routedCommandForTargetKind(targetKind);
      const updated = await ctx.trx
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
        .where('status', '=', 'classified')
        .where('target_kind', '=', targetKind)
        .returning(['id'])
        .executeTakeFirst();
      if (!updated) {
        throw new DomainError(
          'CONFLICT',
          409,
          'Trạng thái hoặc phân loại chứng từ đã thay đổi đồng thời; vui lòng tải lại đợt trước khi duyệt',
        );
      }
      approvedIds.push(row.id);
      routedCommands[row.id] = command;
    }

    const remaining = await ctx.trx
      .selectFrom('ludy_finance.intake_item as i')
      .innerJoin('ludy_kernel.file as f', (join) =>
        join.onRef('f.org_id', '=', 'i.org_id').onRef('f.id', '=', 'i.file_id'),
      )
      .select('i.id')
      .where('i.org_id', '=', ctx.orgId)
      .where('i.batch_id', '=', batch.id)
      .where('i.status', 'in', ['pending', 'classified'])
      .where(intakeEligibleFileSourceSql())
      .where('f.created_by', 'is not', null)
      .where((eb) => eb('f.created_by', '=', eb.ref('i.created_by')))
      .where('f.original_deleted_at', 'is', null)
      .where(sql<boolean>`f.size_bytes > 0 AND f.size_bytes <= ${MAX_UPLOAD_BYTES}`)
      .where(sql<boolean>`f.sha256 ~ '^[0-9a-fA-F]{64}$'`)
      .where(sql<boolean>`f.storage_key = 'org/' || lower(i.org_id::text) || '/' || lower(f.sha256)`)
      .where((eb) =>
        eb.or([
          eb('f.upload_entity_id', 'is', null),
          eb('f.upload_entity_id', '=', eb.ref('i.legal_entity_id')),
        ]),
      )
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
      ...(validatedSpotCheck
        ? {
            spotCheckedIds: validatedSpotCheck.spotCheckedIds,
            spotCheckSampleSize: validatedSpotCheck.spotCheckSampleSize,
            spotCheckTotalCount: validatedSpotCheck.spotCheckTotalCount,
            spotCheckSampleRate: validatedSpotCheck.spotCheckSampleRate,
          }
        : {}),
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
    if (!canManageIntakeRules(ctx.role)) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ chủ sở hữu hoặc quản trị viên mới được xóa quy tắc phân loại của tổ chức',
      );
    }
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
      .selectFrom('ludy_finance.intake_item as i')
      .innerJoin('ludy_kernel.file as f', (join) =>
        join.onRef('f.org_id', '=', 'i.org_id').onRef('f.id', '=', 'i.file_id'),
      )
      .selectAll('i')
      .where('i.org_id', '=', ctx.orgId)
      .where('i.batch_id', '=', batch.id)
      .where(intakeEligibleFileSourceSql())
      .where('f.created_by', 'is not', null)
      .where((eb) => eb('f.created_by', '=', eb.ref('i.created_by')))
      .where('f.original_deleted_at', 'is', null)
      .where(sql<boolean>`f.size_bytes > 0 AND f.size_bytes <= ${MAX_UPLOAD_BYTES}`)
      .where(sql<boolean>`f.sha256 ~ '^[0-9a-fA-F]{64}$'`)
      .where(sql<boolean>`f.storage_key = 'org/' || lower(i.org_id::text) || '/' || lower(f.sha256)`)
      .where((eb) =>
        eb.or([
          eb('f.upload_entity_id', 'is', null),
          eb('f.upload_entity_id', '=', eb.ref('i.legal_entity_id')),
        ]),
      )
      .orderBy('i.created_at', 'desc')
      .orderBy('i.id', 'desc')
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
    moveIntakeItemPeriod,
    approveIntakeBatch,
    deleteIntakeRule,
  ];
}

export const getIntakeFileTarget = defineQuery({
  name: 'finance.intake.file_target',
  access: EDITORS,
  input: z.object({ batchId: zId, fileId: zId }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('USER_ACTOR_REQUIRED', 403, 'Chỉ tài khoản người dùng mới được thực hiện thao tác này');
    }
    const batch = await ctx.trx
      .selectFrom('ludy_finance.intake_batch')
      .select(['id', 'legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.batchId)
      .executeTakeFirst();
    if (!batch) {
      throw new DomainError('INTAKE_BATCH_NOT_FOUND', 404, 'Không tìm thấy đợt tải chứng từ này');
    }
    const file = await assertValidIntakeFile(ctx, input.fileId, ctx.actor.userId, batch.legal_entity_id);
    return {
      fileId: file.id,
      filename: file.filename,
      contentType: file.content_type,
      storageKey: file.storage_key,
      generation: file.generation,
      sha256: file.sha256,
      sizeBytes: Number(file.size_bytes),
    };
  },
});

export function intakeQueries() {
  return [listIntakeBatches, getIntakeBatch, listIntakeRules, getIntakeFileTarget];
}
