// SPDX-License-Identifier: AGPL-3.0-only
// Append-only versioned tax risk explanation commands and queries (issue #8645, RISK-2; Refs #8572):
// - finance.tax_risk_explanation.record (R1 internal command, user-only for owner/admin/member,
//   acquires pg_advisory_xact_lock per finding, re-runs deterministic audit inside the transaction
//   to confirm the finding exists and compute authoritative SHA-256 evidence_fingerprint + snapshot,
//   increments version with supersedes_id, and writes metadata-only audit detail).
// - finance.tax_risk_explanation.history (read-only query returning v1..vN timeline with recordedByName).
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { readAccessibleOrgFile } from '@ludy/kernel';
import { zId, zMonth } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import {
  TAX_RISK_EXPLANATION_DISPOSITIONS,
  buildTaxRiskEvidenceSnapshot,
  computeTaxRiskEvidenceFingerprint,
  parseTaxRiskEvidenceSnapshot,
  taxRiskFindingKey,
  type TaxRiskEvidenceSnapshot,
  type TaxRiskExplanationDisposition,
} from './domain/tax-risk-explanation.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { evaluateFinanceTaxRiskAuditPeriodRaw } from './tax-risk-audit.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const CTRL_RE = /\p{Cc}/u;
const HISTORY_LIMIT = 200;

function hasDisallowedExplanationControlChar(value: string): boolean {
  return CTRL_RE.test(value.replace(/[\n\t]/g, ''));
}

const zFindingKey = z
  .string()
  .transform((v) => v.trim())
  .refine((v) => v.length >= 1 && v.length <= 160 && !CTRL_RE.test(v), {
    message: 'Mã định danh cảnh báo phải dài từ 1 đến 160 ký tự và không chứa ký tự điều khiển',
  });

const zDisposition = z.enum(TAX_RISK_EXPLANATION_DISPOSITIONS);

export const zTaxRiskExplanationRecordInput = z.object({
  period: zMonth,
  legalEntityId: zId.optional(),
  findingKey: zFindingKey,
  disposition: zDisposition,
  explanation: z
    .string()
    .transform((v) => v.replace(/\r\n?/g, '\n').trim())
    .refine((v) => v.length >= 1 && v.length <= 2000 && !hasDisallowedExplanationControlChar(v), {
      message: 'Nội dung giải trình phải dài từ 1 đến 2000 ký tự và không chứa ký tự điều khiển',
    }),
  attachmentFileId: zId.optional().nullable(),
});
export type TaxRiskExplanationRecordInput = z.infer<typeof zTaxRiskExplanationRecordInput>;

export interface TaxRiskExplanationRecordResult {
  id: string;
  legalEntityId: string;
  period: string;
  findingKey: string;
  findingCode: string;
  version: number;
  supersedesId: string | null;
  disposition: TaxRiskExplanationDisposition;
  evidenceFingerprint: string;
  evidenceSnapshot: TaxRiskEvidenceSnapshot;
  explanation: string;
  attachmentFileId: string | null;
  recordedBy: string;
  createdAt: string;
}

