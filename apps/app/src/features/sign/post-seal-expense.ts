// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic Vendor Bill / Lease Payable (AP) & individual payout PIT review (Decree 253/2026/ND-CP, Art. 50.2, #13153)
// post-seal handoff helpers for Ludy eSign Wave 54B (#13040).
// Zero React imports, zero network calls, 100% AI-off deterministic, exact decimal.js (@ludy/l10n-vn) math.
import {
  TASK_CHECKLIST_STEP_MAX,
  TASK_CHECKLIST_STEPS_MAX,
  type SignEnvelopeObligationRecordContract,
  type SignKycAttachmentSlotContract,
  type SignPostSealContractDirection,
  type TaskChecklistStep,
} from '@ludy/kernel-contract';
import { Decimal, parseTaxCode, type TaxCodeKind } from '@ludy/l10n-vn';
import { taskDueFromDay } from '../../lib/agents.ts';
import type { SignObligationTaskInput, SignObligationTaskLocale } from '../../lib/sign-obligation-tasks.ts';
import { computeSuggestedDueDateIso } from '../../lib/sign-pricing-invoice.ts';

// Decree 253/2026/ND-CP, Art. 50(2): resident individual, no labor contract or one under 3 months, paid salary,
// remuneration or similar. 10% is withheld from VND 5,000,000 per payout; below that only when the individual asks.
export const VN_FREELANCER_PIT_THRESHOLD_VND = '5000000';
export const VN_FREELANCER_PIT_RATE = '0.10';
export const VN_FREELANCER_PIT_LEGAL_REF = '253/2026/NĐ-CP' as const;
// Art. 69(1): in force from this day. Art. 69(1)(a) and 70(2): the wage rules cover the whole 2026 tax period, but tax
// already declared for January to June 2026 is adjusted in the annual finalization, never recomputed per payout.
export const VN_FREELANCER_PIT_EFFECTIVE_FROM = '2026-07-01';
export const VN_FREELANCER_PIT_TRANSITION_FROM = '2026-01-01';

export type PostSealExpenseContractKind = 'freelancer_contract' | 'office_lease' | 'vendor_contract';

export interface PostSealExpenseKindDetection {
  readonly kind: PostSealExpenseContractKind;
  readonly isIndividualContractor: boolean;
  readonly detectedCccd: boolean;
  readonly isRecurringRentOrRetainer: boolean;
}

// What the accountant says the payout is. A freelancer title or a CCCD never decides this on its own.
export type FreelancerPitClassification =
  | 'unknown'
  | 'resident_service'
  | 'employment_3_months_plus'
  | 'nonresident'
  | 'individual_business';

export type FreelancerPitElection = 'none' | 'individual_request' | 'valid_commitment';

export interface FreelancerPitFacts {
  readonly classification: FreelancerPitClassification;
  readonly election: FreelancerPitElection;
  // The amount of this one payout, never the contract total.
  readonly payoutAmount: string | null;
  // The day the income is paid (YYYY-MM-DD).
  readonly payoutDate: string | null;
}

export type FreelancerPitStatus = 'withhold' | 'no_withholding' | 'review_required' | 'not_applicable';

export type FreelancerPitReason =
  | 'mandatory'
  | 'individual_request'
  | 'below_threshold'
  | 'valid_commitment'
  | 'unknown_classification'
  | 'employment_3_months_plus'
  | 'nonresident'
  | 'individual_business'
  | 'non_vnd'
  | 'missing_payout_date'
  | 'prior_period'
  | 'transition_period'
  | 'missing_amount'
  | 'not_individual';

// The three amounts are set only for 'withhold' and 'no_withholding', and gross = withholding + net.
export interface FreelancerPitPreview {
  readonly status: FreelancerPitStatus;
  readonly reason: FreelancerPitReason;
  readonly thresholdVnd: string;
  readonly ratePercent: '10';
  readonly grossVnd: string | null;
  readonly pitWithholdingVnd: string | null;
  readonly netTransferVnd: string | null;
  // The day the accountant entered, when it was read and is a real day.
  readonly payoutDate: string | null;
  readonly legalRef: typeof VN_FREELANCER_PIT_LEGAL_REF;
}

export interface PostSealExpensePrefill {
  readonly vendorName: string | null;
  readonly vendorTaxCode: string | null;
  readonly vendorTaxCodeKind: TaxCodeKind | null;
  readonly amount: string | null;
  readonly currency: string;
  // The payout day the accountant entered, else the first contract date.
  readonly paymentDueDate: string | null;
  readonly contractKind: PostSealExpenseContractKind;
  readonly isIndividualContractor: boolean;
  readonly detectedCccd: boolean;
  readonly isRecurringRentOrRetainer: boolean;
  readonly pitPreview: FreelancerPitPreview;
  readonly deterministicVoucherMemo: string;
  readonly accountingEntryHint: string;
}

const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const POSITIVE_DECIMAL_RE = /^\d+(?:\.\d+)?$/;
const TASK_TITLE_MAX = 300;
const TASK_DESCRIPTION_MAX = 10_000;

// Explicit individual-service keywords (valid even with a 10-digit personal MST when vendor is not an org).
const EXPLICIT_INDIVIDUAL_PATTERNS = [
  /\bfreelance(?:r)?\b/,
  /\bcong tac vien\b/,
  /\bctv\b/,
  /\bdich vu ca nhan\b/,
  /\bindividual contractor\b/,
  /\bchuyen gia doc lap\b/,
];

// Ambiguous contractor/outsourcing keywords that can apply to corporate IT/construction vendors;
// when a 10-digit MST is present, require a name-matched CCCD to classify as an individual freelancer.
const AMBIGUOUS_CONTRACTOR_PATTERNS = [/\bthue ngoai\b/, /\bcontractor\b/, /\bkhoan viec\b/];

