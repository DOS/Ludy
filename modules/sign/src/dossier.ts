// SPDX-License-Identifier: AGPL-3.0-only
// Per-envelope & quarterly tax/accountant audit dossier assembly, deterministic readiness checks,
// formula-safe CSV generation, and audit logging for @ludy/mod-sign (#5965).
import { sql } from 'kysely';
import { z } from 'zod';
import { csvCell } from '@ludy/kernel';
import {
  SIGN_DOSSIER_MAX_ENTRIES,
  SIGN_DOSSIER_MAX_ENVELOPES,
  SIGN_DOSSIER_MAX_RAW_BYTES,
  SIGN_NUMERIC_VALUE_PATTERN,
  zId,
  zSignDossierFilterInput,
  type SignDossierEnvelopeReadiness,
  type SignDossierFilterInput,
  type SignDossierReadinessIssue,
  type SignDossierReadinessLevel,
  type SignDossierReadinessResult,
  type SignDossierTaxAuditMatrix,
  type SignDossierTaxAuditPiece,
  type SignDossierTaxAuditPieceItem,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal } from '@ludy/l10n-vn';
import { sanitizeZipSegment, type DossierZipManifestEntry } from './dossier-zip.ts';
import {
  applyEnvelopeVisibilityFilter,
  assertCanAccessEnvelopeRow,
  canAccessEnvelopeRow,
} from './hr-visibility.ts';
import {
  applyMeetingMinutesVisibilityFilter,
  assertCanAccessMeetingMinutesEnvelopeRow,
} from './meeting-visibility.ts';
import { SIGN_READERS, type SignCommandList, type SignQueryList } from './shared.ts';

const CONFIDENTIAL_SOURCE_KINDS = ['hr_contract', 'meeting_minutes'] as const;
const FORMULA_TOTAL_EXCLUDE_RE = /\b(?:sub\s*total|tam\s*tinh|chua\s*thue|pre\s*tax|vat|thue|tax|discount|chiet\s*khau)\b/i;
const FORMULA_TOTAL_KEY_RE = /\b(?:grand\s*total|contract\s*value|total\s*amount|tong\s*cong|tong\s*gia\s*tri|gia\s*tri\s*hop\s*dong|tong\s*thanh\s*toan|thanh\s*tien|tong|total)\b/i;
const MST_FIELD_RE = /(?:^|[\s.])(?:mst|tax\s*code|ma\s*so\s*thue|taxcode)(?:$|[\s.])/i;
const ACCEPTANCE_TITLE_RE = /\b(?:bien ban (?:nghiem thu|thanh ly|ban giao)|acceptance (?:certificate|minutes|report|protocol)|liquidation (?:minutes|agreement|report)|handover (?:minutes|certificate|report)|final settlement)\b/i;
const ACCEPTANCE_TITLE_EXCLUDE_RE = /\b(?:gia han|dieu chinh|sua doi|extension|amendment)\b/i;
const CONTRACT_TITLE_PREFIX_RE = /^(?:hop dong|contract|agreement)\b/i;
const PROJECT_CHANGE_ORDER_TITLE_RE = /\b(?:phu luc|change order|addendum)\b/i;

function isAcceptanceEnvelopeTitle(title: string | null | undefined): boolean {
  const norm = normalizeLabelText(title);
  return Boolean(norm && ACCEPTANCE_TITLE_RE.test(norm) && !ACCEPTANCE_TITLE_EXCLUDE_RE.test(norm));
}
const INVOICE_STRONG_ATTACHMENT_RE = /\b(?:hoa don|hoadon|gtgt|e ?invoice|phieu chi|phieu thu|bien lai chi|invoice|vat invoice|hoa don vat)\b/i;
const INVOICE_REQUEST_EXCLUDE_RE = /\b(?:(?:thong tin|de nghi|yeu cau)\s+(?:(?:xuat|thanh toan|chuyen khoan)\s+)?(?:(?:tien|theo|cho|cac)\s+)?(?:hoa don|hoadon|gtgt|e ?invoice|invoice)|payment\s+request|(?:invoice|vat)\s+(?:request|info|information)|huong dan\s+(?:thanh toan|xuat\s+hoa don))\b/i;
const NON_INVOICE_BILL_RECEIPT_EXCLUDE_RE = /\b(?:bill of (?:lading|materials|quantities)|(?:delivery|goods|warehouse) receipt)\b/i;
const INVOICE_DIACRITIC_VAT_RE = /(?:^|[\s._/-])vat(?:$|[\s._/-])/i;
const INVOICE_NON_TAX_VAT_RE = /\bvat[\s./_-]+(?:tu|lieu|dung|pham|chat|the)\b/i;
const INVOICE_WEAK_RECEIPT_RE = /\b(?:receipt|bill)\b/i;
const BANK_PROOF_TOKEN_ALT = '(?:unc|uy nhiem chi|chung tu ngan hang|chuyen khoan|sao ke|bank proof|bank receipt|transfer proof|payment proof|wire receipt|giay bao no|giay bao co)';
const INVOICE_TERM_ALT = '(?:hoa don|hoadon|gtgt|e ?invoice|invoice|vat)(?:\\s+(?:vat|gtgt))?';
const BANK_PROOF_ATTACHMENT_RE = new RegExp(`\\b${BANK_PROOF_TOKEN_ALT}\\b`, 'i');
const BANK_REQUEST_EXCLUDE_RE = /\b(?:thong tin|de nghi|yeu cau|huong dan)\s+(?:thanh toan\s+)?chuyen khoan\b/i;
const COMBINED_INVOICE_AND_BANK_RE = new RegExp(
  `\\b(?:${INVOICE_TERM_ALT}(?:\\s+(?:va|and|kem)\\s+|\\s*[&+]\\s*)${BANK_PROOF_TOKEN_ALT}|${BANK_PROOF_TOKEN_ALT}(?:\\s+(?:va|and|kem)\\s+|\\s*[&+]\\s*)${INVOICE_TERM_ALT})\\b`,
  'i',
);

export function classifyTaxAttachmentEvidence(
  label: string | null | undefined,
  filename: string | null | undefined,
): { readonly isInvoice: boolean; readonly isBankProof: boolean } {
  const rawCombined = `${label ?? ''} ${filename ?? ''}`;
  // Treat dots as separators here (without changing shared normalizeLabelText used by MST parsing)
  // so dot-delimited filenames like hoa.don.001.pdf and uy.nhiem.chi.pdf match multi-word tokens.
  const desc = normalizeLabelText(rawCombined.replace(/\./g, ' '));
  if (!desc) return { isInvoice: false, isBankProof: false };
  const nfcLower = rawCombined.normalize('NFC').toLowerCase();
  if (BANK_REQUEST_EXCLUDE_RE.test(desc)) {
    return { isInvoice: false, isBankProof: false };
  }
  const isBankProof = BANK_PROOF_ATTACHMENT_RE.test(desc);
  if (INVOICE_REQUEST_EXCLUDE_RE.test(desc)) {
    return { isInvoice: false, isBankProof };
  }
  // Require diacritic-preserving "vat" (so Vietnamese "vật tư"/"vật liệu" never match) and reject ASCII "vat tu/lieu/...".
  const hasExplicitVat =
    INVOICE_DIACRITIC_VAT_RE.test(nfcLower) &&
    !INVOICE_NON_TAX_VAT_RE.test(nfcLower) &&
    !INVOICE_NON_TAX_VAT_RE.test(desc);
  if (!isBankProof) {
    const isWeakInvoice =
      !NON_INVOICE_BILL_RECEIPT_EXCLUDE_RE.test(desc) && INVOICE_WEAK_RECEIPT_RE.test(desc);
    const isInvoice =
      INVOICE_STRONG_ATTACHMENT_RE.test(desc) || hasExplicitVat || isWeakInvoice;
    return { isInvoice, isBankProof: false };
  }
  // When bank proof is matched, treat any invoice mention as a payment reference by default.
  // Credit both only when an explicit conjunction sits directly between the invoice and bank terms.
  const descKeepAmpPlus = desc.replace(/\s+/g, ' ');
  const rawAsciiConj = rawCombined
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  const hasExplicitInvoice = INVOICE_STRONG_ATTACHMENT_RE.test(desc) || hasExplicitVat;
  const isInvoice =
    hasExplicitInvoice &&
    (COMBINED_INVOICE_AND_BANK_RE.test(descKeepAmpPlus) ||
      COMBINED_INVOICE_AND_BANK_RE.test(rawAsciiConj));
  return { isInvoice, isBankProof: true };
}