export const taxRiskExplanationRecord = defineCommand({
  name: 'finance.tax_risk_explanation.record',
  input: zTaxRiskExplanationRecordInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx, input): Promise<TaxRiskExplanationRecordResult> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới được ghi nhận giải trình rủi ro thuế');
    }

    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);

    // Serialize concurrent versions for the same (org, entity, period, findingKey).
    const lockKey = `finance.tax_risk_explanation:${ctx.orgId}:${legalEntityId}:${input.period}:${input.findingKey}`;
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${lockKey}, 0))`.execute(ctx.trx);

    let attachmentFileId: string | null = null;
    if (input.attachmentFileId) {
      const file = await readAccessibleOrgFile(ctx, input.attachmentFileId);
      if (file.id.toLowerCase() !== input.attachmentFileId.toLowerCase()) {
        throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp chứng từ đính kèm');
      }
      if (file.upload_entity_id !== null && file.upload_entity_id !== legalEntityId) {
        throw new DomainError('FORBIDDEN', 403, 'Tệp đính kèm thuộc pháp nhân khác');
      }
      attachmentFileId = file.id;
    }

    // Re-run the deterministic 7-pair audit inside the transaction to confirm the finding is live
    // and compute the authoritative server-side evidence_fingerprint and evidence_snapshot.
    const audit = await evaluateFinanceTaxRiskAuditPeriodRaw(ctx, {
      month: input.period,
      legalEntityId,
    });
    const finding = audit.findings.find((f) => taxRiskFindingKey(f) === input.findingKey);
    if (!finding) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy cảnh báo rủi ro thuế đang mở cho kỳ này');
    }

    const evidenceSnapshot = buildTaxRiskEvidenceSnapshot(finding);
    const evidenceFingerprint = computeTaxRiskEvidenceFingerprint(evidenceSnapshot);

    const latest = await ctx.trx
      .selectFrom('ludy_finance.tax_risk_explanation')
      .select(['id', 'version'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('period', '=', input.period)
      .where('finding_key', '=', input.findingKey)
      .orderBy('version', 'desc')
      .limit(1)
      .executeTakeFirst();

    const nextVersion = (latest?.version ?? 0) + 1;
    const supersedesId = latest?.id ?? null;

    const inserted = await ctx.trx
      .insertInto('ludy_finance.tax_risk_explanation')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: legalEntityId,
        period: input.period,
        finding_key: input.findingKey,
        finding_code: finding.code,
        version: nextVersion,
        supersedes_id: supersedesId,
        disposition: input.disposition,
        evidence_fingerprint: evidenceFingerprint,
        evidence_snapshot: JSON.stringify(evidenceSnapshot),
        explanation: input.explanation,
        attachment_file_id: attachmentFileId,
        recorded_by: ctx.actor.userId,
      })
      .returning(['id', 'created_at'])
      .executeTakeFirstOrThrow();

    // Audit metadata only (never include free-text explanation in audit detail).
    const hasAttachment = attachmentFileId !== null;
    ctx.audit({
      explanationId: inserted.id,
      legal_entity_id: legalEntityId,
      period: input.period,
      finding_key: input.findingKey,
      finding_code: finding.code,
      version: nextVersion,
      supersedes_id: supersedesId,
      disposition: input.disposition,
      evidence_fingerprint: evidenceFingerprint,
      has_attachment: hasAttachment,
    });

    return {
      id: inserted.id,
      legalEntityId,
      period: input.period,
      findingKey: input.findingKey,
      findingCode: finding.code,
      version: nextVersion,
      supersedesId,
      disposition: input.disposition,
      evidenceFingerprint,
      evidenceSnapshot,
      explanation: input.explanation,
      attachmentFileId,
      recordedBy: ctx.actor.userId,
      createdAt: inserted.created_at.toISOString(),
    };
  },
});

export const zTaxRiskExplanationHistoryInput = z.object({
  period: zMonth,
  legalEntityId: zId.optional(),
  findingKey: zFindingKey,
});
export type TaxRiskExplanationHistoryInput = z.infer<typeof zTaxRiskExplanationHistoryInput>;

export interface TaxRiskExplanationHistoryItem {
  id: string;
  legalEntityId: string;
  period: string;
  findingKey: string;
  findingCode: string;
  version: number;
  supersedesId: string | null;
  disposition: TaxRiskExplanationDisposition;
  evidenceFingerprint: string;
  evidenceSnapshot: TaxRiskEvidenceSnapshot;
  explanation: string;
  attachmentFileId: string | null;
  recordedBy: string;
  recordedByName: string | null;
  createdAt: string;
}

export interface TaxRiskExplanationHistoryResult {
  legalEntityId: string;
  period: string;
  findingKey: string;
  items: TaxRiskExplanationHistoryItem[];
}

export const taxRiskExplanationHistory = defineQuery({
  name: 'finance.tax_risk_explanation.history',
  input: zTaxRiskExplanationHistoryInput,
  access: ALL,
  handler: async (ctx, input): Promise<TaxRiskExplanationHistoryResult> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);

    const rows = await ctx.trx
      .selectFrom('ludy_finance.tax_risk_explanation')
      .select([
        'id',
        'legal_entity_id',
        'period',
        'finding_key',
        'finding_code',
        'version',
        'supersedes_id',
        'disposition',
        'evidence_fingerprint',
        'evidence_snapshot',
        'explanation',
        'attachment_file_id',
        'recorded_by',
        'created_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('period', '=', input.period)
      .where('finding_key', '=', input.findingKey)
      .orderBy('version', 'asc')
      .limit(HISTORY_LIMIT)
      .execute();

    const uniqueUserIds = [...new Set(rows.map((r) => r.recorded_by))];
    const nameByUserId = new Map<string, string | null>();
    if (uniqueUserIds.length > 0) {
      // Member display names come through the definer (plan §3.6, #169), never a join on user_account.
      const { rows: profiles } = await sql<{ user_id: string; display_name: string | null }>`
        SELECT user_id, display_name FROM ludy_kernel.member_profiles(${uniqueUserIds}::uuid[])`.execute(ctx.trx);
      for (const p of profiles) {
        nameByUserId.set(p.user_id, p.display_name);
      }
    }

    return {
      legalEntityId,
      period: input.period,
      findingKey: input.findingKey,
      items: rows.map((r) => ({
        id: r.id,
        legalEntityId: r.legal_entity_id,
        period: r.period,
        findingKey: r.finding_key,
        findingCode: r.finding_code,
        version: r.version,
        supersedesId: r.supersedes_id,
        disposition: r.disposition,
        evidenceFingerprint: r.evidence_fingerprint,
        evidenceSnapshot: parseTaxRiskEvidenceSnapshot(r.evidence_snapshot),
        explanation: r.explanation,
        attachmentFileId: r.attachment_file_id,
        recordedBy: r.recorded_by,
        recordedByName: nameByUserId.get(r.recorded_by) ?? null,
        createdAt: r.created_at.toISOString(),
      })),
    };
  },
});

export const taxRiskExplanationCommands = [taxRiskExplanationRecord] as const;
export const taxRiskExplanationQueries = [taxRiskExplanationHistory] as const;
