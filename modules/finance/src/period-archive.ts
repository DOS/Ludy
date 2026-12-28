// SPDX-License-Identifier: AGPL-3.0-only
// Period SHA-256 WORM archive commands and queries (#8733, BRIEF-2; Refs #8572):
// - finance.period_archive.source: owner-only inputs for building a locked month's ludy-period-archive-v1 manifest.
// - finance.period_archive.build: owner-only, user-only R2 command that verifies the month is locked for the
//   target legal entity, validates the content-addressed storage key archive/<org_id>/period/<YYYY-MM>/<sha256>,
//   and records the manifest metadata in ludy_kernel.audit_event (zero PII / zero secrets).
// - finance.period_archive.get: owner-only read of the latest recorded period archive manifest for (org, entity, month).
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { zId, zMonth, type PeriodArchive } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, periodArchiveKey, tmpKey, type QueryContext } from '@ludy/kernel-runtime';
import { monthBounds } from './domain/month-close.ts';
import { PERIOD_ARCHIVE_FORMAT, taxFilingPeriodsForMonth, vatPeriodEndedByMonth } from './domain/period-archive.ts';
import {
  TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES,
  TAX_FILING_RECEIPT_MAX_BYTES,
  type TaxFilingReturnKind,
} from './domain/tax-filing-receipt.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { periodLockedThrough } from './period-lock.ts';
import { financeTaxRiskAuditPeriod } from './tax-risk-audit.ts';
import { buildClosingDossierPayload } from './domain/closing-dossier.ts';
import type { ClosingDossierPdfInput } from '@ludy/extract-contract';
import type { ArchiveSourceFile, ArchiveSourceTaxFilingReceipt } from './year-archive.ts';

const OWNERS: readonly MemberRole[] = ['owner'];
const zSha256 = z.string().regex(/^[0-9a-f]{64}$/);
const zGeneration = z.string().min(1).max(200);

const zRecordedPeriodArchive = z.object({
  format: z.literal(PERIOD_ARCHIVE_FORMAT),
  period: zMonth,
  legal_entity_id: zId,
  manifest_key: z.string(),
  manifest_sha256: zSha256,
  manifest_generation: zGeneration,
  brief_sha256: zSha256,
  ledger_fingerprint: zSha256,
  parts: z.number().int().min(0),
  tax_filing_receipts: z.number().int().min(0),
  documents: z.number().int().min(0),
});

export type RecordedPeriodArchive = PeriodArchive;

function parseRecordedPeriodArchive(row: { occurred_at: Date; detail: unknown }): RecordedPeriodArchive | null {
  const parsed = zRecordedPeriodArchive.safeParse(row.detail);
  if (!parsed.success) return null;
  const d = parsed.data;
  return {
    period: d.period,
    legalEntityId: d.legal_entity_id,
    builtAt: row.occurred_at.toISOString(),
    manifestKey: d.manifest_key,
    manifestSha256: d.manifest_sha256,
    manifestGeneration: d.manifest_generation,
    briefSha256: d.brief_sha256,
    ledgerFingerprint: d.ledger_fingerprint,
    parts: d.parts,
    taxFilingReceipts: d.tax_filing_receipts,
    documents: d.documents,
  };
}

async function assertMonthLocked(ctx: QueryContext, legalEntityId: string, period: string): Promise<{ lockedThrough: string; periodFrom: string; periodTo: string }> {
  const bounds = monthBounds(period);
  const lockedThrough = await periodLockedThrough(ctx, legalEntityId);
  if (!lockedThrough || lockedThrough < bounds.last) {
    throw new DomainError(
      'ARCHIVE_PERIOD_OPEN',
      422,
      `Tháng ${period} chưa khóa sổ; hãy khóa sổ đến hết tháng ${period} trước khi tạo bản lưu trữ WORM`,
    );
  }
  return { lockedThrough, periodFrom: bounds.from, periodTo: bounds.last };
}

