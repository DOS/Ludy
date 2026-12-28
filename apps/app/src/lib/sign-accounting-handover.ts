// SPDX-License-Identifier: AGPL-3.0-only
// Quarterly accounting handover pack helpers for eSign Audit Dossier:
//   - Fiscal quarter date bounds & current Vietnam (Asia/Ho_Chi_Minh) fiscal period
//   - Deterministic 5-gate SME accounting completeness scorecard + exact Decimal totals
//   - Formula-safe UTF-8 BOM CSV ledger export (CRLF, ^[=+\-@\t\r\n] neutralization)
//   - Self-contained printable A4 HTML handover minutes with full HTML escaping
import type {
  SignDossierEnvelopeReadiness,
  SignDossierReadinessResult,
  SignDossierTaxAuditPiece,
  SignDossierTaxAuditPieceItem,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';

export type FiscalQuarter = 1 | 2 | 3 | 4;

interface FiscalQuarterBounds {
  year: number;
  quarter: FiscalQuarter;
  dateFrom: string;
  dateTo: string;
  labelVi: string;
  labelEn: string;
}

type AccountingGateKey =
  | 'sealed_certified'
  | 'value_formula'
  | 'kyc_mst'
  | 'deposit_proof'
  | 'acceptance_linked';

export interface AccountingGateScore {
  key: AccountingGateKey;
  passed: number;
  total: number;
  pct: number;
}

interface CurrencyTotal {
  currency: string;
  total: string;
  count: number;
}

interface SourceKindBreakdown {
  crm: number;
  project: number;
  paper: number;
  standalone: number;
  other: number;
}

interface AccountingHandoverSummary {
  totalContracts: number;
  readyCount: number;
  missingCount: number;
  overallPct: number;
  gates: AccountingGateScore[];
  currencyTotals: CurrencyTotal[];
  sourceBreakdown: SourceKindBreakdown;
}

interface AccountingHandoverMinutesInput {
  readiness: Pick<SignDossierReadinessResult, 'items' | 'totalMatched' | 'truncated'>;
  summary: AccountingHandoverSummary;
  orgLabel: string;
  periodLabel: string;
  locale: 'vi' | 'en';
  vySummaryLines?: readonly string[] | undefined;
  generatedAtIso?: string | undefined;
}

export const ACCOUNTING_CSV_UTF8_BOM = '\uFEFF';

const FORMULA_INJECTION_PREFIX = /^[=+\-@\t\r\n]/;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function getFiscalQuarterDateBounds(
  year: number,
  quarter: FiscalQuarter,
): FiscalQuarterBounds {
  const startMonth = (quarter - 1) * 3 + 1;
  const endMonth = startMonth + 2;
  const lastDay = new Date(Date.UTC(year, endMonth, 0)).getUTCDate();
  return {
    year,
    quarter,
    dateFrom: `${String(year)}-${pad2(startMonth)}-01`,
    dateTo: `${String(year)}-${pad2(endMonth)}-${pad2(lastDay)}`,
    labelVi: `Quý ${String(quarter)}/${String(year)}`,
    labelEn: `Q${String(quarter)} ${String(year)}`,
  };
}

export function getCurrentVietnamFiscalPeriod(
  now: Date = new Date(),
): { year: number; quarter: FiscalQuarter } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const year = Number(parts.find((p) => p.type === 'year')?.value ?? now.getUTCFullYear());
  const month = Number(parts.find((p) => p.type === 'month')?.value ?? now.getUTCMonth() + 1);
  const quarter = (Math.floor((month - 1) / 3) + 1) as FiscalQuarter;
  return { year, quarter };
}

export function matchFiscalQuarterFromRange(
  dateFrom: string,
  dateTo: string,
): FiscalQuarterBounds | null {
  const trimmedFrom = dateFrom.trim();
  const trimmedTo = dateTo.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmedFrom);
  if (!match) return null;
  const year = Number(match[1]);
  const quarters: readonly FiscalQuarter[] = [1, 2, 3, 4];
  for (const quarter of quarters) {
    const bounds = getFiscalQuarterDateBounds(year, quarter);
    if (bounds.dateFrom === trimmedFrom && bounds.dateTo === trimmedTo) {
      return bounds;
    }
  }
  return null;
}

function hasIssueCode(item: SignDossierEnvelopeReadiness, code: string): boolean {
  return item.issues.some((issue) => issue.code === code);
}

function hasKycGap(item: SignDossierEnvelopeReadiness): boolean {
  return item.issues.some((issue) => issue.code.startsWith('kyc_'));
}

function requiresDepositCheck(item: SignDossierEnvelopeReadiness): boolean {
  return (
    item.depositAmount !== null ||
    item.depositMemo !== null ||
    item.hasDepositProof ||
    hasIssueCode(item, 'deposit_missing_proof')
  );
}

function computePct(passed: number, total: number, emptyPct = 0): number {
  if (total === 0) return emptyPct;
  return Math.round((passed / total) * 100);
}