// Direction is already 'expense' here, so both "Hợp đồng thuê văn phòng" and
// "Hợp đồng cho thuê văn phòng" represent a lease the org is paying for.
// Unambiguous premises lease phrases take precedence over freelancer keywords.
const UNAMBIGUOUS_LEASE_PATTERNS = [
  /\bthue van phong\b/,
  /\bthue mat bang\b/,
  /\bthue kho\b/,
  /\boffice lease\b/,
  /\blease\b/,
  /\brent(?:al)?\b/,
];

// Shorter Vietnamese premises phrases checked AFTER explicit individual keywords, excluding
// person/role nouns ("thuê nhà thầu/thiết kế/tư vấn/báo...", "thuê phóng viên").
const AMBIGUOUS_LEASE_PATTERNS = [
  /\bthue nha\b(?! (?:thau|cung cap|thiet ke|tu van|phat trien|bao|van|tho|san xuat|phan phoi|dau tu)\b)/,
  /\bthue phong\b(?! vien\b)/,
];

const RECURRING_PAYMENT_PATTERNS = [
  /\bretainer\b/,
  /\bhang thang\b/,
  /\bdinh ky\b/,
  /\bmonthly\b/,
  /\brecurring\b/,
  /\bbao tri\b/,
  /\bmaintenance\b/,
];

// Avoid matching bare "thue" (which folds both "thuê" rent and "thuế" tax) or "thuế nhà thầu".
const PAYMENT_OBLIGATION_PATTERNS = [
  /\bthanh toan\b/,
  /\btra tien\b/,
  /\bchuyen khoan\b/,
  /\bpayment\b/,
  /\brent\b/,
  /\btien thue\b/,
  /\bthue (?:van phong|mat bang|kho|phong)\b/,
  /\bthue nha\b(?! (?:thau|cung cap)\b)/,
  /\bfee\b/,
  /\bphi\b/,
];

// Enterprises, branches, and household businesses (HKD) are never subject to the individual 10% PIT withholding.
const ORGANIZATION_NAME_PATTERNS = [
  /\bcong ty\b/,
  /\bcty\b/,
  /\btnhh\b/,
  /\bco phan\b/,
  /\bdoanh nghiep\b/,
  /\btap doan\b/,
  /\bchi nhanh\b/,
  /\bvan phong dai dien\b/,
  /\bhop tac xa\b/,
  /\bhtx\b/,
  /\bho kinh doanh\b/,
  /\bhkd\b/,
  /\bcompany\b/,
  /\bcorp(?:oration)?\b/,
  /\bltd\b/,
  /\bllc\b/,
  /\bjsc\b/,
  /\binc\b/,
  /\bpte\b/,
  /\benterprise\b/,
];

function foldText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0111/g, 'd')
    .replace(/\u0110/g, 'D')
    .toLowerCase();
}

