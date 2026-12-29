// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for Wave 33-2 CFO Flash Report 5-line UI and Closing Dossier PDF download (Refs #13539).
// Zero React/DOM imports and zero JS floating-point money math: all monetary amounts remain decimal strings.
import type {
  FinanceCfoFlashDraftOut,
  FinanceClosingDossierPreviewOut,
} from '@ludy/kernel-contract';

export type ClosingDossierRiskBand = 'low_risk' | 'needs_review' | 'high_risk' | 'no_data';

export function readApiErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  if ('code' in error && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code;
  }
  if ('data' in error) {
    const data = (error as { data?: unknown }).data;
    if (
      data &&
      typeof data === 'object' &&
      'code' in data &&
      typeof (data as { code?: unknown }).code === 'string'
    ) {
      return (data as { code: string }).code;
    }
  }
  return null;
}

export function isClosingDossierPeriodOpenError(error: unknown): boolean {
  return readApiErrorCode(error) === 'ARCHIVE_PERIOD_OPEN';
}

export function isClosingDossierForbiddenError(error: unknown): boolean {
  const code = readApiErrorCode(error);
  return code === 'FORBIDDEN' || code === 'UNAUTHORIZED';
}

export function closingDossierWarningCount(
  crossAudit: Pick<
    FinanceClosingDossierPreviewOut['crossAudit'],
    'highCount' | 'mediumCount' | 'lowCount'
  >,
): number {
  return crossAudit.highCount + crossAudit.mediumCount + crossAudit.lowCount;
}

export function closingDossierRiskBadgeVariant(
  riskBand: string,
): 'success' | 'warning' | 'destructive' | 'secondary' {
  switch (riskBand) {
    case 'low_risk':
      return 'success';
    case 'needs_review':
      return 'warning';
    case 'high_risk':
      return 'destructive';
    default:
      return 'secondary';
  }
}

export function normalizeCfoRiskBand(
  line5: string,
): ClosingDossierRiskBand | 'unknown' {
  const normalized = line5.toLocaleLowerCase('vi');
  if (normalized.includes('chưa có dữ liệu')) return 'no_data';
  if (normalized.includes('rủi ro cao')) return 'high_risk';
  if (normalized.includes('cần rà soát')) return 'needs_review';
  if (normalized.includes('rủi ro thấp')) return 'low_risk';
  return 'unknown';
}

export function cfoHardBlockerCountFromLine5(line5: string): number {
  const match = /\((\d+)\s+cảnh báo chặn\)/.exec(line5.toLocaleLowerCase('vi'));
  return match ? Number.parseInt(match[1] ?? '0', 10) : 0;
}

export function buildCfoFlashCopyText(
  draft: Pick<FinanceCfoFlashDraftOut, 'text'>,
): string {
  return draft.text.trim();
}

export function formatPeriodOptionLabel(period: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(period);
  return match ? `${match[2]}/${match[1]}` : period;
}

export function nextAnnouncementMessage(
  message: string,
  previous: string,
): string {
  // Append a no-break space when identical so VoiceOver announces repeat copy confirmations.
  return message === previous ? `${message}\u00a0` : message;
}
