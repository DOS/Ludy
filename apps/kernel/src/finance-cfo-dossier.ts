// SPDX-License-Identifier: AGPL-3.0-only
// Kernel-side helpers for Wave 33-2 CFO Flash Report 5-line snapshot (optional metered zero-PII
// AI polish with deterministic fallback) and Closing Dossier PDF rendering via ludy-extract
// (`closing_dossier_pdf`, Refs #13539, #13401).
// Strictly zero PII leaves the server boundary; kill-switch check runs in rpc.ts before cache lookup.
import {
  AiBudgetExhaustedError,
  deterministicCfoFlashPolishFallback,
  type CfoFlashPolishFacts,
} from '@ludy/agent';
import {
  EXTRACT_LIMITS,
  type ClosingDossierPdfInput,
  type ExtractClient,
} from '@ludy/extract-contract';
import type {
  FinanceCfoFlashDraftOut,
  FinanceClosingDossierPreviewOut,
  FinanceClosingDossierRenderPdfOut,
} from '@ludy/kernel-contract';
import { DomainError, sha256Hex } from '@ludy/kernel-runtime';
import type { CfoFlashReportDraft } from '@ludy/mod-finance';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface CfoFlashAi {
  reader: {
    draftNote: (facts: CfoFlashPolishFacts) => Promise<{ note: string; fallback: boolean }>;
  } | null;
  budget: DraftBudget;
  kept: Map<string, { note: string; at: number }>;
}

export const CFO_FLASH_AI_KEEP_MS = 30 * 60 * 1000;
export const CFO_FLASH_AI_KEEP_MAX = 200;

export function cfoFlashAi(
  reader: CfoFlashAi['reader'],
  budget: DraftBudget,
): CfoFlashAi {
  return { reader, budget, kept: new Map() };
}

function inferRiskBand(line5: string): CfoFlashPolishFacts['riskBand'] {
  if (line5.includes('rủi ro cao')) return 'high_risk';
  if (line5.includes('cần rà soát')) return 'needs_review';
  if (line5.includes('rủi ro thấp')) return 'low_risk';
  return 'unknown';
}

/**
 * Projects a deterministic CFO Flash Report draft into strictly zero-PII flags.
 * Zero monetary amounts, party names, tax codes, or voucher memos ever leave this boundary.
 */
export function buildCfoFlashPolishFacts(
  draft: Pick<CfoFlashReportDraft, 'normalizedAmounts' | 'missingSources' | 'lines'>,
): CfoFlashPolishFacts {
  const line5 = draft.lines[4] ?? '';
  return {
    hasRevenue: draft.normalizedAmounts.revenue !== null,
    hasEstimatedProfit: draft.normalizedAmounts.estimatedProfit !== null,
    hasCashBalance: draft.normalizedAmounts.cashBalance !== null,
    hasReceivables: draft.normalizedAmounts.receivables !== null,
    hasPayables: draft.normalizedAmounts.payables !== null,
    hasTaxPayable: draft.normalizedAmounts.taxPayable !== null,
    missingSourceCount: draft.missingSources.length,
    riskBand: inferRiskBand(line5),
    hasHardBlockers: line5.includes('cảnh báo chặn'),
  };
}

export function cfoFlashAiCacheKey(
  orgId: string,
  draft: Pick<CfoFlashReportDraft, 'legalEntityId' | 'period' | 'payloadSha256'>,
): string {
  return `${orgId}\n${draft.legalEntityId}\n${draft.period}\n${draft.payloadSha256}`;
}

export async function enrichCfoFlashDraftWithAi(
  ai: CfoFlashAi,
  orgId: string,
  userId: string,
  draft: CfoFlashReportDraft,
  includeAiNote: boolean,
  now: () => number = Date.now,
): Promise<FinanceCfoFlashDraftOut> {
  if (!includeAiNote) {
    return {
      ...draft,
      lines: [...draft.lines] as [string, string, string, string, string],
      missingSources: [...draft.missingSources],
      aiNote: null,
      aiState: 'skipped',
      aiFallback: true,
    };
  }

  const facts = buildCfoFlashPolishFacts(draft);
  const fallbackNote = deterministicCfoFlashPolishFallback(facts);
  const withFallback = (aiState: Exclude<FinanceCfoFlashDraftOut['aiState'], 'used' | 'skipped'>): FinanceCfoFlashDraftOut => ({
    ...draft,
    lines: [...draft.lines] as [string, string, string, string, string],
    missingSources: [...draft.missingSources],
    aiNote: fallbackNote,
    aiState,
    aiFallback: true,
  });

  // Kill-switch check happens in rpc.ts before calling this helper; reader === null never hits cache.
  if (!ai.reader) {
    return withFallback('off');
  }

  const key = cfoFlashAiCacheKey(orgId, draft);
  const hit = ai.kept.get(key);
  if (hit && now() - hit.at < CFO_FLASH_AI_KEEP_MS) {
    return {
      ...draft,
      lines: [...draft.lines] as [string, string, string, string, string],
      missingSources: [...draft.missingSources],
      aiNote: hit.note,
      aiState: 'used',
      aiFallback: false,
    };
  }
  if (hit) ai.kept.delete(key);

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return withFallback('busy');
  }

  try {
    const result = await ai.reader.draftNote(facts);
    if (result.fallback || !result.note.trim()) {
      return withFallback('failed');
    }
    if (ai.kept.size >= CFO_FLASH_AI_KEEP_MAX) {
      const oldest = ai.kept.keys().next().value;
      if (oldest !== undefined) ai.kept.delete(oldest);
    }
    ai.kept.set(key, { note: result.note, at: now() });
    return {
      ...draft,
      lines: [...draft.lines] as [string, string, string, string, string],
      missingSources: [...draft.missingSources],
      aiNote: result.note,
      aiState: 'used',
      aiFallback: false,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) {
      return withFallback('budget');
    }
    console.error(
      '[finance-cfo-dossier] cfo flash AI note failed',
      error instanceof Error ? error.name : typeof error,
    );
    return withFallback('failed');
  } finally {
    ticket.release();
  }
}