function truncateText(value: string, max: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, Math.max(1, max - 3)).trimEnd()}...`;
}

function parsePositiveDecimal(raw: string | null | undefined): InstanceType<typeof Decimal> | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/\s+/g, '');
  if (!POSITIVE_DECIMAL_RE.test(cleaned)) return null;
  try {
    const value = new Decimal(cleaned);
    if (!value.isFinite() || value.lte(0)) return null;
    return value;
  } catch {
    return null;
  }
}

export function isOrganizationVendorName(vendorName: string | null | undefined): boolean {
  if (typeof vendorName !== 'string' || !vendorName.trim()) return false;
  const folded = foldText(vendorName);
  return ORGANIZATION_NAME_PATTERNS.some((re) => re.test(folded));
}

function normalizeComparableName(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  return foldText(value).replace(/\s+/g, ' ').trim();
}

function isKycEntityCompatible(
  vendorName: string | null | undefined,
  kycExpectedEntityName: string | null | undefined,
): boolean {
  const cleanVendor = normalizeComparableName(vendorName);
  const cleanKyc = normalizeComparableName(kycExpectedEntityName);
  if (!cleanVendor || !cleanKyc) return true;
  return cleanVendor === cleanKyc;
}

/**
 * For CCCD attachments, the kernel intentionally leaves expectedEntityName null unless explicitly set.
 * Require a positive diacritic-folded name match against vendorName (using expectedEntityName or, when null,
 * extractedSignerName / expectedSignerName / slot signerName) so our own director's or a corporate rep's
 * CCCD is never misattributed as the vendor's personal national ID.
 */
function isCccdKycOwnerMatch(
  vendorName: string | null | undefined,
  item: SignKycAttachmentSlotContract,
): boolean {
  if (item.check?.status !== 'matched') return false;
  if (item.check.findings.documentKind !== 'cccd') return false;
  const cleanVendor = normalizeComparableName(vendorName);
  if (!cleanVendor) return false;
  const candidate =
    item.check.findings.expectedEntityName?.trim() ||
    item.check.findings.extractedSignerName?.trim() ||
    item.check.findings.expectedSignerName?.trim() ||
    item.signerName?.trim() ||
    '';
  const cleanCandidate = normalizeComparableName(candidate);
  if (!cleanCandidate) return false;
  return cleanVendor === cleanCandidate;
}

/**
 * Strictly guards post-seal expense AP handoff:
 * - Only completed, sealed standalone envelopes with contractDirection === 'expense'
 * - Strictly excludes confidential hr_contract and meeting_minutes envelopes.
 */
export function isPostSealExpenseEligible(
  envelope: {
    status: string;
    sealStatus: string | null;
    sourceKind: string;
  },
  contractDirection: SignPostSealContractDirection,
): boolean {
  if (envelope.sourceKind === 'hr_contract' || envelope.sourceKind === 'meeting_minutes') {
    return false;
  }
  if (envelope.status !== 'completed' || envelope.sealStatus !== 'sealed') {
    return false;
  }
  if (envelope.sourceKind !== 'standalone') {
    return false;
  }
  return contractDirection === 'expense';
}

/**
 * Resolves the vendor's tax code (enterprise/personal 10/13-digit MST or 12-digit individual CCCD)
 * using @ludy/l10n-vn parseTaxCode. Prefers the first valid parsed MST/CCCD across candidates
 * before falling back to an unparsed raw string.
 * Matched KYC tax codes and extractedNationalIds (CCCD) are only used when the KYC entity name
 * is compatible with `vendorName`, and national IDs are skipped for organization/HKD vendors so a
 * company director's CCCD is never attributed as the company's tax code.
 */
export function resolveVendorTaxCode(input: {
  buyerTaxCode?: string | null | undefined;
  vendorName?: string | null | undefined;
  obligation: SignEnvelopeObligationRecordContract | null;
  kycItems?: readonly SignKycAttachmentSlotContract[] | undefined;
}): { taxCode: string | null; kind: TaxCodeKind | null } {
  const isOrgVendor = isOrganizationVendorName(input.vendorName);
  const candidates: Array<string | null | undefined> = [
    input.buyerTaxCode,
    input.obligation?.counterpartyTaxCode,
  ];
  for (const item of input.kycItems ?? []) {
    if (item.check?.status !== 'matched') continue;
    if (isKycEntityCompatible(input.vendorName, item.check.findings.expectedEntityName)) {
      candidates.push(item.check.findings.expectedTaxCode);
      for (const extracted of item.check.findings.extractedTaxCodes) {
        candidates.push(extracted);
      }
    }
    if (!isOrgVendor && isCccdKycOwnerMatch(input.vendorName, item)) {
      for (const nationalId of item.check.findings.extractedNationalIds) {
        candidates.push(nationalId);
      }
    }
  }

  let firstRawFallback: string | null = null;
  for (const raw of candidates) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) continue;
    const parsed = parseTaxCode(trimmed);
    if (parsed) {
      if (isOrgVendor && parsed.kind === 'individual') continue;
      return { taxCode: parsed.normalized, kind: parsed.kind };
    }
    if (firstRawFallback === null) {
      firstRawFallback = trimmed;
    }
  }
  return { taxCode: firstRawFallback, kind: null };
}

/**
 * Deterministically classifies an expense contract into freelancer_contract, office_lease,
 * or vendor_contract, and detects individual CCCD contractors & recurring rent/retainer terms.
 *
 * Rules:
 * - Organization / household business (HKD) names and 13-digit branch MSTs are never individual freelancers.
 * - A 10-digit MST can belong to either an enterprise or an individual in Vietnam; when the vendor name
 *   is NOT an organization and the contract title explicitly indicates a freelancer/contractor, it is
 *   classified as freelancer_contract so personal-MST freelancers still receive the PIT review.
 * - Real 12-digit CCCDs are read from parsed vendorTaxCode and matched, entity-compatible KYC
 *   `findings.extractedNationalIds` / `findings.extractedTaxCodes` (never from attachment labels alone).
 */
export function detectPostSealExpenseKind(input: {
  title: string;
  vendorName?: string | null | undefined;
  vendorTaxCode?: string | null | undefined;
  kycItems?: readonly SignKycAttachmentSlotContract[] | undefined;
}): PostSealExpenseKindDetection {
  const foldedTitle = foldText(input.title || '');
  const parsedTax = input.vendorTaxCode ? parseTaxCode(input.vendorTaxCode) : null;
  const isOrgOrBranch = parsedTax?.kind === 'branch' || isOrganizationVendorName(input.vendorName);

  const titleMatchesExplicitIndividual = EXPLICIT_INDIVIDUAL_PATTERNS.some((re) => re.test(foldedTitle));
  const titleMatchesAmbiguousContractor = AMBIGUOUS_CONTRACTOR_PATTERNS.some((re) => re.test(foldedTitle));
  const titleMatchesUnambiguousLease = UNAMBIGUOUS_LEASE_PATTERNS.some((re) => re.test(foldedTitle));
  const titleMatchesAmbiguousLease = AMBIGUOUS_LEASE_PATTERNS.some((re) => re.test(foldedTitle));
  const titleMatchesRecurring = RECURRING_PAYMENT_PATTERNS.some((re) => re.test(foldedTitle));

  let detectedCccd = !isOrgOrBranch && parsedTax?.kind === 'individual';
  const hasEnterpriseMst = parsedTax?.kind === 'enterprise';
  if (!detectedCccd && !isOrgOrBranch && input.kycItems && input.kycItems.length > 0) {
    for (const item of input.kycItems) {
      if (!isCccdKycOwnerMatch(input.vendorName, item)) continue;
      const nationalIds = item.check?.findings.extractedNationalIds ?? [];
      const extractedTaxCodes = item.check?.findings.extractedTaxCodes ?? [];
      if (
        nationalIds.some((id) => parseTaxCode(id)?.kind === 'individual') ||
        extractedTaxCodes.some((code) => parseTaxCode(code)?.kind === 'individual')
      ) {
        detectedCccd = true;
        break;
      }
    }
  }

  if (titleMatchesUnambiguousLease) {
    return {
      kind: 'office_lease',
      isIndividualContractor: false,
      detectedCccd,
      isRecurringRentOrRetainer: true,
    };
  }
  if (isOrgOrBranch) {
    if (titleMatchesAmbiguousLease) {
      return {
        kind: 'office_lease',
        isIndividualContractor: false,
        detectedCccd: false,
        isRecurringRentOrRetainer: true,
      };
    }
    return {
      kind: 'vendor_contract',
      isIndividualContractor: false,
      detectedCccd: false,
      isRecurringRentOrRetainer: titleMatchesRecurring,
    };
  }
  if (titleMatchesExplicitIndividual) {
    return {
      kind: 'freelancer_contract',
      isIndividualContractor: true,
      detectedCccd,
      isRecurringRentOrRetainer: titleMatchesRecurring,
    };
  }
  if (titleMatchesAmbiguousLease) {
    return {
      kind: 'office_lease',
      isIndividualContractor: false,
      detectedCccd,
      isRecurringRentOrRetainer: true,
    };
  }
  if (titleMatchesAmbiguousContractor && detectedCccd) {
    return {
      kind: 'freelancer_contract',
      isIndividualContractor: true,
      detectedCccd: true,
      isRecurringRentOrRetainer: titleMatchesRecurring,
    };
  }
  if (detectedCccd && !hasEnterpriseMst) {
    return {
      kind: 'freelancer_contract',
      isIndividualContractor: true,
      detectedCccd: true,
      isRecurringRentOrRetainer: titleMatchesRecurring,
    };
  }
  return {
    kind: 'vendor_contract',
    isIndividualContractor: false,
    detectedCccd,
    isRecurringRentOrRetainer: titleMatchesRecurring,
  };
}

function isIsoDay(value: string): boolean {
  if (!ISO_DAY_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/**
 * Previews the PIT withholding of ONE payout to an individual under Decree 253/2026/ND-CP, Art. 50(2).
 *
 * Only an accountant's explicit `resident_service` classification, with this payout's own amount and date, gives
 * figures. Everything else stays `review_required` with no figures. Exact Decimal arithmetic (ROUND_HALF_UP whole VND);
 * pitWithholdingVnd + netTransferVnd === grossVnd.
 */
export function computeFreelancerPitPreview(
  input: FreelancerPitFacts & {
    currency: string | null | undefined;
    isIndividualContractor: boolean;
  },
): FreelancerPitPreview {
  const enteredDay = input.payoutDate?.trim() ?? '';
  const day = input.classification === 'resident_service' && isIsoDay(enteredDay) ? enteredDay : null;
  const without = (status: FreelancerPitStatus, reason: FreelancerPitReason): FreelancerPitPreview => ({
    status,
    reason,
    thresholdVnd: VN_FREELANCER_PIT_THRESHOLD_VND,
    ratePercent: '10',
    grossVnd: null,
    pitWithholdingVnd: null,
    netTransferVnd: null,
    payoutDate: input.isIndividualContractor ? day : null,
    legalRef: VN_FREELANCER_PIT_LEGAL_REF,
  });

  if (!input.isIndividualContractor) return without('not_applicable', 'not_individual');
  if (input.classification === 'unknown') return without('review_required', 'unknown_classification');
  if (input.classification !== 'resident_service') return without('review_required', input.classification);

  const currency = (input.currency ?? 'VND').trim().toUpperCase() || 'VND';
  if (currency !== 'VND') return without('review_required', 'non_vnd');

  if (day === null) return without('review_required', 'missing_payout_date');
  if (day < VN_FREELANCER_PIT_TRANSITION_FROM) return without('review_required', 'prior_period');
  if (day < VN_FREELANCER_PIT_EFFECTIVE_FROM) return without('review_required', 'transition_period');

  const amount = parsePositiveDecimal(input.payoutAmount);
  if (!amount) return without('review_required', 'missing_amount');

  const gross = amount.toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  const settle = (reason: FreelancerPitReason, withhold: boolean): FreelancerPitPreview => {
    const pit = withhold
      ? gross.mul(new Decimal(VN_FREELANCER_PIT_RATE)).toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
      : new Decimal(0);
    return {
      ...without(withhold ? 'withhold' : 'no_withholding', reason),
      grossVnd: gross.toFixed(0),
      pitWithholdingVnd: pit.toFixed(0),
      netTransferVnd: gross.minus(pit).toFixed(0),
    };
  };

  if (input.election === 'valid_commitment') return settle('valid_commitment', false);
  if (gross.gte(new Decimal(VN_FREELANCER_PIT_THRESHOLD_VND))) return settle('mandatory', true);
  if (input.election === 'individual_request') return settle('individual_request', true);
  return settle('below_threshold', false);
}

const PIT_NOTES: Record<Exclude<FreelancerPitReason, 'not_individual'>, { vi: string; en: string }> = {
  mandatory: {
    vi: 'Lần chi từ 5.000.000 VND trở lên: khấu trừ 10% trước khi trả.',
    en: 'This payout is 5,000,000 VND or more: withhold 10% before paying.',
  },
  individual_request: {
    vi: 'Lần chi dưới 5.000.000 VND: khấu trừ 10% vì cá nhân yêu cầu.',
    en: 'This payout is below 5,000,000 VND: 10% is withheld because the individual asked for it.',
  },
  below_threshold: {
    vi: 'Lần chi dưới 5.000.000 VND: không bắt buộc khấu trừ, trừ khi cá nhân yêu cầu. Khoản này vẫn tính vào thu nhập cả năm của cá nhân.',
    en: 'This payout is below 5,000,000 VND: withholding is not mandatory unless the individual asks. It still counts toward their annual income.',
  },
  valid_commitment: {
    vi: 'Có bản cam kết hợp lệ: tạm thời chưa khấu trừ. Lưu bản cam kết và đưa khoản chi vào danh sách tổng hợp cuối năm nộp cơ quan thuế.',
    en: 'A valid commitment is on file: no withholding for now. Keep the commitment and include the payout in the year-end list for the tax office.',
  },
  unknown_classification: {
    vi: 'Kế toán cần xác định loại thu nhập, tình trạng cư trú và quan hệ lao động trước khi tính thuế.',
    en: 'An accountant must confirm the income type, residency and employment relationship before any tax is calculated.',
  },
  employment_3_months_plus: {
    vi: 'Hợp đồng lao động từ 3 tháng trở lên: khấu trừ theo biểu thuế lũy tiến từng phần, không áp dụng mức 10%.',
    en: 'Labor contract of 3 months or more: withholding follows the progressive tax schedule, not the 10% rate.',
  },
  nonresident: {
    vi: 'Cá nhân không cư trú có quy định khấu trừ riêng. Kế toán xác định mức thuế trước khi trả.',
    en: 'Nonresident individuals have separate withholding rules. An accountant must set the tax before payment.',
  },
  individual_business: {
    vi: 'Thu nhập kinh doanh hoặc cho thuê của cá nhân có quy định thuế riêng, không áp dụng mức 10% của tiền công, thù lao.',
    en: 'Individual business or rental income has its own tax rules; the 10% rate for wages and remuneration does not apply.',
  },
  non_vnd: {
    vi: 'Khoản chi không phải VND: kế toán quy đổi và xác định thuế.',
    en: 'This payout is not in VND: an accountant must convert it and determine the tax.',
  },
  missing_payout_date: {
    vi: 'Nhập ngày chi trả để xác định quy định áp dụng.',
    en: 'Enter the payout date to determine which rules apply.',
  },
  prior_period: {
    vi: 'Ngày chi thuộc kỳ thuế trước năm 2026: giữ số liệu đã ghi nhận theo quy định tại thời điểm chi.',
    en: 'This payout falls in a tax period before 2026: keep the figures recorded under the rules in force at that time.',
  },
  transition_period: {
    vi: 'Lần chi từ 01/01 đến 30/06/2026: giữ hồ sơ đã kê khai, phần chênh lệch (nếu có) điều chỉnh trong quyết toán thuế năm 2026.',
    en: 'Payout between January 1 and June 30, 2026: keep what was already declared; any difference is adjusted in the 2026 annual finalization.',
  },
  missing_amount: {
    vi: 'Nhập số tiền của riêng lần chi này, không dùng tổng giá trị hợp đồng.',
    en: 'Enter the amount of this payout only, not the contract total.',
  },
};

/** The plain-language reason behind a preview, shared by the card, the reminder task and the clipboard text. */
export function describeFreelancerPit(preview: FreelancerPitPreview, locale: 'vi' | 'en'): string | null {
  return preview.reason === 'not_individual' ? null : PIT_NOTES[preview.reason][locale];
}

function freelancerPitLines(preview: FreelancerPitPreview, locale: 'vi' | 'en'): string[] {
  const note = describeFreelancerPit(preview, locale);
  if (note === null) return [];
  const lines =
    locale === 'en'
      ? [`PIT (Decree 253/2026/ND-CP, Art. 50.2): ${preview.status === 'review_required' ? 'accountant review required. ' : ''}${note}`]
      : [`Thuế TNCN (NĐ 253/2026/NĐ-CP, Điều 50.2): ${preview.status === 'review_required' ? 'cần kế toán kiểm tra. ' : ''}${note}`];
  if (preview.grossVnd !== null) {
    lines.push(
      locale === 'en'
        ? `This payout (${preview.payoutDate}): gross ${preview.grossVnd} VND, PIT withheld ${preview.pitWithholdingVnd} VND, net transfer ${preview.netTransferVnd} VND`
        : `Lần chi này (${preview.payoutDate}): tổng ${preview.grossVnd} VND, khấu trừ thuế TNCN ${preview.pitWithholdingVnd} VND, thực chuyển ${preview.netTransferVnd} VND`,
    );
  }
  return lines;
}

/**
 * Resolves the payment due date (YYYY-MM-DD) for an expense contract from payment-related
 * obligation milestones first, then deposit prefill.paymentDueDates, then effective date.
 */
export function resolveExpensePaymentDueDate(input: {
  obligation: SignEnvelopeObligationRecordContract | null;
  completedAt?: string | null | undefined;
  createdAt: string;
  depositDueDays?: number | null | undefined;
}): string | null {
  const pendingWithDate = (input.obligation?.obligations ?? []).filter(
    (item) => item.status === 'pending' && typeof item.dueDate === 'string' && ISO_DAY_RE.test(item.dueDate.trim()),
  );
  if (pendingWithDate.length > 0) {
    const paymentMatches = pendingWithDate.filter((item) => {
      const folded = foldText(item.title);
      return PAYMENT_OBLIGATION_PATTERNS.some((re) => re.test(folded));
    });
    if (paymentMatches.length > 0) {
      const dates = paymentMatches.map((item) => item.dueDate!.trim()).sort();
      if (dates[0]) return dates[0];
    }
  }

  if (typeof input.depositDueDays === 'number' && Number.isFinite(input.depositDueDays) && input.depositDueDays >= 0) {
    const computed = computeSuggestedDueDateIso(input.completedAt ?? input.createdAt, input.depositDueDays);
    if (computed) return computed;
  }

  const effective = input.obligation?.effectiveDate?.trim() ?? '';
  if (ISO_DAY_RE.test(effective)) {
    return effective;
  }

  return null;
}

/**
 * Deterministic accounting voucher memo template (works 100% with AI off).
 */
export function buildDeterministicExpenseVoucherMemo(input: {
  locale: 'vi' | 'en';
  contractKind: PostSealExpenseContractKind;
  title: string;
  vendorName: string | null;
  certificateCode?: string | null | undefined;
  pitStatus: FreelancerPitStatus;
}): string {
  const cleanTitle = input.title.trim() || (input.locale === 'en' ? 'Sealed contract' : 'Hợp đồng đã đóng dấu');
  const vendorSuffix = input.vendorName?.trim() ? ` - ${input.vendorName.trim()}` : '';
  const certSuffix = input.certificateCode?.trim()
    ? input.locale === 'en'
      ? ` (Ref: ${input.certificateCode.trim()})`
      : ` (Mã CT: ${input.certificateCode.trim()})`
    : '';

  if (input.locale === 'en') {
    if (input.contractKind === 'office_lease') {
      return `Office / premises lease payable per ${cleanTitle}${vendorSuffix}${certSuffix}`;
    }
    if (input.contractKind === 'freelancer_contract') {
      const pitNote = input.pitStatus === 'withhold' ? ' [Withhold 10% PIT per Decree 253/2026/ND-CP]' : '';
      return `Freelancer service payable per ${cleanTitle}${vendorSuffix}${pitNote}${certSuffix}`;
    }
    return `Vendor payable / input expense per ${cleanTitle}${vendorSuffix}${certSuffix}`;
  }

  if (input.contractKind === 'office_lease') {
    return `Chi phí thuê văn phòng/mặt bằng theo ${cleanTitle}${vendorSuffix}${certSuffix}`;
  }
  if (input.contractKind === 'freelancer_contract') {
    const pitNote = input.pitStatus === 'withhold' ? ' (Khấu trừ 10% thuế TNCN theo NĐ 253/2026/NĐ-CP)' : '';
    return `Chi phí dịch vụ cộng tác viên theo ${cleanTitle}${vendorSuffix}${pitNote}${certSuffix}`;
  }
  return `Chi phí mua hàng/dịch vụ đầu vào theo ${cleanTitle}${vendorSuffix}${certSuffix}`;
}

/**
 * Deterministic Vietnam accounting entry hint (Circular 200 / 133).
 */
export function buildExpenseAccountingEntryHint(input: {
  locale: 'vi' | 'en';
  pitStatus: FreelancerPitStatus;
}): string {
  if (input.pitStatus === 'withhold') {
    return input.locale === 'en'
      ? 'Dr 642 (Expense) / Cr 331 (90% Payable) + Cr 3335 (10% PIT)'
      : 'Nợ 642 / Có 331 (90% phải trả) + Có 3335 (10% thuế TNCN)';
  }
  if (input.pitStatus === 'review_required') {
    return input.locale === 'en'
      ? 'Dr 642 (Expense) / Cr 331 (Payable); PIT entry pending accountant review'
      : 'Nợ 642 / Có 331 (Phải trả); bút toán thuế TNCN chờ kế toán xác định';
  }
  return input.locale === 'en'
    ? 'Dr 642 / 156 (Expense) / Cr 331 (Vendor Payable)'
    : 'Nợ 642 / 156 / Có 331 (Phải trả nhà cung cấp)';
}

export function buildPostSealExpensePrefill(input: {
  envelope: {
    id: string;
    title: string;
    certificateCode?: string | null | undefined;
    createdAt: string;
    completedAt?: string | null | undefined;
  };
  obligation: SignEnvelopeObligationRecordContract | null;
  kycItems?: readonly SignKycAttachmentSlotContract[] | undefined;
  vendorName: string | null;
  vendorTaxCode: string | null;
  contractAmount: string | null;
  contractCurrency: string;
  depositDueDays?: number | null | undefined;
  // What the accountant entered for this payout; without it the PIT stays under review.
  pitFacts?: Partial<FreelancerPitFacts> | undefined;
  locale: 'vi' | 'en';
}): PostSealExpensePrefill {
  const cleanVendorName = input.vendorName?.trim() || null;

  const resolvedTax = resolveVendorTaxCode({
    buyerTaxCode: input.vendorTaxCode,
    vendorName: cleanVendorName,
    obligation: input.obligation,
    kycItems: input.kycItems,
  });

  const detection = detectPostSealExpenseKind({
    title: input.envelope.title,
    vendorName: cleanVendorName,
    vendorTaxCode: resolvedTax.taxCode,
    kycItems: input.kycItems,
  });

  const normalizedCurrency = (input.contractCurrency || 'VND').trim().toUpperCase() || 'VND';
  const paymentDueDate = resolveExpensePaymentDueDate({
    obligation: input.obligation,
    completedAt: input.envelope.completedAt,
    createdAt: input.envelope.createdAt,
    depositDueDays: input.depositDueDays,
  });

  const pitPreview = computeFreelancerPitPreview({
    classification: input.pitFacts?.classification ?? 'unknown',
    election: input.pitFacts?.election ?? 'none',
    payoutAmount: input.pitFacts?.payoutAmount ?? null,
    payoutDate: input.pitFacts?.payoutDate ?? null,
    currency: normalizedCurrency,
    isIndividualContractor: detection.isIndividualContractor,
  });

  const deterministicVoucherMemo = buildDeterministicExpenseVoucherMemo({
    locale: input.locale,
    contractKind: detection.kind,
    title: input.envelope.title,
    vendorName: cleanVendorName,
    certificateCode: input.envelope.certificateCode,
    pitStatus: pitPreview.status,
  });

  const accountingEntryHint = buildExpenseAccountingEntryHint({
    locale: input.locale,
    pitStatus: pitPreview.status,
  });

  return {
    vendorName: cleanVendorName,
    vendorTaxCode: resolvedTax.taxCode,
    vendorTaxCodeKind: resolvedTax.kind,
    amount: input.contractAmount,
    currency: normalizedCurrency,
    paymentDueDate: pitPreview.payoutDate ?? paymentDueDate,
    contractKind: detection.kind,
    isIndividualContractor: detection.isIndividualContractor,
    detectedCccd: detection.detectedCccd,
    isRecurringRentOrRetainer: detection.isRecurringRentOrRetainer,
    pitPreview,
    deterministicVoucherMemo,
    accountingEntryHint,
  };
}

function envelopePath(slug: string, envelopeId: string): string {
  const cleanSlug = slug.trim();
  return cleanSlug ? `/${cleanSlug}/sign/envelopes/${envelopeId}` : `/sign/envelopes/${envelopeId}`;
}

export function expenseReminderMarker(
  envelopeId: string,
  certificateCode?: string | null | undefined,
  pitPreview?: FreelancerPitPreview | undefined,
): string {
  const tag = `[${certificateCode?.trim() || envelopeId.slice(0, 8)}]`;
  if (!pitPreview || pitPreview.status === 'not_applicable') return tag;
  // A payout with figures has its own task, so another installment or corrected figures never resolve to an old one. A
  // review has its own marker too, so it never resolves to a task that already tells someone what to withhold.
  if (pitPreview.grossVnd === null) {
    return `${tag} [TNCN/PIT${pitPreview.payoutDate ? ` ${pitPreview.payoutDate}` : ''}]`;
  }
  // The commitment needs its own follow-up (keep it, list the payout at year end), so it is a different task.
  const commitment = pitPreview.reason === 'valid_commitment' ? ', cam kết/commitment' : '';
  return `${tag} [${pitPreview.payoutDate}: ${pitPreview.grossVnd} - ${pitPreview.pitWithholdingVnd} VND${commitment}]`;
}

/**
 * Matches an existing open reminder task for the same envelope across locales using the stable
 * contract ref marker `[certificateCode]` or `[envelopeId.slice(0, 8)]` in the task title, plus the payout figures
 * or the review marker for an individual.
 */
export function findExistingExpenseReminderTask<T extends { id: string; title: string; status?: string }>(
  tasks: readonly T[],
  envelopeId: string,
  certificateCode?: string | null | undefined,
  pitPreview?: FreelancerPitPreview | undefined,
): T | null {
  const marker = expenseReminderMarker(envelopeId, certificateCode, pitPreview).toLowerCase();
  const closed = new Set(['done', 'cancelled']);
  for (const task of tasks) {
    if (task.status && closed.has(task.status)) continue;
    if (task.title.toLowerCase().includes(marker)) {
      return task;
    }
  }
  return null;
}

/**
 * Builds a payment / rent / PIT withholding reminder task payload for client.tasks.create
 * (explicit human click, 100% AI-off deterministic).
 *
 * Includes a stable contract ref marker `[certificateCode]` or `[envelopeId.slice(0, 8)]`
 * in the task title so two contracts sharing the same title never collide and VI/EN users
 * deduplicate cleanly.
 */
export function buildExpenseReminderTaskInput(params: {
  envelopeId: string;
  envelopeTitle: string;
  certificateCode?: string | null | undefined;
  prefill: PostSealExpensePrefill;
  slug: string;
  timeZone: string;
  locale: SignObligationTaskLocale;
  voucherMemoOverride?: string | null | undefined;
  idempotencyKey?: string | undefined;
}): SignObligationTaskInput {
  const { envelopeId, envelopeTitle, certificateCode, prefill, slug, timeZone, locale, voucherMemoOverride } = params;
  const cleanTitle = envelopeTitle.trim() || prefill.vendorName || envelopeId;
  const marker = expenseReminderMarker(envelopeId, certificateCode, prefill.pitPreview);

  let titlePrefix: string;
  if (locale === 'en') {
    if (prefill.contractKind === 'office_lease') {
      titlePrefix = '[Next Rent] Pay lease payable: ';
    } else if (prefill.pitPreview.status === 'withhold') {
      titlePrefix = '[AP + 10% PIT] Pay contractor & withhold PIT: ';
    } else if (prefill.pitPreview.status === 'review_required') {
      titlePrefix = '[AP + PIT review] Review tax & pay contractor: ';
    } else if (prefill.isRecurringRentOrRetainer) {
      titlePrefix = '[Next Period AP] Pay retainer / vendor bill: ';
    } else {
      titlePrefix = '[AP Payable] Record & pay vendor bill: ';
    }
  } else {
    if (prefill.contractKind === 'office_lease') {
      titlePrefix = '[Tiền thuê kỳ tới] Trả tiền thuê theo HĐ: ';
    } else if (prefill.pitPreview.status === 'withhold') {
      titlePrefix = '[Chi phí + 10% TNCN] Thanh toán CTV & khấu trừ thuế: ';
    } else if (prefill.pitPreview.status === 'review_required') {
      titlePrefix = '[Chi phí + kiểm tra TNCN] Xác định thuế & thanh toán CTV: ';
    } else if (prefill.isRecurringRentOrRetainer) {
      titlePrefix = '[Chi phí kỳ tới] Thanh toán phí duy trì: ';
    } else {
      titlePrefix = '[Công nợ phải trả] Ghi nhận & thanh toán NCC: ';
    }
  }

  const maxTitleBase = Math.max(1, TASK_TITLE_MAX - marker.length - 1);
  const title = `${truncateText(`${titlePrefix}${cleanTitle}`, maxTitleBase)} ${marker}`;
  const due = prefill.paymentDueDate ? taskDueFromDay(prefill.paymentDueDate, timeZone) : null;

  const memo = voucherMemoOverride?.trim() || prefill.deterministicVoucherMemo;
  const lines: string[] = [];

  if (prefill.vendorName) {
    lines.push(locale === 'en' ? `Vendor: ${prefill.vendorName}` : `Nhà cung cấp: ${prefill.vendorName}`);
  }
  if (prefill.vendorTaxCode) {
    if (prefill.vendorTaxCodeKind === 'individual') {
      const digits = prefill.vendorTaxCode.replace(/\D/g, '');
      const masked = digits.length >= 4 ? `${'*'.repeat(Math.max(0, digits.length - 4))}${digits.slice(-4)}` : '****';
      lines.push(`CCCD: ${masked}`);
    } else {
      lines.push(`${locale === 'en' ? 'Tax code' : 'MST'}: ${prefill.vendorTaxCode}`);
    }
  }
  if (prefill.amount) {
    lines.push(
      locale === 'en'
        ? `Contract amount: ${prefill.amount} ${prefill.currency}`
        : `Số tiền hợp đồng: ${prefill.amount} ${prefill.currency}`,
    );
  }
  lines.push(...freelancerPitLines(prefill.pitPreview, locale));
  if (prefill.paymentDueDate) {
    lines.push(locale === 'en' ? `Payment due date: ${prefill.paymentDueDate}` : `Hạn thanh toán: ${prefill.paymentDueDate}`);
  }
  lines.push(locale === 'en' ? `Voucher memo: ${memo}` : `Diễn giải chứng từ: ${memo}`);
  lines.push(
    locale === 'en'
      ? `Accounting entry hint: ${prefill.accountingEntryHint}`
      : `Định khoản gợi ý: ${prefill.accountingEntryHint}`,
  );
  lines.push(
    locale === 'en'
      ? `Envelope link: ${envelopePath(slug, envelopeId)}`
      : `Hồ sơ hợp đồng: ${envelopePath(slug, envelopeId)}`,
  );

  const rawSteps: string[] =
    locale === 'en'
      ? prefill.contractKind === 'office_lease'
        ? [
            'Verify landlord payment notice / rent invoice for the period',
            'Record AP voucher in Finance and schedule rent transfer before due date',
            'Attach bank transfer receipt to the accounting voucher',
          ]
        : prefill.pitPreview.status === 'withhold'
          ? [
              'Verify contractor identity and the service acceptance record for this payout',
              `Withhold 10% PIT (${prefill.pitPreview.pitWithholdingVnd} VND) per Decree 253/2026/ND-CP, Art. 50.2`,
              `Transfer the net payable (${prefill.pitPreview.netTransferVnd} VND) and issue the PIT withholding certificate`,
            ]
          : prefill.contractKind === 'freelancer_contract'
            ? [
                'Verify contractor identity and the service acceptance record for this payout',
                prefill.pitPreview.status === 'review_required'
                  ? 'Accountant confirms the PIT treatment of this payout (Decree 253/2026/ND-CP) before any transfer'
                  : 'Accountant confirms no PIT is withheld and files the supporting documents',
                'Record the AP voucher in Finance and pay the confirmed amount',
              ]
            : [
                'Collect valid input VAT invoice / supporting receipt from vendor',
                'Record vendor bill (AP) in Finance',
                'Schedule bank transfer before payment due date',
            ]
      : prefill.contractKind === 'office_lease'
        ? [
            'Kiểm tra thông báo thu tiền thuê hoặc hóa đơn kỳ này từ bên cho thuê',
            'Ghi nhận chứng từ chi phí bên Kế toán và lên lịch chuyển khoản trước hạn',
            'Đính kèm ủy nhiệm chi ngân hàng vào chứng từ kế toán',
          ]
        : prefill.pitPreview.status === 'withhold'
          ? [
              'Kiểm tra danh tính cá nhân và biên bản nghiệm thu của lần chi này',
              `Khấu trừ 10% thuế TNCN (${prefill.pitPreview.pitWithholdingVnd} VND) theo NĐ 253/2026/NĐ-CP, Điều 50.2`,
              `Chuyển khoản phần thực nhận (${prefill.pitPreview.netTransferVnd} VND) và lập chứng từ khấu trừ thuế TNCN`,
            ]
          : prefill.contractKind === 'freelancer_contract'
            ? [
                'Kiểm tra danh tính cá nhân và biên bản nghiệm thu của lần chi này',
                prefill.pitPreview.status === 'review_required'
                  ? 'Kế toán xác định thuế TNCN của lần chi này (NĐ 253/2026/NĐ-CP) trước khi chuyển tiền'
                  : 'Kế toán xác nhận không khấu trừ thuế TNCN và lưu hồ sơ kèm theo',
                'Ghi nhận chứng từ chi phí bên Kế toán và thanh toán số tiền đã xác nhận',
              ]
            : [
                'Thu thập hóa đơn GTGT đầu vào hợp lệ từ nhà cung cấp',
                'Ghi nhận chứng từ mua hàng / công nợ phải trả (TK 331) bên Kế toán',
                'Chuyển khoản thanh toán đúng hạn theo hợp đồng',
            ];

  const checklist: TaskChecklistStep[] = rawSteps.slice(0, TASK_CHECKLIST_STEPS_MAX).map((step) => ({
    text: truncateText(step, TASK_CHECKLIST_STEP_MAX),
    done: false,
  }));

  return {
    title,
    description: truncateText(lines.join('\n'), TASK_DESCRIPTION_MAX),
    assigneePositionId: null,
    ...(due ? { due } : {}),
    checklist,
    idempotencyKey: params.idempotencyKey ?? crypto.randomUUID(),
  };
}

/**
 * Formats a clean plain-text AP prefill summary for 1-click clipboard copy into Finance vouchers.
 */
export function formatExpensePrefillClipboardText(
  prefill: PostSealExpensePrefill,
  locale: 'vi' | 'en',
  voucherMemoOverride?: string | null | undefined,
): string {
  const memo = voucherMemoOverride?.trim() || prefill.deterministicVoucherMemo;
  const lines: string[] = [];
  if (locale === 'en') {
    lines.push(`Vendor: ${prefill.vendorName ?? 'Pending'}`);
    if (prefill.vendorTaxCode) {
      lines.push(
        `${prefill.vendorTaxCodeKind === 'individual' ? 'National ID (CCCD)' : 'Tax code'}: ${prefill.vendorTaxCode}`,
      );
    }
    if (prefill.amount) {
      lines.push(`Contract amount: ${prefill.amount} ${prefill.currency}`);
    }
    lines.push(...freelancerPitLines(prefill.pitPreview, 'en'));
    if (prefill.paymentDueDate) {
      lines.push(`Payment due date: ${prefill.paymentDueDate}`);
    }
    lines.push(`Voucher memo: ${memo}`);
    lines.push(`Entry hint: ${prefill.accountingEntryHint}`);
  } else {
    lines.push(`Nhà cung cấp: ${prefill.vendorName ?? 'Chưa xác định'}`);
    if (prefill.vendorTaxCode) {
      lines.push(`${prefill.vendorTaxCodeKind === 'individual' ? 'CCCD' : 'MST'}: ${prefill.vendorTaxCode}`);
    }
    if (prefill.amount) {
      lines.push(`Số tiền hợp đồng: ${prefill.amount} ${prefill.currency}`);
    }
    lines.push(...freelancerPitLines(prefill.pitPreview, 'vi'));
    if (prefill.paymentDueDate) {
      lines.push(`Hạn thanh toán: ${prefill.paymentDueDate}`);
    }
    lines.push(`Diễn giải chứng từ: ${memo}`);
    lines.push(`Định khoản gợi ý: ${prefill.accountingEntryHint}`);
  }
  return lines.join('\n');
}
