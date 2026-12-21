// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic domain engine for Wave 8A-1 (issue #11093):
// Per-invoice CIT deductible expense evidence checklist across 6 Vietnamese statutory categories,
// diacritic-folded file/keyword matching, Wave 6A Closed-Loop Document Request state resolution,
// and supplier-grouped Vietnamese reminder drafts for non-bank invoices.
// Zero IO, zero JS float math on money (decimal.js only).
import {
  Decimal,
  money,
  resolveNonCashPaymentLegalRefId,
  type DecimalValue,
  type LegalCitationId,
  type Money,
} from '@ludy/l10n-vn';
import {
  CIT_EVIDENCE_CATEGORY_VALUES,
  CIT_EVIDENCE_ITEM_KIND_VALUES,
  type CitEvidenceCategoryContract,
  type CitEvidenceDocumentRequestContract,
  type CitEvidenceInvoiceRowContract,
  type CitEvidenceInvoiceStatusContract,
  type CitEvidenceItemContract,
  type CitEvidenceItemKindContract,
  type CitEvidenceItemStateContract,
  type CitEvidenceLinkedFileContract,
  type CitEvidenceReminderGroupContract,
  type CitEvidenceSourceContract,
  type CitEvidenceSummaryStatsContract,
} from '@ludy/kernel-contract';
import { canonical } from './money.ts';
import { nonCashThreshold } from './non-cash-payment.ts';
import { foldVietnamese } from './portal-status.ts';
import { DEFAULT_CIT_EXPOSURE_RATE, normalizeSellerKey } from './supplier-risk.ts';

export const CIT_EVIDENCE_SCAN_DOC_LIMIT = 1000;
export const FIXED_ASSET_THRESHOLD_VND: Money = '30000000';

export type CitEvidenceCategory = CitEvidenceCategoryContract;
export type CitEvidenceItemKind = CitEvidenceItemKindContract;
export type CitEvidenceItemState = CitEvidenceItemStateContract;
export type CitEvidenceSource = CitEvidenceSourceContract;
export type CitEvidenceInvoiceStatus = CitEvidenceInvoiceStatusContract;
export type CitEvidenceLinkedFile = CitEvidenceLinkedFileContract;
export type CitEvidenceDocumentRequest = CitEvidenceDocumentRequestContract;
export type CitEvidenceItem = CitEvidenceItemContract;
export type CitEvidenceInvoiceRow = CitEvidenceInvoiceRowContract;
export type CitEvidenceReminderGroup = CitEvidenceReminderGroupContract;
export type CitEvidenceSummaryStats = CitEvidenceSummaryStatsContract;

export interface CitEvidenceCandidateFile {
  fileId: string;
  filename: string;
  source: CitEvidenceLinkedFile['source'];
  /** True when the file is already verified/matched (uploaded); false when awaiting Wave 6A accountant review. */
  verified: boolean;
  /** True when sourced from request-wide `general_file_ids` rather than an item-scoped upload. */
  requestWide?: boolean | undefined;
}

export interface CitEvidenceDocumentInput {
  id: string;
  partyId: string | null;
  partyKind?: string | null | undefined;
  sellerName: string;
  sellerTaxCode: string | null;
  invoiceSeries: string;
  invoiceNumber: string;
  invoiceDate: string;
  entryDate: string | null;
  dueDate: string | null;
  currency: string;
  subtotal: Money;
  vatAmount: Money;
  total: Money;
  foreignTotal?: Money | null | undefined;
  paymentMethod: string | null;
  voided?: boolean | undefined;
  debitAccounts: readonly string[];
  lineDescriptions: readonly string[];
  entryDescription?: string | null | undefined;
  // Auto-detection flags from DB queries:
  paidByInputVatCheck: boolean;
  supplierPaymentSettledVnd: Money;
  supplierPaymentSettledForeign?: Money | undefined;
  bankVoucherSettledVnd: Money;
  fxBankVoucherSettledVnd?: Money | undefined;
  fxBankVoucherSettledForeign?: Money | undefined;
  hasFixedAssetRecord: boolean;
  hasPurchaseLineSourceLink: boolean;
  // Linked bank line & Wave 6A Document Request:
  bankLineId: string | null;
  bankLineMatchKind: 'matched' | 'candidate' | 'none';
  documentRequest: CitEvidenceDocumentRequest | null;
  // Candidate supporting files linked to this document / request / period:
  candidateFiles: readonly CitEvidenceCandidateFile[];
}

export interface EvaluateCitEvidenceOptions {
  month: string;
  legalEntityId: string;
  asOfDate: string;
  citRate?: Money | undefined;
  category?: CitEvidenceCategory | undefined;
  status?: CitEvidenceInvoiceStatus | undefined;
  limit?: number | undefined;
  sourceTruncated?: boolean | undefined;
  /**
   * Optional pre-aggregated full same-day seller totals (keyed by `${sellerKey}\0${invoiceDate}`)
   * covering cross-period invoices whose sibling same-day invoices were posted in another month.
   */
  sameDaySellerTotals?: ReadonlyMap<string, Money> | undefined;
}

export interface CitEvidenceChecklistResult {
  month: string;
  legalEntityId: string;
  asOfDate: string;
  summary: CitEvidenceSummaryStats;
  invoices: CitEvidenceInvoiceRow[];
  reminderDrafts: CitEvidenceReminderGroup[];
  reminderDraftVi: string | null;
  sourceTruncated: boolean;
}

const EXPENSE_PREFIXES = ['641', '642', '627', '154', '635', '811'] as const;
const INVENTORY_PREFIXES = ['152', '153', '156', '157'] as const;
const FIXED_ASSET_ACCOUNT_PREFIXES = ['211', '213'] as const;

const CATEGORY_ORDER: Readonly<Record<CitEvidenceCategory, number>> = {
  non_cash_over_threshold: 0,
  fixed_asset_or_tool: 1,
  services_consulting_marketing: 2,
  office_rent_individual_landlord: 3,
  import_goods: 4,
  cross_period_accrual: 5,
};