export interface PeriodArchiveSource {
  orgSlug: string;
  legalEntityId: string;
  legalEntityIsDefault: boolean;
  legalEntityName: string;
  legalEntityTaxCode: string | null;
  hasTaxCode: boolean;
  vatFilingPeriod: 'month' | 'quarter' | null;
  period: string;
  periodFrom: string;
  periodTo: string;
  lockedThrough: string;
  vatPeriod: string | null;
  taxFilingReceipts: ArchiveSourceTaxFilingReceipt[];
  files: ArchiveSourceFile[];
}

export const periodArchiveSource = defineQuery({
  name: 'finance.period_archive.source',
  input: z.object({ period: zMonth, legalEntityId: zId.optional() }),
  access: OWNERS,
  handler: async (ctx, input): Promise<PeriodArchiveSource> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const { lockedThrough, periodFrom, periodTo } = await assertMonthLocked(ctx, legalEntityId, input.period);

    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['slug', 'vat_filing_period', 'tax_code'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirstOrThrow();

    const entity = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['id', 'is_default', 'name', 'tax_code'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', legalEntityId)
      .executeTakeFirstOrThrow();

    const files = await ctx.trx
      .with('docs', (db) =>
        db
          .selectFrom('ludy_finance.journal_entry as j')
          .innerJoin('ludy_finance.purchase_document as d', (join) =>
            join.onRef('d.org_id', '=', 'j.org_id').onRef('d.id', '=', 'j.source_id'),
          )
          .select(['d.org_id', 'd.source_file_id', 'd.proposal_id'])
          .where('j.org_id', '=', ctx.orgId)
          .where('j.legal_entity_id', '=', legalEntityId)
          .where('j.source_type', '=', 'finance.purchase_document')
          .where('j.entry_date', '>=', periodFrom)
          .where('j.entry_date', '<=', periodTo),
      )
      .selectFrom('docs')
      .innerJoin('ludy_kernel.file as f', (join) =>
        join.onRef('f.org_id', '=', 'docs.org_id').onRef('f.id', '=', 'docs.source_file_id'),
      )
      .select(['f.id', 'f.filename', 'f.content_type', 'f.storage_key', 'f.generation', 'f.sha256'])
      .where('docs.source_file_id', 'is not', null)
      .union((eb) =>
        eb
          .selectFrom('docs')
          .innerJoin('ludy_kernel.extraction as x', (join) =>
            join.onRef('x.org_id', '=', 'docs.org_id').onRef('x.original_of_proposal_id', '=', 'docs.proposal_id'),
          )
          .innerJoin('ludy_kernel.file as f', (join) =>
            join.onRef('f.org_id', '=', 'x.org_id').onRef('f.id', '=', 'x.file_id'),
          )
          .select(['f.id', 'f.filename', 'f.content_type', 'f.storage_key', 'f.generation', 'f.sha256'])
          .where('docs.proposal_id', 'is not', null),
      )
      .orderBy('id')
      .execute();

    const receiptPeriods = taxFilingPeriodsForMonth(input.period);
    const receiptRows = receiptPeriods.length > 0
      ? await ctx.trx
          .selectFrom('ludy_finance.tax_filing_receipt as r')
          .innerJoin('ludy_kernel.file as f', (join) =>
            join.onRef('f.org_id', '=', 'r.org_id').onRef('f.id', '=', 'r.file_id'),
          )
          .select([
            'r.id',
            'r.legal_entity_id',
            'r.period',
            'r.return_kind',
            'r.file_id',
            'r.file_name',
            'f.storage_key',
            'f.generation',
            'f.sha256',
          ])
          .where('r.org_id', '=', ctx.orgId)
          .where('r.legal_entity_id', '=', legalEntityId)
          .where('r.period', 'in', receiptPeriods)
          .where('f.source', 'in', [...TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES])
          .where('f.created_by', 'is not', null)
          .where((eb) => eb('f.created_by', '=', eb.ref('r.recorded_by')))
          .where('f.original_deleted_at', 'is', null)
          .where(sql<boolean>`lower(f.sha256) = lower(r.file_sha256)`)
          .where(sql<boolean>`f.size_bytes > 0 AND f.size_bytes <= ${TAX_FILING_RECEIPT_MAX_BYTES}`)
          .where((eb) =>
            eb.or([
              eb.and([
                eb('r.content_type', '=', 'application/pdf'),
                eb('f.content_type', '=', 'application/pdf'),
              ]),
              eb.and([
                eb('r.content_type', 'in', ['application/xml', 'text/xml']),
                eb('f.content_type', 'in', ['application/xml', 'text/xml']),
              ]),
            ]),
          )
          .where((eb) =>
            eb.or([
              eb('f.upload_entity_id', 'is', null),
              eb('f.upload_entity_id', '=', eb.ref('r.legal_entity_id')),
            ]),
          )
          .orderBy('r.period', 'asc')
          .orderBy('r.return_kind', 'asc')
          .orderBy('r.created_at', 'asc')
          .orderBy('r.id', 'asc')
          .execute()
      : [];

    return {
      orgSlug: tenant.slug,
      legalEntityId: entity.id,
      legalEntityIsDefault: entity.is_default,
      legalEntityName: entity.name,
      legalEntityTaxCode: entity.tax_code,
      hasTaxCode: tenant.tax_code !== null,
      vatFilingPeriod: tenant.vat_filing_period,
      period: input.period,
      periodFrom,
      periodTo,
      lockedThrough,
      vatPeriod: vatPeriodEndedByMonth(input.period, tenant.vat_filing_period),
      taxFilingReceipts: receiptRows.map((r) => ({
        receiptId: r.id,
        legalEntityId: r.legal_entity_id,
        period: r.period,
        returnKind: r.return_kind as TaxFilingReturnKind,
        fileId: r.file_id,
        filename: r.file_name,
        key: r.storage_key,
        generation: r.generation,
        sha256: r.sha256.toLowerCase(),
      })),
      files: files.map((f) => ({
        id: f.id,
        filename: f.filename,
        contentType: f.content_type,
        key: f.storage_key,
        generation: f.generation,
        sha256: f.sha256.toLowerCase(),
      })),
    };
  },
});

export const zPeriodArchiveBuildInput = z.object({
  period: zMonth,
  legalEntityId: zId.optional(),
  manifestKey: z.string().max(240),
  manifestSha256: zSha256,
  manifestGeneration: zGeneration,
  briefSha256: zSha256,
  ledgerFingerprint: zSha256,
  parts: z.number().int().min(0),
  taxFilingReceipts: z.number().int().min(0),
  documents: z.number().int().min(0),
});
export type PeriodArchiveBuildInput = z.infer<typeof zPeriodArchiveBuildInput>;

export const periodArchiveBuild = defineCommand({
  name: 'finance.period_archive.build',
  input: zPeriodArchiveBuildInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: OWNERS,
  handler: async (ctx, input): Promise<RecordedPeriodArchive> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu mới tạo được bản lưu trữ kỳ WORM');
    }
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const lockKey = `finance.period_archive:${ctx.orgId}:${legalEntityId}:${input.period}`;
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${lockKey}, 0))`.execute(ctx.trx);

    const { lockedThrough } = await assertMonthLocked(ctx, legalEntityId, input.period);
    if (input.manifestKey !== periodArchiveKey(ctx.orgId, input.period, input.manifestSha256)) {
      throw new DomainError('INVALID_STORAGE_KEY', 422, 'Khóa lưu trữ của gói kỳ không hợp lệ');
    }

    // Metadata-only audit detail (zero PII, zero secrets).
    ctx.audit({
      format: PERIOD_ARCHIVE_FORMAT,
      period: input.period,
      legal_entity_id: legalEntityId,
      locked_through: lockedThrough,
      manifest_key: input.manifestKey,
      manifest_sha256: input.manifestSha256,
      manifest_generation: input.manifestGeneration,
      brief_sha256: input.briefSha256,
      ledger_fingerprint: input.ledgerFingerprint,
      parts: input.parts,
      tax_filing_receipts: input.taxFilingReceipts,
      documents: input.documents,
    });

    await ctx.activity(
      'finance.archive',
      ctx.orgId,
      'period_archive.built',
      `Đã tạo bản lưu trữ WORM kỳ ${input.period} (${input.documents} chứng từ gốc, ${input.taxFilingReceipts} biên nhận thuế)`,
      { legalEntityId },
    );

    return {
      period: input.period,
      legalEntityId,
      builtAt: ctx.now.toISOString(),
      manifestKey: input.manifestKey,
      manifestSha256: input.manifestSha256,
      manifestGeneration: input.manifestGeneration,
      briefSha256: input.briefSha256,
      ledgerFingerprint: input.ledgerFingerprint,
      parts: input.parts,
      taxFilingReceipts: input.taxFilingReceipts,
      documents: input.documents,
    };
  },
});

export const periodArchiveGet = defineQuery({
  name: 'finance.period_archive.get',
  input: z.object({ period: zMonth, legalEntityId: zId.optional() }),
  access: OWNERS,
  handler: async (ctx, input): Promise<RecordedPeriodArchive | null> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.audit_event')
      .select(['occurred_at', 'detail'])
      .where('org_id', '=', ctx.orgId)
      .where('command', '=', 'finance.period_archive.build')
      .where('outcome', '=', 'ok')
      .where('actor_type', '<>', 'agent')
      .where(sql<string>`detail ->> 'period'`, '=', input.period)
      .where(sql<string>`detail ->> 'legal_entity_id'`, '=', legalEntityId)
      .orderBy('occurred_at', 'desc')
      .orderBy('id', 'desc')
      .limit(5)
      .execute();
    return rows.map(parseRecordedPeriodArchive).find((r) => r !== null) ?? null;
  },
});

async function loadClosingDossierSource(
  ctx: QueryContext,
  input: { period: string; legalEntityId?: string | undefined },
): Promise<ClosingDossierPdfInput> {
  const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
  const { lockedThrough, periodFrom, periodTo } = await assertMonthLocked(ctx, legalEntityId, input.period);

  const tenant = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select(['slug'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirstOrThrow();

  const entity = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select(['name', 'tax_code'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirstOrThrow();

  const audit = await financeTaxRiskAuditPeriod(ctx, { month: input.period, legalEntityId });

  const { rows: explanationRows } = await sql<{
    finding_key: string;
    finding_code: string;
    disposition: string;
    explanation: string;
    version: number;
  }>`
    SELECT DISTINCT ON (e.finding_key)
      e.finding_key,
      e.finding_code,
      e.disposition,
      e.explanation,
      e.version
    FROM ludy_finance.tax_risk_explanation e
    WHERE e.org_id = ${ctx.orgId}::uuid
      AND e.legal_entity_id = ${legalEntityId}::uuid
      AND e.period = ${input.period}
    ORDER BY e.finding_key ASC, e.version DESC
    LIMIT 200`.execute(ctx.trx);

  // Cross-check live audit findings so reopened/stale explanations are never reported as resolved.
  const liveReopenedKeys = new Set<string>();
  for (const pair of audit.pairs) {
    for (const af of pair.findings) {
      if (af.findingKey && af.explanationState === 'reopened') {
        liveReopenedKeys.add(af.findingKey);
      }
    }
  }
  const activeFindings = explanationRows.filter((row) => !liveReopenedKeys.has(row.finding_key));

  const receiptPeriods = taxFilingPeriodsForMonth(input.period);
  const receiptRows = receiptPeriods.length > 0
    ? await ctx.trx
        .selectFrom('ludy_finance.tax_filing_receipt')
        .select(['return_kind', 'period', 'receipt_number', 'submitted_on', 'file_sha256'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('period', 'in', receiptPeriods)
        .orderBy('period', 'asc')
        .orderBy('return_kind', 'asc')
        .limit(100)
        .execute()
    : [];

  const archiveRows = await ctx.trx
    .selectFrom('ludy_kernel.audit_event')
    .select(['occurred_at', 'detail'])
    .where('org_id', '=', ctx.orgId)
    .where('command', '=', 'finance.period_archive.build')
    .where('outcome', '=', 'ok')
    .where('actor_type', '<>', 'agent')
    .where(sql<string>`detail ->> 'period'`, '=', input.period)
    .where(sql<string>`detail ->> 'legal_entity_id'`, '=', legalEntityId)
    .orderBy('occurred_at', 'desc')
    .orderBy('id', 'desc')
    .limit(5)
    .execute();
  const latestArchive = archiveRows.map(parseRecordedPeriodArchive).find((r) => r !== null) ?? null;

  const archiveHashes: Array<{ label: string; sha256: string }> = [];
  if (latestArchive) {
    archiveHashes.push(
      { label: 'Gói lưu trữ WORM (manifest)', sha256: latestArchive.manifestSha256 },
      { label: 'Tờ trình xác nhận thuế (brief)', sha256: latestArchive.briefSha256 },
      { label: 'Vân tay sổ kế toán (ledger)', sha256: latestArchive.ledgerFingerprint },
    );
  }

  return buildClosingDossierPayload({
    period: input.period,
    periodFrom,
    periodTo,
    lockedThrough,
    orgSlug: tenant.slug,
    legalEntityName: entity.name,
    legalEntityTaxCode: entity.tax_code,
    crossAudit: {
      score: audit.score,
      riskBand: audit.riskBand,
      hardBlockers: audit.counts.hardBlockers,
      highCount: audit.counts.high,
      mediumCount: audit.counts.medium,
      lowCount: audit.counts.low,
    },
    findings: activeFindings.map((f) => ({
      findingKey: f.finding_key,
      findingCode: f.finding_code,
      disposition: f.disposition,
      explanation: f.explanation,
      version: Number(f.version),
    })),
    receipts: receiptRows.map((r) => ({
      returnKind: r.return_kind,
      period: r.period,
      receiptNumber: r.receipt_number,
      submittedOn: r.submitted_on ? r.submitted_on.slice(0, 10) : null,
      fileSha256: r.file_sha256,
    })),
    archiveHashes,
  });
}

export const closingDossierSource = defineQuery({
  name: 'finance.closing_dossier.source',
  input: z.object({ period: zMonth, legalEntityId: zId.optional() }),
  access: OWNERS,
  handler: async (ctx, input): Promise<ClosingDossierPdfInput> => loadClosingDossierSource(ctx, input),
});

export const closingDossierSourceSystem = defineQuery({
  name: 'finance.closing_dossier.source_system',
  input: z.object({ period: zMonth, legalEntityId: zId }),
  access: 'system',
  handler: async (ctx, input): Promise<ClosingDossierPdfInput> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tác vụ nền hệ thống mới được đọc nguồn hồ sơ khóa sổ nội bộ');
    }
    return loadClosingDossierSource(ctx, input);
  },
});

const CLOSING_DOSSIER_ERROR_CODES = [
  'CLOSING_DOSSIER_TOO_LARGE',
  'CLOSING_DOSSIER_PDF_BUSY',
  'CLOSING_DOSSIER_PDF_FAILED',
  'CLOSING_DOSSIER_PDF_INVALID',
  'CLOSING_DOSSIER_PDF_INTEGRITY_MISMATCH',
] as const;

export const closingDossierRequest = defineCommand({
  name: 'finance.closing_dossier.request',
  input: z.object({ jobId: zId, period: zMonth, legalEntityId: zId.optional() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: OWNERS,
  writes: [],
  handler: async (ctx, input): Promise<{ jobId: string; period: string; legalEntityId: string }> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu mới tạo được hồ sơ khóa sổ PDF');
    }
    const jobId = input.jobId.toLowerCase();
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    await assertMonthLocked(ctx, legalEntityId, input.period);

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`finance.closing_dossier:${ctx.orgId}:${jobId}`}, 0))`.execute(
      ctx.trx,
    );

    // A jobId UUID is single-use: refuse reuse across requests (unbounded in time).
    const existing = await sql<{ id: string }>`
      SELECT id::text AS id
      FROM ludy_kernel.audit_event
      WHERE org_id = ${ctx.orgId}::uuid
        AND command = 'finance.closing_dossier.request'
        AND outcome = 'ok'
        AND (detail ->> 'jobId') = ${jobId}
      LIMIT 1
    `.execute(ctx.trx);
    if (existing.rows.length > 0) {
      throw new DomainError('CONFLICT', 409, 'Yêu cầu tạo hồ sơ khóa sổ PDF này đã tồn tại; hãy thử lại');
    }

    await ctx.emit('finance.closing_dossier.render_queued', {
      jobId,
      period: input.period,
      legalEntityId,
    });

    ctx.audit({
      jobId,
      period: input.period,
      legalEntityId,
      requestedBy: ctx.actor.userId,
    });

    return { jobId, period: input.period, legalEntityId };
  },
});

