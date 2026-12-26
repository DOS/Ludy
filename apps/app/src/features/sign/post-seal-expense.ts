// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic Vendor Bill / Lease Payable (AP) & Freelancer 10% PIT (Circular 111/2013/TT-BTC)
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

export const VN_FREELANCER_PIT_THRESHOLD_VND = '2000000';
export const VN_FREELANCER_PIT_RATE = '0.10';
export const VN_FREELANCER_PIT_CIRCULAR = '111/2013/TT-BTC' as const;

export type PostSealExpenseContractKind = 'freelancer_contract' | 'office_lease' | 'vendor_contract';

export interface PostSealExpenseKindDetection {
  readonly kind: PostSealExpenseContractKind;
  readonly isIndividualContractor: boolean;
  readonly detectedCccd: boolean;
  readonly isRecurringRentOrRetainer: boolean;
}

export interface FreelancerPitPreview {
  readonly applicable: boolean;
  readonly reason: 'applicable' | 'below_threshold' | 'non_vnd' | 'not_freelancer' | 'missing_amount';
  readonly thresholdVnd: string;
  readonly ratePercent: '10';
  readonly grossVnd: string | null;
  readonly pitWithholdingVnd: string | null;
  readonly netTransferVnd: string | null;
  readonly circularRef: typeof VN_FREELANCER_PIT_CIRCULAR;
}