const ITEM_KIND_ORDER: Readonly<Record<CitEvidenceItemKind, number>> = Object.fromEntries(
  CIT_EVIDENCE_ITEM_KIND_VALUES.map((k, idx) => [k, idx]),
) as Record<CitEvidenceItemKind, number>;

const INVOICE_STATUS_ORDER: Readonly<Record<CitEvidenceInvoiceStatus, number>> = {
  incomplete: 0,
  waiting_client: 1,
  pending_review: 2,
  complete: 3,
};

export const CIT_EVIDENCE_ITEM_LABELS_VI: Readonly<Record<CitEvidenceItemKind, string>> = {
  non_cash_payment: 'Chứng từ thanh toán không dùng tiền mặt (UNC / giấy báo nợ ngân hàng)',
  contract_or_po: 'Hợp đồng mua bán / Đơn đặt hàng (PO)',
  handover_minutes: 'Biên bản bàn giao tài sản / công cụ dụng cụ',
  acceptance_minutes: 'Biên bản nghiệm thu / thanh lý / xác nhận hoàn thành',
  commissioning_decision: 'Quyết định đưa tài sản cố định vào sử dụng',
  depreciation_schedule: 'Thẻ tài sản cố định / Bảng tính khấu hao hoặc phân bổ CCDC',
  lease_contract: 'Hợp đồng thuê văn phòng / mặt bằng',
  landlord_tax_receipt: 'Chứng từ nộp thuế thay hoặc biên lai nộp thuế của cá nhân cho thuê',
  customs_declaration: 'Tờ khai hải quan nhập khẩu',
  commercial_invoice: 'Hóa đơn thương mại (Commercial Invoice)',
  packing_list: 'Phiếu đóng gói hàng hóa (Packing List)',
  bill_of_lading: 'Vận đơn (Bill of Lading / Air Waybill)',
  import_tax_receipt: 'Chứng từ nộp thuế nhập khẩu / GTGT hàng nhập khẩu',
  fx_bank_transfer: 'Điện chuyển tiền thanh toán quốc tế (SWIFT / MT103 / UNC ngoại tệ)',
  period_handover_minutes: 'Biên bản bàn giao / nghiệm thu xác nhận khối lượng cắt kỳ',
};