export function buildClosingDossierPreview(
  source: ClosingDossierPdfInput,
): FinanceClosingDossierPreviewOut {
  return {
    period: source.period,
    periodFrom: source.periodFrom,
    periodTo: source.periodTo,
    lockedThrough: source.lockedThrough,
    orgSlug: source.orgSlug,
    legalEntityName: source.legalEntityName,
    legalEntityTaxCode: source.legalEntityTaxCode,
    crossAudit: {
      score: source.crossAudit.score,
      riskBand: source.crossAudit.riskBand,
      hardBlockers: source.crossAudit.hardBlockers,
      highCount: source.crossAudit.highCount,
      mediumCount: source.crossAudit.mediumCount,
      lowCount: source.crossAudit.lowCount,
    },
    explanationCount: source.findings.length,
    receiptCount: source.receipts.length,
    archiveHashCount: source.archiveHashes.length,
    payloadSha256: source.payloadSha256,
    ready: source.crossAudit.hardBlockers === 0,
  };
}

export function closingDossierFilename(period: string): string {
  const safePeriod = /^\d{4}-(0[1-9]|1[0-2])$/.test(period) ? period : 'period';
  return `bao-cao-khoa-ky-${safePeriod}.pdf`;
}

export async function renderClosingDossierPdfWithExtract(
  extractClient: ExtractClient | undefined,
  source: ClosingDossierPdfInput,
): Promise<FinanceClosingDossierRenderPdfOut> {
  if (!extractClient) {
    throw new DomainError(
      'CLOSING_DOSSIER_PDF_UNAVAILABLE',
      503,
      'Dịch vụ tạo tệp PDF hồ sơ khóa sổ chưa được cấu hình',
    );
  }

  const requestBytes = new TextEncoder().encode(JSON.stringify(source));
  if (requestBytes.byteLength > EXTRACT_LIMITS.maxClosingDossierRequestBytes) {
    throw new DomainError(
      'CLOSING_DOSSIER_TOO_LARGE',
      413,
      'Dữ liệu hồ sơ khóa sổ vượt quá giới hạn cho phép',
    );
  }

  const result = await extractClient.extract('closing_dossier_pdf', requestBytes);
  if (!result.ok) {
    if (result.code === 'too_large') {
      throw new DomainError('CLOSING_DOSSIER_TOO_LARGE', 413, result.message);
    }
    if (result.code === 'busy' || result.code === 'timeout') {
      throw new DomainError('CLOSING_DOSSIER_PDF_BUSY', 503, result.message);
    }
    throw new DomainError('CLOSING_DOSSIER_PDF_FAILED', 422, result.message);
  }

  if (result.kind !== 'closing_dossier_pdf') {
    throw new DomainError(
      'CLOSING_DOSSIER_PDF_INVALID',
      500,
      'Phản hồi tạo PDF hồ sơ khóa sổ không đúng định dạng',
    );
  }

  const outBytes = new Uint8Array(Buffer.from(result.pdfBase64, 'base64'));
  const computedSha256 = sha256Hex(outBytes);
  if (computedSha256 !== result.sha256 || outBytes.byteLength !== result.bytes) {
    throw new DomainError(
      'CLOSING_DOSSIER_PDF_INTEGRITY_MISMATCH',
      500,
      'Tệp PDF hồ sơ khóa sổ không khớp mã kiểm tra toàn vẹn SHA-256',
    );
  }

  return {
    filename: closingDossierFilename(source.period),
    contentType: 'application/pdf',
    pdfBase64: result.pdfBase64,
    sha256: result.sha256,
    pageCount: result.pageCount,
    bytes: result.bytes,
    payloadSha256: source.payloadSha256,
  };
}