export function computeAccountingHandoverSummary(
  readiness: Pick<SignDossierReadinessResult, 'items'>,
): AccountingHandoverSummary {
  const items = readiness.items;
  const totalContracts = items.length;

  let readyCount = 0;
  let sealedPassed = 0;
  let valuePassed = 0;
  let kycPassed = 0;
  let depositTotal = 0;
  let depositPassed = 0;
  let acceptancePassed = 0;

  const currencyMap = new Map<string, { sum: InstanceType<typeof Decimal>; count: number }>();
  const sourceBreakdown: SourceKindBreakdown = {
    crm: 0,
    project: 0,
    paper: 0,
    standalone: 0,
    other: 0,
  };

  for (const item of items) {
    if (item.readinessStatus === 'ready') {
      readyCount += 1;
    }

    if (!hasIssueCode(item, 'not_completed') && !hasIssueCode(item, 'not_sealed')) {
      sealedPassed += 1;
    }

    if (
      !hasIssueCode(item, 'missing_contract_value') &&
      !hasIssueCode(item, 'formula_value_mismatch')
    ) {
      valuePassed += 1;
    }

    if (!hasKycGap(item)) {
      kycPassed += 1;
    }

    if (requiresDepositCheck(item)) {
      depositTotal += 1;
      if (!hasIssueCode(item, 'deposit_missing_proof')) {
        depositPassed += 1;
      }
    }

    if (!hasIssueCode(item, 'missing_followup_termination')) {
      acceptancePassed += 1;
    }

    if (item.contractValue !== null && item.contractValue.trim() !== '') {
      try {
        const valueDec = new Decimal(item.contractValue.trim());
        if (valueDec.isFinite()) {
          const currencyKey = (item.currency || 'VND').trim().toUpperCase() || 'VND';
          const existing = currencyMap.get(currencyKey);
          if (existing) {
            existing.sum = existing.sum.plus(valueDec);
            existing.count += 1;
          } else {
            currencyMap.set(currencyKey, { sum: valueDec, count: 1 });
          }
        }
      } catch {
        // Ignore malformed decimal value strings safely.
      }
    }

    switch (item.sourceKind) {
      case 'crm_quote':
      case 'crm_order':
        sourceBreakdown.crm += 1;
        break;
      case 'project_acceptance':
        sourceBreakdown.project += 1;
        break;
      case 'external_archived':
        sourceBreakdown.paper += 1;
        break;
      case 'standalone':
        sourceBreakdown.standalone += 1;
        break;
      default:
        sourceBreakdown.other += 1;
        break;
    }
  }

  const currencyTotals: CurrencyTotal[] = Array.from(currencyMap.entries())
    .map(([currency, entry]) => ({
      currency,
      total: entry.sum.toFixed(),
      count: entry.count,
    }))
    .sort((a, b) => {
      if (a.currency === 'VND' && b.currency !== 'VND') return -1;
      if (b.currency === 'VND' && a.currency !== 'VND') return 1;
      return a.currency.localeCompare(b.currency);
    });

  const gates: AccountingGateScore[] = [
    {
      key: 'sealed_certified',
      passed: sealedPassed,
      total: totalContracts,
      pct: computePct(sealedPassed, totalContracts),
    },
    {
      key: 'value_formula',
      passed: valuePassed,
      total: totalContracts,
      pct: computePct(valuePassed, totalContracts),
    },
    {
      key: 'kyc_mst',
      passed: kycPassed,
      total: totalContracts,
      pct: computePct(kycPassed, totalContracts),
    },
    {
      key: 'deposit_proof',
      passed: depositPassed,
      total: depositTotal,
      pct: computePct(depositPassed, depositTotal, totalContracts > 0 ? 100 : 0),
    },
    {
      key: 'acceptance_linked',
      passed: acceptancePassed,
      total: totalContracts,
      pct: computePct(acceptancePassed, totalContracts),
    },
  ];

  return {
    totalContracts,
    readyCount,
    missingCount: totalContracts - readyCount,
    overallPct: computePct(readyCount, totalContracts),
    gates,
    currencyTotals,
    sourceBreakdown,
  };
}

export function neutralizeAccountingCsvCell(raw: string): string {
  const needsNeutralize =
    FORMULA_INJECTION_PREFIX.test(raw) || FORMULA_INJECTION_PREFIX.test(raw.trimStart());
  return needsNeutralize ? `'${raw}` : raw;
}

function encodeCsvCell(raw: string): string {
  const safe = neutralizeAccountingCsvCell(raw);
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

export function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function formatDecimalAmount(
  raw: string,
  currency: string,
  locale: 'vi' | 'en',
): string {
  const trimmed = raw.trim();
  if (!trimmed) return '-';
  try {
    const dec = new Decimal(trimmed);
    if (!dec.isFinite()) return `${trimmed} ${currency}`;
    const fixed = dec.toFixed();
    const isNegative = fixed.startsWith('-');
    const unsigned = isNegative ? fixed.slice(1) : fixed;
    const [intPart = '0', fracPart] = unsigned.split('.');
    const groupSep = locale === 'en' ? ',' : '.';
    const decSep = locale === 'en' ? '.' : ',';
    const groupedInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, groupSep);
    const formatted = fracPart ? `${groupedInt}${decSep}${fracPart}` : groupedInt;
    const sign = isNegative ? '-' : '';
    return `${sign}${formatted} ${currency}`;
  } catch {
    return `${trimmed} ${currency}`;
  }
}