function normalizeLabelText(value: string | null | undefined): string {
  if (!value) return '';
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

type SignDossierFileKind =
  | 'sealed'
  | 'certificate'
  | 'source'
  | 'document'
  | 'ca_pades'
  | 'attachment'
  | 'deposit_proof'
  | 'deposit_vietqr';

interface SignDossierFileRef {
  readonly fileId: string;
  readonly entryName: string;
  readonly kind: SignDossierFileKind;
  readonly storageKey: string;
  readonly generation: string | null;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly filename: string;
  readonly contentType: string;
  readonly fieldLabel?: string | null | undefined;
  readonly signerName?: string | null | undefined;
}

export interface SignDossierEnvelopeItem {
  readonly envelopeId: string;
  readonly folderName: string;
  readonly readiness: SignDossierEnvelopeReadiness;
  readonly sealedSha256: string | null;
  readonly parentEnvelopeId: string | null;
  readonly relationshipKind: string | null;
  readonly files: readonly SignDossierFileRef[];
}

export interface SignDossierDataResult {
  readonly mode: 'single' | 'bundle';
  readonly generatedAt: string;
  readonly filters: SignDossierFilterInput;
  readonly totalMatched: number;
  readonly truncated: boolean;
  readonly readiness: SignDossierReadinessResult;
  readonly items: readonly SignDossierEnvelopeItem[];
}

function assertUser(ctx: { actor: QueryContext['actor'] }): void {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Only authenticated workspace members can run this operation');
  }
}

function isoOrNull(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return new Date(value).toISOString();
}