function normalizeMatchText(raw: string): string {
  return foldVietnamese(raw)
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function matchesAnyPattern(normalizedText: string, patterns: readonly RegExp[]): boolean {
  if (normalizedText.length === 0) return false;
  return patterns.some((re) => re.test(normalizedText));
}

const FIXED_ASSET_KEYWORDS: readonly RegExp[] = [
  /\btscd\b/,
  /\btai san co dinh\b/,
  /\bccdc\b/,
  /\bcong cu dung cu\b/,
  /\bfixed asset\b/,
  /\bmay moc thiet bi\b/,
  /\bthiet bi van phong\b/,
  /\bphan bo ccdc\b/,
  /\bnguyen gia\b/,
];

const SERVICE_KEYWORDS: readonly RegExp[] = [
  /\bdich vu\b/,
  /\btu van\b/,
  /\bmarketing\b/,
  /\bquang cao\b/,
  /\btruyen thong\b/,
  /\bagency\b/,
  /\bseo\b/,
  /\bfacebook ads\b/,
  /\bgoogle ads\b/,
  /\btiktok ads\b/,
  /\bthiet ke\b/,
  /\bdesign\b/,
  /\blap trinh\b/,
  /\bphat trien phan mem\b/,
  /\bconsulting\b/,
  /\badvisory\b/,
  /\bservice\b/,
  /\bservices\b/,
  /\boutsource\b/,
  /\boutsourcing\b/,
  /\bgia cong\b/,
  /\bdao tao\b/,
  /\btraining\b/,
  /\bsu kien\b/,
  /\bevent\b/,
  /\bpr\b/,
  /\bbranding\b/,
  /\bthuong hieu\b/,
  /\bkiem toan\b/,
  /\bphap ly\b/,
  /\bluat su\b/,
  /\bmoi gioi\b/,
  /\bhoa hong\b/,
  /\bcham soc fanpage\b/,
  /\bchay quang cao\b/,
];

const RENT_KEYWORDS: readonly RegExp[] = [
  /\bthue van phong\b/,
  /\bthue mat bang\b/,
  /\bthue nha\b/,
  /\bthue kho\b/,
  /\bthue xuong\b/,
  /\bthue cua hang\b/,
  /\btien thue nha\b/,
  /\btien thue mat bang\b/,
  /\btien thue van phong\b/,
  /\bcho thue van phong\b/,
  /\bcho thue mat bang\b/,
  /\boffice rent\b/,
  /\brental\b/,
  /\blease\b/,
  /\bmat bang kinh doanh\b/,
  /\bchu nha\b/,
  /\blandlord\b/,
];

const INDIVIDUAL_LANDLORD_KEYWORDS: readonly RegExp[] = [
  /\bca nhan\b/,
  /\bchu nha\b/,
  /\bho kinh doanh\b/,
  /\blandlord\b/,
  /\bindividual\b/,
  /^ong /,
  /^ba /,
];

const IMPORT_KEYWORDS: readonly RegExp[] = [
  /\bnhap khau\b/,
  /\bhai quan\b/,
  /\bto khai hai quan\b/,
  /\bcustoms\b/,
  /\bimport\b/,
  /\bbill of lading\b/,
  /\bvan don\b/,
  /\bpacking list\b/,
  /\bcommercial invoice\b/,
  /\bfob\b/,
  /\bcif\b/,
  /\bexw\b/,
  /\bthue nhap khau\b/,
  /\blo hang nhap\b/,
  /\bthong quan\b/,
  /\bco form\b/,
];

const ACCRUAL_KEYWORDS: readonly RegExp[] = [
  /\btrich truoc\b/,
  /\bchi phi phai tra\b/,
  /\baccrual\b/,
  /\baccrued\b/,
  /\bcut off\b/,
  /\bcutoff\b/,
  /\bcat ky\b/,
  /\bphan bo ky\b/,
  /\bchuyen ky\b/,
  /\blien ky\b/,
  /\bcross period\b/,
  /\bky truoc\b/,
  /\bky sau\b/,
  /\btam tinh\b/,
];

const EVIDENCE_FILE_PATTERNS: Readonly<Record<CitEvidenceItemKind, readonly RegExp[]>> = {
  non_cash_payment: [
    /\bunc\b/,
    /\buy nhiem chi\b/,
    /\bchuyen khoan\b/,
    /\bgiay bao no\b/,
    /\bgbn\b/,
    /\bbank transfer\b/,
    /\bpayment slip\b/,
    /\blenh chuyen tien\b/,
    /\bremittance\b/,
    /\bwire transfer\b/,
  ],
  contract_or_po: [
    /\bhop dong\b/,
    /\bhdkt\b/,
    /\bhdm\b/,
    /\bhddv\b/,
    /\bhdmb\b/,
    /\bcontract\b/,
    /\bagreement\b/,
    /\bpurchase order\b/,
    /\bdon dat hang\b/,
    /\bpo [0-9]/,
    /\bbao gia\b/,
    /\bquotation\b/,
    /\bphu luc\b/,
  ],
  handover_minutes: [
    /\bban giao\b/,
    /\bbbbg\b/,
    /\bhandover\b/,
    /\bgiao nhan\b/,
    /\bphieu giao\b/,
    /\bdelivery note\b/,
    /\bdelivery receipt\b/,
  ],
  acceptance_minutes: [
    /\bnghiem thu\b/,
    /\bbbnt\b/,
    /\bthanh ly\b/,
    /\bacceptance\b/,
    /\bcompletion\b/,
    /\bhoan thanh\b/,
    /\bxac nhan dich vu\b/,
    /\bbao cao dich vu\b/,
    /\btimesheet\b/,
    /\bdeliverable\b/,
  ],
  commissioning_decision: [
    /\bdua vao su dung\b/,
    /\bquyet dinh\b/,
    /\bqdsd\b/,
    /\bcommissioning\b/,
    /\bput into use\b/,
    /\btang tscd\b/,
  ],
  depreciation_schedule: [
    /\bkhau hao\b/,
    /\bphan bo ccdc\b/,
    /\bthe tai san\b/,
    /\bbang khau hao\b/,
    /\bdepreciation\b/,
    /\bamortization\b/,
    /\bso tai san\b/,
    /\bbang phan bo\b/,
  ],
  lease_contract: [
    /\bhop dong thue\b/,
    /\bhop dong cho thue\b/,
    /\bhd thue\b/,
    /\bhdtn\b/,
    /\bhdthue\b/,
    /\blease\b/,
    /\brental agreement\b/,
    /\brental contract\b/,
    /\btenancy\b/,
  ],
  landlord_tax_receipt: [
    /\bgiay nop tien\b/,
    /\bgnt\b/,
    /\bbien lai thue\b/,
    /\bnop thue\b/,
    /\bthue tncn\b/,
    /\bthue cho thue\b/,
    /\btax receipt\b/,
    /\blandlord tax\b/,
    /\bchung tu nop thue\b/,
    /\bnsnn\b/,
  ],
  customs_declaration: [
    /\bto khai\b/,
    /\bhai quan\b/,
    /\btkhq\b/,
    /\bcustoms\b/,
    /\bthong quan\b/,
    /\becus\b/,
    /\bvnaccs\b/,
  ],
  commercial_invoice: [
    /\bcommercial invoice\b/,
    /\bhoa don thuong mai\b/,
    /\bproforma invoice\b/,
  ],
  packing_list: [
    /\bpacking list\b/,
    /\bpkl\b/,
    /\bphieu dong goi\b/,
    /\bbang ke chi tiet hang\b/,
  ],
  bill_of_lading: [
    /\bbill of lading\b/,
    /\bvan don\b/,
    /\bawb\b/,
    /\bair waybill\b/,
    /\bseaway\b/,
    /\bsea waybill\b/,
  ],
  import_tax_receipt: [
    /\bthue nhap khau\b/,
    /\bthue nk\b/,
    /\bthue gtgt hang nk\b/,
    /\bgiay nop tien\b/,
    /\bgnt\b/,
    /\bimport tax\b/,
    /\bcustoms duty\b/,
    /\bnsnn\b/,
    /\bbien lai thue\b/,
  ],
  fx_bank_transfer: [
    /\bswift\b/,
    /\bmt103\b/,
    /\btelegraphic\b/,
    /\bdien chuyen tien\b/,
    /\bchuyen tien quoc te\b/,
    /\bngoai te\b/,
    /\bunc\b/,
    /\buy nhiem chi\b/,
    /\bwire transfer\b/,
    /\bremittance\b/,
  ],
  period_handover_minutes: [
    /\bcat ky\b/,
    /\bchot ky\b/,
    /\bban giao ky\b/,
    /\bnghiem thu ky\b/,
    /\bxac nhan khoi luong\b/,
    /\bcut off\b/,
    /\bcutoff\b/,
    /\baccrual\b/,
    /\bperiod handover\b/,
    /\bbbnt\b/,
    /\bbbbg\b/,
    /\bnghiem thu\b/,
    /\bban giao\b/,
  ],
};

/**
 * Matches a diacritic-folded filename against all 15 VN CIT evidence item kinds.
 */
export function matchEvidenceFileKinds(filename: string): CitEvidenceItemKind[] {
  const normalized = normalizeMatchText(filename);
  if (normalized.length === 0) return [];
  const matched: CitEvidenceItemKind[] = [];
  for (const kind of CIT_EVIDENCE_ITEM_KIND_VALUES) {
    if (matchesAnyPattern(normalized, EVIDENCE_FILE_PATTERNS[kind])) {
      matched.push(kind);
    }
  }
  return matched;
}

function roundVnd(value: DecimalValue): DecimalValue {
  return Decimal.max(money(0), value).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
}

function formatVndDots(raw: string): string {
  const wholePart = raw.trim().split('.')[0] ?? '0';
  const digits = wholePart.replace(/\D/g, '') || '0';
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

function formatIsoDateVn(iso: string): string {
  const [y, m, d] = iso.split('-');
  if (!y || !m || !d) return iso;
  return `${d}/${m}/${y}`;
}

function hasPrefix(accounts: readonly string[], prefixes: readonly string[]): boolean {
  for (const raw of accounts) {
    const code = raw.trim();
    if (code.length === 0) continue;
    if (prefixes.some((p) => code.startsWith(p))) return true;
  }
  return false;
}

function isIndividualNonVatLandlord(doc: CitEvidenceDocumentInput): boolean {
  if (!doc.sellerTaxCode || doc.sellerTaxCode.trim().length === 0) return true;
  const zeroVat = money(doc.vatAmount).isZero();
  if (doc.partyKind === 'person' && zeroVat) return true;
  if (zeroVat) {
    const combined = normalizeMatchText([doc.sellerName, ...doc.lineDescriptions, doc.entryDescription ?? ''].join(' '));
    if (matchesAnyPattern(combined, INDIVIDUAL_LANDLORD_KEYWORDS)) return true;
  }
  return false;
}

function isNonCashSettled(doc: CitEvidenceDocumentInput): {
  settled: boolean;
  source: 'input_vat_check' | 'supplier_payment' | 'cash_voucher' | null;
} {
  if (doc.paidByInputVatCheck) {
    return { settled: true, source: 'input_vat_check' };
  }
  const totalVnd = money(doc.total);
  const spVnd = Decimal.max(money(0), money(doc.supplierPaymentSettledVnd));
  const cvVnd = Decimal.max(money(0), money(doc.bankVoucherSettledVnd));

  if (doc.currency.trim().toUpperCase() !== 'VND' && doc.foreignTotal) {
    const foreignTotal = money(doc.foreignTotal);
    const spForeign = Decimal.max(money(0), money(doc.supplierPaymentSettledForeign ?? '0'));
    const fxVoucherForeign = Decimal.max(money(0), money(doc.fxBankVoucherSettledForeign ?? '0'));
    if (foreignTotal.greaterThan(0) && spForeign.plus(fxVoucherForeign).greaterThanOrEqualTo(foreignTotal)) {
      return {
        settled: true,
        source:
          spForeign.greaterThanOrEqualTo(fxVoucherForeign) && spForeign.greaterThan(0)
            ? 'supplier_payment'
            : 'cash_voucher',
      };
    }
  }

  if (totalVnd.greaterThan(0) && spVnd.plus(cvVnd).greaterThanOrEqualTo(totalVnd)) {
    return {
      settled: true,
      source: spVnd.greaterThanOrEqualTo(cvVnd) && spVnd.greaterThan(0) ? 'supplier_payment' : 'cash_voucher',
    };
  }
  return { settled: false, source: null };
}

function isFxBankTransferSettled(doc: CitEvidenceDocumentInput): {
  settled: boolean;
  source: 'supplier_payment' | 'cash_voucher' | null;
} {
  if (doc.currency.trim().toUpperCase() !== 'VND' && doc.foreignTotal) {
    const foreignTotal = money(doc.foreignTotal);
    const spForeign = Decimal.max(money(0), money(doc.supplierPaymentSettledForeign ?? '0'));
    const fxVoucherForeign = Decimal.max(money(0), money(doc.fxBankVoucherSettledForeign ?? '0'));
    if (foreignTotal.greaterThan(0) && spForeign.plus(fxVoucherForeign).greaterThanOrEqualTo(foreignTotal)) {
      return {
        settled: true,
        source:
          spForeign.greaterThanOrEqualTo(fxVoucherForeign) && spForeign.greaterThan(0)
            ? 'supplier_payment'
            : 'cash_voucher',
      };
    }
  }
  const totalVnd = money(doc.total);
  const fxVoucherVnd = Decimal.max(money(0), money(doc.fxBankVoucherSettledVnd ?? '0'));
  if (totalVnd.greaterThan(0) && fxVoucherVnd.greaterThanOrEqualTo(totalVnd)) {
    return { settled: true, source: 'cash_voucher' };
  }
  return { settled: false, source: null };
}

function deriveInvoiceStatus(items: readonly CitEvidenceItem[]): CitEvidenceInvoiceStatus {
  if (items.every((item) => item.state === 'uploaded')) return 'complete';
  const hasMissing = items.some((item) => item.state === 'missing');
  if (hasMissing) return 'incomplete';
  const hasPendingReview = items.some((item) => item.state === 'received_pending_review');
  if (hasPendingReview) return 'pending_review';
  return 'waiting_client';
}

interface RequiredItemAccumulator {
  categories: CitEvidenceCategory[];
  legalRefId: LegalCitationId;
}

/**
 * Evidence item kinds produced internally by the buyer (bank debit slips, internal asset
 * decisions/depreciation cards, customs declarations/State Treasury tax receipts, SWIFT wires)
 * that must NOT be requested from the supplier in supplier-addressed reminder drafts.
 */
export const BUYER_INTERNAL_CIT_EVIDENCE_KINDS: ReadonlySet<CitEvidenceItemKind> = new Set([
  'non_cash_payment',
  'commissioning_decision',
  'depreciation_schedule',
  'customs_declaration',
  'import_tax_receipt',
  'fx_bank_transfer',
]);

function supplierRequestableMissingItems(inv: CitEvidenceInvoiceRow): CitEvidenceItem[] {
  return inv.items.filter(
    (item) => item.state === 'missing' && !BUYER_INTERNAL_CIT_EVIDENCE_KINDS.has(item.kind),
  );
}

/**
 * Builds deterministic supplier-grouped Vietnamese reminder drafts for non-bank invoices
 * (`bankLineId === null`) that still have missing supplier-requestable CIT evidence items.
 */
export function buildCitEvidenceReminderDraftVi(
  invoices: readonly CitEvidenceInvoiceRow[],
): { groups: CitEvidenceReminderGroup[]; combinedDraftVi: string | null } {
  const nonBankMissing = invoices.filter(
    (inv) => inv.bankLineId === null && supplierRequestableMissingItems(inv).length > 0,
  );
  if (nonBankMissing.length === 0) {
    return { groups: [], combinedDraftVi: null };
  }

  const bySeller = new Map<
    string,
    {
      sellerKey: string;
      partyId: string | null;
      sellerName: string;
      sellerTaxCode: string | null;
      invoices: CitEvidenceInvoiceRow[];
    }
  >();

  for (const inv of nonBankMissing) {
    const seller = normalizeSellerKey(inv.sellerTaxCode, inv.partyId);
    const sellerKey = seller?.key ?? `doc:${inv.documentId}`;
    const existing = bySeller.get(sellerKey);
    if (existing) {
      existing.invoices.push(inv);
      if (existing.sellerTaxCode === null && seller?.normalizedTaxCode) {
        existing.sellerTaxCode = seller.normalizedTaxCode;
      }
    } else {
      bySeller.set(sellerKey, {
        sellerKey,
        partyId: inv.partyId,
        sellerName: inv.sellerName,
        sellerTaxCode: seller?.normalizedTaxCode ?? inv.sellerTaxCode,
        invoices: [inv],
      });
    }
  }

  const sortedGroups = [...bySeller.values()].sort((a, b) => {
    const nameCmp = a.sellerName.localeCompare(b.sellerName, 'vi');
    if (nameCmp !== 0) return nameCmp;
    return a.sellerKey < b.sellerKey ? -1 : a.sellerKey > b.sellerKey ? 1 : 0;
  });

  const groups: CitEvidenceReminderGroup[] = sortedGroups.map((group) => {
    const sortedInvoices = [...group.invoices].sort((a, b) => {
      if (a.invoiceDate !== b.invoiceDate) return a.invoiceDate < b.invoiceDate ? -1 : 1;
      if (a.invoiceNumber !== b.invoiceNumber) return a.invoiceNumber < b.invoiceNumber ? -1 : 1;
      return a.documentId < b.documentId ? -1 : a.documentId > b.documentId ? 1 : 0;
    });

    let missingItemCount = 0;
    const lines: string[] = [
      `Kính gửi Quý đối tác ${group.sellerName}${group.sellerTaxCode ? ` (MST: ${group.sellerTaxCode})` : ''},`,
      'Để hoàn thiện hồ sơ chứng từ chi phí được trừ thuế TNDN, vui lòng hỗ trợ bổ sung các chứng từ còn thiếu cho các hóa đơn sau:',
    ];

    for (const inv of sortedInvoices) {
      const missingKinds = supplierRequestableMissingItems(inv).map(
        (item) => CIT_EVIDENCE_ITEM_LABELS_VI[item.kind],
      );
      missingItemCount += missingKinds.length;
      const invRef = `${inv.invoiceSeries ? `${inv.invoiceSeries}-` : ''}${inv.invoiceNumber}`;
      const origCurrency = inv.currency.trim().toUpperCase();
      const currencyNote = origCurrency && origCurrency !== 'VND' ? `, nguyên tệ ${origCurrency}` : '';
      lines.push(
        `- Hóa đơn ${invRef} ngày ${formatIsoDateVn(inv.invoiceDate)} (tổng ${formatVndDots(inv.total)} VND${currencyNote}): thiếu ${missingKinds.join('; ')}.`,
      );
    }

    lines.push('Xin cảm ơn Quý đối tác đã phối hợp.');

    return {
      sellerKey: group.sellerKey,
      partyId: group.partyId,
      sellerName: group.sellerName,
      sellerTaxCode: group.sellerTaxCode,
      invoiceCount: sortedInvoices.length,
      missingItemCount,
      documentIds: sortedInvoices.map((inv) => inv.documentId),
      draftVi: lines.join('\n'),
    };
  });

  const combinedDraftVi = groups.map((g) => g.draftVi).join('\n\n---\n\n');
  return { groups, combinedDraftVi };
}

/**
 * Pure deterministic evaluator for all 6 Vietnamese CIT deductible expense evidence categories.
 */
export function evaluateCitExpenseEvidence(
  documents: readonly CitEvidenceDocumentInput[],
  options: EvaluateCitEvidenceOptions,
): CitEvidenceChecklistResult {
  const citRate = money(options.citRate ?? DEFAULT_CIT_EXPOSURE_RATE);
  const liveDocs = documents.filter((d) => d.voided !== true && money(d.total).greaterThan(0));

  // Pre-compute same-day seller aggregate totals across all non-voided positive-total invoices,
  // preferring caller-provided full cross-period same-day totals when present.
  const sameDayTotals = new Map<string, DecimalValue>();
  for (const doc of liveDocs) {
    const seller = normalizeSellerKey(doc.sellerTaxCode, doc.partyId);
    if (!seller) continue;
    const key = `${seller.key}\0${doc.invoiceDate}`;
    const prev = sameDayTotals.get(key) ?? money(0);
    sameDayTotals.set(key, prev.plus(money(doc.total)));
  }
  if (options.sameDaySellerTotals) {
    for (const [key, totalStr] of options.sameDaySellerTotals.entries()) {
      const provided = money(totalStr);
      const current = sameDayTotals.get(key) ?? money(0);
      if (provided.greaterThan(current)) {
        sameDayTotals.set(key, provided);
      }
    }
  }

  const allEvaluatedRows: CitEvidenceInvoiceRow[] = [];

  for (const doc of liveDocs) {
    const normalizedCurrency = (doc.currency || 'VND').trim().toUpperCase();
    const totalDec = money(doc.total);
    const subtotalDec = money(doc.subtotal);
    const threshold = nonCashThreshold(doc.invoiceDate);
    const thresholdDec = money(threshold.amount);

    const seller = normalizeSellerKey(doc.sellerTaxCode, doc.partyId);
    const sameDayKey = seller ? `${seller.key}\0${doc.invoiceDate}` : null;
    const sameDayTotalDec = sameDayKey ? (sameDayTotals.get(sameDayKey) ?? totalDec) : totalDec;
    const singleOverThreshold = totalDec.greaterThanOrEqualTo(thresholdDec);
    const sameDayAggregateTriggered = !singleOverThreshold && sameDayTotalDec.greaterThanOrEqualTo(thresholdDec);
    const overNonCashThreshold = singleOverThreshold || sameDayAggregateTriggered;

    const combinedText = normalizeMatchText(
      [...doc.lineDescriptions, doc.entryDescription ?? ''].join(' '),
    );
    const has211Or213 = hasPrefix(doc.debitAccounts, FIXED_ASSET_ACCOUNT_PREFIXES);
    const has242 = hasPrefix(doc.debitAccounts, ['242']);
    const has335 = hasPrefix(doc.debitAccounts, ['335']);
    const hasExpenseAccount = hasPrefix(doc.debitAccounts, EXPENSE_PREFIXES);
    const hasInventoryAccount = hasPrefix(doc.debitAccounts, INVENTORY_PREFIXES);
    const hasAssetKeyword = matchesAnyPattern(combinedText, FIXED_ASSET_KEYWORDS);
    const hasServiceKeyword = matchesAnyPattern(combinedText, SERVICE_KEYWORDS);
    const hasRentKeyword = matchesAnyPattern(combinedText, RENT_KEYWORDS);
    const hasImportKeyword = matchesAnyPattern(combinedText, IMPORT_KEYWORDS);
    const hasAccrualKeyword = matchesAnyPattern(combinedText, ACCRUAL_KEYWORDS);

    const isRent =
      hasRentKeyword &&
      (hasExpenseAccount || has242 || doc.debitAccounts.length === 0);
    const isService = hasExpenseAccount && hasServiceKeyword && !isRent;
    // Foreign-currency service/rent invoices (e.g. USD SaaS/consulting booked to 642) are NOT physical
    // goods imports unless explicit import/customs keywords or inventory/asset indicators are present.
    const isImport =
      hasImportKeyword ||
      (normalizedCurrency !== 'VND' &&
        (hasInventoryAccount || has211Or213 || hasAssetKeyword || (!isService && !isRent)));
    const isCrossPeriod =
      doc.invoiceDate.slice(0, 7) !== options.month ||
      ((has335 || has242) && hasAccrualKeyword);
    const isPureInventory = hasInventoryAccount && !has211Or213 && !has242 && !hasAssetKeyword;
    const isFixedAssetOrTool =
      has211Or213 ||
      hasAssetKeyword ||
      (has242 && !isRent && !(hasAccrualKeyword && !hasAssetKeyword)) ||
      (subtotalDec.greaterThanOrEqualTo(money(FIXED_ASSET_THRESHOLD_VND)) &&
        !isService &&
        !isRent &&
        !isImport &&
        !isPureInventory);

    const categories: CitEvidenceCategory[] = [];
    const legalRefSet = new Set<LegalCitationId>();
    const requiredMap = new Map<CitEvidenceItemKind, RequiredItemAccumulator>();

    const addRequired = (
      kind: CitEvidenceItemKind,
      category: CitEvidenceCategory,
      legalRefId: LegalCitationId,
    ): void => {
      legalRefSet.add(legalRefId);
      const existing = requiredMap.get(kind);
      if (existing) {
        if (!existing.categories.includes(category)) {
          existing.categories.push(category);
        }
      } else {
        requiredMap.set(kind, { categories: [category], legalRefId });
      }
    };

    // 1. non_cash_over_threshold
    if (overNonCashThreshold) {
      const refId = resolveNonCashPaymentLegalRefId(doc.invoiceDate);
      categories.push('non_cash_over_threshold');
      addRequired('non_cash_payment', 'non_cash_over_threshold', refId);
      if (doc.dueDate !== null && doc.dueDate > doc.invoiceDate) {
        addRequired('contract_or_po', 'non_cash_over_threshold', refId);
      }
    }

    // 2. fixed_asset_or_tool
    if (isFixedAssetOrTool) {
      const refId: LegalCitationId = 'vn/tt/45-2013-btc/art-3';
      categories.push('fixed_asset_or_tool');
      addRequired('contract_or_po', 'fixed_asset_or_tool', refId);
      addRequired('handover_minutes', 'fixed_asset_or_tool', refId);
      addRequired('acceptance_minutes', 'fixed_asset_or_tool', refId);
      addRequired('commissioning_decision', 'fixed_asset_or_tool', refId);
      addRequired('depreciation_schedule', 'fixed_asset_or_tool', refId);
    }

    // 3. services_consulting_marketing
    if (isService) {
      const refId: LegalCitationId = 'vn/tt/96-2015-btc/art-4';
      categories.push('services_consulting_marketing');
      addRequired('contract_or_po', 'services_consulting_marketing', refId);
      addRequired('acceptance_minutes', 'services_consulting_marketing', refId);
      if (overNonCashThreshold) {
        addRequired('non_cash_payment', 'services_consulting_marketing', resolveNonCashPaymentLegalRefId(doc.invoiceDate));
      }
    }

    // 4. office_rent_individual_landlord
    if (isRent) {
      const refId: LegalCitationId = 'vn/tt/96-2015-btc/art-4';
      categories.push('office_rent_individual_landlord');
      addRequired('lease_contract', 'office_rent_individual_landlord', refId);
      if (isIndividualNonVatLandlord(doc)) {
        addRequired('landlord_tax_receipt', 'office_rent_individual_landlord', refId);
      }
      if (overNonCashThreshold) {
        addRequired('non_cash_payment', 'office_rent_individual_landlord', resolveNonCashPaymentLegalRefId(doc.invoiceDate));
      }
    }

    // 5. import_goods
    if (isImport) {
      const refId: LegalCitationId = 'vn/tt/78-2014-btc/art-6';
      categories.push('import_goods');
      addRequired('customs_declaration', 'import_goods', refId);
      addRequired('commercial_invoice', 'import_goods', refId);
      addRequired('packing_list', 'import_goods', refId);
      addRequired('bill_of_lading', 'import_goods', refId);
      addRequired('import_tax_receipt', 'import_goods', refId);
      addRequired('fx_bank_transfer', 'import_goods', refId);
    }

    // 6. cross_period_accrual
    if (isCrossPeriod) {
      const refId: LegalCitationId = 'vn/tt/78-2014-btc/art-6';
      categories.push('cross_period_accrual');
      addRequired('period_handover_minutes', 'cross_period_accrual', refId);
    }

    if (categories.length === 0) continue;

    categories.sort((a, b) => CATEGORY_ORDER[a] - CATEGORY_ORDER[b]);

    // Pre-index candidate files by matched evidence kind.
    const verifiedFilesByKind = new Map<CitEvidenceItemKind, CitEvidenceLinkedFile[]>();
    const pendingFilesByKind = new Map<CitEvidenceItemKind, CitEvidenceLinkedFile[]>();
    const unclassifiedPendingFiles: CitEvidenceLinkedFile[] = [];

    for (const file of doc.candidateFiles) {
      const linked: CitEvidenceLinkedFile = {
        fileId: file.fileId,
        filename: file.filename,
        source: file.source,
      };
      const matchedKinds = matchEvidenceFileKinds(file.filename);
      if (matchedKinds.length === 0) {
        if (!file.verified && file.requestWide !== true) {
          unclassifiedPendingFiles.push(linked);
        }
        continue;
      }
      const bucketMap = file.verified ? verifiedFilesByKind : pendingFilesByKind;
      for (const kind of matchedKinds) {
        const list = bucketMap.get(kind);
        if (list) {
          if (!list.some((x) => x.fileId === linked.fileId)) list.push(linked);
        } else {
          bucketMap.set(kind, [linked]);
        }
      }
    }

    const bankSettled = isNonCashSettled(doc);
    const fxBankSettled = isFxBankTransferSettled(doc);
    const req = doc.documentRequest;
    const reqIsOpen =
      req !== null &&
      (req.requestStatus === 'draft' ||
        req.requestStatus === 'sent' ||
        req.requestStatus === 'partially_received');
    const reqHasPendingReview =
      req !== null &&
      reqIsOpen &&
      (req.itemStatus === 'received' || (req.itemStatus === 'pending' && req.receivedCount > 0));
    const reqWaitingClient =
      req !== null &&
      reqIsOpen &&
      (req.itemStatus === 'pending' || req.itemStatus === 'received');

    const sortedKinds = [...requiredMap.keys()].sort((a, b) => ITEM_KIND_ORDER[a] - ITEM_KIND_ORDER[b]);
    const items: CitEvidenceItem[] = sortedKinds.map((kind) => {
      const acc = requiredMap.get(kind)!;
      const reqCats = [...acc.categories].sort((a, b) => CATEGORY_ORDER[a] - CATEGORY_ORDER[b]);

      // Step 1: Deterministic structural auto-detection
      if (kind === 'non_cash_payment' && bankSettled.settled && bankSettled.source !== null) {
        return {
          kind,
          requiredByCategories: reqCats,
          state: 'uploaded',
          autoDetected: true,
          source: bankSettled.source,
          matchedFiles: verifiedFilesByKind.get(kind) ?? [],
          legalRefId: acc.legalRefId,
        };
      }
      if (kind === 'fx_bank_transfer' && fxBankSettled.settled && fxBankSettled.source !== null) {
        return {
          kind,
          requiredByCategories: reqCats,
          state: 'uploaded',
          autoDetected: true,
          source: fxBankSettled.source,
          matchedFiles: verifiedFilesByKind.get(kind) ?? [],
          legalRefId: acc.legalRefId,
        };
      }
      if (kind === 'depreciation_schedule' && doc.hasFixedAssetRecord) {
        return {
          kind,
          requiredByCategories: reqCats,
          state: 'uploaded',
          autoDetected: true,
          source: 'fixed_asset',
          matchedFiles: verifiedFilesByKind.get(kind) ?? [],
          legalRefId: acc.legalRefId,
        };
      }
      if (kind === 'contract_or_po' && doc.hasPurchaseLineSourceLink) {
        return {
          kind,
          requiredByCategories: reqCats,
          state: 'uploaded',
          autoDetected: true,
          source: 'purchase_line_source',
          matchedFiles: verifiedFilesByKind.get(kind) ?? [],
          legalRefId: acc.legalRefId,
        };
      }

      // Step 2: Verified uploaded files matched by diacritic-folded keywords
      const verifiedFiles = verifiedFilesByKind.get(kind) ?? [];
      if (verifiedFiles.length > 0) {
        return {
          kind,
          requiredByCategories: reqCats,
          state: 'uploaded',
          autoDetected: false,
          source: verifiedFiles[0]!.source,
          matchedFiles: verifiedFiles,
          legalRefId: acc.legalRefId,
        };
      }

      // Step 3: Wave 6A or unapproved intake files awaiting accountant review
      const pendingFiles = pendingFilesByKind.get(kind) ?? [];
      if (pendingFiles.length > 0) {
        return {
          kind,
          requiredByCategories: reqCats,
          state: 'received_pending_review',
          autoDetected: false,
          source: pendingFiles[0]!.source,
          matchedFiles: pendingFiles,
          legalRefId: acc.legalRefId,
        };
      }
      if (reqHasPendingReview && unclassifiedPendingFiles.length > 0) {
        return {
          kind,
          requiredByCategories: reqCats,
          state: 'received_pending_review',
          autoDetected: false,
          source: 'document_request_item',
          matchedFiles: unclassifiedPendingFiles,
          legalRefId: acc.legalRefId,
        };
      }

      // Step 4: Active Wave 6A request waiting on client upload
      if (reqWaitingClient) {
        return {
          kind,
          requiredByCategories: reqCats,
          state: 'waiting_client',
          autoDetected: false,
          source: 'document_request_item',
          matchedFiles: [],
          legalRefId: acc.legalRefId,
        };
      }

      // Step 5: Missing
      return {
        kind,
        requiredByCategories: reqCats,
        state: 'missing',
        autoDetected: false,
        source: 'none',
        matchedFiles: [],
        legalRefId: acc.legalRefId,
      };
    });

    let uploadedCount = 0;
    let pendingReviewCount = 0;
    let waitingClientCount = 0;
    let missingCount = 0;
    for (const item of items) {
      if (item.state === 'uploaded') uploadedCount += 1;
      else if (item.state === 'received_pending_review') pendingReviewCount += 1;
      else if (item.state === 'waiting_client') waitingClientCount += 1;
      else missingCount += 1;
    }

    const status = deriveInvoiceStatus(items);
    // Deferred-payment invoice not yet due as of options.asOfDate with a written contract/PO
    // uploaded does not trigger immediate 20% CIT disallowance solely for immature non_cash_payment.
    const isImmatureDeferred =
      doc.dueDate !== null && doc.dueDate > doc.invoiceDate && doc.dueDate > options.asOfDate;
    const contractUploaded = items.some(
      (item) => item.kind === 'contract_or_po' && item.state === 'uploaded',
    );
    const onlyImmatureNonCashPending =
      isImmatureDeferred &&
      contractUploaded &&
      items.every((item) => item.state === 'uploaded' || item.kind === 'non_cash_payment');
    const citExposureDec =
      status === 'complete' || onlyImmatureNonCashPending
        ? money(0)
        : roundVnd(Decimal.max(money(0), subtotalDec).times(citRate));

    allEvaluatedRows.push({
      documentId: doc.id,
      partyId: doc.partyId,
      sellerName: doc.sellerName,
      sellerTaxCode: doc.sellerTaxCode,
      invoiceSeries: doc.invoiceSeries,
      invoiceNumber: doc.invoiceNumber,
      invoiceDate: doc.invoiceDate,
      entryDate: doc.entryDate,
      dueDate: doc.dueDate,
      currency: normalizedCurrency,
      subtotal: canonical(subtotalDec),
      vatAmount: canonical(money(doc.vatAmount)),
      total: canonical(totalDec),
      citExposure: canonical(citExposureDec),
      categories,
      legalRefIds: [...legalRefSet],
      sameDaySellerTotal: canonical(sameDayTotalDec),
      sameDayAggregateTriggered,
      status,
      requiredCount: items.length,
      uploadedCount,
      pendingReviewCount,
      waitingClientCount,
      missingCount,
      items,
      bankLineId: doc.bankLineId,
      bankLineMatchKind: doc.bankLineMatchKind,
      documentRequest: doc.documentRequest,
    });
  }

  // Deterministic ordering: incomplete first -> highest CIT exposure -> newest invoice date -> documentId.
  allEvaluatedRows.sort((a, b) => {
    const statusCmp = INVOICE_STATUS_ORDER[a.status] - INVOICE_STATUS_ORDER[b.status];
    if (statusCmp !== 0) return statusCmp;
    const expCmp = money(b.citExposure).comparedTo(money(a.citExposure));
    if (expCmp !== 0) return expCmp;
    if (a.invoiceDate !== b.invoiceDate) return a.invoiceDate > b.invoiceDate ? -1 : 1;
    return a.documentId < b.documentId ? -1 : a.documentId > b.documentId ? 1 : 0;
  });

  // Compute summary over ALL evaluated rows (before UI filters/limit) so totals stay accurate.
  const byCategory: Record<CitEvidenceCategory, number> = {
    non_cash_over_threshold: 0,
    fixed_asset_or_tool: 0,
    services_consulting_marketing: 0,
    office_rent_individual_landlord: 0,
    import_goods: 0,
    cross_period_accrual: 0,
  };
  let completeInvoiceCount = 0;
  let pendingReviewInvoiceCount = 0;
  let waitingClientInvoiceCount = 0;
  let incompleteInvoiceCount = 0;
  let totalRequiredItems = 0;
  let uploadedItemCount = 0;
  let receivedPendingReviewItemCount = 0;
  let waitingClientItemCount = 0;
  let missingItemCount = 0;
  let totalCitExposure = money(0);

  for (const row of allEvaluatedRows) {
    for (const cat of row.categories) {
      byCategory[cat] += 1;
    }
    if (row.status === 'complete') completeInvoiceCount += 1;
    else if (row.status === 'pending_review') pendingReviewInvoiceCount += 1;
    else if (row.status === 'waiting_client') waitingClientInvoiceCount += 1;
    else incompleteInvoiceCount += 1;

    totalRequiredItems += row.requiredCount;
    uploadedItemCount += row.uploadedCount;
    receivedPendingReviewItemCount += row.pendingReviewCount;
    waitingClientItemCount += row.waitingClientCount;
    missingItemCount += row.missingCount;
    totalCitExposure = totalCitExposure.plus(money(row.citExposure));
  }

  let filtered = allEvaluatedRows;
  if (options.category !== undefined) {
    filtered = filtered.filter((r) => r.categories.includes(options.category!));
  }
  if (options.status !== undefined) {
    filtered = filtered.filter((r) => r.status === options.status);
  }
  const cap = Math.max(1, Math.min(options.limit ?? CIT_EVIDENCE_SCAN_DOC_LIMIT, CIT_EVIDENCE_SCAN_DOC_LIMIT));
  const invoices = filtered.slice(0, cap);

  const { groups: reminderDrafts, combinedDraftVi: reminderDraftVi } =
    buildCitEvidenceReminderDraftVi(allEvaluatedRows);
  const sourceTruncated = options.sourceTruncated === true;

  return {
    month: options.month,
    legalEntityId: options.legalEntityId,
    asOfDate: options.asOfDate,
    summary: {
      scannedDocumentCount: liveDocs.length,
      flaggedInvoiceCount: allEvaluatedRows.length,
      completeInvoiceCount,
      pendingReviewInvoiceCount,
      waitingClientInvoiceCount,
      incompleteInvoiceCount,
      totalRequiredItems,
      uploadedItemCount,
      receivedPendingReviewItemCount,
      waitingClientItemCount,
      missingItemCount,
      byCategory,
      totalCitExposureVnd: canonical(totalCitExposure),
      citRate: canonical(citRate),
      sourceTruncated,
    },
    invoices,
    reminderDrafts,
    reminderDraftVi,
    sourceTruncated,
  };
}

export const CIT_EVIDENCE_CATEGORIES = CIT_EVIDENCE_CATEGORY_VALUES;
export const CIT_EVIDENCE_ITEM_KINDS = CIT_EVIDENCE_ITEM_KIND_VALUES;