const SOURCE_LABELS: Readonly<Record<'vi' | 'en', Readonly<Record<string, string>>>> = {
  vi: {
    crm_quote: 'Báo giá CRM',
    crm_order: 'Đơn hàng CRM',
    project_acceptance: 'Nghiệm thu dự án',
    external_archived: 'Hợp đồng bản giấy',
    standalone: 'Hợp đồng độc lập',
    hr_contract: 'Hợp đồng nhân sự',
    meeting_minutes: 'Biên bản họp',
  },
  en: {
    crm_quote: 'CRM Quote',
    crm_order: 'CRM Order',
    project_acceptance: 'Project Acceptance',
    external_archived: 'Archived Paper',
    standalone: 'Standalone',
    hr_contract: 'HR Contract',
    meeting_minutes: 'Meeting Minutes',
  },
};

const READINESS_LABELS: Readonly<Record<'vi' | 'en', Readonly<Record<string, string>>>> = {
  vi: {
    ready: 'Sẵn sàng',
    incomplete: 'Thiếu chứng từ',
    attention: 'Cần đối chiếu',
  },
  en: {
    ready: 'Ready',
    incomplete: 'Missing items',
    attention: 'Needs review',
  },
};

const ISSUE_LABELS: Readonly<Record<'vi' | 'en', Readonly<Record<string, string>>>> = {
  vi: {
    not_completed: 'Chưa hoàn tất ký',
    not_sealed: 'Chưa niêm phong SHA-256',
    missing_contract_value: 'Chưa xác nhận giá trị hợp đồng',
    formula_value_mismatch: 'Giá trị hợp đồng lệch ô công thức',
    kyc_missing: 'Thiếu chứng từ ĐKKD/MST',
    kyc_pending: 'ĐKKD/MST đang kiểm tra',
    kyc_mismatch: 'ĐKKD/MST không khớp',
    kyc_needs_review: 'ĐKKD/MST chờ xác nhận',
    missing_followup_termination: 'Chưa liên kết biên bản thanh lý hoàn tất',
    deposit_missing_proof: 'Thiếu ảnh chứng từ đặt cọc VietQR',
    core_evidence_restricted: 'Hạn chế quyền đọc một số chứng từ gốc',
  },
  en: {
    not_completed: 'Signing not completed',
    not_sealed: 'Not SHA-256 sealed',
    missing_contract_value: 'Contract value not confirmed',
    formula_value_mismatch: 'Contract value differs from formula total',
    kyc_missing: 'Missing KYC/Tax ID verification',
    kyc_pending: 'KYC/Tax ID check in progress',
    kyc_mismatch: 'KYC/Tax ID mismatch',
    kyc_needs_review: 'KYC/Tax ID awaiting confirmation',
    missing_followup_termination: 'No completed termination envelope linked',
    deposit_missing_proof: 'Missing VietQR deposit transfer proof',
    core_evidence_restricted: 'Some core evidence files are restricted',
  },
};

const GATE_LABELS: Readonly<Record<'vi' | 'en', Readonly<Record<AccountingGateKey, string>>>> = {
  vi: {
    sealed_certified: 'Hoàn tất ký & niêm phong chứng thư',
    value_formula: 'Xác nhận giá trị & khớp công thức',
    kyc_mst: 'Đối chiếu ĐKKD/MST đối tác',
    deposit_proof: 'Ảnh chứng từ đặt cọc VietQR',
    acceptance_linked: 'Liên kết nghiệm thu / thanh lý',
  },
  en: {
    sealed_certified: 'Signed & SHA-256 certified',
    value_formula: 'Value confirmed & formula matched',
    kyc_mst: 'Counterparty Tax ID/KYC verified',
    deposit_proof: 'VietQR deposit proof attached',
    acceptance_linked: 'Acceptance / termination linked',
  },
};

const KYC_LABELS: Readonly<Record<'vi' | 'en', Readonly<Record<string, string>>>> = {
  vi: {
    matched: 'ĐKKD/MST khớp',
    pending: 'Đang kiểm tra',
    mismatch: 'Không khớp',
    needs_review: 'Chờ xác nhận',
  },
  en: {
    matched: 'Matched',
    pending: 'Pending',
    mismatch: 'Mismatch',
    needs_review: 'Needs review',
  },
};

const STATUS_LABELS: Readonly<Record<'vi' | 'en', Readonly<Record<string, string>>>> = {
  vi: {
    draft: 'Nháp',
    sent: 'Đã gửi',
    in_progress: 'Đang ký',
    completed: 'Hoàn tất',
    declined: 'Từ chối',
    voided: 'Đã hủy',
    expired: 'Hết hạn',
  },
  en: {
    draft: 'Draft',
    sent: 'Sent',
    in_progress: 'In progress',
    completed: 'Completed',
    declined: 'Declined',
    voided: 'Voided',
    expired: 'Expired',
  },
};