function dateOrNull(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

function isConfidentialSourceKind(sourceKind: string): boolean {
  return sourceKind === 'hr_contract' || sourceKind === 'meeting_minutes';
}

const DOSSIER_CSV_FORMULA_RE = /^[=+\-@\t\r\n]/;

export function dossierCsvCell(value: string | null): string {
  if (value === null) return '';
  // Guard raw and trimStart values against =, +, -, @, \t, \r, \n formula triggers.
  const guarded =
    DOSSIER_CSV_FORMULA_RE.test(value) || DOSSIER_CSV_FORMULA_RE.test(value.trimStart())
      ? `'${value}`
      : value;
  return csvCell(guarded);
}

const SIGN_DOSSIER_CSV_HEADERS = [
  'Envelope ID',
  'Title',
  'Counterparty',
  'Tax Code (MST)',
  'Status',
  'Seal Status',
  'Certificate Code',
  'Source Kind',
  'Sent At',
  'Completed At',
  'Effective Date',
  'Expiry Date',
  'Currency',
  'Contract Value',
  'Formula Total',
  'Deposit Memo',
  'Deposit Amount',
  'Deposit Currency',
  'Sealed SHA-256',
  'Parent Envelope ID / Relationship',
  'Audit Readiness Status / Missing Items',
  'Tax Audit Score (4/4)',
  'Tax: Contract',
  'Tax: Acceptance',
  'Tax: VAT Invoice / Bill',
  'Tax: Bank Proof',
  'Tax: Missing Pieces',
] as const;

function formatTaxPieceCsvValue(piece: SignDossierTaxAuditPieceItem | undefined): string {
  if (!piece || piece.status === 'not_applicable') return 'N/A';
  if (piece.source === 'post_seal_sales_invoice_draft') return 'missing (draft)';
  if (piece.source === 'post_seal_expense_bill_unverified') return 'missing (bill ref unverified)';
  if (piece.source === 'paid_installment_unverified') return 'missing (paid unverified)';
  return piece.status;
}

export function buildAuditDossierCsv(items: readonly SignDossierEnvelopeItem[]): string {
  const headerLine = SIGN_DOSSIER_CSV_HEADERS.map((h) => dossierCsvCell(h)).join(',');
  const rows = items.map((item) => {
    const r = item.readiness;
    const m = r.taxAuditMatrix;
    const parentInfo = item.parentEnvelopeId
      ? item.relationshipKind
        ? `${item.parentEnvelopeId} (${item.relationshipKind})`
        : item.parentEnvelopeId
      : item.relationshipKind ?? null;
    const readinessSummary =
      r.missingItems.length > 0 ? `${r.readinessStatus}: ${r.missingItems.join('; ')}` : r.readinessStatus;
    const taxScore = m && m.applicable ? `${m.completeCount} of ${m.totalCount}` : 'N/A';
    const taxMissing = m && m.applicable ? m.missingPieces.join('; ') : '';

    return [
      r.envelopeId,
      r.title,
      r.counterpartyName,
      r.taxCode,
      r.status,
      r.sealStatus,
      r.certificateCode,
      r.sourceKind,
      r.sentAt,
      r.completedAt,
      r.effectiveDate,
      r.expiryDate,
      r.currency,
      r.contractValue,
      r.formulaTotal,
      r.depositMemo,
      r.depositAmount,
      r.depositCurrency,
      item.sealedSha256,
      parentInfo,
      readinessSummary,
      taxScore,
      formatTaxPieceCsvValue(m?.contract),
      formatTaxPieceCsvValue(m?.acceptance),
      formatTaxPieceCsvValue(m?.invoice),
      formatTaxPieceCsvValue(m?.bankProof),
      taxMissing,
    ]
      .map(dossierCsvCell)
      .join(',');
  });
  // UTF-8 BOM + CRLF rows so Excel opens Vietnamese text cleanly.
  return `\uFEFF${[headerLine, ...rows].join('\r\n')}\r\n`;
}

export function buildAuditDossierReadme(input: {
  readonly mode: 'single' | 'bundle';
  readonly generatedAt: string;
  readonly items: readonly SignDossierEnvelopeItem[];
  readonly fileManifest: readonly {
    readonly path: string;
    readonly sha256: string | null;
    readonly sizeBytes: number;
    readonly envelopeId: string | null;
    readonly kind: string;
  }[];
  readonly zipEntries?: readonly DossierZipManifestEntry[];
}): string {
  const vnTime = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(new Date(input.generatedAt));

  const lines: string[] = [
    'LUDY ESIGN - HUONG DAN XAC THUC HO SO KIEM TOAN / AUDIT DOSSIER VERIFICATION GUIDE',
    '===================================================================================',
    '',
    `Mode / Che do: ${input.mode === 'single' ? 'Single envelope / Mot ho so' : 'Audit bundle / Bo ho so kiem toan'}`,
    `Exported at / Thoi diem xuat: ${vnTime} (Asia/Ho_Chi_Minh) | ${input.generatedAt}`,
    `Envelopes / So ho so: ${input.items.length}`,
    '',
    '1. SHA-256 VERIFICATION / HUONG DAN KIEM TRA MA BAM SHA-256',
    '-------------------------------------------------------------',
    '- macOS:       shasum -a 256 <duong-dan-tep>',
    '- Linux:       sha256sum <duong-dan-tep>',
    '- Windows PS:  Get-FileHash <duong-dan-tep> -Algorithm SHA256',
    '- Ludy Web:    Mo muc "Xac minh tep" (/sign/verify) va tai len tep PDF da niem phong',
    '               cung tep certificate.json de so khop ma bam SHA-256 cua PDF voi gia tri',
    '               trong certificate.json. De xac thuc toan bo chuoi su kien va nguon goc',
    '               chung chi, kiem tra truc tiep trong ho so Ludy hoac doi chieu chuoi su kien',
    '               ben trong certificate.json.',
    '               (Open Verify PDF in Ludy with the sealed PDF + certificate.json to verify',
    '               the PDF SHA-256 matches the hash stored in certificate.json; full event',
    '               chain and certificate authenticity require checking the Ludy record).',
    ...(input.fileManifest.some((entry) => entry.kind === 'kyc_watermarked_pdf')
      ? [
          '- Watermark:   Anh CCCD/DKKD dinh kem (PNG/JPEG) duoc dong goi kem ban PDF da dong dau',
          '               nuoc theo ma hop dong (attachments/kyc-attachments-watermarked.pdf).',
        ]
      : []),
    '',
    '2. ARCHIVE FILES / DANH SACH TEP TRONG HO SO NEN',
    '-------------------------------------------------',
  ];

  for (const entry of input.fileManifest) {
    const hashPart = entry.sha256 ? `sha256=${entry.sha256}` : 'sha256=generated';
    const envPart = entry.envelopeId ? `envelope=${entry.envelopeId}` : 'scope=bundle';
    lines.push(`- ${entry.path} | kind=${entry.kind} | bytes=${entry.sizeBytes} | ${hashPart} | ${envPart}`);
  }

  if (input.zipEntries && input.zipEntries.length > 0) {
    lines.push('', '3. ZIP ENTRY SUMMARY / CHI TIET NEN', '------------------------------------');
    for (const z of input.zipEntries) {
      lines.push(`- ${z.path} | method=${z.method} | raw=${z.rawBytes} | packed=${z.compressedBytes} | crc32=${z.crc32Hex}`);
    }
  }

  lines.push('');
  return lines.join('\r\n');
}

export function buildAuditReadinessJson(data: SignDossierDataResult): string {
  return `${JSON.stringify(
    {
      schemaVersion: '1',
      mode: data.mode,
      exportedAt: data.generatedAt,
      filters: data.filters,
      summary: {
        totalMatched: data.totalMatched,
        includedCount: data.items.length,
        truncated: data.readiness.truncated,
        readyCount: data.readiness.readyCount,
        incompleteCount: data.readiness.incompleteCount,
        attentionCount: data.readiness.attentionCount,
      },
      envelopes: data.items.map((item) => ({
        ...item.readiness,
        folderName: item.folderName,
        sealedSha256: item.sealedSha256,
        parentEnvelopeId: item.parentEnvelopeId,
        relationshipKind: item.relationshipKind,
        files: item.files.map((f) => ({
          entryName: f.entryName,
          kind: f.kind,
          filename: f.filename,
          contentType: f.contentType,
          sizeBytes: f.sizeBytes,
          sha256: f.sha256,
        })),
      })),
    },
    null,
    2,
  )}\n`;
}

function extractTaxCodeFromKycFindings(findingsJson: unknown): string | null {
  if (!findingsJson || typeof findingsJson !== 'object') return null;
  const obj = findingsJson as Record<string, unknown>;
  if (typeof obj.expectedTaxCode === 'string' && obj.expectedTaxCode.trim()) {
    return obj.expectedTaxCode.trim();
  }
  if (Array.isArray(obj.extractedTaxCodes)) {
    for (const candidate of obj.extractedTaxCodes) {
      if (typeof candidate === 'string' && candidate.trim()) {
        return candidate.trim();
      }
    }
  }
  return null;
}

function parseKycCheckEvidence(findingsJson: unknown): {
  readonly taxCode: string | null;
  readonly isCorporateEvidence: boolean;
} {
  if (!findingsJson || typeof findingsJson !== 'object') {
    return { taxCode: null, isCorporateEvidence: false };
  }
  const obj = findingsJson as Record<string, unknown>;
  const taxCode = extractTaxCodeFromKycFindings(obj);
  const docKind = typeof obj.documentKind === 'string' ? obj.documentKind : 'other';
  const deterministicChecks = Array.isArray(obj.deterministicChecks) ? obj.deterministicChecks : [];
  const hasTaxCodeMatch = deterministicChecks.some((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const item = entry as Record<string, unknown>;
    return item.category === 'tax_code' && item.status === 'matched';
  });
  return {
    taxCode,
    isCorporateEvidence: docKind === 'dkkd' || hasTaxCodeMatch,
  };
}

export interface ComputeTaxAuditMatrixInput {
  readonly sourceKind: string;
  readonly title?: string | undefined;
  readonly status: SignDossierEnvelopeReadiness['status'];
  readonly sealStatus: SignDossierEnvelopeReadiness['sealStatus'];
  readonly restrictedCoreFiles?: boolean | undefined;
  readonly parentEnvelopeId: string | null;
  readonly hasSignedSealedParent?: boolean | undefined;
  readonly relationshipKind?: string | null | undefined;
  readonly hasChildAcceptance: boolean;
  readonly postSealState: {
    readonly salesInvoiceDraftId: string | null;
    readonly expenseBillRefId: string | null;
  } | null;
  readonly hasReadableInvoiceAttachment: boolean;
  readonly hasReadableDepositProof: boolean;
  readonly hasPaidInstallment: boolean;
  readonly hasReadableBankProofAttachment: boolean;
}

export function computeTaxAuditMatrix(input: ComputeTaxAuditMatrixInput): SignDossierTaxAuditMatrix {
  if (isConfidentialSourceKind(input.sourceKind)) {
    const na: SignDossierTaxAuditPieceItem = { status: 'not_applicable', source: 'none' };
    return {
      applicable: false,
      completeCount: 0,
      totalCount: 0,
      isComplete: false,
      contract: na,
      acceptance: na,
      invoice: na,
      bankProof: na,
      missingPieces: [],
    };
  }

  const isSignedContract =
    input.status === 'completed' &&
    input.restrictedCoreFiles !== true &&
    (input.sourceKind === 'external_archived' || input.sealStatus === 'sealed');

  const isProjectAcceptanceDoc =
    input.sourceKind === 'project_acceptance' &&
    (isAcceptanceEnvelopeTitle(input.title) ||
      !PROJECT_CHANGE_ORDER_TITLE_RE.test(normalizeLabelText(input.title)));
  const isStandaloneAcceptanceDoc =
    !input.parentEnvelopeId &&
    !isProjectAcceptanceDoc &&
    !CONTRACT_TITLE_PREFIX_RE.test(normalizeLabelText(input.title)) &&
    isAcceptanceEnvelopeTitle(input.title);
  const isSelfAcceptanceParent =
    Boolean(input.parentEnvelopeId) &&
    (input.relationshipKind === 'termination' ||
      (input.relationshipKind === 'addendum' && isAcceptanceEnvelopeTitle(input.title)));

  let contract: SignDossierTaxAuditPieceItem = { status: 'missing', source: 'none' };
  if (isProjectAcceptanceDoc || isSelfAcceptanceParent) {
    // Linked acceptance/liquidation envelopes earn contract credit only when the parent itself is signed, sealed, and readable.
    if (Boolean(input.parentEnvelopeId) && input.hasSignedSealedParent === true) {
      contract = { status: 'present', source: 'sealed_envelope' };
    }
  } else if (isSignedContract && !isStandaloneAcceptanceDoc) {
    contract =
      input.sourceKind === 'external_archived'
        ? { status: 'present', source: 'external_archived' }
        : { status: 'present', source: 'sealed_envelope' };
  }

  let acceptance: SignDossierTaxAuditPieceItem = { status: 'missing', source: 'none' };
  if (isSignedContract && isProjectAcceptanceDoc) {
    acceptance = { status: 'present', source: 'project_acceptance' };
  } else if (isSignedContract && isStandaloneAcceptanceDoc) {
    acceptance = { status: 'present', source: 'standalone_acceptance' };
  } else if (isSignedContract && isSelfAcceptanceParent) {
    acceptance = { status: 'present', source: 'parent_envelope' };
  } else if (input.hasChildAcceptance) {
    acceptance = { status: 'present', source: 'child_acceptance' };
  }

  let invoice: SignDossierTaxAuditPieceItem = { status: 'missing', source: 'none' };
  if (input.hasReadableInvoiceAttachment) {
    invoice = { status: 'present', source: 'attachment_invoice' };
  } else if (input.postSealState?.expenseBillRefId) {
    // post_seal.record_action stores an unverified bill UUID without checking ludy_finance; keep missing until file/posting verified.
    invoice = { status: 'missing', source: 'post_seal_expense_bill_unverified' };
  } else if (input.postSealState?.salesInvoiceDraftId) {
    // Only an unissued draft ID is recorded in post_seal_state; keep missing so it never yields a false 4/4.
    invoice = { status: 'missing', source: 'post_seal_sales_invoice_draft' };
  }

  let bankProof: SignDossierTaxAuditPieceItem = { status: 'missing', source: 'none' };
  if (input.hasReadableDepositProof) {
    bankProof = { status: 'present', source: 'deposit_proof' };
  } else if (input.hasReadableBankProofAttachment) {
    bankProof = { status: 'present', source: 'attachment_bank_proof' };
  } else if (input.hasPaidInstallment) {
    // Manual mark_paid requires no bank receipt file; keep missing until proof is attached.
    bankProof = { status: 'missing', source: 'paid_installment_unverified' };
  }

  const missingPieces: SignDossierTaxAuditPiece[] = [];
  if (contract.status === 'missing') missingPieces.push('contract');
  if (acceptance.status === 'missing') missingPieces.push('acceptance');
  if (invoice.status === 'missing') missingPieces.push('invoice');
  if (bankProof.status === 'missing') missingPieces.push('bank_proof');

  const completeCount = 4 - missingPieces.length;
  return {
    applicable: true,
    completeCount,
    totalCount: 4,
    isComplete: completeCount === 4,
    contract,
    acceptance,
    invoice,
    bankProof,
    missingPieces,
  };
}

interface ComputeDossierReadinessInput {
  readonly envelopeId: string;
  readonly title: string;
  readonly status: SignDossierEnvelopeReadiness['status'];
  readonly sealStatus: SignDossierEnvelopeReadiness['sealStatus'];
  readonly certificateCode: string | null;
  readonly sourceKind: string;
  readonly parentEnvelopeId: string | null;
  readonly relationshipKind?: string | null | undefined;
  readonly sentAt: string | null;
  readonly completedAt: string | null;
  readonly obligation: {
    readonly status: string;
    readonly counterpartyName: string | null;
    readonly counterpartyTaxCode?: string | null | undefined;
    readonly contractValue: string | null;
    readonly currency: string | null;
    readonly effectiveDate: string | null;
    readonly expiryDate: string | null;
  } | null;
  readonly formulaFields: readonly {
    readonly fieldKey: string | null;
    readonly label: string | null;
    readonly valueText: string | null;
  }[];
  readonly taxCodeFields: readonly {
    readonly fieldKey: string | null;
    readonly label: string | null;
    readonly valueText: string | null;
  }[];
  readonly kycChecks: readonly {
    readonly status: string;
    readonly findingsJson: unknown;
  }[];
  readonly hasChildFollowup: boolean;
  readonly hasChildAcceptance?: boolean | undefined;
  readonly hasSignedSealedParent?: boolean | undefined;
  readonly postSealState?: {
    readonly salesInvoiceDraftId: string | null;
    readonly expenseBillRefId: string | null;
  } | null | undefined;
  readonly hasReadableInvoiceAttachment?: boolean | undefined;
  readonly hasReadableDepositProof?: boolean | undefined;
  readonly hasPaidInstallment?: boolean | undefined;
  readonly hasReadableBankProofAttachment?: boolean | undefined;
  readonly deposit: {
    readonly memoToken: string;
    readonly amount: string | null;
    readonly currency: string;
    readonly signerProofFileId: string | null;
  } | null;
  readonly restrictedCoreFiles?: boolean;
}

function selectFormulaTotal(
  fields: ComputeDossierReadinessInput['formulaFields'],
): string | null {
  const numeric = fields.filter(
    (f) => f.valueText !== null && SIGN_NUMERIC_VALUE_PATTERN.test(f.valueText.trim()),
  );
  if (numeric.length === 0) return null;
  const totalCandidates = numeric.filter((f) => {
    const keyNorm = normalizeLabelText(f.fieldKey);
    const labelNorm = normalizeLabelText(f.label);
    const keyMatches = Boolean(keyNorm && FORMULA_TOTAL_KEY_RE.test(keyNorm) && !FORMULA_TOTAL_EXCLUDE_RE.test(keyNorm));
    const labelMatches = Boolean(labelNorm && FORMULA_TOTAL_KEY_RE.test(labelNorm) && !FORMULA_TOTAL_EXCLUDE_RE.test(labelNorm));
    const excluded = Boolean(
      (keyNorm && FORMULA_TOTAL_EXCLUDE_RE.test(keyNorm)) ||
      (labelNorm && FORMULA_TOTAL_EXCLUDE_RE.test(labelNorm)),
    );
    return !excluded && (keyMatches || labelMatches);
  });
  if (totalCandidates.length === 0) return null;
  return totalCandidates[totalCandidates.length - 1]!.valueText!.trim();
}

export function computeDossierReadiness(input: ComputeDossierReadinessInput): SignDossierEnvelopeReadiness {
  const confidential = isConfidentialSourceKind(input.sourceKind);
  const commercial = !confidential;
  const issues: SignDossierReadinessIssue[] = [];
  const missingItems: string[] = [];

  if (input.status !== 'completed') {
    issues.push({
      code: 'not_completed',
      severity: 'critical',
      detail: `Trang thai ho so hien tai la "${input.status}", chua hoan tat ky`,
    });
    missingItems.push('Chua hoan tat ky');
  } else if (input.sourceKind !== 'external_archived' && input.sealStatus !== 'sealed') {
    issues.push({
      code: 'not_sealed',
      severity: 'critical',
      detail: 'Ho so da ky xong nhung chua hoan tat niem phong SHA-256',
    });
    missingItems.push('Chua niem phong SHA-256');
  }

  const confirmedObligation = input.obligation?.status === 'confirmed' ? input.obligation : null;
  const contractValue = confirmedObligation?.contractValue ?? null;
  const formulaTotal = selectFormulaTotal(input.formulaFields);
  const currency = confirmedObligation?.currency ?? 'VND';

  if (commercial && contractValue === null) {
    issues.push({
      code: 'missing_contract_value',
      severity: 'warn',
      detail: 'Chua xac nhan gia tri hop dong trong muc Nghia vu & Gia han',
    });
    missingItems.push('Chua xac nhan gia tri hop dong');
  }

  if (contractValue !== null && formulaTotal !== null) {
    try {
      const valDec = new Decimal(contractValue);
      const formulaDec = new Decimal(formulaTotal);
      if (!valDec.eq(formulaDec)) {
        issues.push({
          code: 'formula_value_mismatch',
          severity: 'critical',
          detail: `Gia tri hop dong da xac nhan (${contractValue}) khong khop voi tong o cong thuc (${formulaTotal})`,
        });
        missingItems.push('Gia tri hop dong lech voi o cong thuc');
      }
    } catch {
      // Ignore malformed decimal text
    }
  }

  let kycStatus: SignDossierEnvelopeReadiness['kycStatus'] = null;
  let taxCode: string | null = null;
  const parsedKyc = input.kycChecks.map((k) => ({
    status: k.status,
    ...parseKycCheckEvidence(k.findingsJson),
  }));
  for (const k of parsedKyc) {
    taxCode = taxCode ?? k.taxCode;
  }
  if (!taxCode) {
    for (const f of input.taxCodeFields) {
      if (!f.valueText || !f.valueText.trim()) continue;
      const keyNorm = normalizeLabelText(f.fieldKey);
      const labelNorm = normalizeLabelText(f.label);
      if ((keyNorm && MST_FIELD_RE.test(keyNorm)) || (labelNorm && MST_FIELD_RE.test(labelNorm))) {
        taxCode = f.valueText.trim();
        break;
      }
    }
  }
  if (!taxCode && confirmedObligation?.counterpartyTaxCode) {
    taxCode = confirmedObligation.counterpartyTaxCode;
  }

  const hasCorporateMatch = parsedKyc.some((k) => k.status === 'matched' && k.isCorporateEvidence);
  if (parsedKyc.some((k) => k.status === 'mismatch')) {
    kycStatus = 'mismatch';
    issues.push({
      code: 'kyc_mismatch',
      severity: 'critical',
      detail: 'Chung tu DKKD/MST hoac danh tinh nguoi ky bi danh dau khong khop',
    });
    missingItems.push('Chung tu DKKD/MST khong khop');
  } else if (parsedKyc.some((k) => k.status === 'needs_review')) {
    kycStatus = 'needs_review';
    issues.push({
      code: 'kyc_needs_review',
      severity: 'warn',
      detail: 'Chung tu DKKD/MST dang cho nguoi dung xac nhan doi chieu',
    });
    missingItems.push('Chung tu DKKD/MST cho xac nhan');
  } else if (parsedKyc.some((k) => k.status === 'pending')) {
    kycStatus = 'pending';
    issues.push({
      code: 'kyc_pending',
      severity: 'warn',
      detail: 'Chung tu DKKD/MST dang duoc he thong kiem tra',
    });
    missingItems.push('Chung tu DKKD/MST dang kiem tra');
  } else if (hasCorporateMatch) {
    kycStatus = 'matched';
  } else if (commercial) {
    issues.push({
      code: 'kyc_missing',
      severity: 'warn',
      detail: 'Chua co ket qua kiem tra chung tu DKKD/MST cho doi tac',
    });
    missingItems.push('Thieu chung tu DKKD/MST');
  }

  if (commercial && !input.parentEnvelopeId && input.sourceKind !== 'project_acceptance' && !input.hasChildFollowup) {
    issues.push({
      code: 'missing_followup_termination',
      severity: 'warn',
      detail: 'Chua lien ket bien ban thanh ly hop dong hoan tat',
    });
    missingItems.push('Chua co bien ban thanh ly lien ket');
  }

  const deposit = confidential ? null : input.deposit;
  const hasDepositProof = Boolean(deposit?.signerProofFileId);
  if (deposit && !hasDepositProof) {
    issues.push({
      code: 'deposit_missing_proof',
      severity: 'warn',
      detail: 'Da bat yeu cau dat coc nhung chua co anh chung tu chuyen khoan tu nguoi ky',
    });
    missingItems.push('Thieu anh chung tu dat coc');
  }

  if (input.restrictedCoreFiles === true) {
    issues.push({
      code: 'core_evidence_restricted',
      severity: 'warn',
      detail: 'Mot so tep chung tu goc khong du quyen doc cho nguoi xuat',
    });
    missingItems.push('Bo chung tu thieu tep do han che quyen doc');
  }

  let readinessStatus: SignDossierReadinessLevel = 'ready';
  if (
    issues.some(
      (i) =>
        i.code === 'formula_value_mismatch' ||
        i.code === 'kyc_mismatch' ||
        i.code === 'kyc_needs_review',
    )
  ) {
    readinessStatus = 'attention';
  } else if (issues.length > 0) {
    readinessStatus = 'incomplete';
  }

  const taxAuditMatrix = computeTaxAuditMatrix({
    sourceKind: input.sourceKind,
    title: input.title,
    status: input.status,
    sealStatus: input.sealStatus,
    restrictedCoreFiles: input.restrictedCoreFiles,
    parentEnvelopeId: input.parentEnvelopeId,
    hasSignedSealedParent: input.hasSignedSealedParent,
    relationshipKind: input.relationshipKind,
    hasChildAcceptance: input.hasChildAcceptance ?? input.hasChildFollowup,
    postSealState: input.postSealState ?? null,
    hasReadableInvoiceAttachment: input.hasReadableInvoiceAttachment ?? false,
    hasReadableDepositProof: input.hasReadableDepositProof ?? hasDepositProof,
    hasPaidInstallment: input.hasPaidInstallment ?? false,
    hasReadableBankProofAttachment: input.hasReadableBankProofAttachment ?? false,
  });

  return {
    envelopeId: input.envelopeId,
    title: input.title,
    status: input.status,
    sealStatus: input.sealStatus,
    certificateCode: input.certificateCode,
    sourceKind: input.sourceKind,
    counterpartyName: confirmedObligation?.counterpartyName ?? null,
    taxCode,
    contractValue,
    formulaTotal,
    currency,
    sentAt: input.sentAt,
    completedAt: input.completedAt,
    effectiveDate: confirmedObligation?.effectiveDate ?? null,
    expiryDate: confirmedObligation?.expiryDate ?? null,
    depositMemo: deposit?.memoToken ?? null,
    depositAmount: deposit?.amount ?? null,
    depositCurrency: deposit?.currency ?? null,
    hasDepositProof,
    kycStatus,
    hasChildFollowup: input.hasChildFollowup,
    readinessStatus,
    missingItems,
    issues,
    taxAuditMatrix,
  };
}

async function filterReadableSignFileIds(
  trx: QueryContext['trx'],
  fileIds: readonly string[],
): Promise<Set<string>> {
  const unique = [...new Set(fileIds.filter((id) => Boolean(id)))];
  if (unique.length === 0) return new Set();
  const { rows } = await sql<{ id: string; allowed: boolean }>`
    SELECT u.id::text AS id, ludy_sign.can_read_sign_file(u.id) AS allowed
    FROM pg_catalog.unnest(${unique}::uuid[]) AS u(id)
  `.execute(trx);
  const allowedSet = new Set<string>();
  for (const row of rows) {
    if (row.allowed === true) {
      allowedSet.add(row.id);
    }
  }
  return allowedSet;
}

interface EnvelopeRow {
  id: string;
  title: string;
  status: SignDossierEnvelopeReadiness['status'];
  seal_status: SignDossierEnvelopeReadiness['sealStatus'];
  certificate_code: string | null;
  source_kind: string;
  source_id: string | null;
  source_file_id: string | null;
  sealed_file_id: string | null;
  sealed_sha256: string | null;
  certificate_file_id: string | null;
  parent_envelope_id: string | null;
  relationship_kind: string | null;
  sent_at: Date | string | null;
  completed_at: Date | string | null;
  created_by: string;
  created_at: Date | string;
  retained_org_visible: boolean | null;
  retained_reader_ids: string[] | null;
}

interface HydrateOptions {
  readonly includeFiles: boolean;
  readonly mode: 'single' | 'bundle';
  readonly throwOnCoreFileBlocked: boolean;
}

async function hydrateDossierEnvelopes(
  ctx: QueryContext,
  envRows: readonly EnvelopeRow[],
  options: HydrateOptions,
): Promise<SignDossierEnvelopeItem[]> {
  if (envRows.length === 0) return [];
  const envIds = envRows.map((r) => r.id);
  const nonConfidentialIds = envRows
    .filter((r) => !isConfidentialSourceKind(r.source_kind))
    .map((r) => r.id);
  const parentIdsToCheck = [
    ...new Set(
      envRows
        .filter((r) => !isConfidentialSourceKind(r.source_kind) && Boolean(r.parent_envelope_id))
        .map((r) => r.parent_envelope_id!),
    ),
  ];

  const [
    obligations,
    fields,
    kycChecks,
    childFollowups,
    parentEnvelopes,
    parentDocs,
    deposits,
    postSealRows,
    paidInstallmentRows,
    docRows,
    caRows,
    signerRows,
  ] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_sign.envelope_obligation')
      .select([
        'envelope_id',
        'status',
        'counterparty_name',
        'counterparty_tax_code',
        'contract_value',
        'currency',
        'effective_date',
        'expiry_date',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', 'in', envIds)
      .execute(),
    ctx.trx
      .selectFrom('ludy_sign.field')
      .select([
        'id',
        'envelope_id',
        'signer_id',
        'field_type',
        'field_key',
        'label',
        'value_text',
        'attachment_file_id',
        'attachment_filename',
        'page_number',
        'created_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', 'in', envIds)
      .orderBy('page_number', 'asc')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute(),
    ctx.trx
      .selectFrom('ludy_sign.kyc_check')
      .select(['envelope_id', 'field_id', 'file_id', 'status', 'findings_json'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', 'in', envIds)
      .execute(),
    ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select(['parent_envelope_id', 'relationship_kind', 'status', 'seal_status', 'title', 'source_kind'])
      .where('org_id', '=', ctx.orgId)
      .where('parent_envelope_id', 'in', envIds)
      .where('status', '=', 'completed')
      .where('relationship_kind', 'in', ['termination', 'addendum'])
      .execute(),
    parentIdsToCheck.length > 0
      ? ctx.trx
          .selectFrom('ludy_sign.envelope')
          .select([
            'id',
            'status',
            'seal_status',
            'source_kind',
            'source_file_id',
            'sealed_file_id',
            'certificate_file_id',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', parentIdsToCheck)
          .execute()
      : Promise.resolve([]),
    parentIdsToCheck.length > 0
      ? ctx.trx
          .selectFrom('ludy_sign.envelope_document')
          .select(['envelope_id', 'file_id'])
          .where('org_id', '=', ctx.orgId)
          .where('envelope_id', 'in', parentIdsToCheck)
          .execute()
      : Promise.resolve([]),
    nonConfidentialIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_sign.envelope_deposit')
          .select([
            'envelope_id',
            'memo_token',
            'amount',
            'currency',
            'signer_proof_file_id',
            'signer_proof_filename',
            'snapshot_vietqr_file_id',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('envelope_id', 'in', nonConfidentialIds)
          .execute()
      : Promise.resolve([]),
    nonConfidentialIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_sign.envelope_post_seal_state')
          .select([
            'envelope_id',
            'sales_invoice_draft_id',
            'expense_bill_ref_id',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('envelope_id', 'in', nonConfidentialIds)
          .execute()
      : Promise.resolve([]),
    nonConfidentialIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_sign.envelope_installment')
          .select(['envelope_id'])
          .where('org_id', '=', ctx.orgId)
          .where('envelope_id', 'in', nonConfidentialIds)
          .where('status', '=', 'paid')
          .execute()
      : Promise.resolve([]),
    ctx.trx
      .selectFrom('ludy_sign.envelope_document')
      .select(['envelope_id', 'doc_index', 'title', 'file_id'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', 'in', envIds)
      .orderBy('doc_index', 'asc')
      .orderBy('id', 'asc')
      .execute(),
    options.includeFiles
      ? ctx.trx
          .selectFrom('ludy_sign.ca_signing_request')
          .select(['envelope_id', 'pades_file_id', 'created_at', 'id'])
          .where('org_id', '=', ctx.orgId)
          .where('envelope_id', 'in', envIds)
          .where('status', '=', 'signed')
          .where('pades_file_id', 'is not', null)
          .orderBy('created_at', 'asc')
          .orderBy('id', 'asc')
          .execute()
      : Promise.resolve([]),
    options.includeFiles
      ? ctx.trx
          .selectFrom('ludy_sign.signer')
          .select(['id', 'name'])
          .where('org_id', '=', ctx.orgId)
          .where('envelope_id', 'in', envIds)
          .execute()
      : Promise.resolve([]),
  ]);

  const signerNameById = new Map(signerRows.map((s) => [s.id, s.name]));

  const obligationByEnv = new Map(obligations.map((o) => [o.envelope_id, o]));
  const fieldsByEnv = new Map<string, typeof fields>();
  const currentAttachmentByFieldId = new Map<string, string>();
  for (const f of fields) {
    const arr = fieldsByEnv.get(f.envelope_id) ?? [];
    arr.push(f);
    fieldsByEnv.set(f.envelope_id, arr);
    if (f.field_type === 'attachment' && f.attachment_file_id) {
      currentAttachmentByFieldId.set(f.id, f.attachment_file_id);
    }
  }
  // Only match kyc_check rows still linked to the field's active attachment file.
  const activeKycChecks = kycChecks.filter(
    (k) => currentAttachmentByFieldId.get(k.field_id) === k.file_id,
  );
  const followupParents = new Set<string>();
  const acceptanceParents = new Set<string>();
  for (const child of childFollowups) {
    if (!child.parent_envelope_id) continue;
    const isConfidentialChild = isConfidentialSourceKind(child.source_kind);
    const isSealedChild =
      child.source_kind === 'external_archived' || child.seal_status === 'sealed';
    if (child.relationship_kind === 'termination') {
      // Preserve existing hasChildFollowup behavior for confidential HR/meeting envelopes.
      followupParents.add(child.parent_envelope_id);
      if (!isConfidentialChild && isSealedChild) {
        acceptanceParents.add(child.parent_envelope_id);
      }
    } else if (
      !isConfidentialChild &&
      isSealedChild &&
      child.relationship_kind === 'addendum' &&
      isAcceptanceEnvelopeTitle(child.title)
    ) {
      acceptanceParents.add(child.parent_envelope_id);
    }
  }
  const depositByEnv = new Map(deposits.map((d) => [d.envelope_id, d]));
  const postSealByEnv = new Map(postSealRows.map((ps) => [ps.envelope_id, ps]));
  const paidInstallmentEnvs = new Set(paidInstallmentRows.map((row) => row.envelope_id));
  const docsByEnv = new Map<string, typeof docRows>();
  for (const d of docRows) {
    const arr = docsByEnv.get(d.envelope_id) ?? [];
    arr.push(d);
    docsByEnv.set(d.envelope_id, arr);
  }
  const caByEnv = new Map<string, typeof caRows>();
  for (const ca of caRows) {
    const arr = caByEnv.get(ca.envelope_id) ?? [];
    arr.push(ca);
    caByEnv.set(ca.envelope_id, arr);
  }

  let fileMetaById = new Map<
    string,
    {
      id: string;
      storage_key: string;
      generation: string | null;
      sha256: string;
      size_bytes: string;
      filename: string;
      content_type: string;
    }
  >();

  // Always check can_read_sign_file for core envelope evidence and active KYC attachment files,
  // even when includeFiles is false (readiness check), so restricted files or KYC findings never leak.
  const collectedIds: string[] = [];
  for (const env of envRows) {
    if (env.source_file_id) collectedIds.push(env.source_file_id);
    if (env.sealed_file_id) collectedIds.push(env.sealed_file_id);
    if (env.certificate_file_id) collectedIds.push(env.certificate_file_id);
    for (const doc of docsByEnv.get(env.id) ?? []) {
      collectedIds.push(doc.file_id);
    }
    if (!isConfidentialSourceKind(env.source_kind)) {
      // Gate tax-audit matrix attachment and deposit-proof evidence through can_read_sign_file even when includeFiles is false.
      const dep = depositByEnv.get(env.id);
      if (dep?.signer_proof_file_id) collectedIds.push(dep.signer_proof_file_id);
      for (const fld of fieldsByEnv.get(env.id) ?? []) {
        if (fld.field_type === 'attachment' && fld.attachment_file_id) {
          collectedIds.push(fld.attachment_file_id);
        }
      }
    }
    if (options.includeFiles) {
      for (const ca of caByEnv.get(env.id) ?? []) {
        if (ca.pades_file_id) collectedIds.push(ca.pades_file_id);
      }
      for (const fld of fieldsByEnv.get(env.id) ?? []) {
        if (fld.attachment_file_id) collectedIds.push(fld.attachment_file_id);
      }
      const dep = depositByEnv.get(env.id);
      if (dep?.signer_proof_file_id) collectedIds.push(dep.signer_proof_file_id);
      if (dep?.snapshot_vietqr_file_id) collectedIds.push(dep.snapshot_vietqr_file_id);
    }
  }
  for (const k of activeKycChecks) {
    collectedIds.push(k.file_id);
  }
  const parentDocsByEnv = new Map<string, string[]>();
  for (const pd of parentDocs) {
    const arr = parentDocsByEnv.get(pd.envelope_id) ?? [];
    arr.push(pd.file_id);
    parentDocsByEnv.set(pd.envelope_id, arr);
    collectedIds.push(pd.file_id);
  }
  for (const parent of parentEnvelopes) {
    if (parent.source_file_id) collectedIds.push(parent.source_file_id);
    if (parent.sealed_file_id) collectedIds.push(parent.sealed_file_id);
    if (parent.certificate_file_id) collectedIds.push(parent.certificate_file_id);
  }

  const uniqueIds = [...new Set(collectedIds.filter(Boolean))];
  const readableIds = uniqueIds.length > 0 ? await filterReadableSignFileIds(ctx.trx, uniqueIds) : new Set<string>();

  let ownedReadableIds = readableIds;
  if (readableIds.size > 0) {
    const allowedList = [...readableIds];
    if (options.includeFiles) {
      const fileRows = await ctx.trx
        .selectFrom('ludy_kernel.file')
        .select(['id', 'storage_key', 'generation', 'sha256', 'size_bytes', 'filename', 'content_type'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', allowedList)
        .execute();
      fileMetaById = new Map(fileRows.map((f) => [f.id, f]));
      ownedReadableIds = new Set(fileRows.map((f) => f.id));
    } else {
      const fileRows = await ctx.trx
        .selectFrom('ludy_kernel.file')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', allowedList)
        .execute();
      ownedReadableIds = new Set(fileRows.map((f) => f.id));
    }
  }

  const signedSealedParentIds = new Set<string>();
  for (const parent of parentEnvelopes) {
    if (isConfidentialSourceKind(parent.source_kind)) continue;
    const isCompletedSealed =
      parent.status === 'completed' &&
      (parent.source_kind === 'external_archived' || parent.seal_status === 'sealed');
    if (!isCompletedSealed) continue;
    const pDocs = parentDocsByEnv.get(parent.id) ?? [];
    const pCoreIds = [
      ...(parent.sealed_file_id ? [parent.sealed_file_id] : []),
      ...(parent.certificate_file_id ? [parent.certificate_file_id] : []),
      ...(pDocs.length > 0 ? pDocs : parent.source_file_id ? [parent.source_file_id] : []),
    ];
    const hasMissingParentSource = pDocs.length === 0 && !parent.source_file_id;
    if (!hasMissingParentSource && pCoreIds.every((id) => ownedReadableIds.has(id))) {
      signedSealedParentIds.add(parent.id);
    }
  }

  const kycByEnv = new Map<string, typeof activeKycChecks>();
  for (const k of activeKycChecks) {
    if (!readableIds.has(k.file_id)) continue;
    const arr = kycByEnv.get(k.envelope_id) ?? [];
    arr.push(k);
    kycByEnv.set(k.envelope_id, arr);
  }

  const items: SignDossierEnvelopeItem[] = [];
  for (let idx = 0; idx < envRows.length; idx += 1) {
    const env = envRows[idx]!;
    const envFields = fieldsByEnv.get(env.id) ?? [];
    const ob = obligationByEnv.get(env.id);
    const dep = depositByEnv.get(env.id);
    const postSeal = postSealByEnv.get(env.id);
    const docs = docsByEnv.get(env.id) ?? [];
    const readableAttachments = isConfidentialSourceKind(env.source_kind)
      ? []
      : envFields.filter(
          (f) =>
            f.field_type === 'attachment' &&
            Boolean(f.attachment_file_id) &&
            ownedReadableIds.has(f.attachment_file_id!),
        );
    const hasReadableInvoiceAttachment = readableAttachments.some(
      (f) => classifyTaxAttachmentEvidence(f.label, f.attachment_filename).isInvoice,
    );
    const hasReadableBankProofAttachment = readableAttachments.some(
      (f) => classifyTaxAttachmentEvidence(f.label, f.attachment_filename).isBankProof,
    );
    const hasReadableDepositProof = Boolean(
      dep?.signer_proof_file_id && ownedReadableIds.has(dep.signer_proof_file_id),
    );

    const hasMissingCoreSource = docs.length === 0 && !env.source_file_id;
    const coreFileIds = [
      ...(env.sealed_file_id ? [env.sealed_file_id] : []),
      ...(env.certificate_file_id ? [env.certificate_file_id] : []),
      ...(docs.length > 0 ? docs.map((d) => d.file_id) : env.source_file_id ? [env.source_file_id] : []),
    ];
    const restrictedCoreFiles = hasMissingCoreSource || coreFileIds.some((id) => !readableIds.has(id));
    if (restrictedCoreFiles && options.throwOnCoreFileBlocked) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }

    const readiness = computeDossierReadiness({
      envelopeId: env.id,
      title: env.title,
      status: env.status,
      sealStatus: env.seal_status,
      certificateCode: env.certificate_code,
      sourceKind: env.source_kind,
      parentEnvelopeId: env.parent_envelope_id,
      relationshipKind: env.relationship_kind,
      sentAt: isoOrNull(env.sent_at),
      completedAt: isoOrNull(env.completed_at),
      obligation: ob
        ? {
            status: ob.status,
            counterpartyName: ob.counterparty_name,
            counterpartyTaxCode: ob.counterparty_tax_code,
            contractValue: ob.contract_value ? String(ob.contract_value) : null,
            currency: ob.currency,
            effectiveDate: dateOrNull(ob.effective_date),
            expiryDate: dateOrNull(ob.expiry_date),
          }
        : null,
      formulaFields: envFields
        .filter((f) => f.field_type === 'formula')
        .map((f) => ({ fieldKey: f.field_key, label: f.label, valueText: f.value_text })),
      taxCodeFields: envFields
        .filter((f) => f.field_type === 'text' || f.field_type === 'number')
        .map((f) => ({ fieldKey: f.field_key, label: f.label, valueText: f.value_text })),
      kycChecks: (kycByEnv.get(env.id) ?? []).map((k) => ({
        status: k.status,
        findingsJson: k.findings_json,
      })),
      hasChildFollowup: followupParents.has(env.id),
      hasChildAcceptance: acceptanceParents.has(env.id),
      hasSignedSealedParent: env.parent_envelope_id
        ? signedSealedParentIds.has(env.parent_envelope_id)
        : false,
      postSealState: postSeal
        ? {
            salesInvoiceDraftId: postSeal.sales_invoice_draft_id,
            expenseBillRefId: postSeal.expense_bill_ref_id,
          }
        : null,
      hasReadableInvoiceAttachment,
      hasReadableDepositProof,
      hasPaidInstallment: paidInstallmentEnvs.has(env.id),
      hasReadableBankProofAttachment,
      deposit: dep
        ? {
            memoToken: dep.memo_token,
            amount: dep.amount !== null && dep.amount !== undefined ? String(dep.amount) : null,
            currency: dep.currency,
            signerProofFileId: dep.signer_proof_file_id,
          }
        : null,
      restrictedCoreFiles,
    });

    const prefix = String(idx + 1).padStart(2, '0');
    const codePart = env.certificate_code ? sanitizeZipSegment(env.certificate_code, 'env', 32) : env.id.slice(0, 8);
    const titlePart = sanitizeZipSegment(env.title, 'hop-dong', 36);
    const folderName = `${prefix}-${codePart}-${titlePart}`;
    const baseDir = options.mode === 'bundle' ? `${folderName}/` : '';

    const files: SignDossierFileRef[] = [];
    if (options.includeFiles) {
      const pushFile = (
        fileId: string | null,
        entryName: string,
        kind: SignDossierFileKind,
        fallbackFilename?: string,
        extra?: { readonly fieldLabel?: string | null; readonly signerName?: string | null },
      ): void => {
        if (!fileId || !readableIds.has(fileId)) return;
        const meta = fileMetaById.get(fileId);
        if (!meta) return;
        const sizeBytes = Number(meta.size_bytes);
        files.push({
          fileId: meta.id,
          entryName: `${baseDir}${entryName}`,
          kind,
          storageKey: meta.storage_key,
          generation: meta.generation,
          sha256: meta.sha256,
          sizeBytes: Number.isFinite(sizeBytes) && sizeBytes >= 0 ? sizeBytes : 0,
          filename: fallbackFilename || meta.filename,
          contentType: meta.content_type,
          ...(extra?.fieldLabel !== undefined ? { fieldLabel: extra.fieldLabel } : {}),
          ...(extra?.signerName !== undefined ? { signerName: extra.signerName } : {}),
        });
      };

      pushFile(env.sealed_file_id, 'sealed.pdf', 'sealed');
      pushFile(env.certificate_file_id, 'certificate.json', 'certificate');

      if (docs.length > 1) {
        for (const doc of docs) {
          const docIdx = String(doc.doc_index).padStart(2, '0');
          const safeTitle = sanitizeZipSegment(doc.title, `doc-${docIdx}`, 48);
          pushFile(doc.file_id, `source-docs/${docIdx}-${safeTitle}.pdf`, 'document');
        }
      } else if (docs.length === 1) {
        pushFile(docs[0]!.file_id, 'source.pdf', 'source');
      } else {
        pushFile(env.source_file_id, 'source.pdf', 'source');
      }

      const caList = caByEnv.get(env.id) ?? [];
      caList.forEach((ca, caIdx) => {
        pushFile(ca.pades_file_id, `ca-pades-${caIdx + 1}.pdf`, 'ca_pades');
      });

      let attachIdx = 0;
      for (const fld of envFields) {
        if (!fld.attachment_file_id) continue;
        attachIdx += 1;
        const safeName = sanitizeZipSegment(fld.attachment_filename ?? `attachment-${attachIdx}.pdf`, `attachment-${attachIdx}`, 48);
        pushFile(
          fld.attachment_file_id,
          `attachments/${String(attachIdx).padStart(2, '0')}-${safeName}`,
          'attachment',
          fld.attachment_filename ?? undefined,
          {
            fieldLabel: fld.label ?? null,
            signerName: signerNameById.get(fld.signer_id) ?? null,
          },
        );
      }

      if (dep) {
        if (dep.signer_proof_file_id) {
          const proofName = sanitizeZipSegment(dep.signer_proof_filename ?? 'deposit-proof.png', 'deposit-proof.png', 48);
          pushFile(dep.signer_proof_file_id, `deposit-proof-${proofName}`, 'deposit_proof', dep.signer_proof_filename ?? undefined);
        }
        if (dep.snapshot_vietqr_file_id) {
          pushFile(dep.snapshot_vietqr_file_id, 'deposit-vietqr.png', 'deposit_vietqr', 'deposit-vietqr.png');
        }
      }
    }

    items.push({
      envelopeId: env.id,
      folderName,
      readiness,
      sealedSha256: env.sealed_sha256,
      parentEnvelopeId: env.parent_envelope_id,
      relationshipKind: env.relationship_kind,
      files,
    });
  }

  return items;
}

function summarizeReadiness(
  items: readonly SignDossierEnvelopeItem[],
  totalMatched: number,
  truncated: boolean,
): SignDossierReadinessResult {
  let readyCount = 0;
  let incompleteCount = 0;
  let attentionCount = 0;
  const readinessItems = items.map((item) => {
    if (item.readiness.readinessStatus === 'ready') readyCount += 1;
    else if (item.readiness.readinessStatus === 'attention') attentionCount += 1;
    else incompleteCount += 1;
    return item.readiness;
  });
  return {
    totalMatched,
    truncated,
    readyCount,
    incompleteCount,
    attentionCount,
    items: readinessItems,
  };
}

async function queryFilteredEnvelopes(
  ctx: QueryContext,
  input: SignDossierFilterInput,
  limitRows: number,
): Promise<{ rows: EnvelopeRow[]; totalMatched: number }> {
  let q = ctx.trx
    .selectFrom('ludy_sign.envelope as e')
    .select([
      'e.id',
      'e.title',
      'e.status',
      'e.seal_status',
      'e.certificate_code',
      'e.source_kind',
      'e.source_id',
      'e.source_file_id',
      'e.sealed_file_id',
      'e.sealed_sha256',
      'e.certificate_file_id',
      'e.parent_envelope_id',
      'e.relationship_kind',
      'e.sent_at',
      'e.completed_at',
      'e.created_by',
      'e.created_at',
      'e.retained_org_visible',
      'e.retained_reader_ids',
      sql<string>`COUNT(*) OVER()::text`.as('total_matched'),
    ])
    .where('e.org_id', '=', ctx.orgId);

  if (input.includeConfidential === true) {
    q = applyEnvelopeVisibilityFilter(q as never, ctx) as typeof q;
    q = applyMeetingMinutesVisibilityFilter(q as never, ctx) as typeof q;
  } else {
    q = q.where('e.source_kind', 'not in', [...CONFIDENTIAL_SOURCE_KINDS]);
  }

  if (input.status !== undefined) {
    q = q.where('e.status', '=', input.status);
  }
  if (input.dateFrom !== undefined) {
    q = q.where(
      sql<boolean>`(COALESCE(e.completed_at, e.sent_at, e.created_at) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date >= ${input.dateFrom}::date`,
    );
  }
  if (input.dateTo !== undefined) {
    q = q.where(
      sql<boolean>`(COALESCE(e.completed_at, e.sent_at, e.created_at) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date <= ${input.dateTo}::date`,
    );
  }
  if (input.search !== undefined && input.search.trim() !== '') {
    const trimmed = input.search.trim();
    const escaped = trimmed.replace(/[\\%_]/g, (m) => `\\${m}`);
    const pattern = `%${escaped}%`;
    const compactMst = trimmed.replace(/[\s.\-\u2013\u2014]+/g, '');
    const normalizedMstPattern = /^\d{4,13}$/.test(compactMst) ? `%${compactMst}%` : null;
    q = q.where((eb) =>
      eb.or([
        sql<boolean>`e.title ILIKE ${pattern} ESCAPE '\\'`,
        sql<boolean>`e.certificate_code ILIKE ${pattern} ESCAPE '\\'`,
        eb.exists(
          eb
            .selectFrom('ludy_sign.envelope_obligation as o')
            .select('o.id')
            .whereRef('o.org_id', '=', 'e.org_id')
            .whereRef('o.envelope_id', '=', 'e.id')
            .where((oeb) =>
              oeb.or([
                sql<boolean>`o.counterparty_name ILIKE ${pattern} ESCAPE '\\'`,
                oeb.and([
                  oeb('o.status', '=', 'confirmed'),
                  normalizedMstPattern !== null
                    ? oeb.or([
                        sql<boolean>`o.counterparty_tax_code ILIKE ${pattern} ESCAPE '\\'`,
                        sql<boolean>`o.counterparty_tax_code ILIKE ${normalizedMstPattern} ESCAPE '\\'`,
                      ])
                    : sql<boolean>`o.counterparty_tax_code ILIKE ${pattern} ESCAPE '\\'`,
                ]),
              ]),
            ),
        ),
      ]),
    );
  }

  const fetched = await q
    .orderBy(sql`COALESCE(e.completed_at, e.sent_at, e.created_at) DESC`)
    .orderBy('e.id', 'asc')
    .limit(limitRows)
    .execute();

  const visible: EnvelopeRow[] = [];
  for (const row of fetched) {
    if (!canAccessEnvelopeRow(ctx, row)) continue;
    visible.push(row as EnvelopeRow);
  }
  const totalMatched = fetched.length > 0 ? Number(fetched[0]!.total_matched) : 0;
  return { rows: visible, totalMatched };
}

const signDossierSingleData = defineQuery({
  name: 'sign.dossier.single_data',
  input: z.strictObject({ envelopeId: zId }),
  access: SIGN_READERS,
  handler: async (ctx, input): Promise<SignDossierDataResult> => {
    assertUser(ctx);
    const env = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select([
        'id',
        'title',
        'status',
        'seal_status',
        'certificate_code',
        'source_kind',
        'source_id',
        'source_file_id',
        'sealed_file_id',
        'sealed_sha256',
        'certificate_file_id',
        'parent_envelope_id',
        'relationship_kind',
        'sent_at',
        'completed_at',
        'created_by',
        'created_at',
        'retained_org_visible',
        'retained_reader_ids',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();
    if (!env) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    assertCanAccessEnvelopeRow(ctx, env);
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, env);

    const items = await hydrateDossierEnvelopes(ctx, [env as EnvelopeRow], {
      includeFiles: true,
      mode: 'single',
      throwOnCoreFileBlocked: true,
    });
    const readiness = summarizeReadiness(items, items.length, false);
    return {
      mode: 'single',
      generatedAt: new Date().toISOString(),
      filters: {},
      totalMatched: items.length,
      truncated: false,
      readiness,
      items,
    };
  },
});

const signDossierBundleData = defineQuery({
  name: 'sign.dossier.bundle_data',
  input: zSignDossierFilterInput,
  access: SIGN_READERS,
  handler: async (ctx, input): Promise<SignDossierDataResult> => {
    assertUser(ctx);
    const { rows } = await queryFilteredEnvelopes(ctx, input, SIGN_DOSSIER_MAX_ENVELOPES + 1);
    if (rows.length > SIGN_DOSSIER_MAX_ENVELOPES) {
      throw new DomainError(
        'SIGN_DOSSIER_TOO_MANY_ENVELOPES',
        422,
        `Bo loc khop hon ${SIGN_DOSSIER_MAX_ENVELOPES} ho so; vui long thu hep khoang ngay hoac tu khoa`,
      );
    }
    const items = await hydrateDossierEnvelopes(ctx, rows, {
      includeFiles: true,
      mode: 'bundle',
      throwOnCoreFileBlocked: false,
    });
    const visibleCount = rows.length;
    const readiness = summarizeReadiness(items, visibleCount, false);
    return {
      mode: 'bundle',
      generatedAt: new Date().toISOString(),
      filters: input,
      totalMatched: visibleCount,
      truncated: false,
      readiness,
      items,
    };
  },
});

const signDossierReadiness = defineQuery({
  name: 'sign.dossier.readiness',
  input: zSignDossierFilterInput,
  access: SIGN_READERS,
  handler: async (ctx, input): Promise<SignDossierReadinessResult> => {
    assertUser(ctx);
    const { rows, totalMatched } = await queryFilteredEnvelopes(ctx, input, SIGN_DOSSIER_MAX_ENVELOPES + 1);
    const truncated = rows.length > SIGN_DOSSIER_MAX_ENVELOPES;
    const boundedRows = rows.slice(0, SIGN_DOSSIER_MAX_ENVELOPES);
    const visibleTotal = truncated ? Math.max(totalMatched, rows.length) : rows.length;
    const items = await hydrateDossierEnvelopes(ctx, boundedRows, {
      includeFiles: false,
      mode: 'bundle',
      throwOnCoreFileBlocked: false,
    });
    return summarizeReadiness(items, visibleTotal, truncated);
  },
});

const signDossierExportAudit = defineCommand({
  name: 'sign.dossier.export',
  input: z.strictObject({
    mode: z.enum(['single', 'bundle']),
    envelopeId: zId.optional(),
    envelopeCount: z.number().int().min(0).max(SIGN_DOSSIER_MAX_ENVELOPES),
    entryCount: z.number().int().min(0).max(SIGN_DOSSIER_MAX_ENTRIES),
    rawBytes: z.number().int().min(0).max(SIGN_DOSSIER_MAX_RAW_BYTES),
    includeConfidential: z.boolean().optional(),
  }),
  risk: 'R0',
  sideEffect: 'none',
  access: SIGN_READERS,
  writes: [],
  handler: async (ctx, input): Promise<{ ok: true }> => {
    assertUser(ctx);
    // Audit only IDs and counts - zero envelope titles, counterparty names, tax codes, or search text.
    const mode = input.mode;
    const envelopeCount = input.envelopeCount;
    const entryCount = input.entryCount;
    const rawBytes = input.rawBytes;
    const includeConfidential = Boolean(input.includeConfidential);
    if (input.envelopeId) {
      const envelopeId = input.envelopeId;
      ctx.audit({
        mode,
        envelopeId,
        envelopeCount,
        entryCount,
        rawBytes,
        includeConfidential,
      });
    } else {
      ctx.audit({
        mode,
        envelopeCount,
        entryCount,
        rawBytes,
        includeConfidential,
      });
    }
    return { ok: true };
  },
});

export const signDossierQueries: SignQueryList = [
  signDossierSingleData,
  signDossierBundleData,
  signDossierReadiness,
];

export const signDossierCommands: SignCommandList = [
  signDossierExportAudit,
];