export const closingDossierComplete = defineCommand({
  name: 'finance.closing_dossier.complete',
  input: z.object({
    jobId: zId,
    ok: z.boolean(),
    storageKey: z.string().max(240).nullable(),
    generation: zGeneration.nullable(),
    sha256: zSha256.nullable(),
    pageCount: z.number().int().min(1).max(100).nullable(),
    bytes: z.number().int().min(1).max(5 * 1024 * 1024).nullable(),
    payloadSha256: zSha256.nullable(),
    errorCode: z.enum(CLOSING_DOSSIER_ERROR_CODES).nullable(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [],
  handler: async (ctx, input): Promise<{ ok: true }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tác vụ nền hệ thống mới được hoàn tất hồ sơ khóa sổ PDF');
    }
    const jobId = input.jobId.toLowerCase();
    if (input.ok) {
      if (!input.sha256 || !input.storageKey || !input.generation || !input.pageCount || !input.bytes || !input.payloadSha256) {
        throw new DomainError('CLOSING_DOSSIER_PDF_INVALID', 422, 'Thiếu thông tin tệp PDF hồ sơ khóa sổ đã tạo');
      }
      if (input.storageKey !== tmpKey(ctx.orgId, input.sha256)) {
        throw new DomainError('INVALID_STORAGE_KEY', 422, 'Khóa lưu trữ tạm của hồ sơ khóa sổ PDF không hợp lệ');
      }
    }

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`finance.closing_dossier:${ctx.orgId}:${jobId}`}, 0))`.execute(
      ctx.trx,
    );

    // Write-once terminal completion per jobId inside active 4h window (< TMP_BLOB_MAX_AGE_HOURS = 6).
    const existing = await sql<{ id: string }>`
      SELECT id::text AS id
      FROM ludy_kernel.audit_event
      WHERE org_id = ${ctx.orgId}::uuid
        AND command = 'finance.closing_dossier.complete'
        AND outcome = 'ok'
        AND (detail ->> 'jobId') = ${jobId}
        AND occurred_at >= pg_catalog.now() - interval '4 hours'
      ORDER BY id DESC
      LIMIT 1
    `.execute(ctx.trx);
    if (existing.rows.length > 0) return { ok: true };

    // Refuse orphan completions that have no matching request in the active 4h window.
    const request = await sql<{ id: string }>`
      SELECT id::text AS id
      FROM ludy_kernel.audit_event
      WHERE org_id = ${ctx.orgId}::uuid
        AND command = 'finance.closing_dossier.request'
        AND outcome = 'ok'
        AND (detail ->> 'jobId') = ${jobId}
        AND occurred_at >= pg_catalog.now() - interval '4 hours'
      ORDER BY id ASC
      LIMIT 1
    `.execute(ctx.trx);
    if (request.rows.length === 0) {
      throw new DomainError('CLOSING_DOSSIER_PDF_FAILED', 404, 'Không tìm thấy yêu cầu tạo hồ sơ khóa sổ PDF này hoặc đã hết hạn');
    }

    ctx.audit({
      jobId,
      ok: input.ok,
      storageKey: input.storageKey,
      generation: input.generation,
      sha256: input.sha256,
      pageCount: input.pageCount,
      bytes: input.bytes,
      payloadSha256: input.payloadSha256,
      errorCode: input.errorCode,
    });
    return { ok: true };
  },
});

export type ClosingDossierJobStatus =
  | { status: 'pending'; jobId: string; period: string }
  | {
      status: 'ready';
      jobId: string;
      period: string;
      storageKey: string;
      generation: string;
      sha256: string;
      pageCount: number;
      bytes: number;
      payloadSha256: string;
    }
  | { status: 'failed'; jobId: string; period: string; errorCode: string };

export const closingDossierStatus = defineQuery({
  name: 'finance.closing_dossier.status',
  input: z.object({ jobId: zId }),
  access: OWNERS,
  handler: async (ctx, input): Promise<ClosingDossierJobStatus> => {
    const jobId = input.jobId.toLowerCase();
    const { rows } = await sql<{ command: string; detail: Record<string, unknown> }>`
      SELECT command, detail
      FROM ludy_kernel.audit_event
      WHERE org_id = ${ctx.orgId}::uuid
        AND command IN ('finance.closing_dossier.request', 'finance.closing_dossier.complete')
        AND outcome = 'ok'
        AND (detail ->> 'jobId') = ${jobId}
        AND occurred_at >= pg_catalog.now() - interval '4 hours'
      ORDER BY id DESC
      LIMIT 10
    `.execute(ctx.trx);

    const req = rows.find((r) => r.command === 'finance.closing_dossier.request');
    if (!req) {
      throw new DomainError('CLOSING_DOSSIER_PDF_FAILED', 404, 'Không tìm thấy yêu cầu tạo hồ sơ khóa sổ PDF');
    }
    const requestedBy = typeof req.detail.requestedBy === 'string' ? req.detail.requestedBy : null;
    if (ctx.actor.type === 'user' && (!requestedBy || requestedBy !== ctx.actor.userId)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người yêu cầu mới được đọc trạng thái hồ sơ khóa sổ PDF');
    }
    const period = typeof req.detail.period === 'string' ? req.detail.period : 'period';
    const done = rows.find((r) => r.command === 'finance.closing_dossier.complete');
    if (!done) {
      return { status: 'pending', jobId, period };
    }
    if (done.detail.ok === true) {
      const storageKey = String(done.detail.storageKey ?? '');
      const generation = String(done.detail.generation ?? '');
      const sha256 = String(done.detail.sha256 ?? '');
      const pageCount = Number(done.detail.pageCount ?? 0);
      const bytes = Number(done.detail.bytes ?? 0);
      const payloadSha256 = String(done.detail.payloadSha256 ?? '');
      if (storageKey && generation && sha256 && pageCount >= 1 && bytes >= 1 && payloadSha256) {
        return {
          status: 'ready',
          jobId,
          period,
          storageKey,
          generation,
          sha256,
          pageCount,
          bytes,
          payloadSha256,
        };
      }
      return { status: 'failed', jobId, period, errorCode: 'CLOSING_DOSSIER_PDF_INVALID' };
    }
    return {
      status: 'failed',
      jobId,
      period,
      errorCode: typeof done.detail.errorCode === 'string' ? done.detail.errorCode : 'CLOSING_DOSSIER_PDF_FAILED',
    };
  },
});

export const periodArchiveCommands = [
  periodArchiveBuild,
  closingDossierRequest,
  closingDossierComplete,
] as const;
export const periodArchiveQueries = [
  periodArchiveSource,
  periodArchiveGet,
  closingDossierSource,
  closingDossierSourceSystem,
  closingDossierStatus,
] as const;