const SEAL_STATUS_LABELS: Readonly<Record<'vi' | 'en', Readonly<Record<string, string>>>> = {
  vi: {
    sealed: 'Đã niêm phong',
    pending: 'Đang niêm phong',
    failed: 'Niêm phong lỗi',
  },
  en: {
    sealed: 'Sealed',
    pending: 'Sealing pending',
    failed: 'Sealing failed',
  },
};

function describeItemGaps(item: SignDossierEnvelopeReadiness, locale: 'vi' | 'en'): string[] {
  if (item.issues.length > 0) {
    return item.issues.map((issue) => ISSUE_LABELS[locale][issue.code] ?? issue.detail);
  }
  return item.missingItems;
}

function formatDateVietnamShort(iso: string | null): string {
  if (!iso) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso.trim())) {
    return iso.trim();
  }
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) {
    return iso.slice(0, 10);
  }
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(dt);
}

function formatGeneratedAtVietnam(iso?: string): string {
  const dt = iso ? new Date(iso) : new Date();
  if (Number.isNaN(dt.getTime())) return iso ?? '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(dt);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')} ICT`;
}

const TAX_PIECE_LABELS: Readonly<Record<'vi' | 'en', Readonly<Record<SignDossierTaxAuditPiece, string>>>> = {
  vi: {
    contract: 'Hợp đồng',
    acceptance: 'Biên bản nghiệm thu',
    invoice: 'Hóa đơn VAT / Phiếu chi',
    bank_proof: 'Chứng từ ngân hàng',
  },
  en: {
    contract: 'Contract',
    acceptance: 'Acceptance',
    invoice: 'VAT E-Invoice / Bill',
    bank_proof: 'Bank proof',
  },
};

export type TaxAuditMatrixFilter = 'all' | 'incomplete_4' | SignDossierTaxAuditPiece;

export interface TaxAuditFilterCounts {
  all: number;
  incomplete_4: number;
  contract: number;
  acceptance: number;
  invoice: number;
  bank_proof: number;
}

export function computeTaxAuditFilterCounts(
  items: readonly SignDossierEnvelopeReadiness[],
): TaxAuditFilterCounts {
  const counts: TaxAuditFilterCounts = {
    all: items.length,
    incomplete_4: 0,
    contract: 0,
    acceptance: 0,
    invoice: 0,
    bank_proof: 0,
  };
  for (const item of items) {
    const m = item.taxAuditMatrix;
    if (!m || !m.applicable) continue;
    if (!m.isComplete) counts.incomplete_4 += 1;
    if (m.contract.status === 'missing') counts.contract += 1;
    if (m.acceptance.status === 'missing') counts.acceptance += 1;
    if (m.invoice.status === 'missing') counts.invoice += 1;
    if (m.bankProof.status === 'missing') counts.bank_proof += 1;
  }
  return counts;
}

export function filterEnvelopesByTaxAuditFilter(
  items: readonly SignDossierEnvelopeReadiness[],
  filter: TaxAuditMatrixFilter,
): SignDossierEnvelopeReadiness[] {
  if (filter === 'all') return [...items];
  return items.filter((item) => {
    const m = item.taxAuditMatrix;
    if (!m || !m.applicable) return false;
    if (filter === 'incomplete_4') return !m.isComplete;
    return m.missingPieces.includes(filter);
  });
}

function formatTaxPieceLabel(
  piece: SignDossierTaxAuditPieceItem | undefined,
  locale: 'vi' | 'en',
): string {
  if (!piece || piece.status === 'not_applicable') {
    return locale === 'en' ? 'N/A' : 'Không áp dụng';
  }
  if (piece.status === 'present') {
    return locale === 'en' ? 'Present' : 'Có';
  }
  if (piece.source === 'post_seal_sales_invoice_draft') {
    return locale === 'en' ? 'Missing (draft)' : 'Thiếu (nháp)';
  }
  if (piece.source === 'post_seal_expense_bill_unverified') {
    return locale === 'en' ? 'Missing (bill ref unverified)' : 'Thiếu (chưa xác minh phiếu chi)';
  }
  if (piece.source === 'paid_installment_unverified') {
    return locale === 'en' ? 'Missing (paid, no file)' : 'Thiếu (đã ghi thu, chưa có tệp)';
  }
  if (
    piece.source === 'attachment_invoice_unverified' ||
    piece.source === 'attachment_bank_proof_unverified'
  ) {
    return locale === 'en' ? 'Missing (unverified file)' : 'Thiếu (tệp chưa xác minh)';
  }
  return locale === 'en' ? 'Missing' : 'Thiếu';
}

export function buildAccountingHandoverCsv(
  readiness: Pick<SignDossierReadinessResult, 'items'>,
  periodLabel: string,
  locale: 'vi' | 'en',
): string {
  const headers =
    locale === 'en'
      ? [
          'Accounting Period',
          'Certificate Code',
          'Contract Title',
          'Source',
          'Signing Status',
          'Seal Status',
          'Counterparty',
          'Tax ID (MST)',
          'Contract Value',
          'Currency',
          'Formula Total',
          'Deposit Amount',
          'Deposit Proof',
          'KYC/MST Status',
          'Acceptance / Termination',
          'Effective Date',
          'Expiry Date',
          'Completed Date',
          'Readiness',
          'Missing Items',
          'Tax Audit (4/4)',
          'Tax: Contract',
          'Tax: Acceptance',
          'Tax: VAT Invoice / Bill',
          'Tax: Bank Proof',
          'Tax: Missing Pieces',
        ]
      : [
          'Kỳ kế toán',
          'Mã chứng chỉ',
          'Tên hợp đồng',
          'Nguồn hồ sơ',
          'Trạng thái ký',
          'Niêm phong',
          'Đối tác',
          'Mã số thuế (MST)',
          'Giá trị hợp đồng',
          'Tiền tệ',
          'Tổng ô công thức',
          'Tiền đặt cọc',
          'Chứng từ đặt cọc',
          'Đối chiếu ĐKKD/MST',
          'Nghiệm thu / Thanh lý',
          'Ngày hiệu lực',
          'Ngày hết hạn',
          'Ngày hoàn tất',
          'Mức độ sẵn sàng',
          'Hạng mục cần bổ sung',
          'Hồ sơ thuế (4/4)',
          'Thuế: Hợp đồng',
          'Thuế: Nghiệm thu',
          'Thuế: Hóa đơn VAT / Phiếu chi',
          'Thuế: Chứng từ ngân hàng',
          'Thuế: Hạng mục thiếu',
        ];

  const yesText = locale === 'en' ? 'Attached' : 'Đã đính kèm';
  const missingText = locale === 'en' ? 'Missing' : 'Chưa có';
  const naText = locale === 'en' ? 'N/A' : 'Không áp dụng';
  const linkedText = locale === 'en' ? 'Linked' : 'Đã liên kết';

  const lines: string[] = [headers.map(encodeCsvCell).join(',')];

  for (const item of readiness.items) {
    const sourceLabel = SOURCE_LABELS[locale][item.sourceKind] ?? item.sourceKind;
    const statusLabel = STATUS_LABELS[locale][item.status] ?? item.status;
    const sealLabel = item.sealStatus
      ? (SEAL_STATUS_LABELS[locale][item.sealStatus] ?? item.sealStatus)
      : item.sourceKind === 'external_archived'
        ? naText
        : missingText;
    const depositProofLabel = requiresDepositCheck(item)
      ? item.hasDepositProof
        ? yesText
        : missingText
      : naText;
    const kycLabel = item.kycStatus
      ? (KYC_LABELS[locale][item.kycStatus] ?? item.kycStatus)
      : item.sourceKind === 'hr_contract' || item.sourceKind === 'meeting_minutes'
        ? naText
        : missingText;
    const followupLabel = item.hasChildFollowup
      ? linkedText
      : hasIssueCode(item, 'missing_followup_termination')
        ? missingText
        : naText;
    const readinessLabel = READINESS_LABELS[locale][item.readinessStatus] ?? item.readinessStatus;
    const gapsText = describeItemGaps(item, locale).join('; ');
    const matrix = item.taxAuditMatrix;
    const taxScore =
      matrix && matrix.applicable
        ? locale === 'en'
          ? `${matrix.completeCount} of ${matrix.totalCount}`
          : `${matrix.completeCount} trên ${matrix.totalCount}`
        : naText;
    const taxMissing =
      matrix && matrix.applicable
        ? matrix.missingPieces.map((p) => TAX_PIECE_LABELS[locale][p]).join('; ')
        : '';

    const row = [
      periodLabel,
      item.certificateCode ?? '',
      item.title,
      sourceLabel,
      statusLabel,
      sealLabel,
      item.counterpartyName ?? '',
      item.taxCode ?? '',
      item.contractValue ?? '',
      item.currency,
      item.formulaTotal ?? '',
      item.depositAmount ?? '',
      depositProofLabel,
      kycLabel,
      followupLabel,
      item.effectiveDate ?? '',
      item.expiryDate ?? '',
      formatDateVietnamShort(item.completedAt),
      readinessLabel,
      gapsText,
      taxScore,
      formatTaxPieceLabel(matrix?.contract, locale),
      formatTaxPieceLabel(matrix?.acceptance, locale),
      formatTaxPieceLabel(matrix?.invoice, locale),
      formatTaxPieceLabel(matrix?.bankProof, locale),
      taxMissing,
    ];
    lines.push(row.map(encodeCsvCell).join(','));
  }

  return `${ACCOUNTING_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export function buildAccountingHandoverMinutesHtml(
  input: AccountingHandoverMinutesInput,
): string {
  const { readiness, summary, orgLabel, periodLabel, locale, vySummaryLines, generatedAtIso } =
    input;
  const isEn = locale === 'en';
  const lang = isEn ? 'en' : 'vi';
  const generatedAt = formatGeneratedAtVietnam(generatedAtIso);

  const docTitle = isEn
    ? `Quarterly Contract Accounting Handover Minutes - ${periodLabel}`
    : `Biên bản bàn giao hồ sơ hợp đồng ${periodLabel}`;

  const labels = isEn
    ? {
        period: 'Accounting period',
        generatedAt: 'Prepared at',
        matched: 'Total matched contracts',
        truncatedNotice:
          'This view is capped at the maximum export limit. Narrow your date range or search filter before final handover.',
        sectionSummary: '1. Period summary and totals',
        metricTotal: 'Contracts in pack',
        metricReady: 'Ready for accounting',
        metricMissing: 'Pending follow-up',
        metricScore: 'Completeness rate',
        currencyHeading: 'Confirmed contract value by currency',
        noCurrencyTotals: 'No confirmed contract values recorded in this period.',
        sourceHeading: 'Source breakdown',
        sourceCrm: 'CRM',
        sourceProject: 'Project acceptance',
        sourcePaper: 'Archived paper',
        sourceStandalone: 'Standalone',
        sourceOther: 'Other',
        sectionScorecard: '2. SME accounting completeness scorecard',
        colGate: 'Accounting control gate',
        colPassed: 'Passed / Applicable',
        colRate: 'Rate',
        gateNa: 'Not applicable',
        sectionLedger: '3. Contract handover ledger',
        colNo: 'No.',
        colContract: 'Contract / Certificate',
        colCounterparty: 'Counterparty / Tax ID',
        colSource: 'Source',
        colValue: 'Confirmed value',
        colCompleted: 'Completed',
        colReadiness: 'Readiness',
        emptyLedger: 'No contracts match this accounting period.',
        sectionChecklist: '4. Missing-items action checklist',
        allComplete: 'All contracts in this period passed deterministic accounting readiness checks.',
        sectionVy: '5. Vy readiness notes (AI advisory)',
        vyDisclaimer:
          'Generated by Vy as advisory context. Accountants verify source documents before booking.',
        sigPrepared: 'Prepared by',
        sigAccountant: 'Chief Accountant',
        sigDirector: 'Director',
        sigSub: '(Signature and full name)',
      }
    : {
        period: 'Kỳ kế toán',
        generatedAt: 'Thời điểm lập',
        matched: 'Tổng hồ sơ khớp bộ lọc',
        truncatedNotice:
          'Danh sách đang chạm giới hạn hiển thị tối đa. Vui lòng thu hẹp khoảng ngày hoặc từ khóa trước khi bàn giao chính thức.',
        sectionSummary: '1. Tổng hợp kỳ bàn giao và giá trị hợp đồng',
        metricTotal: 'Tổng hợp đồng bàn giao',
        metricReady: 'Đạt chuẩn bàn giao',
        metricMissing: 'Cần bổ sung chứng từ',
        metricScore: 'Tỷ lệ hoàn thiện',
        currencyHeading: 'Tổng giá trị hợp đồng đã xác nhận theo tiền tệ',
        noCurrencyTotals: 'Chưa có hợp đồng nào xác nhận giá trị trong kỳ này.',
        sourceHeading: 'Phân loại theo nguồn hồ sơ',
        sourceCrm: 'CRM',
        sourceProject: 'Nghiệm thu dự án',
        sourcePaper: 'Bản giấy lưu trữ',
        sourceStandalone: 'Độc lập',
        sourceOther: 'Khác',
        sectionScorecard: '2. Bảng chấm điểm đầy đủ chứng từ kế toán',
        colGate: 'Tiêu chí kiểm soát kế toán',
        colPassed: 'Đạt / Áp dụng',
        colRate: 'Tỷ lệ',
        gateNa: 'Không áp dụng',
        sectionLedger: '3. Bảng kê chi tiết hồ sơ hợp đồng bàn giao',
        colNo: 'STT',
        colContract: 'Hợp đồng / Mã chứng chỉ',
        colCounterparty: 'Đối tác / MST',
        colSource: 'Nguồn',
        colValue: 'Giá trị xác nhận',
        colCompleted: 'Ngày ký xong',
        colReadiness: 'Sẵn sàng',
        emptyLedger: 'Không có hợp đồng nào trong kỳ kế toán này.',
        sectionChecklist: '4. Danh mục hạng mục cần bổ sung trước khóa sổ',
        allComplete:
          'Toàn bộ hợp đồng trong kỳ đã vượt qua kiểm tra đầy đủ chứng từ kế toán.',
        sectionVy: '5. Ghi chú rà soát từ Vy (tham khảo)',
        vyDisclaimer:
          'Nội dung tóm tắt do Vy đề xuất mang tính tham khảo; kế toán đối chiếu chứng từ gốc trước khi hạch toán.',
        sigPrepared: 'Người lập biểu',
        sigAccountant: 'Kế toán trưởng',
        sigDirector: 'Giám đốc',
        sigSub: '(Ký, ghi rõ họ tên)',
      };

  const currencyRowsHtml =
    summary.currencyTotals.length === 0
      ? `<p class="muted">${escapeHtml(labels.noCurrencyTotals)}</p>`
      : `<div class="chips">${summary.currencyTotals
          .map(
            (entry) =>
              `<div class="chip"><span class="chip-val num">${escapeHtml(
                formatDecimalAmount(entry.total, entry.currency, locale),
              )}</span> <span class="muted">(${escapeHtml(String(entry.count))})</span></div>`,
          )
          .join('')}</div>`;

  const sourceParts = [
    `${labels.sourceCrm}: ${String(summary.sourceBreakdown.crm)}`,
    `${labels.sourceProject}: ${String(summary.sourceBreakdown.project)}`,
    `${labels.sourcePaper}: ${String(summary.sourceBreakdown.paper)}`,
    `${labels.sourceStandalone}: ${String(summary.sourceBreakdown.standalone)}`,
    `${labels.sourceOther}: ${String(summary.sourceBreakdown.other)}`,
  ];

  const gateRowsHtml = summary.gates
    .map((gate) => {
      const gateName = GATE_LABELS[locale][gate.key];
      const ratioText =
        gate.total === 0 ? labels.gateNa : `${String(gate.passed)}/${String(gate.total)}`;
      const rateText = gate.total === 0 ? '-' : `${String(gate.pct)}%`;
      return `<tr>
  <td>${escapeHtml(gateName)}</td>
  <td class="num">${escapeHtml(ratioText)}</td>
  <td class="num">${escapeHtml(rateText)}</td>
</tr>`;
    })
    .join('\n');

  const ledgerRowsHtml =
    readiness.items.length === 0
      ? `<tr><td colspan="7" class="empty">${escapeHtml(labels.emptyLedger)}</td></tr>`
      : readiness.items
          .map((item, idx) => {
            const sourceLabel = SOURCE_LABELS[locale][item.sourceKind] ?? item.sourceKind;
            const readinessLabel =
              READINESS_LABELS[locale][item.readinessStatus] ?? item.readinessStatus;
            const amountText = item.contractValue
              ? formatDecimalAmount(item.contractValue, item.currency, locale)
              : '-';
            const completedText = formatDateVietnamShort(item.completedAt) || '-';
            const certHtml = item.certificateCode
              ? `<div class="mono muted">${escapeHtml(item.certificateCode)}</div>`
              : '';
            const taxHtml = item.taxCode
              ? `<div class="mono muted">${escapeHtml(item.taxCode)}</div>`
              : '';
            return `<tr>
  <td class="num">${String(idx + 1)}</td>
  <td><div><strong>${escapeHtml(item.title)}</strong></div>${certHtml}</td>
  <td><div>${escapeHtml(item.counterpartyName ?? '-')}</div>${taxHtml}</td>
  <td>${escapeHtml(sourceLabel)}</td>
  <td class="num">${escapeHtml(amountText)}</td>
  <td class="num">${escapeHtml(completedText)}</td>
  <td>${escapeHtml(readinessLabel)}</td>
</tr>`;
          })
          .join('\n');

  const missingEntries = readiness.items
    .map((item) => ({ item, gaps: describeItemGaps(item, locale) }))
    .filter((entry) => entry.gaps.length > 0);

  const checklistHtml =
    missingEntries.length === 0
      ? `<p class="muted">${escapeHtml(labels.allComplete)}</p>`
      : `<ul class="checklist">${missingEntries
          .map(({ item, gaps }) => {
            const codePrefix = item.certificateCode ? `[${item.certificateCode}] ` : '';
            return `<li><strong>${escapeHtml(codePrefix + item.title)}</strong>: ${escapeHtml(
              gaps.join('; '),
            )}</li>`;
          })
          .join('\n')}</ul>`;

  const cleanVyLines = (vySummaryLines ?? []).map((line) => line.trim()).filter(Boolean);
  const vySectionHtml =
    cleanVyLines.length > 0
      ? `<section class="vy-box">
  <h2>${escapeHtml(labels.sectionVy)}</h2>
  <p class="muted">${escapeHtml(labels.vyDisclaimer)}</p>
  <ul class="checklist">${cleanVyLines
    .map((line) => `<li>${escapeHtml(line)}</li>`)
    .join('\n')}</ul>
</section>`
      : '';

  const truncatedHtml = readiness.truncated
    ? `<div class="warn-box">${escapeHtml(labels.truncatedNotice)}</div>`
    : '';

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(docTitle)}</title>
<style>
@page { size: A4 portrait; margin: 14mm; }
* { box-sizing: border-box; }
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: CanvasText; background: Canvas; margin: 0; padding: 20px; font-size: 12px; line-height: 1.45; }
.header { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; border-bottom: 2px solid currentColor; padding-bottom: 12px; margin-bottom: 16px; }
.org { font-size: 13px; font-weight: 600; opacity: 0.85; }
h1 { margin: 4px 0 0; font-size: 17px; font-weight: 700; }
.meta { text-align: right; font-size: 12px; opacity: 0.8; white-space: nowrap; }
h2 { font-size: 13px; font-weight: 700; margin: 16px 0 8px; }
.kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; margin-bottom: 12px; }
.kpi { border: 1px solid color-mix(in srgb, currentColor 22%, transparent); border-radius: 6px; padding: 8px 10px; }
.kpi-label { font-size: 12px; opacity: 0.72; }
.kpi-value { font-size: 15px; font-weight: 700; margin-top: 2px; font-variant-numeric: tabular-nums; }
.sub-block { margin-bottom: 10px; }
.sub-label { font-size: 12px; font-weight: 600; margin-bottom: 4px; }
.chips { display: flex; flex-wrap: wrap; gap: 8px; }
.chip { border: 1px solid color-mix(in srgb, currentColor 22%, transparent); border-radius: 4px; padding: 4px 8px; }
.chip-val { font-weight: 700; }
.muted { opacity: 0.72; }
.num { font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
table { width: 100%; border-collapse: collapse; margin-top: 6px; }
th, td { border: 1px solid color-mix(in srgb, currentColor 22%, transparent); padding: 6px 8px; text-align: left; vertical-align: top; }
th { background: color-mix(in srgb, currentColor 6%, transparent); font-weight: 600; font-size: 12px; }
td.empty { text-align: center; opacity: 0.65; padding: 14px; }
.checklist { margin: 6px 0 0; padding-left: 18px; }
.checklist li { margin-bottom: 4px; }
.warn-box { border: 1px solid currentColor; border-radius: 6px; padding: 8px 10px; margin-bottom: 12px; font-weight: 600; }
.vy-box { border: 1px dashed color-mix(in srgb, currentColor 35%, transparent); border-radius: 6px; padding: 10px 12px; margin-top: 14px; }
.vy-box h2 { margin-top: 0; }
.signatures { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; margin-top: 28px; text-align: center; page-break-inside: avoid; }
.sig-title { font-weight: 700; font-size: 12px; }
.sig-sub { font-size: 12px; opacity: 0.72; margin-top: 2px; margin-bottom: 56px; }
@media print { body { padding: 0; } }
</style>
</head>
<body>
<div class="header">
  <div>
    <div class="org">${escapeHtml(orgLabel)}</div>
    <h1>${escapeHtml(docTitle)}</h1>
  </div>
  <div class="meta">
    <div>${escapeHtml(labels.period)}: <strong>${escapeHtml(periodLabel)}</strong></div>
    <div>${escapeHtml(labels.generatedAt)}: <span class="num">${escapeHtml(generatedAt)}</span></div>
    <div>${escapeHtml(labels.matched)}: <span class="num">${escapeHtml(String(readiness.totalMatched))}</span></div>
  </div>
</div>

${truncatedHtml}

<h2>${escapeHtml(labels.sectionSummary)}</h2>
<div class="kpis">
  <div class="kpi"><div class="kpi-label">${escapeHtml(labels.metricTotal)}</div><div class="kpi-value">${escapeHtml(String(summary.totalContracts))}</div></div>
  <div class="kpi"><div class="kpi-label">${escapeHtml(labels.metricReady)}</div><div class="kpi-value">${escapeHtml(String(summary.readyCount))}</div></div>
  <div class="kpi"><div class="kpi-label">${escapeHtml(labels.metricMissing)}</div><div class="kpi-value">${escapeHtml(String(summary.missingCount))}</div></div>
  <div class="kpi"><div class="kpi-label">${escapeHtml(labels.metricScore)}</div><div class="kpi-value">${escapeHtml(String(summary.overallPct))}%</div></div>
</div>

<div class="sub-block">
  <div class="sub-label">${escapeHtml(labels.currencyHeading)}</div>
  ${currencyRowsHtml}
</div>

<div class="sub-block">
  <div class="sub-label">${escapeHtml(labels.sourceHeading)}</div>
  <div class="muted">${escapeHtml(sourceParts.join(' | '))}</div>
</div>

<h2>${escapeHtml(labels.sectionScorecard)}</h2>
<table>
<thead>
<tr>
  <th>${escapeHtml(labels.colGate)}</th>
  <th class="num">${escapeHtml(labels.colPassed)}</th>
  <th class="num">${escapeHtml(labels.colRate)}</th>
</tr>
</thead>
<tbody>
${gateRowsHtml}
</tbody>
</table>

<h2>${escapeHtml(labels.sectionLedger)}</h2>
<table>
<thead>
<tr>
  <th class="num">${escapeHtml(labels.colNo)}</th>
  <th>${escapeHtml(labels.colContract)}</th>
  <th>${escapeHtml(labels.colCounterparty)}</th>
  <th>${escapeHtml(labels.colSource)}</th>
  <th class="num">${escapeHtml(labels.colValue)}</th>
  <th class="num">${escapeHtml(labels.colCompleted)}</th>
  <th>${escapeHtml(labels.colReadiness)}</th>
</tr>
</thead>
<tbody>
${ledgerRowsHtml}
</tbody>
</table>

<h2>${escapeHtml(labels.sectionChecklist)}</h2>
${checklistHtml}

${vySectionHtml}

<div class="signatures">
  <div>
    <div class="sig-title">${escapeHtml(labels.sigPrepared)}</div>
    <div class="sig-sub">${escapeHtml(labels.sigSub)}</div>
  </div>
  <div>
    <div class="sig-title">${escapeHtml(labels.sigAccountant)}</div>
    <div class="sig-sub">${escapeHtml(labels.sigSub)}</div>
  </div>
  <div>
    <div class="sig-title">${escapeHtml(labels.sigDirector)}</div>
    <div class="sig-sub">${escapeHtml(labels.sigSub)}</div>
  </div>
</div>
</body>
</html>`;
}