export interface PostSealExpensePrefill {
  readonly vendorName: string | null;
  readonly vendorTaxCode: string | null;
  readonly vendorTaxCodeKind: TaxCodeKind | null;
  readonly amount: string | null;
  readonly currency: string;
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

const FREELANCER_TITLE_PATTERNS = [
  /\bfreelance(?:r)?\b/,
  /\bcong tac vien\b/,
  /\bctv\b/,
  /\bkhoan viec\b/,
  /\bthue ngoai\b/,
  /\bdich vu ca nhan\b/,
  /\bindividual contractor\b/,
  /\bcontractor\b/,
  /\bchuyen gia doc lap\b/,
];

// Direction is already 'expense' here, so both "Hợp đồng thuê văn phòng" and
// "Hợp đồng cho thuê văn phòng" represent a lease the org is paying for.
// Exclude "thuê nhà thầu" / "thuê nhà cung cấp" from matching "thue nha".
const OFFICE_LEASE_TITLE_PATTERNS = [
  /\bthue van phong\b/,
  /\bthue mat bang\b/,
  /\bthue kho\b/,
  /\bthue nha\b(?! (?:thau|cung cap)\b)/,
  /\bthue phong\b/,
  /\boffice lease\b/,
  /\blease\b/,
  /\brent(?:al)?\b/,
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

function isKycEntityCompatible(
  vendorName: string | null | undefined,
  kycExpectedEntityName: string | null | undefined,
): boolean {
  const cleanVendor = vendorName?.trim() ?? '';
  const cleanKyc = kycExpectedEntityName?.trim() ?? '';
  if (!cleanVendor || !cleanKyc) return true;
  return cleanVendor.toLowerCase() === cleanKyc.toLowerCase();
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
 * Resolves the vendor's tax code (enterprise 10/13-digit MST or 12-digit individual CCCD)
 * using @ludy/l10n-vn parseTaxCode. Prefers the first valid parsed MST/CCCD across candidates
 * before falling back to an unparsed raw string.
 * Matched KYC codes are only used when the KYC entity name is compatible with `vendorName`.
 */
export function resolveVendorTaxCode(input: {
  buyerTaxCode?: string | null | undefined;
  vendorName?: string | null | undefined;
  obligation: SignEnvelopeObligationRecordContract | null;
  kycItems?: readonly SignKycAttachmentSlotContract[] | undefined;
}): { taxCode: string | null; kind: TaxCodeKind | null } {
  const candidates: Array<string | null | undefined> = [
    input.buyerTaxCode,
    input.obligation?.counterpartyTaxCode,
  ];
  const matchedKyc = input.kycItems?.find((item) => item.check?.status === 'matched') ?? null;
  if (matchedKyc?.check && isKycEntityCompatible(input.vendorName, matchedKyc.check.findings.expectedEntityName)) {
    candidates.push(matchedKyc.check.findings.expectedTaxCode);
    for (const extracted of matchedKyc.check.findings.extractedTaxCodes) {
      candidates.push(extracted);
    }
  }

  let firstRawFallback: string | null = null;
  for (const raw of candidates) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) continue;
    const parsed = parseTaxCode(trimmed);
    if (parsed) {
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
 * Enterprise/branch MSTs (10 or 13 digits) and organization vendor names never trigger individual
 * 10% PIT withholding, and KYC attachment labels alone never imply an individual contractor.
 */
export function detectPostSealExpenseKind(input: {
  title: string;
  templateKind?: string | null | undefined;
  vendorName?: string | null | undefined;
  vendorTaxCode?: string | null | undefined;
  kycItems?: readonly SignKycAttachmentSlotContract[] | undefined;
}): PostSealExpenseKindDetection {
  const foldedTitle = foldText(input.title || '');
  const parsedTax = input.vendorTaxCode ? parseTaxCode(input.vendorTaxCode) : null;
  const isEnterpriseMst = parsedTax?.kind === 'enterprise' || parsedTax?.kind === 'branch';
  const isCompany = isEnterpriseMst || isOrganizationVendorName(input.vendorName);

  let detectedCccd = !isCompany && parsedTax?.kind === 'individual';
  if (!detectedCccd && !isCompany && input.kycItems && input.kycItems.length > 0) {
    for (const item of input.kycItems) {
      if (item.check?.status !== 'matched') continue;
      if (!isKycEntityCompatible(input.vendorName, item.check.findings.expectedEntityName)) continue;
      const extracted = item.check.findings.extractedTaxCodes ?? [];
      if (extracted.some((code) => parseTaxCode(code)?.kind === 'individual')) {
        detectedCccd = true;
        break;
      }
    }
  }

  const titleMatchesFreelancer = FREELANCER_TITLE_PATTERNS.some((re) => re.test(foldedTitle));
  const titleMatchesLease = OFFICE_LEASE_TITLE_PATTERNS.some((re) => re.test(foldedTitle));
  const titleMatchesRecurring = RECURRING_PAYMENT_PATTERNS.some((re) => re.test(foldedTitle));

  if (input.templateKind === 'office_lease' || input.templateKind === 'office_house_lease') {
    return {
      kind: 'office_lease',
      isIndividualContractor: false,
      detectedCccd,
      isRecurringRentOrRetainer: true,
    };
  }
  if (input.templateKind === 'freelancer_contract' && !isCompany) {
    return {
      kind: 'freelancer_contract',
      isIndividualContractor: true,
      detectedCccd,
      isRecurringRentOrRetainer: titleMatchesRecurring,
    };
  }
  if (titleMatchesLease) {
    return {
      kind: 'office_lease',
      isIndividualContractor: false,
      detectedCccd,
      isRecurringRentOrRetainer: true,
    };
  }
  if (isCompany) {
    return {
      kind: 'vendor_contract',
      isIndividualContractor: false,
      detectedCccd: false,
      isRecurringRentOrRetainer: titleMatchesRecurring,
    };
  }
  if (titleMatchesFreelancer) {
    return {
      kind: 'freelancer_contract',
      isIndividualContractor: true,
      detectedCccd,
      isRecurringRentOrRetainer: titleMatchesRecurring,
    };
  }
  if (detectedCccd) {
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

/**
 * Computes Vietnam Circular 111/2013/TT-BTC (Art. 25.1.i) 10% PIT withholding preview
 * for individual/freelancer service contracts >= 2,000,000 VND.
 *
 * Strictly uses @ludy/l10n-vn Decimal (ROUND_HALF_UP whole VND) with zero JS float arithmetic.
 * Guarantees pitWithholdingVnd + netTransferVnd === grossVnd.
 */
export function computeFreelancerPitPreview(input: {
  amount: string | null | undefined;
  currency: string | null | undefined;
  isIndividualContractor: boolean;
}): FreelancerPitPreview {
  const base = {
    thresholdVnd: VN_FREELANCER_PIT_THRESHOLD_VND,
    ratePercent: '10' as const,
    circularRef: VN_FREELANCER_PIT_CIRCULAR,
  };

  if (!input.isIndividualContractor) {
    return {
      ...base,
      applicable: false,
      reason: 'not_freelancer',
      grossVnd: null,
      pitWithholdingVnd: null,
      netTransferVnd: null,
    };
  }

  const normalizedCurrency = (input.currency ?? 'VND').trim().toUpperCase() || 'VND';
  if (normalizedCurrency !== 'VND') {
    return {
      ...base,
      applicable: false,
      reason: 'non_vnd',
      grossVnd: null,
      pitWithholdingVnd: null,
      netTransferVnd: null,
    };
  }

  const parsed = parsePositiveDecimal(input.amount);
  if (!parsed) {
    return {
      ...base,
      applicable: false,
      reason: 'missing_amount',
      grossVnd: null,
      pitWithholdingVnd: null,
      netTransferVnd: null,
    };
  }

  const grossWhole = parsed.toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  const threshold = new Decimal(VN_FREELANCER_PIT_THRESHOLD_VND);

  if (grossWhole.lt(threshold)) {
    return {
      ...base,
      applicable: false,
      reason: 'below_threshold',
      grossVnd: grossWhole.toFixed(0),
      pitWithholdingVnd: '0',
      netTransferVnd: grossWhole.toFixed(0),
    };
  }

  const pitWithholding = grossWhole
    .mul(new Decimal(VN_FREELANCER_PIT_RATE))
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  const netTransfer = grossWhole.minus(pitWithholding);

  return {
    ...base,
    applicable: true,
    reason: 'applicable',
    grossVnd: grossWhole.toFixed(0),
    pitWithholdingVnd: pitWithholding.toFixed(0),
    netTransferVnd: netTransfer.toFixed(0),
  };
}

/**
 * Resolves the payment due date (YYYY-MM-DD) for an expense contract from payment-related
 * obligation milestones first, then deposit dueDays, then effective date.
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
  pitApplicable: boolean;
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
      const pitNote = input.pitApplicable ? ' [Withhold 10% PIT per Circular 111/2013/TT-BTC]' : '';
      return `Freelancer service payable per ${cleanTitle}${vendorSuffix}${pitNote}${certSuffix}`;
    }
    return `Vendor payable / input expense per ${cleanTitle}${vendorSuffix}${certSuffix}`;
  }

  if (input.contractKind === 'office_lease') {
    return `Chi phí thuê văn phòng/mặt bằng theo ${cleanTitle}${vendorSuffix}${certSuffix}`;
  }
  if (input.contractKind === 'freelancer_contract') {
    const pitNote = input.pitApplicable ? ' (Khấu trừ 10% thuế TNCN theo TT 111/2013/TT-BTC)' : '';
    return `Chi phí dịch vụ cộng tác viên theo ${cleanTitle}${vendorSuffix}${pitNote}${certSuffix}`;
  }
  return `Chi phí mua hàng/dịch vụ đầu vào theo ${cleanTitle}${vendorSuffix}${certSuffix}`;
}

/**
 * Deterministic Vietnam accounting entry hint (Circular 200 / 133).
 */
export function buildExpenseAccountingEntryHint(input: {
  locale: 'vi' | 'en';
  pitApplicable: boolean;
}): string {
  if (input.locale === 'en') {
    return input.pitApplicable
      ? 'Dr 642 (Expense) / Cr 331 (90% Payable) + Cr 3335 (10% PIT)'
      : 'Dr 642 / 156 (Expense) / Cr 331 (Vendor Payable)';
  }
  return input.pitApplicable
    ? 'Nợ 642 / Có 331 (90% phải trả) + Có 3335 (10% thuế TNCN)'
    : 'Nợ 642 / 156 / Có 331 (Phải trả nhà cung cấp)';
}

export function buildPostSealExpensePrefill(input: {
  envelope: {
    id: string;
    title: string;
    certificateCode?: string | null | undefined;
    templateKind?: string | null | undefined;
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
    templateKind: input.envelope.templateKind,
    vendorName: cleanVendorName,
    vendorTaxCode: resolvedTax.taxCode,
    kycItems: input.kycItems,
  });

  const normalizedCurrency = (input.contractCurrency || 'VND').trim().toUpperCase() || 'VND';
  const pitPreview = computeFreelancerPitPreview({
    amount: input.contractAmount,
    currency: normalizedCurrency,
    isIndividualContractor: detection.isIndividualContractor,
  });

  const paymentDueDate = resolveExpensePaymentDueDate({
    obligation: input.obligation,
    completedAt: input.envelope.completedAt,
    createdAt: input.envelope.createdAt,
    depositDueDays: input.depositDueDays,
  });

  const deterministicVoucherMemo = buildDeterministicExpenseVoucherMemo({
    locale: input.locale,
    contractKind: detection.kind,
    title: input.envelope.title,
    vendorName: cleanVendorName,
    certificateCode: input.envelope.certificateCode,
    pitApplicable: pitPreview.applicable,
  });

  const accountingEntryHint = buildExpenseAccountingEntryHint({
    locale: input.locale,
    pitApplicable: pitPreview.applicable,
  });

  return {
    vendorName: cleanVendorName,
    vendorTaxCode: resolvedTax.taxCode,
    vendorTaxCodeKind: resolvedTax.kind,
    amount: input.contractAmount,
    currency: normalizedCurrency,
    paymentDueDate,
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

/**
 * Builds a payment / rent / PIT withholding reminder task payload for client.tasks.create
 * (explicit human click, 100% AI-off deterministic).
 *
 * Includes a contract ref tag (certificateCode or short envelopeId) in the task title so two
 * contracts sharing the same title do not collide during open-task duplicate checks.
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
  const refTag = certificateCode?.trim() || envelopeId.slice(0, 8);

  let titlePrefix: string;
  if (locale === 'en') {
    if (prefill.contractKind === 'office_lease') {
      titlePrefix = '[Next Rent] Pay lease payable: ';
    } else if (prefill.pitPreview.applicable) {
      titlePrefix = '[AP + 10% PIT] Pay contractor & withhold PIT: ';
    } else if (prefill.isRecurringRentOrRetainer) {
      titlePrefix = '[Next Period AP] Pay retainer / vendor bill: ';
    } else {
      titlePrefix = '[AP Payable] Record & pay vendor bill: ';
    }
  } else {
    if (prefill.contractKind === 'office_lease') {
      titlePrefix = '[Tiền thuê kỳ tới] Trả tiền thuê theo HĐ: ';
    } else if (prefill.pitPreview.applicable) {
      titlePrefix = '[Chi phí + 10% TNCN] Thanh toán CTV & khấu trừ thuế: ';
    } else if (prefill.isRecurringRentOrRetainer) {
      titlePrefix = '[Chi phí kỳ tới] Thanh toán phí duy trì: ';
    } else {
      titlePrefix = '[Công nợ phải trả] Ghi nhận & thanh toán NCC: ';
    }
  }

  const title = truncateText(`${titlePrefix}${cleanTitle} [${refTag}]`, TASK_TITLE_MAX);
  const due = prefill.paymentDueDate ? taskDueFromDay(prefill.paymentDueDate, timeZone) : null;

  const memo = voucherMemoOverride?.trim() || prefill.deterministicVoucherMemo;
  const lines: string[] = [];

  if (prefill.vendorName) {
    lines.push(locale === 'en' ? `Vendor: ${prefill.vendorName}` : `Nhà cung cấp: ${prefill.vendorName}`);
  }
  if (prefill.vendorTaxCode) {
    const idLabel = prefill.vendorTaxCodeKind === 'individual' ? 'CCCD' : locale === 'en' ? 'Tax code' : 'MST';
    lines.push(`${idLabel}: ${prefill.vendorTaxCode}`);
  }
  if (prefill.amount) {
    lines.push(
      locale === 'en'
        ? `Contract amount: ${prefill.amount} ${prefill.currency}`
        : `Số tiền hợp đồng: ${prefill.amount} ${prefill.currency}`,
    );
  }
  if (prefill.pitPreview.applicable && prefill.pitPreview.pitWithholdingVnd && prefill.pitPreview.netTransferVnd) {
    if (prefill.isRecurringRentOrRetainer) {
      lines.push(
        locale === 'en'
          ? 'Circular 111/2013/TT-BTC: withhold 10% PIT on each individual payout >= 2,000,000 VND.'
          : 'TT 111/2013/TT-BTC: khấu trừ 10% thuế TNCN trên từng đợt chi trả >= 2.000.000 VND.',
      );
    } else {
      lines.push(
        locale === 'en'
          ? `Circular 111/2013/TT-BTC 10% PIT: withhold ${prefill.pitPreview.pitWithholdingVnd} VND, net transfer ${prefill.pitPreview.netTransferVnd} VND`
          : `Khấu trừ 10% thuế TNCN (TT 111/2013/TT-BTC): giữ lại ${prefill.pitPreview.pitWithholdingVnd} VND, thực chuyển ${prefill.pitPreview.netTransferVnd} VND`,
      );
    }
  }
  if (prefill.paymentDueDate) {
    lines.push(
      locale === 'en' ? `Payment due date: ${prefill.paymentDueDate}` : `Hạn thanh toán: ${prefill.paymentDueDate}`,
    );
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
        : prefill.pitPreview.applicable
          ? prefill.isRecurringRentOrRetainer
            ? [
                'Verify contractor CCCD and service acceptance record for this period',
                'Check payout amount: withhold 10% PIT per Circular 111/2013/TT-BTC if payout >= 2,000,000 VND',
                'Transfer net payable and issue PIT withholding certificate',
              ]
            : [
                'Verify contractor CCCD and service acceptance record',
                `Withhold 10% PIT (${prefill.pitPreview.pitWithholdingVnd} VND) per Circular 111/2013/TT-BTC`,
                `Transfer 90% net payable (${prefill.pitPreview.netTransferVnd} VND) and issue PIT withholding certificate`,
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
        : prefill.pitPreview.applicable
          ? prefill.isRecurringRentOrRetainer
            ? [
                'Kiểm tra CCCD cá nhân và biên bản nghiệm thu dịch vụ kỳ này',
                'Kiểm tra giá trị chi trả đợt này: khấu trừ 10% thuế TNCN theo TT 111/2013/TT-BTC nếu từ 2.000.000 VND trở lên',
                'Chuyển khoản phần thực nhận và lập chứng từ khấu trừ thuế TNCN',
              ]
            : [
                'Kiểm tra CCCD cá nhân và biên bản nghiệm thu bàn giao dịch vụ',
                `Khấu trừ 10% thuế TNCN (${prefill.pitPreview.pitWithholdingVnd} VND) theo TT 111/2013/TT-BTC`,
                `Chuyển khoản 90% thực nhận (${prefill.pitPreview.netTransferVnd} VND) và lập chứng từ khấu trừ thuế TNCN`,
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
      lines.push(`Amount: ${prefill.amount} ${prefill.currency}`);
    }
    if (prefill.pitPreview.applicable && prefill.pitPreview.pitWithholdingVnd && prefill.pitPreview.netTransferVnd) {
      if (prefill.isRecurringRentOrRetainer) {
        lines.push('10% PIT rule (Circular 111/2013/TT-BTC): apply 10% withholding per payout >= 2,000,000 VND');
      } else {
        lines.push(`10% PIT withholding (Circular 111/2013/TT-BTC): ${prefill.pitPreview.pitWithholdingVnd} VND`);
        lines.push(`90% Net transfer: ${prefill.pitPreview.netTransferVnd} VND`);
      }
    }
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
      lines.push(`Số tiền: ${prefill.amount} ${prefill.currency}`);
    }
    if (prefill.pitPreview.applicable && prefill.pitPreview.pitWithholdingVnd && prefill.pitPreview.netTransferVnd) {
      if (prefill.isRecurringRentOrRetainer) {
        lines.push('Thuế TNCN 10% (TT 111/2013/TT-BTC): khấu trừ 10% trên từng đợt chi trả >= 2.000.000 VND');
      } else {
        lines.push(`Khấu trừ 10% thuế TNCN (TT 111/2013/TT-BTC): ${prefill.pitPreview.pitWithholdingVnd} VND`);
        lines.push(`Thực chuyển 90%: ${prefill.pitPreview.netTransferVnd} VND`);
      }
    }
    if (prefill.paymentDueDate) {
      lines.push(`Hạn thanh toán: ${prefill.paymentDueDate}`);
    }
    lines.push(`Diễn giải chứng từ: ${memo}`);
    lines.push(`Định khoản gợi ý: ${prefill.accountingEntryHint}`);
  }
  return lines.join('\n');
}
