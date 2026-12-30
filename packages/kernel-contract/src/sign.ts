// SPDX-License-Identifier: AGPL-3.0-only
// Public signing link contracts for Ludy eSign Slice 1b (#3324, docs/plan/esign.md).
// Screens belong in screens.ts (owned separately by #3325); keep only public route paths,
// token patterns, PNG/input bounds, and request/response schemas here.
import { z } from 'zod';
import { normalizeAccountCode } from './accounts.ts';
import { zMcpWakeUrl } from './mcp.ts';
import { zPublicPaymentCollectionView, type PublicPaymentCollectionView } from './payment-collection.ts';
import { zAccountCode, zId } from './schemas.ts';
import {
  zSignApprovalMode,
  zSignApprovalStatus,
  zSignApprovalStepRecord,
  zSignTemplateApproverRecord,
  type SignApprovalMode,
  type SignApprovalStatus,
} from './sign-approval.ts';
import {
  SIGN_UNCONDITIONAL_FIELD_TYPES,
  zSignFieldCondition,
  zSignFieldFormula,
  zSignFieldKey,
  zSignPricingTableConfig,
  type SignDependencyFieldValue,
  type SignFieldCondition,
  type SignFieldFormula,
  type SignPricingTableConfig,
} from './sign-field-logic.ts';
import {
  zSignFieldValidation,
  type SignFieldValidation,
} from './sign-field-validation.ts';

export const SIGN_PAGE_PATH = '/-/sign';
export const SIGN_DIRECT_PAGE_PATH = '/-/sign/d';
export const SIGN_PUBLIC_HUB_PAGE_PREFIX = '/-/sign/p';
export const SIGN_PUBLIC_HUB_ORG_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const SIGN_IN_PERSON_MAX_TTL_MINUTES = 120;
export const SIGN_IN_PERSON_DEFAULT_TTL_MINUTES = 30;
export const SIGN_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const SIGN_TEMPLATE_ROLE_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const SIGN_OTP_CODE_PATTERN = /^\d{6}$/;
export const SIGN_CERTIFICATE_CODE_PATTERN = /^CS-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/;
export const SIGN_SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export const SIGN_SIGNATURE_PNG_MAX_BYTES = 256 * 1024;
export const SIGN_SIGNATURE_PNG_MAX_WIDTH = 2000;
export const SIGN_SIGNATURE_PNG_MAX_HEIGHT = 1000;
export const SIGN_SIGNATURE_PNG_BASE64_MAX = 360_000;
export const SIGN_IMAGE_PNG_MAX_BYTES = 512 * 1024;
export const SIGN_IMAGE_PNG_MAX_WIDTH = 2000;
export const SIGN_IMAGE_PNG_MAX_HEIGHT = 2000;
export const SIGN_IMAGE_PNG_BASE64_MAX = 700_000;
export const SIGN_MAX_IMAGE_FIELDS = 5;
export const SIGN_FIELD_TEXT_MAX = 2000;
export const SIGN_FIELD_PREFILL_MAX = 500;
export const SIGN_FIELD_OPTIONS_MAX = 50;
export const SIGN_FIELD_OPTION_CHARS_MAX = 200;
export const SIGN_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
export const SIGN_ATTACHMENT_CONTENT_TYPES = ['application/pdf', 'image/png', 'image/jpeg'] as const;
export type SignAttachmentContentType = (typeof SIGN_ATTACHMENT_CONTENT_TYPES)[number];
export const zSignAttachmentContentType = z.enum(SIGN_ATTACHMENT_CONTENT_TYPES);
export const SIGN_DECLINE_REASON_MAX = 1000;
export const SIGN_DELEGATE_REASON_MAX = 500;
export const SIGN_MAX_DELEGATIONS = 2;
export const SIGN_SIGNATURE_TYPED_TEXT_MAX = 200;
export const SIGN_PUBLIC_FIELDS_MAX = 500;
export const SIGN_DEPOSIT_MEMO_TOKEN_PATTERN = /^CK-[A-Z0-9]{6,12}$/;
export const SIGN_DEPOSIT_PROOF_MAX_BYTES = 2 * 1024 * 1024;
export const SIGN_DEPOSIT_PROOF_CONTENT_TYPES = ['image/png', 'image/jpeg'] as const;
export type SignDepositProofContentType = (typeof SIGN_DEPOSIT_PROOF_CONTENT_TYPES)[number];
export const SIGN_DEPOSIT_DUE_DAYS_MAX = 365;
export const SIGN_DEPOSIT_NOTE_MAX = 300;
export const SIGN_DOCX_VAR_KEY_PATTERN = /^(?:[a-z0-9_]{1,64}|[a-z0-9_]{1,32}\.[a-z0-9_]{1,32})$/;
export const SIGN_QUOTE_TABLE_MAX_ROWS = 100;
export const SIGN_DOCX_MAX_MERGE_VARS = 40;
export const SIGN_DOCX_MAX_VAR_VALUE_CHARS = 500;
export const SIGN_DOCX_MAX_VAR_TOTAL_CHARS = 500_000;
export const SIGN_DOCX_RESERVED_TAG_PREFIXES = [
  'signature',
  'sig',
  'initial',
  'initials',
  'stamp',
  'date',
  'text',
  'checkbox',
  'check',
  'dropdown',
  'select',
  'radio',
  'attachment',
  'file',
] as const;

const SIGN_DOCX_RESERVED_TAG_SET: ReadonlySet<string> = new Set(SIGN_DOCX_RESERVED_TAG_PREFIXES);
const SIGN_DOCX_RESERVED_ROLE_TAG_PATTERN =
  /^(?:signature|sig|initial|initials|stamp|date|text|checkbox|check|dropdown|select|radio|attachment|file)_r\d+$/;

export function isReservedSignDocxTagKey(key: string): boolean {
  return SIGN_DOCX_RESERVED_TAG_SET.has(key) || SIGN_DOCX_RESERVED_ROLE_TAG_PATTERN.test(key);
}

function hasLoneSurrogateInText(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export const zSignDocxVarKey = z.string().regex(SIGN_DOCX_VAR_KEY_PATTERN, 'Invalid merge variable key');
export const zSignDocxMergeValues = z
  .record(
    zSignDocxVarKey,
    z
      .string()
      .max(SIGN_DOCX_MAX_VAR_VALUE_CHARS)
      .refine((s) => !hasLoneSurrogateInText(s), 'Merge value must be valid UTF-8 text'),
  )
  .superRefine((vars, ctx) => {
    const entries = Object.entries(vars);
    if (entries.length > SIGN_DOCX_MAX_MERGE_VARS) {
      ctx.addIssue({ code: 'custom', message: `At most ${SIGN_DOCX_MAX_MERGE_VARS} merge variables allowed` });
    }
    let total = 0;
    for (const [key, val] of entries) {
      if (isReservedSignDocxTagKey(key)) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `Merge variable key ${key} collides with a reserved signing tag prefix`,
        });
      }
      total += val.length;
    }
    if (total > SIGN_DOCX_MAX_VAR_TOTAL_CHARS) {
      ctx.addIssue({ code: 'custom', message: `Merge values exceed ${SIGN_DOCX_MAX_VAR_TOTAL_CHARS} characters` });
    }
  });

export const zSignToken = z.string().regex(SIGN_TOKEN_PATTERN, 'Invalid signing token');
export const zSignTemplateRoleKey = z.string().regex(SIGN_TEMPLATE_ROLE_KEY_PATTERN, 'Invalid template role key');

export type ZSignPublicViewInputShape = {
    token: string;
    embedOrgSlug?: string | undefined;
  };
export const zSignPublicViewInput: z.ZodType<ZSignPublicViewInputShape, ZSignPublicViewInputShape> = z.strictObject({
  token: zSignToken,
  embedOrgSlug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/)
    .optional(),
});

export const zSignPublicPdfInput = z
  .strictObject({
    token: zSignToken,
    documentId: zId.optional(),
    artifact: z.enum(['sealed', 'certificate']).optional(),
  })
  .refine((value) => !(value.documentId !== undefined && value.artifact !== undefined), {
    message: 'Cannot specify both documentId and artifact',
  });

export const SIGN_OTP_CHANNELS = ['email', 'sms', 'zns'] as const;
export type SignOtpChannel = (typeof SIGN_OTP_CHANNELS)[number];

export type ZSignPublicOtpRequestInputShape = {
    token: string;
    channel?: SignOtpChannel | undefined;
  };
export const zSignPublicOtpRequestInput: z.ZodType<ZSignPublicOtpRequestInputShape, ZSignPublicOtpRequestInputShape> = z.strictObject({
  token: zSignToken,
  channel: z.enum(SIGN_OTP_CHANNELS).optional(),
});

export type ZSignPublicOtpVerifyInputShape = {
    token: string;
    code: string;
  };
export const zSignPublicOtpVerifyInput: z.ZodType<ZSignPublicOtpVerifyInputShape, ZSignPublicOtpVerifyInputShape> = z.strictObject({
  token: zSignToken,
  code: z.string().trim().regex(SIGN_OTP_CODE_PATTERN, 'OTP code must be 6 digits'),
});

export const SIGN_PASSCODE_MIN = 4;
export const SIGN_PASSCODE_MAX = 12;
export const SIGN_PASSCODE_HINT_MAX = 120;

export const zSignPublicPasscodeVerifyInput = z.strictObject({
  token: zSignToken,
  passcode: z
    .string()
    .trim()
    .min(SIGN_PASSCODE_MIN, 'Passcode must be 4 to 12 characters')
    .max(SIGN_PASSCODE_MAX, 'Passcode must be 4 to 12 characters')
    .refine(hasNoNul, 'NUL characters are not permitted'),
});
export type SignPublicPasscodeVerifyInput = z.infer<typeof zSignPublicPasscodeVerifyInput>;

export interface SignPublicPasscodeVerifyResult {
  verified: boolean;
  locked: boolean;
  lockedUntil: string | null;
  remainingAttempts: number;
}

export type ZSignFieldSubmissionShape = {
    fieldId: string;
    valueText?: string | undefined;
    valueChecked?: boolean | undefined;
    signaturePngBase64?: string | undefined;
  };
export const zSignFieldSubmission: z.ZodType<ZSignFieldSubmissionShape, ZSignFieldSubmissionShape> = z.strictObject({
  fieldId: zId,
  valueText: z.string().max(SIGN_FIELD_TEXT_MAX).optional(),
  valueChecked: z.boolean().optional(),
  signaturePngBase64: z.string().min(1).max(SIGN_IMAGE_PNG_BASE64_MAX).optional(),
});

export type ZSignPublicSubmitInputShape = {
    token: string;
    consentAccepted: boolean;
    signatureKind?: 'draw' | 'type' | undefined;
    signatureTypedText?: string | undefined;
    fields: ZSignFieldSubmissionShape[];
  };
export const zSignPublicSubmitInput: z.ZodType<ZSignPublicSubmitInputShape, ZSignPublicSubmitInputShape> = z.strictObject({
  token: zSignToken,
  consentAccepted: z.boolean(),
  signatureKind: z.enum(['draw', 'type']).optional(),
  signatureTypedText: z.string().trim().min(1).max(SIGN_SIGNATURE_TYPED_TEXT_MAX).optional(),
  fields: z.array(zSignFieldSubmission).max(SIGN_PUBLIC_FIELDS_MAX),
});

export type ZSignPublicDeclineInputShape = {
    token: string;
    reason?: string | undefined;
  };
export const zSignPublicDeclineInput: z.ZodType<ZSignPublicDeclineInputShape, ZSignPublicDeclineInputShape> = z.strictObject({
  token: zSignToken,
  reason: z.string().trim().min(1).max(SIGN_DECLINE_REASON_MAX).optional(),
});

export const zSignPublicDelegateInput = z.strictObject({
  token: zSignToken,
  delegateName: z.string().trim().min(1).max(200),
  delegateEmail: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  reason: z.string().trim().min(1).max(SIGN_DELEGATE_REASON_MAX),
});

export const SIGN_COMMENT_BODY_MAX = 1000;
export const SIGN_COMMENT_QUOTE_MAX = 500;
export const SIGN_COMMENT_AUTHOR_TYPES = ['signer', 'member'] as const;
export const SIGN_COMMENT_STATUSES = ['open', 'answered', 'resolved'] as const;

export const zSignPublicVerifyInput = z.strictObject({
  certificateCode: z.string().trim().toUpperCase().regex(SIGN_CERTIFICATE_CODE_PATTERN, 'Invalid certificate code'),
  fileSha256: z.string().trim().toLowerCase().regex(SIGN_SHA256_HEX_PATTERN, 'Invalid SHA-256 hex digest'),
});

export interface SignPublicFieldAttachment {
  fileId: string;
  filename: string;
  contentType: SignAttachmentContentType;
  sizeBytes: number;
  sha256: string;
  uploadedAt: string | null;
}

export interface SignPublicAttachmentUploadResult {
  fieldId: string;
  fileId: string;
  filename: string;
  contentType: SignAttachmentContentType;
  sizeBytes: number;
  sha256: string;
  uploadedAt: string;
}

export interface SignPublicField {
  id: string;
  documentId?: string | null;
  fieldKey?: string | null;
  fieldType: (typeof SIGN_FIELD_TYPES)[number];
  pageNumber: number;
  xNorm: string;
  yNorm: string;
  wNorm: string;
  hNorm: string;
  label: string | null;
  required: boolean;
  fontSizePt: number | null;
  valueText?: string | null;
  valueChecked?: boolean | null;
  options?: string[] | SignPricingTableConfig | null;
  condition?: SignFieldCondition | null;
  formula?: SignFieldFormula | null;
  validation?: SignFieldValidation | null;
  attachment?: SignPublicFieldAttachment | null;
}

export interface SignPageDimension {
  pageNumber: number;
  widthPt: number;
  heightPt: number;
}

export const SIGN_SHARED_SUMMARY_MAX_CHARS = 3000;
export const SIGN_SHARED_KEY_TERMS_MAX = 20;

export interface SignSharedKeyTerm {
  label: string;
  value: string;
  pageNumber: number | null;
  quoteExcerpt: string | null;
}

export interface SignSharedSummary {
  summaryText: string | null;
  keyTerms: SignSharedKeyTerm[];
}

export const SIGN_PACKET_ROLES = ['contract', 'intro_deck', 'appendix'] as const;
export const zSignPacketRole = z.enum(SIGN_PACKET_ROLES);
export type SignPacketRole = z.infer<typeof zSignPacketRole>;

export interface SignSellerContact {
  name?: string | null | undefined;
  role?: string | null | undefined;
  phone?: string | null | undefined;
  zaloUrl?: string | null | undefined;
  email?: string | null | undefined;
}

export const zSignSellerContact: z.ZodType<SignSellerContact, SignSellerContact> = z.strictObject({
  name: z.string().trim().max(120).nullable().optional(),
  role: z.string().trim().max(80).nullable().optional(),
  phone: z.string().trim().max(32).nullable().optional(),
  zaloUrl: z.string().trim().max(120).nullable().optional(),
  email: z.string().trim().max(254).nullable().optional(),
});

const SELLER_CONTACT_EMAIL_RE = /^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const SELLER_CONTACT_ZALO_PATH_RE = /^\/[A-Za-z0-9._-]{3,64}$/;

function hasSellerContactControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function cleanSellerContactText(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== 'string') return null;
  if (hasSellerContactControlChar(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLen);
}

/** Validates a phone number for `tel:` links (digits, leading +, spaces, dots, dashes, parens only). */
export function safeSignTelHref(phone: string | null | undefined): string | null {
  const cleaned = cleanSellerContactText(phone, 32);
  if (!cleaned || !/^\+?[\d .()-]+$/.test(cleaned)) return null;
  const digits = cleaned.replace(/[^\d+]/g, '');
  if (!/^\+?\d{6,15}$/.test(digits)) return null;
  return `tel:${digits}`;
}

/** Validates an email address for `mailto:` links (blocks header/query injection and control chars). */
export function safeSignMailtoHref(email: string | null | undefined): string | null {
  const cleaned = cleanSellerContactText(email, 254);
  if (!cleaned || !SELLER_CONTACT_EMAIL_RE.test(cleaned)) return null;
  const [local, domain] = cleaned.split('@');
  if (!local || !domain || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return null;
  const labels = domain.split('.');
  if (labels.some((label) => !label || label.startsWith('-') || label.endsWith('-'))) return null;
  return `mailto:${cleaned}`;
}

/** Validates a Zalo handle/URL or Vietnamese mobile number into a canonical `https://zalo.me/...` URL. */
export function safeSignZaloHref(zaloOrPhone: string | null | undefined): string | null {
  const cleaned = cleanSellerContactText(zaloOrPhone, 120);
  if (!cleaned) return null;

  if (/^https?:\/\//i.test(cleaned) || cleaned.startsWith('//')) {
    if (!cleaned.toLowerCase().startsWith('https://')) return null;
    if (cleaned.includes('..') || /%2e/i.test(cleaned)) return null;
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol !== 'https:') return null;
      if (parsed.hostname.toLowerCase() !== 'zalo.me') return null;
      if (parsed.username !== '' || parsed.password !== '' || parsed.port !== '') return null;
      if (parsed.search !== '' || parsed.hash !== '') return null;
      if (!SELLER_CONTACT_ZALO_PATH_RE.test(parsed.pathname) || parsed.pathname.includes('..')) return null;
      return `https://zalo.me${parsed.pathname}`;
    } catch {
      return null;
    }
  }

  const telHref = safeSignTelHref(cleaned);
  if (telHref) {
    const digits = telHref.slice('tel:'.length).replace(/^\+84/, '0');
    if (/^0[35789]\d{8}$/.test(digits)) {
      return `https://zalo.me/${digits}`;
    }
  }
  return null;
}

/** Strict allowlist sanitizer for public seller contact metadata (drops all unknown keys and invalid URLs). */
export function sanitizeSignSellerContact(
  raw: unknown,
  fallbackName?: string | null | undefined,
): SignSellerContact | null {
  const obj =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null;
  if (!obj) return null;

  const name = cleanSellerContactText(obj.name, 120) ?? cleanSellerContactText(fallbackName, 120);
  const role = cleanSellerContactText(obj.role, 80);
  const rawPhone = cleanSellerContactText(obj.phone, 32);
  const phone = safeSignTelHref(rawPhone) ? rawPhone : null;
  const rawZalo = cleanSellerContactText(obj.zaloUrl, 120);
  const hasExplicitZalo =
    obj.zaloUrl !== undefined &&
    obj.zaloUrl !== null &&
    (typeof obj.zaloUrl !== 'string' || obj.zaloUrl.trim() !== '');
  const zaloUrl = hasExplicitZalo ? safeSignZaloHref(rawZalo) : safeSignZaloHref(phone);
  const rawEmail = cleanSellerContactText(obj.email, 254);
  const email = safeSignMailtoHref(rawEmail) ? rawEmail : null;

  if (!role && !phone && !zaloUrl && !email) return null;

  return {
    name: name ?? null,
    role: role ?? null,
    phone,
    zaloUrl,
    email,
  };
}

export interface SignPublicDocument {
  id: string | null;
  docIndex: number;
  title: string;
  pageCount: number;
  pageDimensions: SignPageDimension[];
  sourceSha256: string;
  packetRole?: SignPacketRole | undefined;
  isReadOnly?: boolean | undefined;
}

export interface SignPublicDepositSummary {
  amount: string;
  currency: 'VND';
  memoToken: string;
  dueDays: number | null;
  note: string | null;
  bankCode: string;
  bankName: string;
  accountNumber: string;
  accountHolder: string;
  hasQrPng: boolean;
  emvcoPayload: string | null;
  signerNoticeAt: string | null;
  signerNoticeNote: string | null;
  signerProofFilename: string | null;
  signerProofSha256: string | null;
  paymentCollection?: PublicPaymentCollectionView | null | undefined;
}

export interface SignPublicCommentItem {
  id: string;
  parentCommentId: string | null;
  documentId: string | null;
  docIndex: number;
  pageNumber: number;
  quoteExcerpt: string | null;
  authorType: 'signer' | 'member';
  authorLabel: string | null;
  body: string;
  status: 'open' | 'answered' | 'resolved';
  tainted: boolean;
  createdAt: string;
  resolvedAt: string | null;
}

export interface SignPublicCommentResult {
  comment: SignPublicCommentItem;
}

export const SIGN_BRAND_DISPLAY_NAME_MAX = 100;
export const SIGN_BRAND_FOOTER_TEXT_MAX = 300;
export const SIGN_BRAND_GREETING_MAX = 500;
export const SIGN_BRAND_LOGO_MAX_BYTES = 64 * 1024;
export const SIGN_BRAND_LOGO_MAX_SIDE = 256;
export const SIGN_BRAND_LOGO_INPUT_MAX = 'data:image/jpeg;base64,'.length + Math.ceil(SIGN_BRAND_LOGO_MAX_BYTES / 3) * 4 + 1024;
export const SIGN_BRAND_LOGO_DATA_URL_PATTERN =
  /^data:image\/(?:png|jpeg|webp);base64,((?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?)$/;
export const SIGN_BRAND_ACCENT_INPUT_MAX = 16;
export const SIGN_BRAND_ACCENT_HEX_PATTERN = /^#[0-9a-f]{6}$/;
export const SIGN_BRAND_MIN_CONTRAST_ON_WHITE = 4.5;
export const SIGN_BRAND_DEFAULT_ACCENT = '#0f766e';

export type SignBrandAccentPresetKey =
  | 'teal'
  | 'navy'
  | 'indigo'
  | 'emerald'
  | 'crimson'
  | 'plum'
  | 'amber'
  | 'slate';

export interface SignBrandAccentPreset {
  key: SignBrandAccentPresetKey;
  hex: string;
}

/** Curated WCAG AA (>= 4.5:1 vs white) accent swatches for eSign org branding. */
export const SIGN_BRAND_ACCENT_PRESETS: readonly SignBrandAccentPreset[] = [
  { key: 'teal', hex: '#0f766e' },
  { key: 'navy', hex: '#1e3a8a' },
  { key: 'indigo', hex: '#3730a3' },
  { key: 'emerald', hex: '#047857' },
  { key: 'crimson', hex: '#be123c' },
  { key: 'plum', hex: '#6d28d9' },
  { key: 'amber', hex: '#b45309' },
  { key: 'slate', hex: '#334155' },
] as const;

export function isValidSignBrandHex(value: unknown): value is string {
  return typeof value === 'string' && SIGN_BRAND_ACCENT_HEX_PATTERN.test(value);
}

export function normalizeSignBrandHex(raw: string): string | null {
  const normalized = raw.trim().toLowerCase();
  return SIGN_BRAND_ACCENT_HEX_PATTERN.test(normalized) ? normalized : null;
}

function signBrandRelativeLuminance(hex: string): number {
  const channel = (offset: number): number => {
    const c = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

/** WCAG 2.x contrast ratio of a #rrggbb hex color against white (#ffffff). Returns 0 for invalid hex. */
export function signBrandContrastRatioOnWhite(hex: string): number {
  const normalized = normalizeSignBrandHex(hex);
  if (!normalized) return 0;
  return 1.05 / (signBrandRelativeLuminance(normalized) + 0.05);
}

export function isAccessibleSignBrandAccent(hex: string): boolean {
  const normalized = normalizeSignBrandHex(hex);
  if (!normalized) return false;
  return signBrandContrastRatioOnWhite(normalized) >= SIGN_BRAND_MIN_CONTRAST_ON_WHITE;
}

export function isValidSignBrandLogoDataUrl(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= SIGN_BRAND_LOGO_INPUT_MAX &&
    SIGN_BRAND_LOGO_DATA_URL_PATTERN.test(value)
  );
}

export type SignPublicBranding = {
    displayName: string | null;
    logoDataUrl: string | null;
    accentColor: string | null;
    footerText: string | null;
    hideLudyBadge: boolean;
  };
export const zSignPublicBranding: z.ZodType<SignPublicBranding, SignPublicBranding> = z.strictObject({
  displayName: z.string().nullable(),
  logoDataUrl: z.string().nullable(),
  accentColor: z.string().regex(SIGN_BRAND_ACCENT_HEX_PATTERN).nullable(),
  footerText: z.string().nullable(),
  hideLudyBadge: z.boolean(),
});

export function sanitizeSignPublicBranding(raw: unknown): SignPublicBranding | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const displayName =
    typeof obj.displayName === 'string' && obj.displayName.trim()
      ? obj.displayName.trim().slice(0, SIGN_BRAND_DISPLAY_NAME_MAX)
      : null;
  const logoDataUrl = isValidSignBrandLogoDataUrl(obj.logoDataUrl) ? obj.logoDataUrl : null;
  const accentColor =
    typeof obj.accentColor === 'string' && isAccessibleSignBrandAccent(obj.accentColor)
      ? obj.accentColor.trim().toLowerCase()
      : null;
  const footerText =
    typeof obj.footerText === 'string' && obj.footerText.trim()
      ? obj.footerText.trim().slice(0, SIGN_BRAND_FOOTER_TEXT_MAX)
      : null;
  const hideLudyBadge = obj.hideLudyBadge === true;
  if (!displayName && !logoDataUrl && !accentColor && !footerText && !hideLudyBadge) {
    return null;
  }
  return {
    displayName,
    logoDataUrl,
    accentColor,
    footerText,
    hideLudyBadge,
  };
}

export interface SignPublicSignerProgress {
  name: string;
  roleLabel: string;
  signerRole: 'signer' | 'approver';
  routingOrder: number;
  status: string;
  signedAt: string | null;
}

export type SignPublicView =
  | {
      state: 'preparing';
      orgName: string;
      branding?: SignPublicBranding | null;
      title: string;
    }
  | {
      state: 'prepare_failed';
      orgName: string;
      branding?: SignPublicBranding | null;
      title: string;
    }
  | {
      state: 'passcode_required';
      passcodeRequired: true;
      orgName: string;
      branding?: SignPublicBranding | null;
      title: string;
      passcodeHint: string | null;
      passcodeLockedUntil: string | null;
      inPerson?: boolean;
    }
  | {
      state: 'otp_required';
      orgName: string;
      branding?: SignPublicBranding | null;
      title: string;
      maskedEmail: string | null;
      maskedPhone?: string | null;
      smsOtpAvailable?: boolean;
      znsOtpAvailable?: boolean;
      inPerson?: boolean;
    }
  | {
      state: 'already_completed';
      orgName?: string;
      branding?: SignPublicBranding | null;
      title: string;
      status: 'sent' | 'in_progress' | 'completed';
      signerRole: 'signer' | 'approver';
      completedAt?: string | null;
      hasSealedPdf?: boolean;
      hasCertificate?: boolean;
      hasCountersigner?: boolean;
      countersignerRoleLabel?: string | null;
      signers?: SignPublicSignerProgress[];
      deposit: SignPublicDepositSummary | null;
      installments?: SignPublicInstallmentItem[];
      installmentBank?: SignPublicInstallmentBank | null;
      sellerContact?: SignSellerContact | null;
    }
  | {
      state: 'ready';
      orgName: string;
      branding?: SignPublicBranding | null;
      title: string;
      message: string | null;
      signerName: string;
      roleLabel: string;
      signerRole: 'signer' | 'approver';
      expiresAt: string;
      pageCount: number;
      pageDimensions: SignPageDimension[];
      documents?: SignPublicDocument[];
      requireEmailOtp: boolean;
      otpVerified: boolean;
      allowDelegation?: boolean;
      delegationCount?: number;
      delegatedFromName?: string | null;
      inPerson?: boolean;
      fields: SignPublicField[];
      dependencyValues?: Record<string, SignDependencyFieldValue>;
      depositPreview?: {
        amountMode: 'formula';
        formulaFieldKey: string;
        depositPercent: number;
      } | null;
      hasCountersigner?: boolean;
      countersignerRoleLabel?: string | null;
      commentsEnabled?: boolean;
      comments?: SignPublicCommentItem[];
      installments?: SignPublicInstallmentItem[];
      installmentBank?: SignPublicInstallmentBank | null;
      sharedSummary?: SignSharedSummary | null;
      sellerContact?: SignSellerContact | null;
    };

export interface SignPublicInstallmentItem {
  seq: number;
  label: string;
  amount: string;
  currency: 'VND';
  percent: string | null;
  dueDate: string | null;
  dueTrigger: string | null;
  paymentCode: string;
  status: 'pending' | 'paid' | 'waived';
  paidAt: string | null;
  emvcoPayload?: string | null;
  paymentCollection?: PublicPaymentCollectionView | null | undefined;
}

export interface SignPublicInstallmentBank {
  bankCode: string;
  bankName: string;
  accountNumber: string;
  accountHolder: string;
}

export interface SignPublicOtpRequestResult {
  sent: boolean;
  expiresInMinutes: number;
  maskedEmail: string | null;
  channel?: SignOtpChannel;
  maskedPhone?: string | null;
}

export interface SignPublicOtpVerifyResult {
  ok: boolean;
  locked: boolean;
  attemptsRemaining: number;
  expired?: boolean;
  notReady?: boolean;
}

export interface SignPublicSubmitResult {
  signerId: string;
  signerStatus: 'signed';
  envelopeStatus: 'sent' | 'in_progress' | 'completed';
  completed: boolean;
  inPerson?: boolean;
  signedAt: string;
  hasCountersigner?: boolean;
  countersignerRoleLabel?: string | null;
  deposit?: SignPublicDepositSummary | null;
}

export interface SignPublicDeclineResult {
  signerId: string;
  signerStatus: 'declined';
  envelopeStatus: 'declined';
  declinedAt: string;
}

export interface SignPublicDelegateResult {
  signerId: string;
  delegateName: string;
  maskedDelegateEmail: string | null;
  delegationCount: number;
  delegatedAt: string;
}

export interface SignPublicVerifyAnchorReceipt {
  providerId: string;
  providerKind: 'none' | 'opentimestamps' | 'rfc3161_tsa' | 'evm_json_rpc' | 'custom';
  status: 'pending' | 'anchored' | 'failed' | 'skipped';
  txId: string | null;
  blockRef: string | null;
  merkleRoot: string;
  anchoredAt: string | null;
  explorerUrl: string | null;
  anchorLines?: string[] | undefined;
}

export const zSignPublicVerifyAnchorReceipt: z.ZodType<
  SignPublicVerifyAnchorReceipt,
  SignPublicVerifyAnchorReceipt
> = z.strictObject({
  providerId: z.string(),
  providerKind: z.enum(['none', 'opentimestamps', 'rfc3161_tsa', 'evm_json_rpc', 'custom']),
  status: z.enum(['pending', 'anchored', 'failed', 'skipped']),
  txId: z.string().nullable(),
  blockRef: z.string().nullable(),
  merkleRoot: z.string(),
  anchoredAt: z.string().nullable(),
  explorerUrl: z.string().nullable(),
  anchorLines: z.array(z.string()).optional(),
});

export interface SignPublicVerifyResult {
  matched: true;
  envelopeStatus: 'completed';
  completedAt: string;
  signerCount: number;
  sealedSha256: string;
  anchorReceipt?: SignPublicVerifyAnchorReceipt | undefined;
}

export type SignPublicViewInput = z.infer<typeof zSignPublicViewInput>;
export type SignPublicPdfInput = z.infer<typeof zSignPublicPdfInput>;
export type SignPublicOtpRequestInput = z.infer<typeof zSignPublicOtpRequestInput>;
export type SignPublicOtpVerifyInput = z.infer<typeof zSignPublicOtpVerifyInput>;
export type SignFieldSubmission = z.infer<typeof zSignFieldSubmission>;
export type SignPublicSubmitInput = z.infer<typeof zSignPublicSubmitInput>;
export type SignPublicDeclineInput = z.infer<typeof zSignPublicDeclineInput>;
export type SignPublicDelegateInput = z.infer<typeof zSignPublicDelegateInput>;
export type SignPublicVerifyInput = z.infer<typeof zSignPublicVerifyInput>;

// Public direct-signing link ceremony contracts (/-/sign/d#<token>, Slice 2a A1, #3551).
const zDirectEmail = z.string().trim().toLowerCase().pipe(z.email().max(254));

export type ZSignDirectViewInputShape = {
    token: string;
    otpSessionToken?: string | undefined;
  };
export const zSignDirectViewInput: z.ZodType<ZSignDirectViewInputShape, ZSignDirectViewInputShape> = z.strictObject({
  token: zSignToken,
  otpSessionToken: zSignToken.optional(),
});

export type ZSignDirectPdfInputShape = {
    token: string;
    otpSessionToken?: string | undefined;
  };
export const zSignDirectPdfInput: z.ZodType<ZSignDirectPdfInputShape, ZSignDirectPdfInputShape> = z.strictObject({
  token: zSignToken,
  otpSessionToken: zSignToken.optional(),
});

export const zSignDirectOtpRequestInput = z.strictObject({
  token: zSignToken,
  email: zDirectEmail,
});

export const zSignDirectOtpVerifyInput = z.strictObject({
  token: zSignToken,
  email: zDirectEmail,
  code: z.string().trim().regex(SIGN_OTP_CODE_PATTERN, 'OTP code must be 6 digits'),
});

const zSignDirectFormFieldType = z.enum(['text', 'date', 'number', 'checkbox', 'dropdown', 'radio']);

export type ZSignDirectFormFieldShape = {
    id: string;
    fieldKey: string | null;
    fieldType: 'text' | 'date' | 'number' | 'checkbox' | 'dropdown' | 'radio';
    label: string | null;
    required: boolean;
    options?: string[] | null | undefined;
  };
export const zSignDirectFormField: z.ZodType<ZSignDirectFormFieldShape, ZSignDirectFormFieldShape> = z.strictObject({
  id: zId,
  fieldKey: z.string().nullable(),
  fieldType: zSignDirectFormFieldType,
  label: z.string().nullable(),
  required: z.boolean(),
  options: z.array(z.string()).nullable().optional(),
});

export type SignDirectFormField = z.infer<typeof zSignDirectFormField>;

const zSignDirectFieldValue = z.strictObject({
  valueText: z.string().max(SIGN_FIELD_TEXT_MAX).nullable().optional(),
  valueChecked: z.boolean().nullable().optional(),
});

const zSignDirectFieldValues = z
  .record(zId, zSignDirectFieldValue)
  .refine((v) => Object.keys(v).length <= 100, 'At most 100 form field values are allowed');

export type SignDirectFieldValues = z.infer<typeof zSignDirectFieldValues>;

export const SIGN_DIRECT_INTAKE_FIELD_TYPES = [
  'text',
  'tax_code',
  'cccd',
  'email',
  'phone',
  'address',
  'number',
  'date',
  'dropdown',
  'checkbox',
] as const;
export type SignDirectIntakeFieldType = (typeof SIGN_DIRECT_INTAKE_FIELD_TYPES)[number];
export const zSignDirectIntakeFieldType = z.enum(SIGN_DIRECT_INTAKE_FIELD_TYPES);

export const SIGN_DIRECT_INTAKE_MAX_FIELDS = 30;
export const SIGN_DIRECT_INTAKE_MAX_LENGTH = 500;
export const SIGN_DIRECT_INTAKE_DEFAULT_MAX_LENGTH = 200;
export const SIGN_DIRECT_INTAKE_MAX_SECTION_LENGTH = 80;
export const SIGN_DIRECT_INTAKE_MAX_OPTIONS = 20;
export const SIGN_DIRECT_INTAKE_MAX_OPTION_LENGTH = 100;
export const SIGN_DIRECT_INTAKE_MAX_SHOW_WHEN_LENGTH = 120;

const SIGN_DIRECT_INTAKE_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const SIGN_DIRECT_INTAKE_RESERVED_KEYS = new Set(['__proto__', `${'construc'}tor`, 'prototype']);

function hasIntakeControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export const zSignDirectIntakeFieldKey = z
  .string()
  .trim()
  .regex(SIGN_DIRECT_INTAKE_KEY_PATTERN, 'Intake field key must start with a letter and use letters, digits, or _')
  .refine((k) => !SIGN_DIRECT_INTAKE_RESERVED_KEYS.has(k.toLowerCase()), 'Reserved intake field key');

export type SignDirectIntakeShowWhen = {
  key: string;
  equals: string;
};

export const zSignDirectIntakeShowWhen: z.ZodType<SignDirectIntakeShowWhen, SignDirectIntakeShowWhen> = z.strictObject({
  key: zSignDirectIntakeFieldKey,
  equals: z
    .string()
    .trim()
    .min(1)
    .max(SIGN_DIRECT_INTAKE_MAX_SHOW_WHEN_LENGTH)
    .refine((v) => !hasIntakeControlChar(v), 'Control characters are not allowed'),
});

export type ZSignDirectIntakeFieldShape = {
  key: string;
  label: string;
  type: SignDirectIntakeFieldType;
  required: boolean;
  maxLength?: number | null | undefined;
  placeholder?: string | null | undefined;
  section?: string | null | undefined;
  options?: string[] | null | undefined;
  showWhen?: SignDirectIntakeShowWhen | null | undefined;
};

export const zSignDirectIntakeField: z.ZodType<ZSignDirectIntakeFieldShape, ZSignDirectIntakeFieldShape> = z
  .strictObject({
    key: zSignDirectIntakeFieldKey,
    label: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .refine((v) => !hasIntakeControlChar(v), 'Control characters are not allowed'),
    type: zSignDirectIntakeFieldType,
    required: z.boolean(),
    maxLength: z.number().int().min(1).max(SIGN_DIRECT_INTAKE_MAX_LENGTH).nullable().optional(),
    placeholder: z
      .string()
      .max(120)
      .refine((v) => !hasIntakeControlChar(v), 'Control characters are not allowed')
      .nullable()
      .optional(),
    section: z
      .string()
      .trim()
      .min(1)
      .max(SIGN_DIRECT_INTAKE_MAX_SECTION_LENGTH)
      .refine((v) => !hasIntakeControlChar(v), 'Control characters are not allowed')
      .nullable()
      .optional(),
    options: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(SIGN_DIRECT_INTAKE_MAX_OPTION_LENGTH)
          .refine((v) => !hasIntakeControlChar(v), 'Control characters are not allowed'),
      )
      .min(1)
      .max(SIGN_DIRECT_INTAKE_MAX_OPTIONS)
      .refine((opts) => new Set(opts).size === opts.length, 'Dropdown options must be unique')
      .nullable()
      .optional(),
    showWhen: zSignDirectIntakeShowWhen.nullable().optional(),
  })
  .superRefine((field, ctx) => {
    if (field.type === 'dropdown') {
      if (!field.options || field.options.length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['options'],
          message: 'Dropdown intake fields require at least one option',
        });
      }
    } else if (field.options !== undefined && field.options !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['options'],
        message: 'Options are only allowed for dropdown intake fields',
      });
    }
    if (field.showWhen && field.showWhen.key === field.key) {
      ctx.addIssue({
        code: 'custom',
        path: ['showWhen', 'key'],
        message: 'showWhen cannot reference the same field key',
      });
    }
  });

export type SignDirectIntakeField = z.infer<typeof zSignDirectIntakeField>;

export const zSignDirectIntakeSchema = z
  .array(zSignDirectIntakeField)
  .min(1)
  .max(SIGN_DIRECT_INTAKE_MAX_FIELDS)
  .superRefine((items, ctx) => {
    const seen = new Set<string>();
    const conditionalKeys = new Set<string>();
    for (const item of items) {
      if (seen.has(item.key)) {
        ctx.addIssue({
          code: 'custom',
          message: 'Intake field keys must be unique',
        });
        return;
      }
      seen.add(item.key);
      if (item.showWhen) {
        conditionalKeys.add(item.key);
      }
    }
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item?.showWhen) {
        if (!seen.has(item.showWhen.key)) {
          ctx.addIssue({
            code: 'custom',
            path: [i, 'showWhen', 'key'],
            message: 'showWhen must reference an existing intake field key',
          });
        } else if (conditionalKeys.has(item.showWhen.key)) {
          ctx.addIssue({
            code: 'custom',
            path: [i, 'showWhen', 'key'],
            message: 'showWhen must reference an unconditional intake field',
          });
        }
      }
    }
  });

export const zSignDirectIntakeValues = z
  .record(
    zSignDirectIntakeFieldKey,
    z
      .string()
      .max(SIGN_DIRECT_INTAKE_MAX_LENGTH)
      .refine((v) => !hasIntakeControlChar(v), 'Control characters are not allowed'),
  )
  .refine((v) => Object.keys(v).length <= SIGN_DIRECT_INTAKE_MAX_FIELDS, 'At most 30 intake values are allowed');

export type SignDirectIntakeValues = z.infer<typeof zSignDirectIntakeValues>;

export const zSignDirectStartInput = z.strictObject({
  token: zSignToken,
  name: z.string().trim().min(1).max(200),
  email: zDirectEmail.nullable().optional(),
  otpSessionToken: zSignToken.optional(),
  mergeValues: zSignDocxMergeValues.optional(),
  fieldValues: zSignDirectFieldValues.optional(),
  intakeValues: zSignDirectIntakeValues.optional(),
});

export type SignDirectView =
  | {
      state: 'passcode_required';
      passcodeRequired: true;
      orgName: string;
      branding?: SignPublicBranding | null;
      title: string;
      passcodeHint: string | null;
      passcodeLockedUntil: string | null;
      inPerson?: boolean;
    }
  | {
      state: 'otp_required';
      orgName: string;
      branding?: SignPublicBranding | null;
      title: string;
      description: string | null;
      roleLabel: string;
      signerRole: 'signer' | 'approver';
      requireEmailOtp: true;
    }
  | {
      state: 'ready';
      orgName: string;
      branding?: SignPublicBranding | null;
      title: string;
      description: string | null;
      message: string | null;
      roleLabel: string;
      signerRole: 'signer' | 'approver';
      emailRequired: boolean;
      requireEmailOtp: boolean;
      otpVerified: boolean;
      verifiedEmail: string | null;
      pageCount: number;
      pageDimensions: SignPageDimension[];
      fieldCount: number;
      mergeVariables?: string[];
      formFields?: SignDirectFormField[];
      intakeSchema?: SignDirectIntakeField[] | null;
      hasCountersigner?: boolean;
      countersignerRoleLabel?: string | null;
      sharedSummary?: SignSharedSummary | null;
    };

export interface SignDirectOtpRequestResult {
  sent: boolean;
  expiresInMinutes: number;
  maskedEmail: string | null;
}

export interface SignDirectOtpVerifyResult {
  ok: boolean;
  locked: boolean;
  attemptsRemaining: number;
  expired?: boolean;
  notReady?: boolean;
  otpSessionToken?: string;
  verifiedEmail?: string;
}

export interface SignDirectStartResult {
  envelopeId: string;
  signerId: string;
  signingToken: string;
  expiresAt: string;
}

export type SignDirectViewInput = z.infer<typeof zSignDirectViewInput>;
export type SignDirectPdfInput = z.infer<typeof zSignDirectPdfInput>;
export type SignDirectOtpRequestInput = z.infer<typeof zSignDirectOtpRequestInput>;
export type SignDirectOtpVerifyInput = z.infer<typeof zSignDirectOtpVerifyInput>;
export type SignDirectStartInput = z.infer<typeof zSignDirectStartInput>;

// Public self-service template hub contracts (/-/sign/p/$orgSlug, Slice 4d, #3820).
export const zSignPublicHubOrgSlug = z
  .string()
  .trim()
  .toLowerCase()
  .regex(SIGN_PUBLIC_HUB_ORG_SLUG_PATTERN, 'Invalid organization slug');

export const zSignPublicHubActionInput = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('view'),
    templateId: zId,
    otpSessionToken: zSignToken.optional(),
  }),
  z.strictObject({
    action: z.literal('pdf'),
    templateId: zId,
    otpSessionToken: zSignToken.optional(),
  }),
  z.strictObject({
    action: z.literal('otp_request'),
    templateId: zId,
    email: zDirectEmail,
  }),
  z.strictObject({
    action: z.literal('otp_verify'),
    templateId: zId,
    email: zDirectEmail,
    code: z.string().trim().regex(SIGN_OTP_CODE_PATTERN, 'OTP code must be 6 digits'),
  }),
  z.strictObject({
    action: z.literal('start'),
    templateId: zId,
    name: z.string().trim().min(1).max(200),
    email: zDirectEmail.nullable().optional(),
    otpSessionToken: zSignToken.optional(),
    mergeValues: zSignDocxMergeValues.optional(),
  }),
]);

export interface SignPublicHubItem {
  templateId: string;
  title: string;
  description: string | null;
  roleLabel: string;
  signerRole: 'signer' | 'approver';
  requireEmailOtp: boolean;
  pageCount: number;
  hasMergeVariables?: boolean;
  hasCountersigner?: boolean;
}

export interface SignPublicHubListResult {
  orgSlug: string;
  orgName: string;
  branding?: SignPublicBranding | null;
  items: SignPublicHubItem[];
}

export type SignPublicHubActionInput = z.infer<typeof zSignPublicHubActionInput>;

// Authenticated eSign RPC contracts (Slice 1a/1c: docs/plan/esign.md, #3325).
export const SIGN_EVENT_TYPES = [
  'envelope_created',
  'document_added',
  'document_removed',
  'documents_reordered',
  'document_inspected',
  'document_inspect_failed',
  'envelope_updated',
  'envelope_shared_summary_updated',
  'signer_added',
  'signer_removed',
  'signers_reordered',
  'fields_set',
  'envelope_sent',
  'link_created',
  'in_person_session_started',
  'signer_reminded',
  'signer_pre_expiry_reminded',
  'signer_auto_reminded',
  'reminder_schedule_updated',
  'signer_corrected',
  'signer_delegated',
  'signer_viewed',
  'signer_otp_verified',
  'signer_passcode_verified',
  'signer_passcode_failed',
  'attachment_uploaded',
  'comment_added',
  'comment_replied',
  'comment_resolved',
  'revision_created',
  'deposit_notice_recorded',
  'signer_signed',
  'in_person_signed',
  'signer_declined',
  'envelope_decline_acknowledged',
  'envelope_completed',
  'envelope_voided',
  'envelope_expired',
  'envelope_sealed',
  'envelope_seal_failed',
  'ca_requested',
  'ca_completed',
  'ca_failed',
  'approval_requested',
  'approval_step_approved',
  'approval_approved',
  'approval_changes_requested',
  'approval_withdrawn',
  'approval_reopened',
  'send_scheduled',
  'send_schedule_cancelled',
  'scheduled_send_failed',
] as const;
export type SignEventType = (typeof SIGN_EVENT_TYPES)[number];
export const SIGN_MAX_PAGES = 200;
export const SIGN_MAX_PACKET_DOCS = 5;
export const SIGN_MAX_SIGNERS = 50;
export const SIGN_MAX_FIELDS = 500;
export const SIGN_MAX_DETECTED_TAGS = 200;
export const SIGN_MAX_TAG_ROLES = 50;
export const SIGN_NORM_SCALE = 1_000_000;

export const SIGN_ENVELOPE_STATUSES = ['draft', 'sent', 'in_progress', 'completed', 'declined', 'voided', 'expired'] as const;
export const SIGN_ROUTING_MODES = ['parallel', 'sequential'] as const;
export const SIGN_SOURCE_KINDS = [
  'standalone',
  'crm_quote',
  'crm_order',
  'hr_contract',
  'project_acceptance',
  'meeting_minutes',
  'external_archived',
] as const;
export const SIGN_FOLLOWUP_RELATIONSHIP_KINDS = ['renewal', 'addendum', 'termination'] as const;
export type SignFollowupRelationshipKind = (typeof SIGN_FOLLOWUP_RELATIONSHIP_KINDS)[number];
export const zSignFollowupRelationshipKind = z.enum(SIGN_FOLLOWUP_RELATIONSHIP_KINDS);
export const SIGN_RELATIONSHIP_KINDS = ['renewal', 'addendum', 'termination', 'revision'] as const;
export type SignRelationshipKind = (typeof SIGN_RELATIONSHIP_KINDS)[number];
export const SIGN_INSPECT_STATUSES = ['pending', 'passed', 'failed'] as const;
export const SIGN_SEAL_STATUSES = ['pending', 'sealed', 'failed'] as const;
export const SIGN_SIGNER_ROLES = ['signer', 'approver', 'cc'] as const;
export const SIGN_DELIVERY_MODES = ['link', 'email'] as const;
export const SIGN_SIGNER_STATUSES = ['waiting', 'pending', 'viewed', 'signed', 'declined', 'voided', 'expired'] as const;
export const SIGN_SIGNATURE_KINDS = ['draw', 'type'] as const;
export const SIGN_FIELD_TYPES = [
  'signature',
  'initials',
  'stamp',
  'date',
  'text',
  'number',
  'formula',
  'checkbox',
  'dropdown',
  'radio',
  'attachment',
  'pricing_table',
  'image',
] as const;
export const SIGN_MEMBER_SIGNATURE_KINDS = ['signature', 'initials'] as const;
export const SIGN_ORG_STAMP_KINDS = ['company', 'title', 'custom'] as const;
export const SIGN_ORG_STAMP_STATUSES = ['active', 'archived'] as const;
export const SIGN_MAX_ORG_STAMPS = 50;
export const SIGN_AI_ANALYSIS_STATUSES = ['pending', 'completed', 'failed'] as const;
export const SIGN_AI_SEVERITIES = ['low', 'medium', 'high'] as const;
export const SIGN_AI_OUTCOME_STATES = ['used', 'off', 'budget', 'busy', 'not_ready', 'not_draft', 'no_text', 'failed'] as const;

export const zSignEnvelopeStatus = z.enum(SIGN_ENVELOPE_STATUSES);
export const zSignRoutingMode = z.enum(SIGN_ROUTING_MODES);
export const zSignSourceKind = z.enum(SIGN_SOURCE_KINDS);
export const zSignRelationshipKind = z.enum(SIGN_RELATIONSHIP_KINDS);
export const zSignInspectStatus = z.enum(SIGN_INSPECT_STATUSES);
export const zSignSealStatus = z.enum(SIGN_SEAL_STATUSES);
export const zSignSignerRole = z.enum(SIGN_SIGNER_ROLES);
export const zSignDeliveryMode = z.enum(SIGN_DELIVERY_MODES);
export const zSignSignerStatus = z.enum(SIGN_SIGNER_STATUSES);
export const zSignSignatureKind = z.enum(SIGN_SIGNATURE_KINDS);
export const zSignFieldType = z.enum(SIGN_FIELD_TYPES);
export const zSignMemberSignatureKind = z.enum(SIGN_MEMBER_SIGNATURE_KINDS);
export const zSignOrgStampKind = z.enum(SIGN_ORG_STAMP_KINDS);
export const zSignOrgStampStatus = z.enum(SIGN_ORG_STAMP_STATUSES);
export const zSignAiAnalysisStatus = z.enum(SIGN_AI_ANALYSIS_STATUSES);
export const zSignAiSeverity = z.enum(SIGN_AI_SEVERITIES);
export const zSignAiOutcomeState = z.enum(SIGN_AI_OUTCOME_STATES);

export type ZSignEnvelopePageDimensionShape = {
    page: number;
    widthPt: number;
    heightPt: number;
    rotation: number;
  };
export const zSignEnvelopePageDimension: z.ZodType<ZSignEnvelopePageDimensionShape, ZSignEnvelopePageDimensionShape> = z.object({
  page: z.number().int().min(1).max(SIGN_MAX_PAGES),
  widthPt: z.number(),
  heightPt: z.number(),
  rotation: z.number().int(),
});

const toSignMicro = (v: number) => Math.round(v * SIGN_NORM_SCALE);
function validateSignNormBounds(item: { xNorm: number; yNorm: number; wNorm: number; hNorm: number }, ctx: z.RefinementCtx): void {
  const x = toSignMicro(item.xNorm);
  const y = toSignMicro(item.yNorm);
  const w = toSignMicro(item.wNorm);
  const h = toSignMicro(item.hNorm);
  if (x < 0 || x >= SIGN_NORM_SCALE) ctx.addIssue({ code: 'custom', path: ['xNorm'], message: 'xNorm rounds outside [0, 1)' });
  if (y < 0 || y >= SIGN_NORM_SCALE) ctx.addIssue({ code: 'custom', path: ['yNorm'], message: 'yNorm rounds outside [0, 1)' });
  if (w < 1 || w > SIGN_NORM_SCALE) ctx.addIssue({ code: 'custom', path: ['wNorm'], message: 'wNorm rounds outside (0, 1]' });
  if (h < 1 || h > SIGN_NORM_SCALE) ctx.addIssue({ code: 'custom', path: ['hNorm'], message: 'hNorm rounds outside (0, 1]' });
  if (x + w > SIGN_NORM_SCALE) ctx.addIssue({ code: 'custom', path: ['wNorm'], message: 'xNorm + wNorm must be <= 1' });
  if (y + h > SIGN_NORM_SCALE) ctx.addIssue({ code: 'custom', path: ['hNorm'], message: 'yNorm + hNorm must be <= 1' });
}

function hasLoneSignSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

export const zSignFieldOption = z
  .string()
  .trim()
  .min(1)
  .max(SIGN_FIELD_OPTION_CHARS_MAX)
  .refine(
    (s) => !hasLoneSignSurrogate(s) && !hasControlChars(s),
    'option must be printable well-formed Unicode',
  );

export const zSignFieldOptions = z
  .array(zSignFieldOption)
  .min(1)
  .max(SIGN_FIELD_OPTIONS_MAX)
  .refine((items) => new Set(items).size === items.length, 'field options must be unique');

export const zSignFieldOptionsValue = z.union([zSignFieldOptions, zSignPricingTableConfig]);
export type SignFieldOptionsValue = z.infer<typeof zSignFieldOptionsValue>;

function validateSignFieldTypeOptions(
  item: {
    fieldType: (typeof SIGN_FIELD_TYPES)[number];
    options?: readonly string[] | SignPricingTableConfig | null | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  const isChoice = item.fieldType === 'dropdown' || item.fieldType === 'radio';
  if (isChoice) {
    if (!Array.isArray(item.options) || item.options.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['options'], message: 'dropdown and radio fields require at least one option' });
    }
  } else if (item.fieldType === 'pricing_table') {
    if (!item.options || Array.isArray(item.options) || !zSignPricingTableConfig.safeParse(item.options).success) {
      ctx.addIssue({
        code: 'custom',
        path: ['options'],
        message: 'pricing_table fields require a valid pricing table configuration',
      });
    }
  } else if (item.options !== undefined && item.options !== null) {
    ctx.addIssue({
      code: 'custom',
      path: ['options'],
      message: 'options are only valid on dropdown, radio, and pricing_table fields',
    });
  }
}

function validateSignFieldLogicProps(
  item: {
    fieldType: (typeof SIGN_FIELD_TYPES)[number];
    condition?: SignFieldCondition | null | undefined;
    formula?: SignFieldFormula | null | undefined;
    validation?: SignFieldValidation | null | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (item.condition !== undefined && item.condition !== null && SIGN_UNCONDITIONAL_FIELD_TYPES.has(item.fieldType)) {
    ctx.addIssue({
      code: 'custom',
      path: ['condition'],
      message: 'Conditional visibility is not allowed on signature, stamp, or initials fields',
    });
  }
  if (item.fieldType === 'formula') {
    if (!item.formula) {
      ctx.addIssue({
        code: 'custom',
        path: ['formula'],
        message: 'Formula fields require a formula definition',
      });
    }
  } else if (item.formula !== undefined && item.formula !== null) {
    ctx.addIssue({
      code: 'custom',
      path: ['formula'],
      message: 'Only formula fields may define a formula',
    });
  }
  if (item.validation !== undefined && item.validation !== null && item.fieldType !== 'text') {
    ctx.addIssue({
      code: 'custom',
      path: ['validation'],
      message: 'Text validation is only allowed on text fields',
    });
  }
}

export const zSignDetectedTag = z
  .strictObject({
    pageNumber: z.number().int().min(1).max(SIGN_MAX_PAGES),
    fieldType: zSignFieldType,
    roleOrder: z.number().int().min(1).max(SIGN_MAX_TAG_ROLES),
    roleKey: z.string().regex(/^r(?:[1-9]|[1-4]\d|50)$/, 'Invalid tag role key'),
    required: z.boolean(),
    label: z
      .string()
      .min(1)
      .max(120)
      .refine((s) => !hasLoneSignSurrogate(s), 'label must be well-formed Unicode without lone surrogates')
      .nullable(),
    options: z.array(zSignFieldOption).min(1).max(SIGN_FIELD_OPTIONS_MAX).optional(),
    xNorm: z.number().finite().min(0).lt(1),
    yNorm: z.number().finite().min(0).lt(1),
    wNorm: z.number().finite().gt(0).lte(1),
    hNorm: z.number().finite().gt(0).lte(1),
  })
  .superRefine((item, ctx) => {
    if (item.roleKey !== `r${item.roleOrder}`) {
      ctx.addIssue({ code: 'custom', path: ['roleKey'], message: 'roleKey must match roleOrder' });
    }
    validateSignFieldTypeOptions(item, ctx);
    validateSignNormBounds(item, ctx);
  });
export type SignDetectedTag = z.infer<typeof zSignDetectedTag>;

export const SIGN_FOLDER_COLORS = ['slate', 'violet', 'blue', 'emerald', 'amber', 'rose'] as const;
export type SignFolderColor = (typeof SIGN_FOLDER_COLORS)[number];
export const zSignFolderColor = z.enum(SIGN_FOLDER_COLORS);
export const SIGN_FOLDER_NAME_MAX = 80;
export const SIGN_ENVELOPE_SEARCH_MAX = 200;

export type SignEnvelopeRecipientSummary = {
  displayName: string;
  initials: string;
  status: (typeof SIGN_SIGNER_STATUSES)[number];
  signerRole: 'signer' | 'approver';
  viewedAt?: string | null | undefined;
  signedAt?: string | null | undefined;
};
export const zSignEnvelopeRecipientSummary: z.ZodType<
  SignEnvelopeRecipientSummary,
  SignEnvelopeRecipientSummary
> = z.strictObject({
  displayName: z.string(),
  initials: z.string(),
  status: zSignSignerStatus,
  signerRole: z.enum(['signer', 'approver']),
  viewedAt: z.string().nullable().optional(),
  signedAt: z.string().nullable().optional(),
});

export type ZSignEnvelopeSignerSummaryShape = {
    total: number;
    signed: number;
    waitingForMe: boolean;
  };
export const zSignEnvelopeSignerSummary: z.ZodType<ZSignEnvelopeSignerSummaryShape, ZSignEnvelopeSignerSummaryShape> = z.strictObject({
  total: z.number().int().min(0),
  signed: z.number().int().min(0),
  waitingForMe: z.boolean(),
});

export type ZSignEnvelopeSummaryShape = {
    id: string;
    title: string;
    status: (typeof SIGN_ENVELOPE_STATUSES)[number];
    routingMode: (typeof SIGN_ROUTING_MODES)[number];
    sourceKind: (typeof SIGN_SOURCE_KINDS)[number];
    sourceId: string | null;
    parentEnvelopeId?: string | null | undefined;
    relationshipKind?: (typeof SIGN_RELATIONSHIP_KINDS)[number] | null | undefined;
    sourceFileId: string | null;
    inspectStatus: (typeof SIGN_INSPECT_STATUSES)[number];
    sealStatus: (typeof SIGN_SEAL_STATUSES)[number] | null;
    certificateCode: string | null;
    pageCount: number | null;
    autoRemindBeforeExpiry?: boolean | undefined;
    expiresAt: string | null;
    sentAt: string | null;
    completedAt: string | null;
    declinedAt?: string | null | undefined;
    declineAcknowledgedAt?: string | null | undefined;
    voidedAt: string | null;
    expiredAt: string | null;
    version: number;
    createdBy: string;
    createdAt: string;
    updatedAt: string;
    signerSummary: ZSignEnvelopeSignerSummaryShape;
    approvalMode?: SignApprovalMode | undefined;
    approvalStatus?: SignApprovalStatus | undefined;
    approvalRound?: number | undefined;
    waitingForMyApproval?: boolean | undefined;
    scheduledSendAt?: string | null | undefined;
    folderId?: string | null | undefined;
    folderName?: string | null | undefined;
    starred?: boolean | undefined;
    recipients?: SignEnvelopeRecipientSummary[] | undefined;
  };
export const zSignEnvelopeSummary: z.ZodType<ZSignEnvelopeSummaryShape, ZSignEnvelopeSummaryShape> = z.strictObject({
  id: zId,
  title: z.string(),
  status: zSignEnvelopeStatus,
  routingMode: zSignRoutingMode,
  sourceKind: zSignSourceKind,
  sourceId: zId.nullable(),
  parentEnvelopeId: zId.nullable().optional(),
  relationshipKind: zSignRelationshipKind.nullable().optional(),
  sourceFileId: zId.nullable(),
  inspectStatus: zSignInspectStatus,
  sealStatus: zSignSealStatus.nullable(),
  certificateCode: z.string().nullable(),
  pageCount: z.number().int().nullable(),
  autoRemindBeforeExpiry: z.boolean().optional(),
  expiresAt: z.string().nullable(),
  sentAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  declinedAt: z.string().nullable().optional(),
  declineAcknowledgedAt: z.string().nullable().optional(),
  voidedAt: z.string().nullable(),
  expiredAt: z.string().nullable(),
  version: z.number().int(),
  createdBy: zId,
  createdAt: z.string(),
  updatedAt: z.string(),
  signerSummary: zSignEnvelopeSignerSummary,
  approvalMode: zSignApprovalMode.optional(),
  approvalStatus: zSignApprovalStatus.optional(),
  approvalRound: z.number().int().nonnegative().optional(),
  waitingForMyApproval: z.boolean().optional(),
  scheduledSendAt: z.string().nullable().optional(),
  folderId: zId.nullable().optional(),
  folderName: z.string().nullable().optional(),
  starred: z.boolean().optional(),
  recipients: z.array(zSignEnvelopeRecipientSummary).optional(),
});

export const SIGN_BY_SOURCE_MAX = 50;

export type ZSignEnvelopeListInputShape = {
    status?: (typeof SIGN_ENVELOPE_STATUSES)[number] | undefined;
    sourceKind?: (typeof SIGN_SOURCE_KINDS)[number] | undefined;
    folderId?: string | undefined;
    unfiled?: boolean | undefined;
    starredOnly?: boolean | undefined;
    stuckViewed48h?: boolean | undefined;
    search?: string | undefined;
    limit?: number | undefined;
    offset?: number | undefined;
  };
export const zSignEnvelopeListInput: z.ZodType<ZSignEnvelopeListInputShape, ZSignEnvelopeListInputShape> = z.strictObject({
  status: zSignEnvelopeStatus.optional(),
  sourceKind: zSignSourceKind.optional(),
  folderId: zId.optional(),
  unfiled: z.boolean().optional(),
  starredOnly: z.boolean().optional(),
  stuckViewed48h: z.boolean().optional(),
  search: z.string().max(SIGN_ENVELOPE_SEARCH_MAX).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  offset: z.number().int().min(0).max(10_000).optional(),
});
export type ZSignEnvelopeListResultShape = {
    items: ZSignEnvelopeSummaryShape[];
    totalCount?: number | undefined;
    hasMore?: boolean | undefined;
  };
export const zSignEnvelopeListResult: z.ZodType<ZSignEnvelopeListResultShape, ZSignEnvelopeListResultShape> = z.strictObject({
  items: z.array(zSignEnvelopeSummary),
  totalCount: z.number().int().min(0).optional(),
  hasMore: z.boolean().optional(),
});

export const SIGN_PULSE_WINDOWS = [30, 90] as const;
export type SignPulseWindowDays = (typeof SIGN_PULSE_WINDOWS)[number];

export type SignEnvelopePulseInput = {
    windowDays?: 30 | 90 | undefined;
  };
export const zSignEnvelopePulseInput: z.ZodType<SignEnvelopePulseInput, SignEnvelopePulseInput> = z.strictObject({
  windowDays: z.union([z.literal(30), z.literal(90)]).optional(),
});

export type SignPulseStuckDeal = {
  envelopeId: string;
  title: string;
  status: (typeof SIGN_ENVELOPE_STATUSES)[number];
  sourceKind: (typeof SIGN_SOURCE_KINDS)[number];
  dealValue: string | null;
  currency: string;
  oldestViewedAt: string;
  hoursSinceViewed: number;
  stuckSignerName: string;
  expiresAt: string | null;
};
export const zSignPulseStuckDeal: z.ZodType<SignPulseStuckDeal, SignPulseStuckDeal> = z.strictObject({
  envelopeId: zId,
  title: z.string(),
  status: zSignEnvelopeStatus,
  sourceKind: zSignSourceKind,
  dealValue: z.string().nullable(),
  currency: z.string(),
  oldestViewedAt: z.string(),
  hoursSinceViewed: z.number().int().nonnegative(),
  stuckSignerName: z.string(),
  expiresAt: z.string().nullable(),
});

export type SignEnvelopePulseResult = {
  windowDays: 30 | 90;
  sentCount: number;
  completedCount: number;
  conversionRatePct: string | null;
  medianTurnaroundHours: string | null;
  avgTurnaroundHours: string | null;
  stuckViewed48hCount: number;
  topStuckDeals: SignPulseStuckDeal[];
};
export const zSignEnvelopePulseResult: z.ZodType<SignEnvelopePulseResult, SignEnvelopePulseResult> =
  z.strictObject({
    windowDays: z.union([z.literal(30), z.literal(90)]),
    sentCount: z.number().int().nonnegative(),
    completedCount: z.number().int().nonnegative(),
    conversionRatePct: z.string().nullable(),
    medianTurnaroundHours: z.string().nullable(),
    avgTurnaroundHours: z.string().nullable(),
    stuckViewed48hCount: z.number().int().nonnegative(),
    topStuckDeals: z.array(zSignPulseStuckDeal).max(10),
  });

export type SignPipelinePulseBriefInput = {
    windowDays?: 30 | 90 | undefined;
    language?: 'vi' | 'en' | undefined;
  };
export const zSignPipelinePulseBriefInput: z.ZodType<SignPipelinePulseBriefInput, SignPipelinePulseBriefInput> = z.strictObject({
  windowDays: z.union([z.literal(30), z.literal(90)]).optional(),
  language: z.enum(['vi', 'en']).optional(),
});

export type SignPipelinePulseBriefResult = {
  ai: 'used' | 'off' | 'budget' | 'busy' | 'failed';
  source: 'ai' | 'deterministic';
  tainted: true;
  proposedByAi: boolean;
  lines: string[];
  language: 'vi' | 'en';
  windowDays: 30 | 90;
};
export const zSignPipelinePulseBriefResult: z.ZodType<
  SignPipelinePulseBriefResult,
  SignPipelinePulseBriefResult
> = z.strictObject({
  ai: z.enum(['used', 'off', 'budget', 'busy', 'failed']),
  source: z.enum(['ai', 'deterministic']),
  tainted: z.literal(true),
  proposedByAi: z.boolean(),
  lines: z.array(z.string()).min(1).max(3),
  language: z.enum(['vi', 'en']),
  windowDays: z.union([z.literal(30), z.literal(90)]),
});

export const SIGN_ANALYTICS_WINDOWS = [30, 90, 365] as const;
export type SignAnalyticsWindowDays = (typeof SIGN_ANALYTICS_WINDOWS)[number];
export const zSignAnalyticsWindowDays = z.union([z.literal(30), z.literal(90), z.literal(365)]);

export const zSignAnalyticsSummaryInput = z.strictObject({
  windowDays: zSignAnalyticsWindowDays.optional(),
});
export type SignAnalyticsSummaryInput = z.infer<typeof zSignAnalyticsSummaryInput>;

export const zSignAnalyticsMetrics = z.strictObject({
  sentCount: z.number().int().nonnegative(),
  completedCount: z.number().int().nonnegative(),
  inProgressCount: z.number().int().nonnegative(),
  declinedCount: z.number().int().nonnegative(),
  expiredCount: z.number().int().nonnegative(),
  completionRatePct: z.string().nullable(),
  avgTurnaroundHours: z.string().nullable(),
  medianTurnaroundHours: z.string().nullable(),
});
export type SignAnalyticsMetrics = z.infer<typeof zSignAnalyticsMetrics>;

export const zSignAnalyticsStaffRow = zSignAnalyticsMetrics.extend({
  userId: zId,
  displayName: z.string(),
});
export type SignAnalyticsStaffRow = z.infer<typeof zSignAnalyticsStaffRow>;

export const zSignAnalyticsTemplateRow = zSignAnalyticsMetrics.extend({
  templateId: zId.nullable(),
  kind: z.enum(['template', 'standalone']),
  templateTitle: z.string().nullable(),
});
export type SignAnalyticsTemplateRow = z.infer<typeof zSignAnalyticsTemplateRow>;

export type SignAnalyticsSummaryResult = {
  windowDays: SignAnalyticsWindowDays;
  truncated: boolean;
  scannedCount: number;
  overall: SignAnalyticsMetrics;
  byStaff: SignAnalyticsStaffRow[];
  byTemplate: SignAnalyticsTemplateRow[];
};
export const zSignAnalyticsSummaryResult: z.ZodType<
  SignAnalyticsSummaryResult,
  SignAnalyticsSummaryResult
> = z.strictObject({
  windowDays: zSignAnalyticsWindowDays,
  truncated: z.boolean(),
  scannedCount: z.number().int().nonnegative(),
  overall: zSignAnalyticsMetrics,
  byStaff: z.array(zSignAnalyticsStaffRow),
  byTemplate: z.array(zSignAnalyticsTemplateRow),
});

export const SIGN_SIGNER_PROGRESS_BUCKETS = [
  'not_opened',
  'opened_not_signed',
  'expiring_soon',
  'signed',
] as const;
export type SignSignerProgressBucket = (typeof SIGN_SIGNER_PROGRESS_BUCKETS)[number];
export const zSignSignerProgressBucket = z.enum(SIGN_SIGNER_PROGRESS_BUCKETS);

export type SignEnvelopeSignerProgressInput = {
    bucket?: (typeof SIGN_SIGNER_PROGRESS_BUCKETS)[number] | undefined;
    expiringWithinHours?: number | undefined;
    search?: string | undefined;
    createdBy?: string | undefined;
    limit?: number | undefined;
  };
export const zSignEnvelopeSignerProgressInput: z.ZodType<SignEnvelopeSignerProgressInput, SignEnvelopeSignerProgressInput> = z.strictObject({
  bucket: zSignSignerProgressBucket.optional(),
  expiringWithinHours: z.number().int().min(1).max(720).optional(),
  search: z.string().max(SIGN_ENVELOPE_SEARCH_MAX).optional(),
  createdBy: zId.optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

export type SignSignerProgressCounts = {
  all: number;
  not_opened: number;
  opened_not_signed: number;
  expiring_soon: number;
  signed: number;
};
export const zSignSignerProgressCounts: z.ZodType<SignSignerProgressCounts, SignSignerProgressCounts> =
  z.strictObject({
    all: z.number().int().nonnegative(),
    not_opened: z.number().int().nonnegative(),
    opened_not_signed: z.number().int().nonnegative(),
    expiring_soon: z.number().int().nonnegative(),
    signed: z.number().int().nonnegative(),
  });

export type SignSignerProgressItem = {
  signerId: string;
  envelopeId: string;
  envelopeTitle: string;
  envelopeStatus: (typeof SIGN_ENVELOPE_STATUSES)[number];
  signerName: string;
  signerEmail: string | null;
  signerRole: 'signer' | 'approver';
  signerStatus: (typeof SIGN_SIGNER_STATUSES)[number];
  deliveryMode: (typeof SIGN_DELIVERY_MODES)[number];
  bucket: SignSignerProgressBucket;
  hasEmail: boolean;
  hasZalo: boolean;
  autoPaused: boolean;
  viewedAt: string | null;
  signedAt: string | null;
  lastRemindedAt: string | null;
  expiresAt: string | null;
  createdBy?: string | null | undefined;
  createdByName?: string | null | undefined;
};
export const zSignSignerProgressItem: z.ZodType<SignSignerProgressItem, SignSignerProgressItem> =
  z.strictObject({
    signerId: zId,
    envelopeId: zId,
    envelopeTitle: z.string(),
    envelopeStatus: zSignEnvelopeStatus,
    signerName: z.string(),
    signerEmail: z.string().nullable(),
    signerRole: z.enum(['signer', 'approver']),
    signerStatus: zSignSignerStatus,
    deliveryMode: zSignDeliveryMode,
    bucket: zSignSignerProgressBucket,
    hasEmail: z.boolean(),
    hasZalo: z.boolean(),
    autoPaused: z.boolean(),
    viewedAt: z.string().nullable(),
    signedAt: z.string().nullable(),
    lastRemindedAt: z.string().nullable(),
    expiresAt: z.string().nullable(),
    createdBy: zId.nullable().optional(),
    createdByName: z.string().nullable().optional(),
  });

export type SignEnvelopeSignerProgressResult = {
  items: SignSignerProgressItem[];
  counts: SignSignerProgressCounts;
  expiringWithinHours: number;
  scanTruncated?: boolean | undefined;
};
export const zSignEnvelopeSignerProgressResult: z.ZodType<
  SignEnvelopeSignerProgressResult,
  SignEnvelopeSignerProgressResult
> = z.strictObject({
  items: z.array(zSignSignerProgressItem),
  counts: zSignSignerProgressCounts,
  expiringWithinHours: z.number().int().min(1).max(720),
  scanTruncated: z.boolean().optional(),
});

export type ZSignEnvelopeBySourceInputShape = {
    sourceKind: (typeof SIGN_SOURCE_KINDS)[number];
    sourceIds: string[];
  };
export const zSignEnvelopeBySourceInput: z.ZodType<ZSignEnvelopeBySourceInputShape, ZSignEnvelopeBySourceInputShape> = z.strictObject({
  sourceKind: zSignSourceKind,
  sourceIds: z.array(zId).min(1).max(SIGN_BY_SOURCE_MAX),
});

export type SignEnvelopeBySourceItem = {
  sourceId: string;
  envelopeId: string;
  title: string;
  status: (typeof SIGN_ENVELOPE_STATUSES)[number];
  sealStatus: (typeof SIGN_SEAL_STATUSES)[number] | null;
  sealedFileId?: string | null | undefined;
  certificateCode: string | null;
  completedAt: string | null;
  signerCount: number;
  signedCount: number;
  createdAt: string;
  updatedAt: string;
  sourceSha256?: string | null | undefined;
  stale?: boolean | undefined;
};
export const zSignEnvelopeBySourceItem: z.ZodType<SignEnvelopeBySourceItem, SignEnvelopeBySourceItem> =
  z.strictObject({
    sourceId: zId,
    envelopeId: zId,
    title: z.string(),
    status: zSignEnvelopeStatus,
    sealStatus: zSignSealStatus.nullable(),
    sealedFileId: zId.nullable().optional(),
    certificateCode: z.string().nullable(),
    completedAt: z.string().nullable(),
    signerCount: z.number().int().min(0),
    signedCount: z.number().int().min(0),
    createdAt: z.string(),
    updatedAt: z.string(),
    // Effective Doc 1 source PDF SHA-256 (prefers envelope_document doc 1 over envelope header so packet swaps are caught, #9292).
    sourceSha256: z.string().nullable().optional(),
    // A meeting-minutes envelope made for other minutes than the ones published now (the server compares the revision it stored at creation with the current one, #4532); absent means no.
    stale: z.boolean().optional(),
  });

export type ZSignEnvelopeBySourceResultShape = {
    items: SignEnvelopeBySourceItem[];
  };
export const zSignEnvelopeBySourceResult: z.ZodType<ZSignEnvelopeBySourceResultShape, ZSignEnvelopeBySourceResultShape> = z.strictObject({
  items: z.array(zSignEnvelopeBySourceItem),
});

export const zSignSharedKeyTerm = z.strictObject({
  label: z.string().trim().min(1).max(160),
  value: z.string().trim().min(1).max(600),
  pageNumber: z.number().int().min(1).max(SIGN_MAX_PAGES).nullable().default(null),
  quoteExcerpt: z.string().trim().max(1000).nullable().default(null),
});

export const zSignSharedSummary = z
  .strictObject({
    summaryText: z.string().trim().max(SIGN_SHARED_SUMMARY_MAX_CHARS).nullable().default(null),
    keyTerms: z.array(zSignSharedKeyTerm).max(SIGN_SHARED_KEY_TERMS_MAX).default([]),
  })
  .superRefine((val, ctx) => {
    const hasSummary = Boolean(val.summaryText && val.summaryText.trim().length > 0);
    if (!hasSummary && val.keyTerms.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['summaryText'],
        message: 'Provide summaryText or at least one keyTerm',
      });
    }
  });

export type SignEnvelopeDocumentSummary = {
    id: string | null;
    docIndex: number;
    title: string;
    fileId: string | null;
    sourceSha256: string;
    inspectStatus: (typeof SIGN_INSPECT_STATUSES)[number];
    inspectError: string | null;
    pageCount: number | null;
    pageDimensions: ZSignEnvelopePageDimensionShape[] | null;
    detectedTags: SignDetectedTag[];
    sizeBytes: number | null;
    packetRole?: SignPacketRole | undefined;
    createdAt: string;
    updatedAt: string;
  };
export const zSignEnvelopeDocumentSummary: z.ZodType<SignEnvelopeDocumentSummary, SignEnvelopeDocumentSummary> = z.strictObject({
  id: zId.nullable(),
  docIndex: z.number().int().min(1).max(SIGN_MAX_PACKET_DOCS),
  title: z.string(),
  fileId: zId.nullable(),
  sourceSha256: z.string(),
  inspectStatus: zSignInspectStatus,
  inspectError: z.string().nullable(),
  pageCount: z.number().int().nullable(),
  pageDimensions: z.array(zSignEnvelopePageDimension).nullable(),
  detectedTags: z.array(zSignDetectedTag),
  sizeBytes: z.number().int().nonnegative().nullable(),
  packetRole: zSignPacketRole.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const zSignContractDecimal = z.string().regex(/^\d+(\.\d{1,4})?$/, 'Non-negative decimal string (up to 4 decimal places)');

export const SIGN_DEPOSIT_AMOUNT_MODES = ['fixed', 'formula'] as const;
export const zSignDepositAmountMode = z.enum(SIGN_DEPOSIT_AMOUNT_MODES);
export type SignDepositAmountMode = z.infer<typeof zSignDepositAmountMode>;

export type SignDepositProfileContract = {
  id: string;
  bankCode: string;
  bankName: string;
  accountNumber: string;
  accountHolder: string;
  financeBankAccount: string | null;
  hasQrPng: boolean;
  vietqrFileId: string | null;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
};
export const zSignDepositProfile: z.ZodType<SignDepositProfileContract, SignDepositProfileContract> =
  z.strictObject({
    id: zId,
    bankCode: z.string(),
    bankName: z.string(),
    accountNumber: z.string(),
    accountHolder: z.string(),
    financeBankAccount: z.string().nullable(),
    hasQrPng: z.boolean(),
    vietqrFileId: zId.nullable(),
    isDefault: z.boolean(),
    createdAt: z.string(),
    updatedAt: z.string(),
  });

export type SignDepositProfileGetResult = {
  profile: SignDepositProfileContract | null;
  canEdit: boolean;
};
export const zSignDepositProfileGetResult: z.ZodType<
  SignDepositProfileGetResult,
  SignDepositProfileGetResult
> = z.strictObject({
  profile: zSignDepositProfile.nullable(),
  canEdit: z.boolean(),
});

export const zSignDepositProfileUpsertInput = z
  .strictObject({
    id: zId.optional(),
    bankCode: z.string().trim().min(1).max(32),
    bankName: z.string().trim().min(1).max(200).optional(),
    accountNumber: z.string().trim().min(4).max(34),
    accountHolder: z.string().trim().min(1).max(200),
    financeBankAccount: z.string().transform(normalizeAccountCode).pipe(zAccountCode).nullable().optional(),
    vietqrFileId: zId.nullable().optional(),
    vietqrPngBase64: z.string().min(1).max(SIGN_SIGNATURE_PNG_BASE64_MAX).optional(),
    clearVietqr: z.boolean().optional(),
    isDefault: z.boolean().optional(),
  })
  .superRefine((v, ctx) => {
    if (
      v.accountNumber.includes('\u0000') ||
      v.accountHolder.includes('\u0000') ||
      v.bankCode.includes('\u0000') ||
      Boolean(v.bankName?.includes('\u0000'))
    ) {
      ctx.addIssue({ code: 'custom', path: ['accountNumber'], message: 'NUL characters are not permitted' });
    }
    if (v.vietqrFileId !== undefined && v.vietqrFileId !== null && v.vietqrPngBase64 !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['vietqrPngBase64'], message: 'Provide either vietqrFileId or vietqrPngBase64, not both' });
    }
    if (v.clearVietqr && (v.vietqrFileId !== undefined && v.vietqrFileId !== null || v.vietqrPngBase64 !== undefined)) {
      ctx.addIssue({ code: 'custom', path: ['clearVietqr'], message: 'clearVietqr cannot be combined with a new VietQR PNG' });
    }
  });
export type SignDepositProfileUpsertInput = z.infer<typeof zSignDepositProfileUpsertInput>;

export type SignDepositProfileClearInput = {
    expectedId?: string | undefined;
  };
export const zSignDepositProfileClearInput: z.ZodType<SignDepositProfileClearInput, SignDepositProfileClearInput> = z.strictObject({
  expectedId: zId.optional(),
});

export type ZSignDepositProfileClearResultShape = {
    cleared: boolean;
  };
export const zSignDepositProfileClearResult: z.ZodType<ZSignDepositProfileClearResultShape, ZSignDepositProfileClearResultShape> = z.strictObject({
  cleared: z.boolean(),
});

export type SignEnvelopeDepositRecordContract = {
  id: string;
  orgId: string;
  envelopeId: string;
  amountMode: SignDepositAmountMode;
  amount: string | null;
  formulaFieldKey: string | null;
  depositPercent: number | null;
  currency: 'VND';
  memoToken: string;
  dueDays: number | null;
  depositProfileId: string | null;
  note: string | null;
  snapshotFrozenAt: string | null;
  snapshotBankCode: string | null;
  snapshotBankName: string | null;
  snapshotAccountNumber: string | null;
  snapshotAccountHolder: string | null;
  snapshotFinanceBankAccount: string | null;
  snapshotVietqrFileId: string | null;
  snapshotEmvcoPayload: string | null;
  signerNoticeAt: string | null;
  signerNoticeNote: string | null;
  signerProofFileId: string | null;
  signerProofFilename: string | null;
  signerProofSha256: string | null;
  createdBy: string | null;
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
};
export const zSignEnvelopeDepositRecord: z.ZodType<
  SignEnvelopeDepositRecordContract,
  SignEnvelopeDepositRecordContract
> = z.strictObject({
  id: zId,
  orgId: zId,
  envelopeId: zId,
  amountMode: zSignDepositAmountMode,
  amount: zSignContractDecimal.nullable(),
  formulaFieldKey: zSignFieldKey.nullable(),
  depositPercent: z.number().int().min(1).max(100).nullable(),
  currency: z.literal('VND'),
  memoToken: z.string().regex(SIGN_DEPOSIT_MEMO_TOKEN_PATTERN),
  dueDays: z.number().int().min(0).max(SIGN_DEPOSIT_DUE_DAYS_MAX).nullable(),
  depositProfileId: zId.nullable(),
  note: z.string().nullable(),
  snapshotFrozenAt: z.string().nullable(),
  snapshotBankCode: z.string().nullable(),
  snapshotBankName: z.string().nullable(),
  snapshotAccountNumber: z.string().nullable(),
  snapshotAccountHolder: z.string().nullable(),
  snapshotFinanceBankAccount: z.string().nullable(),
  snapshotVietqrFileId: zId.nullable(),
  snapshotEmvcoPayload: z.string().nullable(),
  signerNoticeAt: z.string().nullable(),
  signerNoticeNote: z.string().nullable(),
  signerProofFileId: zId.nullable(),
  signerProofFilename: z.string().nullable(),
  signerProofSha256: z.string().nullable(),
  createdBy: zId.nullable(),
  updatedBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const zSignEnvelopeDepositSetInput = z
  .strictObject({
    envelopeId: zId,
    amountMode: zSignDepositAmountMode.default('fixed'),
    amount: z.string().trim().min(1).max(40).nullable().optional(),
    formulaFieldKey: zSignFieldKey.nullable().optional(),
    depositPercent: z.number().int().min(1).max(100).nullable().optional(),
    dueDays: z.number().int().min(0).max(SIGN_DEPOSIT_DUE_DAYS_MAX).nullable().optional(),
    depositProfileId: zId.optional(),
    memoToken: z.string().trim().toUpperCase().regex(SIGN_DEPOSIT_MEMO_TOKEN_PATTERN).optional(),
    note: z.string().trim().max(SIGN_DEPOSIT_NOTE_MAX).nullable().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.amountMode === 'fixed') {
      if (!v.amount || !v.amount.trim()) {
        ctx.addIssue({ code: 'custom', path: ['amount'], message: 'Deposit amount is required in fixed mode' });
      }
      if (v.formulaFieldKey !== undefined && v.formulaFieldKey !== null) {
        ctx.addIssue({ code: 'custom', path: ['formulaFieldKey'], message: 'formulaFieldKey is only valid in formula mode' });
      }
      if (v.depositPercent !== undefined && v.depositPercent !== null) {
        ctx.addIssue({ code: 'custom', path: ['depositPercent'], message: 'depositPercent is only valid in formula mode' });
      }
    } else {
      if (!v.formulaFieldKey) {
        ctx.addIssue({ code: 'custom', path: ['formulaFieldKey'], message: 'formulaFieldKey is required in formula mode' });
      }
      if (v.depositPercent === undefined || v.depositPercent === null) {
        ctx.addIssue({ code: 'custom', path: ['depositPercent'], message: 'depositPercent is required in formula mode' });
      }
      if (v.amount !== undefined && v.amount !== null && v.amount.trim() !== '') {
        ctx.addIssue({ code: 'custom', path: ['amount'], message: 'Fixed amount must be omitted in formula mode' });
      }
    }
  });
export type SignEnvelopeDepositSetInput = z.input<typeof zSignEnvelopeDepositSetInput>;

export type SignEnvelopeDepositClearInput = {
    envelopeId: string;
  };
export const zSignEnvelopeDepositClearInput: z.ZodType<SignEnvelopeDepositClearInput, SignEnvelopeDepositClearInput> = z.strictObject({
  envelopeId: zId,
});

export type ZSignEnvelopeDepositClearResultShape = {
    cleared: boolean;
  };
export const zSignEnvelopeDepositClearResult: z.ZodType<ZSignEnvelopeDepositClearResultShape, ZSignEnvelopeDepositClearResultShape> = z.strictObject({
  cleared: z.boolean(),
});

export type ZSignPublicDepositSummaryShape = {
    amount: string;
    currency: 'VND';
    memoToken: string;
    dueDays: number | null;
    note: string | null;
    bankCode: string;
    bankName: string;
    accountNumber: string;
    accountHolder: string;
    hasQrPng: boolean;
    emvcoPayload: string | null;
    signerNoticeAt: string | null;
    signerNoticeNote: string | null;
    signerProofFilename: string | null;
    signerProofSha256: string | null;
    paymentCollection?: PublicPaymentCollectionView | null | undefined;
  };
export const zSignPublicDepositSummary: z.ZodType<ZSignPublicDepositSummaryShape, ZSignPublicDepositSummaryShape> = z.strictObject({
  amount: z.string(),
  currency: z.literal('VND'),
  memoToken: z.string(),
  dueDays: z.number().int().min(0).max(SIGN_DEPOSIT_DUE_DAYS_MAX).nullable(),
  note: z.string().nullable(),
  bankCode: z.string(),
  bankName: z.string(),
  accountNumber: z.string(),
  accountHolder: z.string(),
  hasQrPng: z.boolean(),
  emvcoPayload: z.string().nullable(),
  signerNoticeAt: z.string().nullable(),
  signerNoticeNote: z.string().nullable(),
  signerProofFilename: z.string().nullable(),
  signerProofSha256: z.string().nullable(),
  paymentCollection: zPublicPaymentCollectionView.nullable().optional(),
});

export type SignPublicDepositNoticeResult = {
    deposit: ZSignPublicDepositSummaryShape;
  };
export const zSignPublicDepositNoticeResult: z.ZodType<SignPublicDepositNoticeResult, SignPublicDepositNoticeResult> = z.strictObject({
  deposit: zSignPublicDepositSummary,
});

export type ZSignEnvelopeDetailSignerShape = {
  id: string;
  roleKey?: string | null | undefined;
  routingOrder: number;
  signerRole: (typeof SIGN_SIGNER_ROLES)[number];
  roleLabel: string;
  name: string;
  email: string | null;
  phone: string | null;
  userId?: string | null | undefined;
  deliveryMode: (typeof SIGN_DELIVERY_MODES)[number];
  requireEmailOtp: boolean;
  hasPasscode?: boolean | undefined;
  passcodeHint?: string | null | undefined;
  status: (typeof SIGN_SIGNER_STATUSES)[number];
  tokenLastRemindedAt: string | null;
  preExpiryRemindedAt?: string | null | undefined;
  autoReminderCount?: number | undefined;
  lastAutoRemindedAt?: string | null | undefined;
  preExpiryRemindStatus?:
    | 'queued'
    | 'sending'
    | 'sent'
    | 'delivered'
    | 'bounced'
    | 'complained'
    | 'suppressed'
    | 'failed'
    | 'ambiguous'
    | null
    | undefined;
  viewedAt: string | null;
  signedAt: string | null;
  declinedAt: string | null;
  declineReason: string | null;
  otpVerifiedAt: string | null;
  signatureKind: (typeof SIGN_SIGNATURE_KINDS)[number] | null;
  consentAcceptedAt: string | null;
  delegatedFromName?: string | null | undefined;
  delegatedFromEmail?: string | null | undefined;
  delegationReason?: string | null | undefined;
  delegationCount?: number | undefined;
  createdAt: string;
  updatedAt: string;
};
const zSignEnvelopeDetailSigner: z.ZodType<
  ZSignEnvelopeDetailSignerShape,
  ZSignEnvelopeDetailSignerShape
> = z.strictObject({
  id: zId,
  roleKey: zSignTemplateRoleKey.nullable().optional(),
  routingOrder: z.number().int(),
  signerRole: zSignSignerRole,
  roleLabel: z.string(),
  name: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  userId: zId.nullable().optional(),
  deliveryMode: zSignDeliveryMode,
  requireEmailOtp: z.boolean(),
  hasPasscode: z.boolean().optional(),
  passcodeHint: z.string().nullable().optional(),
  status: zSignSignerStatus,
  tokenLastRemindedAt: z.string().nullable(),
  preExpiryRemindedAt: z.string().nullable().optional(),
  autoReminderCount: z.number().int().min(0).max(20).optional(),
  lastAutoRemindedAt: z.string().nullable().optional(),
  preExpiryRemindStatus: z
    .enum(['queued', 'sending', 'sent', 'delivered', 'bounced', 'complained', 'suppressed', 'failed', 'ambiguous'])
    .nullable()
    .optional(),
  viewedAt: z.string().nullable(),
  signedAt: z.string().nullable(),
  declinedAt: z.string().nullable(),
  declineReason: z.string().nullable(),
  otpVerifiedAt: z.string().nullable(),
  signatureKind: zSignSignatureKind.nullable(),
  consentAcceptedAt: z.string().nullable(),
  delegatedFromName: z.string().nullable().optional(),
  delegatedFromEmail: z.string().nullable().optional(),
  delegationReason: z.string().nullable().optional(),
  delegationCount: z.number().int().min(0).max(SIGN_MAX_DELEGATIONS).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const zSignEnvelopeDetail = z.strictObject({
  envelope: z.strictObject({
    id: zId,
    title: z.string(),
    subject: z.string().nullable(),
    message: z.string().nullable(),
    status: zSignEnvelopeStatus,
    routingMode: zSignRoutingMode,
    allowDelegation: z.boolean().optional(),
    sourceKind: zSignSourceKind,
    sourceId: zId.nullable(),
    isDirectLink: z.boolean().optional(),
    directIntakeValues: z.record(z.string(), z.string()).nullable().optional(),
    parentEnvelopeId: zId.nullable().optional(),
    relationshipKind: zSignRelationshipKind.nullable().optional(),
    sourceFileId: zId.nullable(),
    sourceSha256: z.string(),
    inspectStatus: zSignInspectStatus,
    inspectError: z.string().nullable(),
    pageCount: z.number().int().nullable(),
    pageDimensions: z.array(zSignEnvelopePageDimension).nullable(),
    detectedTags: z.array(zSignDetectedTag).default([]),
    shareSummaryWithSigners: z.boolean().default(false),
    sharedSummary: zSignSharedSummary.nullable().default(null),
    sellerContact: zSignSellerContact.nullable().optional(),
    sealedFileId: zId.nullable(),
    sealedSha256: z.string().nullable(),
    sealStatus: zSignSealStatus.nullable(),
    certificateFileId: zId.nullable(),
    certificateSha256: z.string().nullable(),
    certificateCode: z.string().nullable(),
    autoRemindBeforeExpiry: z.boolean().optional(),
    autoRemindCadenceEnabled: z.boolean().optional(),
    reminderFirstDays: z.number().int().min(1).max(30).optional(),
    reminderRepeatDays: z.number().int().min(1).max(30).optional(),
    reminderMaxCount: z.number().int().min(1).max(10).optional(),
    reminderCustomNote: z.string().nullable().optional(),
    expiresAt: z.string().nullable(),
    sentAt: z.string().nullable(),
    completedAt: z.string().nullable(),
    declinedAt: z.string().nullable(),
    declineAcknowledgedAt: z.string().nullable().optional(),
    voidedAt: z.string().nullable(),
    voidedBy: zId.nullable(),
    voidReason: z.string().nullable(),
    expiredAt: z.string().nullable(),
    version: z.number().int(),
    createdBy: zId,
    createdAt: z.string(),
    updatedAt: z.string(),
    approvalMode: zSignApprovalMode.optional(),
    approvalStatus: zSignApprovalStatus.optional(),
    approvalRound: z.number().int().nonnegative().optional(),
    approvalContentHash: z.string().nullable().optional(),
    approvalRequestedAt: z.string().nullable().optional(),
    approvalRequestedBy: zId.nullable().optional(),
    approvalDecidedAt: z.string().nullable().optional(),
    approvalSteps: z.array(zSignApprovalStepRecord).optional(),
    scheduledSendAt: z.string().nullable().optional(),
    scheduledBy: zId.nullable().optional(),
  }),
  signers: z.array(zSignEnvelopeDetailSigner),
  fields: z.array(
    z.strictObject({
      id: zId,
      documentId: zId.nullable().optional(),
      signerId: zId,
      fieldKey: zSignFieldKey.nullable().optional(),
      fieldType: zSignFieldType,
      pageNumber: z.number().int(),
      xNorm: z.number(),
      yNorm: z.number(),
      wNorm: z.number(),
      hNorm: z.number(),
      label: z.string().nullable(),
      required: z.boolean(),
      proposedByAi: z.boolean(),
      fontSizePt: z.number().int().nullable(),
      options: z.union([z.array(z.string()), zSignPricingTableConfig]).nullable().optional(),
      condition: zSignFieldCondition.nullable().optional(),
      formula: zSignFieldFormula.nullable().optional(),
      validation: zSignFieldValidation.nullable().optional(),
      valueText: z.string().nullable(),
      valueChecked: z.boolean().nullable(),
      attachmentFileId: zId.nullable().optional(),
      attachmentFilename: z.string().nullable().optional(),
      attachmentContentType: zSignAttachmentContentType.nullable().optional(),
      attachmentSizeBytes: z.number().int().nullable().optional(),
      attachmentSha256: z.string().nullable().optional(),
      filledAt: z.string().nullable(),
      createdAt: z.string(),
      updatedAt: z.string(),
    }),
  ),
  documents: z.array(zSignEnvelopeDocumentSummary).optional(),
  deposit: zSignEnvelopeDepositRecord.nullable().optional(),
});

export type ZSignEnvelopeEventsResultShape = {
  envelopeId: string;
  events: {
    id: string;
    signerId: string | null;
    hostUserId?: string | null | undefined;
    seq: number;
    eventType: string;
    actorType: string;
    actorId: string | null;
    actorLabel: string | null;
    documentSha256: string | null;
    prevEventHash: string | null;
    eventHash: string;
    payload: unknown;
    occurredAt: string;
  }[];
};
export const zSignEnvelopeEventsResult: z.ZodType<
  ZSignEnvelopeEventsResultShape,
  ZSignEnvelopeEventsResultShape
> = z.strictObject({
  envelopeId: zId,
  events: z.array(
    z.strictObject({
      id: zId,
      signerId: zId.nullable(),
      hostUserId: zId.nullable().optional(),
      seq: z.number().int(),
      eventType: z.string(),
      actorType: z.string(),
      actorId: zId.nullable(),
      actorLabel: z.string().nullable(),
      documentSha256: z.string().nullable(),
      prevEventHash: z.string().nullable(),
      eventHash: z.string(),
      payload: z.unknown(),
      occurredAt: z.string(),
    }),
  ),
});

export type ZSignEnvelopeVerifyResultShape = {
    envelopeId: string;
    status: (typeof SIGN_ENVELOPE_STATUSES)[number];
    sealStatus: (typeof SIGN_SEAL_STATUSES)[number] | null;
    valid: boolean;
    eventChain: {
      valid: boolean;
      count: number;
      tipHash: string | null;
      brokenSeq: number | null;
      reason: string | null;
    };
    files: {
      sourceSha256: string;
      sealedSha256: string | null;
      certificateSha256: string | null;
      certificateCode: string | null;
      pointersConsistent: boolean;
    };
    anchorReceipt?: SignPublicVerifyAnchorReceipt | undefined;
  };
export const zSignEnvelopeVerifyResult: z.ZodType<ZSignEnvelopeVerifyResultShape, ZSignEnvelopeVerifyResultShape> = z.strictObject({
  envelopeId: zId,
  status: zSignEnvelopeStatus,
  sealStatus: zSignSealStatus.nullable(),
  valid: z.boolean(),
  eventChain: z.strictObject({
    valid: z.boolean(),
    count: z.number().int(),
    tipHash: z.string().nullable(),
    brokenSeq: z.number().int().nullable(),
    reason: z.string().nullable(),
  }),
  files: z.strictObject({
    sourceSha256: z.string(),
    sealedSha256: z.string().nullable(),
    certificateSha256: z.string().nullable(),
    certificateCode: z.string().nullable(),
    pointersConsistent: z.boolean(),
  }),
  anchorReceipt: zSignPublicVerifyAnchorReceipt.optional(),
});

export const zSignEnvelopeCreateInput = z.strictObject({
  title: z.string().trim().min(1).max(300),
  subject: z.string().trim().min(1).max(300).nullable().optional(),
  message: z.string().trim().max(5000).nullable().optional(),
  routingMode: zSignRoutingMode.default('parallel'),
  allowDelegation: z.boolean().optional(),
  sourceKind: zSignSourceKind.default('standalone'),
  sourceId: zId.nullable().optional(),
  sourceFileId: zId,
  sourceDocxSha256: z.string().regex(SIGN_SHA256_HEX_PATTERN).optional(),
  // Expected CRM quote version when creating a crm_quote envelope; rejects concurrent draft edits or sends with STALE_VERSION (#9292).
  expectedQuoteVersion: z.number().int().min(1).optional(),
  autoRemindBeforeExpiry: z.boolean().optional(),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
  idempotencyKey: zId.optional(),
});
export type ZSignEnvelopeCreateResultShape = {
    envelopeId: string;
    status: (typeof SIGN_ENVELOPE_STATUSES)[number];
    inspectStatus: (typeof SIGN_INSPECT_STATUSES)[number];
    version: number;
  };
export const zSignEnvelopeCreateResult: z.ZodType<ZSignEnvelopeCreateResultShape, ZSignEnvelopeCreateResultShape> = z.strictObject({
  envelopeId: zId,
  status: zSignEnvelopeStatus,
  inspectStatus: zSignInspectStatus,
  version: z.number().int(),
});

export type SignEnvelopeArchiveExternalInput = {
    title: string;
    sourceFileId: string;
    signedAt?: string | null | undefined;
    folderId?: string | null | undefined;
    notes?: string | null | undefined;
    idempotencyKey?: string | undefined;
  };
export const zSignEnvelopeArchiveExternalInput: z.ZodType<SignEnvelopeArchiveExternalInput, SignEnvelopeArchiveExternalInput> = z.strictObject({
  title: z.string().trim().min(1).max(300),
  sourceFileId: zId,
  signedAt: z.iso.datetime({ offset: true }).nullable().optional(),
  folderId: zId.nullable().optional(),
  notes: z.string().trim().max(5000).nullable().optional(),
  idempotencyKey: zId.optional(),
});

export type SignEnvelopeArchiveExternalResult = {
    envelopeId: string;
    status: (typeof SIGN_ENVELOPE_STATUSES)[number];
    sourceKind: (typeof SIGN_SOURCE_KINDS)[number];
    inspectStatus: (typeof SIGN_INSPECT_STATUSES)[number];
    completedAt: string;
    folderId: string | null;
    version: number;
  };
export const zSignEnvelopeArchiveExternalResult: z.ZodType<SignEnvelopeArchiveExternalResult, SignEnvelopeArchiveExternalResult> = z.strictObject({
  envelopeId: zId,
  status: zSignEnvelopeStatus,
  sourceKind: zSignSourceKind,
  inspectStatus: zSignInspectStatus,
  completedAt: z.string(),
  folderId: zId.nullable(),
  version: z.number().int(),
});

export const zSignEnvelopeCreateFollowupInput = z.strictObject({
  parentEnvelopeId: zId,
  relationshipKind: zSignFollowupRelationshipKind,
  title: z.string().trim().min(1).max(300),
  subject: z.string().trim().min(1).max(300).nullable().optional(),
  message: z.string().trim().max(5000).nullable().optional(),
  sourceFileId: zId,
  sourceDocxSha256: z.string().regex(SIGN_SHA256_HEX_PATTERN).optional(),
  copySigners: z.boolean().default(true),
  routingMode: zSignRoutingMode.optional(),
  allowDelegation: z.boolean().optional(),
  autoRemindBeforeExpiry: z.boolean().optional(),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
  idempotencyKey: zId.optional(),
});
export type SignEnvelopeCreateFollowupInput = z.infer<typeof zSignEnvelopeCreateFollowupInput>;

export type SignEnvelopeLineageNode = {
    id: string;
    title: string;
    status: (typeof SIGN_ENVELOPE_STATUSES)[number];
    sealStatus: (typeof SIGN_SEAL_STATUSES)[number] | null;
    sourceKind: (typeof SIGN_SOURCE_KINDS)[number];
    parentEnvelopeId: string | null;
    relationshipKind: (typeof SIGN_RELATIONSHIP_KINDS)[number] | null;
    certificateCode: string | null;
    completedAt: string | null;
    createdAt: string;
    depth: number;
  };
export const zSignEnvelopeLineageNode: z.ZodType<SignEnvelopeLineageNode, SignEnvelopeLineageNode> = z.strictObject({
  id: zId,
  title: z.string(),
  status: zSignEnvelopeStatus,
  sealStatus: zSignSealStatus.nullable(),
  sourceKind: zSignSourceKind,
  parentEnvelopeId: zId.nullable(),
  relationshipKind: zSignRelationshipKind.nullable(),
  certificateCode: z.string().nullable(),
  completedAt: z.string().nullable(),
  createdAt: z.string(),
  depth: z.number().int(),
});

export type SignEnvelopeLineageResult = {
    envelopeId: string;
    ancestors: SignEnvelopeLineageNode[];
    descendants: SignEnvelopeLineageNode[];
  };
export const zSignEnvelopeLineageResult: z.ZodType<SignEnvelopeLineageResult, SignEnvelopeLineageResult> = z.strictObject({
  envelopeId: zId,
  ancestors: z.array(zSignEnvelopeLineageNode),
  descendants: z.array(zSignEnvelopeLineageNode),
});

export type ZSignEnvelopeUpdateInputShape = {
    envelopeId: string;
    expectedVersion?: number | undefined;
    title?: string | undefined;
    subject?: string | null | undefined;
    message?: string | null | undefined;
    routingMode?: (typeof SIGN_ROUTING_MODES)[number] | undefined;
    autoRemindBeforeExpiry?: boolean | undefined;
    allowDelegation?: boolean | undefined;
    expiresAt?: string | null | undefined;
    sellerContact?: SignSellerContact | null | undefined;
    idempotencyKey?: string | undefined;
  };
export const zSignEnvelopeUpdateInput: z.ZodType<ZSignEnvelopeUpdateInputShape, ZSignEnvelopeUpdateInputShape> = z.strictObject({
  envelopeId: zId,
  expectedVersion: z.number().int().positive().optional(),
  title: z.string().trim().min(1).max(300).optional(),
  subject: z.string().trim().min(1).max(300).nullable().optional(),
  message: z.string().trim().max(5000).nullable().optional(),
  routingMode: zSignRoutingMode.optional(),
  autoRemindBeforeExpiry: z.boolean().optional(),
  allowDelegation: z.boolean().optional(),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
  sellerContact: zSignSellerContact.nullable().optional(),
  idempotencyKey: zId.optional(),
});
export type ZSignEnvelopeUpdateResultShape = {
    envelopeId: string;
    version: number;
  };
export const zSignEnvelopeUpdateResult: z.ZodType<ZSignEnvelopeUpdateResultShape, ZSignEnvelopeUpdateResultShape> = z.strictObject({ envelopeId: zId, version: z.number().int() });

// Issued one-time links are never persisted in idempotency replay records (no idempotencyKey).
export type SignEnvelopeSendInput = {
    envelopeId: string;
    expectedVersion?: number | undefined;
    expectedScheduledSendAt?: string | undefined;
    requireScheduledSend?: boolean | undefined;
  };
export const zSignEnvelopeSendInput: z.ZodType<SignEnvelopeSendInput, SignEnvelopeSendInput> = z.strictObject({
  envelopeId: zId,
  expectedVersion: z.number().int().min(1).optional(),
  expectedScheduledSendAt: z.iso.datetime({ offset: true }).optional(),
  requireScheduledSend: z.boolean().optional(),
});
export type ZSignIssuedLinkShape = {
    signerId: string;
    tokenId: string;
    token: string;
    expiresAt: string;
  };
export const zSignIssuedLink: z.ZodType<ZSignIssuedLinkShape, ZSignIssuedLinkShape> = z.strictObject({
  signerId: zId,
  tokenId: zId,
  token: z.string(),
  expiresAt: z.string(),
});
export type ZSignEnvelopeSendResultShape = {
    envelopeId: string;
    status: 'sent';
    version: number;
    links: ZSignIssuedLinkShape[];
  };
export const zSignEnvelopeSendResult: z.ZodType<ZSignEnvelopeSendResultShape, ZSignEnvelopeSendResultShape> = z.strictObject({
  envelopeId: zId,
  status: z.literal('sent'),
  version: z.number().int(),
  links: z.array(zSignIssuedLink),
});

export const SIGN_REMINDER_FIRST_DAYS_MIN = 1;
export const SIGN_REMINDER_FIRST_DAYS_MAX = 30;
export const SIGN_REMINDER_REPEAT_DAYS_MIN = 1;
export const SIGN_REMINDER_REPEAT_DAYS_MAX = 30;
export const SIGN_REMINDER_MAX_COUNT_MIN = 1;
export const SIGN_REMINDER_MAX_COUNT_MAX = 10;
export const SIGN_DEFAULT_EXPIRY_DAYS_MIN = 1;
export const SIGN_DEFAULT_EXPIRY_DAYS_MAX = 30;
export const SIGN_REMINDER_NOTE_MAX = 1000;
export const SIGN_REMIND_SUBJECT_MAX = 200;
export const SIGN_REMIND_MESSAGE_MAX = 1000;

export type ZSignEnvelopeRemindInputShape = {
    envelopeId: string;
    signerId?: string | undefined;
    subject?: string | null | undefined;
    message?: string | null | undefined;
    idempotencyKey?: string | undefined;
  };
export const zSignEnvelopeRemindInput: z.ZodType<ZSignEnvelopeRemindInputShape, ZSignEnvelopeRemindInputShape> = z.strictObject({
  envelopeId: zId,
  signerId: zId.optional(),
  subject: z.string().max(SIGN_REMIND_SUBJECT_MAX * 2).nullable().optional(),
  message: z.string().max(SIGN_REMIND_MESSAGE_MAX * 2).nullable().optional(),
  idempotencyKey: zId.optional(),
});
export type ZSignEnvelopeRemindResultShape = {
    envelopeId: string;
    remindedSignerIds: string[];
  };
export const zSignEnvelopeRemindResult: z.ZodType<ZSignEnvelopeRemindResultShape, ZSignEnvelopeRemindResultShape> = z.strictObject({
  envelopeId: zId,
  remindedSignerIds: z.array(zId),
});

export type ZSignEnvelopeVoidInputShape = {
    envelopeId: string;
    reason?: string | undefined;
    idempotencyKey?: string | undefined;
  };
export const zSignEnvelopeVoidInput: z.ZodType<ZSignEnvelopeVoidInputShape, ZSignEnvelopeVoidInputShape> = z.strictObject({
  envelopeId: zId,
  reason: z.string().trim().min(1).max(500).optional(),
  idempotencyKey: zId.optional(),
});
export type ZSignEnvelopeVoidResultShape = {
    envelopeId: string;
    status: 'voided';
    revokedTokens: number;
    version: number;
  };
export const zSignEnvelopeVoidResult: z.ZodType<ZSignEnvelopeVoidResultShape, ZSignEnvelopeVoidResultShape> = z.strictObject({
  envelopeId: zId,
  status: z.literal('voided'),
  revokedTokens: z.number().int(),
  version: z.number().int(),
});

export type ZSignEnvelopeAcknowledgeDeclineInputShape = {
    envelopeId: string;
    idempotencyKey?: string | undefined;
  };
export const zSignEnvelopeAcknowledgeDeclineInput: z.ZodType<ZSignEnvelopeAcknowledgeDeclineInputShape, ZSignEnvelopeAcknowledgeDeclineInputShape> = z.strictObject({
  envelopeId: zId,
  idempotencyKey: zId.optional(),
});
export type ZSignEnvelopeAcknowledgeDeclineResultShape = {
    envelopeId: string;
    declineAcknowledgedAt: string;
    version: number;
  };
export const zSignEnvelopeAcknowledgeDeclineResult: z.ZodType<ZSignEnvelopeAcknowledgeDeclineResultShape, ZSignEnvelopeAcknowledgeDeclineResultShape> = z.strictObject({
  envelopeId: zId,
  declineAcknowledgedAt: z.string(),
  version: z.number().int(),
});

export const zSignSignerAddInput = z.strictObject({
  envelopeId: zId,
  routingOrder: z.number().int().min(1).max(100).optional(),
  signerRole: zSignSignerRole.default('signer'),
  roleLabel: z.string().trim().min(1).max(100).optional(),
  name: z.string().trim().min(1).max(200),
  email: z.email().max(254).nullable().optional(),
  phone: z.string().trim().min(6).max(32).nullable().optional(),
  deliveryMode: zSignDeliveryMode.default('link'),
  requireEmailOtp: z.boolean().default(false),
  passcode: z
    .string()
    .trim()
    .min(SIGN_PASSCODE_MIN, 'Passcode must be 4 to 12 characters')
    .max(SIGN_PASSCODE_MAX, 'Passcode must be 4 to 12 characters')
    .refine(hasNoNul, 'NUL characters are not permitted')
    .nullable()
    .optional(),
  passcodeHint: z
    .string()
    .trim()
    .min(1)
    .max(SIGN_PASSCODE_HINT_MAX)
    .refine(hasNoNul, 'NUL characters are not permitted')
    .nullable()
    .optional(),
  idempotencyKey: zId.optional(),
});
export type ZSignSignerAddResultShape = {
    envelopeId: string;
    signerId: string;
    routingOrder: number;
    status: (typeof SIGN_SIGNER_STATUSES)[number];
    version: number;
  };
export const zSignSignerAddResult: z.ZodType<ZSignSignerAddResultShape, ZSignSignerAddResultShape> = z.strictObject({
  envelopeId: zId,
  signerId: zId,
  routingOrder: z.number().int(),
  status: zSignSignerStatus,
  version: z.number().int(),
});

export type ZSignSignerRemoveInputShape = {
    envelopeId: string;
    signerId: string;
    onlyIfNoFields?: boolean | undefined;
    idempotencyKey?: string | undefined;
  };
export const zSignSignerRemoveInput: z.ZodType<ZSignSignerRemoveInputShape, ZSignSignerRemoveInputShape> = z.strictObject({
  envelopeId: zId,
  signerId: zId,
  onlyIfNoFields: z.boolean().optional(),
  idempotencyKey: zId.optional(),
});
export type ZSignSignerRemoveResultShape = {
    envelopeId: string;
    removedSignerId: string;
    version: number;
  };
export const zSignSignerRemoveResult: z.ZodType<ZSignSignerRemoveResultShape, ZSignSignerRemoveResultShape> = z.strictObject({
  envelopeId: zId,
  removedSignerId: zId,
  version: z.number().int(),
});

export const zSignSignerReorderInput = z.strictObject({
  envelopeId: zId,
  orders: z
    .array(z.strictObject({ signerId: zId, routingOrder: z.number().int().min(1).max(100) }))
    .min(1)
    .max(SIGN_MAX_SIGNERS),
  idempotencyKey: zId.optional(),
});
export type ZSignSignerReorderResultShape = {
    envelopeId: string;
    version: number;
  };
export const zSignSignerReorderResult: z.ZodType<ZSignSignerReorderResultShape, ZSignSignerReorderResultShape> = z.strictObject({ envelopeId: zId, version: z.number().int() });

// Issued one-time links are never persisted in idempotency replay records (no idempotencyKey).
export type ZSignSignerCreateLinkInputShape = {
    envelopeId: string;
    signerId: string;
    expiresInHours?: number | undefined;
  };
export const zSignSignerCreateLinkInput: z.ZodType<ZSignSignerCreateLinkInputShape, ZSignSignerCreateLinkInputShape> = z.strictObject({
  envelopeId: zId,
  signerId: zId,
  expiresInHours: z.number().int().min(1).max(720).optional(),
});
export type ZSignSignerCreateLinkResultShape = {
    envelopeId: string;
    signerId: string;
    tokenId: string;
    token: string;
    expiresAt: string;
  };
export const zSignSignerCreateLinkResult: z.ZodType<ZSignSignerCreateLinkResultShape, ZSignSignerCreateLinkResultShape> = z.strictObject({
  envelopeId: zId,
  signerId: zId,
  tokenId: zId,
  token: z.string(),
  expiresAt: z.string(),
});

// Issued one-time links are never persisted in idempotency replay records (no idempotencyKey).
export const zSignSignerCorrectRecipientInput = z.strictObject({
  envelopeId: zId,
  signerId: zId,
  name: z.string().trim().min(1).max(200),
  email: z.email().max(254).nullable().optional(),
  phone: z.string().trim().min(6).max(32).nullable().optional(),
  deliveryMode: zSignDeliveryMode,
  requireEmailOtp: z.boolean().optional(),
});
export type ZSignSignerCorrectRecipientResultShape = {
    envelopeId: string;
    signerId: string;
    status: (typeof SIGN_SIGNER_STATUSES)[number];
    deliveryMode: (typeof SIGN_DELIVERY_MODES)[number];
    version: number;
    revokedTokens: number;
    mailStatus: 'sending' | 'queued' | 'suppressed' | null;
    link: ZSignIssuedLinkShape | null;
  };
export const zSignSignerCorrectRecipientResult: z.ZodType<ZSignSignerCorrectRecipientResultShape, ZSignSignerCorrectRecipientResultShape> = z.strictObject({
  envelopeId: zId,
  signerId: zId,
  status: zSignSignerStatus,
  deliveryMode: zSignDeliveryMode,
  version: z.number().int(),
  revokedTokens: z.number().int(),
  mailStatus: z.enum(['sending', 'queued', 'suppressed']).nullable(),
  link: zSignIssuedLink.nullable(),
});

// Short-lived (<= 2h) single-use in-person host signing session (#3820); never persisted in idempotency replay records.
export type ZSignSignerStartInPersonInputShape = {
    envelopeId: string;
    signerId: string;
    expiresInMinutes?: number | undefined;
  };
export const zSignSignerStartInPersonInput: z.ZodType<ZSignSignerStartInPersonInputShape, ZSignSignerStartInPersonInputShape> = z.strictObject({
  envelopeId: zId,
  signerId: zId,
  expiresInMinutes: z.number().int().min(5).max(SIGN_IN_PERSON_MAX_TTL_MINUTES).optional(),
});
export type ZSignSignerStartInPersonResultShape = {
    envelopeId: string;
    signerId: string;
    hostUserId: string;
    tokenId: string;
    token: string;
    ceremonyPath: string;
    expiresAt: string;
  };
export const zSignSignerStartInPersonResult: z.ZodType<ZSignSignerStartInPersonResultShape, ZSignSignerStartInPersonResultShape> = z.strictObject({
  envelopeId: zId,
  signerId: zId,
  hostUserId: zId,
  tokenId: zId,
  token: z.string(),
  ceremonyPath: z.string(),
  expiresAt: z.string(),
});

// Self-serve internal countersign session for a pre-assigned org member (Slice 7c-3, #6092); never persisted in idempotency replay records.
export type ZSignSignerStartSelfSignInputShape = {
    envelopeId: string;
    signerId: string;
  };
export const zSignSignerStartSelfSignInput: z.ZodType<ZSignSignerStartSelfSignInputShape, ZSignSignerStartSelfSignInputShape> = z.strictObject({
  envelopeId: zId,
  signerId: zId,
});
export type ZSignSignerStartSelfSignResultShape = {
    envelopeId: string;
    signerId: string;
    tokenId: string;
    token: string;
    ceremonyPath: string;
    expiresAt: string;
  };
export const zSignSignerStartSelfSignResult: z.ZodType<ZSignSignerStartSelfSignResultShape, ZSignSignerStartSelfSignResultShape> = z.strictObject({
  envelopeId: zId,
  signerId: zId,
  tokenId: zId,
  token: z.string(),
  ceremonyPath: z.string(),
  expiresAt: z.string(),
});

export const zSignFieldItemInput = z
  .strictObject({
    documentId: zId.nullable().optional(),
    signerId: zId,
    fieldKey: zSignFieldKey.nullable().optional(),
    fieldType: zSignFieldType,
    pageNumber: z.number().int().min(1).max(SIGN_MAX_PAGES),
    xNorm: z.number().finite().min(0).lt(1),
    yNorm: z.number().finite().min(0).lt(1),
    wNorm: z.number().finite().gt(0).lte(1),
    hNorm: z.number().finite().gt(0).lte(1),
    label: z.string().trim().min(1).max(120).nullable().optional(),
    required: z.boolean().default(true),
    proposedByAi: z.boolean().default(false),
    fontSizePt: z.number().int().min(6).max(36).nullable().optional(),
    options: zSignFieldOptionsValue.nullable().optional(),
    condition: zSignFieldCondition.nullable().optional(),
    formula: zSignFieldFormula.nullable().optional(),
    validation: zSignFieldValidation.nullable().optional(),
    prefillValue: z.string().trim().max(SIGN_FIELD_PREFILL_MAX).nullable().optional(),
  })
  .superRefine((item, ctx) => {
    validateSignFieldTypeOptions(item, ctx);
    validateSignFieldLogicProps(item, ctx);
    validateSignNormBounds(item, ctx);
    if (item.fieldType !== 'text' && item.prefillValue !== undefined && item.prefillValue !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['prefillValue'],
        message: 'prefillValue is only valid on text fields',
      });
    }
  });

export const zSignFieldSetInput = z
  .strictObject({
    envelopeId: zId,
    fields: z.array(zSignFieldItemInput).max(SIGN_MAX_FIELDS),
    idempotencyKey: zId.optional(),
  })
  .superRefine((input, ctx) => {
    const imageCount = input.fields.filter((f) => f.fieldType === 'image').length;
    if (imageCount > SIGN_MAX_IMAGE_FIELDS) {
      ctx.addIssue({
        code: 'custom',
        path: ['fields'],
        message: `At most ${SIGN_MAX_IMAGE_FIELDS} inline image fields are allowed per envelope`,
      });
    }
  });
export type ZSignFieldSetResultShape = {
    envelopeId: string;
    fieldIds: string[];
    version: number;
  };
export const zSignFieldSetResult: z.ZodType<ZSignFieldSetResultShape, ZSignFieldSetResultShape> = z.strictObject({
  envelopeId: zId,
  fieldIds: z.array(zId),
  version: z.number().int(),
});

export type ZSignAiProposedFieldShape = {
    signerId: string;
    signerRoleKey: string;
    fieldType: (typeof SIGN_FIELD_TYPES)[number];
    pageNumber: number;
    xNorm: number;
    yNorm: number;
    wNorm: number;
    hNorm: number;
    label: string | null;
    confidence: number | null;
    proposedByAi: true;
  };
export const zSignAiProposedField: z.ZodType<ZSignAiProposedFieldShape, ZSignAiProposedFieldShape> = z.strictObject({
  signerId: zId,
  signerRoleKey: z.string(),
  fieldType: zSignFieldType,
  pageNumber: z.number().int(),
  xNorm: z.number(),
  yNorm: z.number(),
  wNorm: z.number(),
  hNorm: z.number(),
  label: z.string().nullable(),
  confidence: z.number().nullable(),
  proposedByAi: z.literal(true),
});

export type ZSignAiRiskClauseShape = {
    title: string;
    severity: (typeof SIGN_AI_SEVERITIES)[number];
    pageNumber: number | null;
    quote: string;
    explanation: string;
  };
export const zSignAiRiskClause: z.ZodType<ZSignAiRiskClauseShape, ZSignAiRiskClauseShape> = z.strictObject({
  title: z.string(),
  severity: zSignAiSeverity,
  pageNumber: z.number().int().nullable(),
  quote: z.string(),
  explanation: z.string(),
});

export type ZSignAiAnalysisRecordShape = {
    id: string;
    orgId: string;
    envelopeId: string;
    sourceSha256: string;
    status: (typeof SIGN_AI_ANALYSIS_STATUSES)[number];
    proposedFields: ZSignAiProposedFieldShape[];
    riskClauses: ZSignAiRiskClauseShape[];
    summaryText: string | null;
    errorMessage: string | null;
    promptVersion: string;
    completedAt: string | null;
    createdAt: string;
  };
export const zSignAiAnalysisRecord: z.ZodType<ZSignAiAnalysisRecordShape, ZSignAiAnalysisRecordShape> = z.strictObject({
  id: zId,
  orgId: zId,
  envelopeId: zId,
  sourceSha256: z.string(),
  status: zSignAiAnalysisStatus,
  proposedFields: z.array(zSignAiProposedField),
  riskClauses: z.array(zSignAiRiskClause),
  summaryText: z.string().nullable(),
  errorMessage: z.string().nullable(),
  promptVersion: z.string(),
  completedAt: z.string().nullable(),
  createdAt: z.string(),
});

export const zSignAiAnalyzeInput = z.strictObject({
  envelopeId: zId,
  expectedSourceSha256: z.string().regex(SIGN_SHA256_HEX_PATTERN).optional(),
  pages: z
    .array(z.strictObject({ page: z.number().int().min(1).max(SIGN_MAX_PAGES), text: z.string().max(250_000) }))
    .max(SIGN_MAX_PAGES)
    .optional(),
});

export type ZSignAiAnalyzeResultShape = {
    ai: (typeof SIGN_AI_OUTCOME_STATES)[number];
    status: 'completed' | 'off' | 'budget' | 'busy' | 'not_ready' | 'not_draft' | 'no_text' | 'failed';
    analysis: ZSignAiAnalysisRecordShape | null;
    proposedFields: ZSignAiProposedFieldShape[];
    riskClauses: ZSignAiRiskClauseShape[];
    summaryText: string | null;
  };
export const zSignAiAnalyzeResult: z.ZodType<ZSignAiAnalyzeResultShape, ZSignAiAnalyzeResultShape> = z.strictObject({
  ai: zSignAiOutcomeState,
  status: z.enum(['completed', 'off', 'budget', 'busy', 'not_ready', 'not_draft', 'no_text', 'failed']),
  analysis: zSignAiAnalysisRecord.nullable(),
  proposedFields: z.array(zSignAiProposedField),
  riskClauses: z.array(zSignAiRiskClause),
  summaryText: z.string().nullable(),
});

export type SignAiSuggestLogicInput = {
    envelopeId: string;
  };
export const zSignAiSuggestLogicInput: z.ZodType<SignAiSuggestLogicInput, SignAiSuggestLogicInput> = z.strictObject({
  envelopeId: zId,
});

export type SignAiLogicSuggestion = {
    fieldId: string;
    fieldKey: string;
    reason: string;
    condition?: SignFieldCondition | null | undefined;
    formula?: SignFieldFormula | null | undefined;
    proposedByAi: true;
  };
export const zSignAiLogicSuggestion: z.ZodType<SignAiLogicSuggestion, SignAiLogicSuggestion> = z.strictObject({
  fieldId: zId,
  fieldKey: zSignFieldKey,
  reason: z.string().max(400),
  condition: zSignFieldCondition.nullable().optional(),
  formula: zSignFieldFormula.nullable().optional(),
  proposedByAi: z.literal(true),
});

export type SignAiFieldKeyPatch = {
    fieldId: string;
    fieldKey: string;
  };
const zSignAiFieldKeyPatch: z.ZodType<SignAiFieldKeyPatch, SignAiFieldKeyPatch> = z.strictObject({
  fieldId: zId,
  fieldKey: zSignFieldKey,
});

export type SignAiSuggestLogicResult = {
    ai: (typeof SIGN_AI_OUTCOME_STATES)[number];
    suggestions: SignAiLogicSuggestion[];
    fieldKeyPatches?: SignAiFieldKeyPatch[] | undefined;
  };
export const zSignAiSuggestLogicResult: z.ZodType<SignAiSuggestLogicResult, SignAiSuggestLogicResult> = z.strictObject({
  ai: zSignAiOutcomeState,
  suggestions: z.array(zSignAiLogicSuggestion),
  fieldKeyPatches: z.array(zSignAiFieldKeyPatch).optional(),
});

export type SignPostSealDraftInput = {
    envelopeId: string;
    language?: 'vi' | 'en' | undefined;
  };
export const zSignPostSealDraftInput: z.ZodType<SignPostSealDraftInput, SignPostSealDraftInput> = z.strictObject({
  envelopeId: zId,
  language: z.enum(['vi', 'en']).optional(),
});

export type SignPostSealProjectKickoffTask = {
    title: string;
    description?: string | null | undefined;
    dueDate?: string | null | undefined;
  };
export const zSignPostSealProjectKickoffTask: z.ZodType<SignPostSealProjectKickoffTask, SignPostSealProjectKickoffTask> = z.strictObject({
  title: z.string().min(1).max(300),
  description: z.string().max(1000).nullable().optional(),
  dueDate: z.string().nullable().optional(),
});

export type SignPostSealProjectKickoff = {
    projectName: string;
    projectDescription: string;
    tasks: SignPostSealProjectKickoffTask[];
  };
export const zSignPostSealProjectKickoff: z.ZodType<SignPostSealProjectKickoff, SignPostSealProjectKickoff> = z.strictObject({
  projectName: z.string().min(1).max(200),
  projectDescription: z.string().max(2000),
  tasks: z.array(zSignPostSealProjectKickoffTask).max(20),
});

export const SIGN_POST_SEAL_CONTRACT_DIRECTIONS = ['revenue', 'expense', 'internal'] as const;
export type SignPostSealContractDirection = (typeof SIGN_POST_SEAL_CONTRACT_DIRECTIONS)[number];
export const zSignPostSealContractDirection = z.enum(SIGN_POST_SEAL_CONTRACT_DIRECTIONS);

export const SIGN_POST_SEAL_OPS_STATUSES = ['pending', 'completed', 'skipped'] as const;
export type SignPostSealOpsStatus = (typeof SIGN_POST_SEAL_OPS_STATUSES)[number];
export const zSignPostSealOpsStatus = z.enum(SIGN_POST_SEAL_OPS_STATUSES);

export type SignPostSealStateRecord = {
  envelopeId: string;
  contractDirection: SignPostSealContractDirection;
  salesInvoiceDraftId: string | null;
  expenseBillRefId: string | null;
  projectId: string | null;
  crmSyncedAt: string | null;
  opsStatus: SignPostSealOpsStatus;
  updatedBy: string | null;
  updatedAt: string | null;
  persisted: boolean;
};
export const zSignPostSealStateRecord: z.ZodType<SignPostSealStateRecord, SignPostSealStateRecord> = z.strictObject({
  envelopeId: zId,
  contractDirection: zSignPostSealContractDirection,
  salesInvoiceDraftId: zId.nullable(),
  expenseBillRefId: zId.nullable(),
  projectId: zId.nullable(),
  crmSyncedAt: z.string().nullable(),
  opsStatus: zSignPostSealOpsStatus,
  updatedBy: zId.nullable(),
  updatedAt: z.string().nullable(),
  persisted: z.boolean(),
});

export type SignPostSealGetInput = {
  envelopeId: string;
};
export const zSignPostSealGetInput: z.ZodType<SignPostSealGetInput, SignPostSealGetInput> = z.strictObject({
  envelopeId: zId,
});

export type SignPostSealGetResult = {
  state: SignPostSealStateRecord;
};
export const zSignPostSealGetResult: z.ZodType<SignPostSealGetResult, SignPostSealGetResult> = z.strictObject({
  state: zSignPostSealStateRecord,
});

export type SignPostSealRecordActionInput = {
  envelopeId: string;
  contractDirection?: SignPostSealContractDirection | undefined;
  salesInvoiceDraftId?: string | null | undefined;
  expenseBillRefId?: string | null | undefined;
  projectId?: string | null | undefined;
  crmSyncedAt?: string | null | undefined;
  opsStatus?: SignPostSealOpsStatus | undefined;
  idempotencyKey?: string | undefined;
};
export const zSignPostSealRecordActionInput: z.ZodType<SignPostSealRecordActionInput, SignPostSealRecordActionInput> =
  z.strictObject({
    envelopeId: zId,
    contractDirection: zSignPostSealContractDirection.optional(),
    salesInvoiceDraftId: zId.nullable().optional(),
    expenseBillRefId: zId.nullable().optional(),
    projectId: zId.nullable().optional(),
    crmSyncedAt: z.string().datetime().nullable().optional(),
    opsStatus: zSignPostSealOpsStatus.optional(),
    idempotencyKey: z.string().min(1).max(200).optional(),
  });

export type SignPostSealRecordActionResult = {
  state: SignPostSealStateRecord;
};
export const zSignPostSealRecordActionResult: z.ZodType<
  SignPostSealRecordActionResult,
  SignPostSealRecordActionResult
> = z.strictObject({
  state: zSignPostSealStateRecord,
});

export type SignPostSealPendingListInput = {
  limit?: number | undefined;
  contractDirection?: SignPostSealContractDirection | undefined;
  includeSkipped?: boolean | undefined;
};
export const zSignPostSealPendingListInput: z.ZodType<SignPostSealPendingListInput, SignPostSealPendingListInput> =
  z.strictObject({
    limit: z.number().int().min(1).max(100).optional(),
    contractDirection: zSignPostSealContractDirection.optional(),
    includeSkipped: z.boolean().optional(),
  });

export type SignPostSealPendingItem = {
  envelopeId: string;
  title: string;
  sourceKind: string;
  sourceId: string | null;
  certificateCode: string | null;
  completedAt: string | null;
  state: SignPostSealStateRecord;
};
export const zSignPostSealPendingItem: z.ZodType<SignPostSealPendingItem, SignPostSealPendingItem> = z.strictObject({
  envelopeId: zId,
  title: z.string(),
  sourceKind: z.string(),
  sourceId: zId.nullable(),
  certificateCode: z.string().nullable(),
  completedAt: z.string().nullable(),
  state: zSignPostSealStateRecord,
});

export type SignPostSealPendingListResult = {
  items: SignPostSealPendingItem[];
};
export const zSignPostSealPendingListResult: z.ZodType<SignPostSealPendingListResult, SignPostSealPendingListResult> =
  z.strictObject({
    items: z.array(zSignPostSealPendingItem),
  });

export type SignPostSealDraftResult = {
    ai: (typeof SIGN_AI_OUTCOME_STATES)[number];
    invoiceDescription: string;
    summaryNote: string;
    paymentMemo?: string | null | undefined;
    suggestedDueDate?: string | null | undefined;
    projectKickoff?: SignPostSealProjectKickoff | null | undefined;
    contractDirection?: SignPostSealContractDirection | null | undefined;
    directionRationale?: string | null | undefined;
    directionQuoteExcerpt?: string | null | undefined;
    directionPageNumber?: number | null | undefined;
    proposedByAi: boolean;
  };
export const zSignPostSealDraftResult: z.ZodType<SignPostSealDraftResult, SignPostSealDraftResult> = z.strictObject({
  ai: zSignAiOutcomeState,
  invoiceDescription: z.string(),
  summaryNote: z.string(),
  paymentMemo: z.string().nullable().optional(),
  suggestedDueDate: z.string().nullable().optional(),
  projectKickoff: zSignPostSealProjectKickoff.nullable().optional(),
  contractDirection: zSignPostSealContractDirection.nullable().optional(),
  directionRationale: z.string().nullable().optional(),
  directionQuoteExcerpt: z.string().nullable().optional(),
  directionPageNumber: z.number().int().min(1).max(500).nullable().optional(),
  proposedByAi: z.boolean(),
});

// eSign Slice 2a (#3526): reusable templates, Approver/CC template roles, and direct signing link management.
export const SIGN_TEMPLATE_STATUSES = ['draft', 'active', 'archived'] as const;
export const zSignTemplateStatus = z.enum(SIGN_TEMPLATE_STATUSES);

export type ZSignTemplateDirectLinkSummaryShape = {
    enabled: boolean;
    requireEmailOtp: boolean;
    listedOnPublicHub?: boolean | undefined;
    maxUses?: number | null | undefined;
    usesCount?: number | undefined;
    expiresAt?: string | null | undefined;
    intakeFieldCount?: number | undefined;
    lastRotatedAt: string | null;
  };
export const zSignTemplateDirectLinkSummary: z.ZodType<ZSignTemplateDirectLinkSummaryShape, ZSignTemplateDirectLinkSummaryShape> = z.strictObject({
  enabled: z.boolean(),
  requireEmailOtp: z.boolean(),
  listedOnPublicHub: z.boolean().optional(),
  maxUses: z.number().int().min(1).max(100_000).nullable().optional(),
  usesCount: z.number().int().min(0).optional(),
  expiresAt: z.string().nullable().optional(),
  intakeFieldCount: z.number().int().min(0).max(SIGN_DIRECT_INTAKE_MAX_FIELDS).optional(),
  lastRotatedAt: z.string().nullable(),
});

export type ZSignTemplateDirectLinkDetailShape = {
    id: string;
    enabled: boolean;
    requireEmailOtp: boolean;
    listedOnPublicHub?: boolean | undefined;
    maxUses?: number | null | undefined;
    usesCount?: number | undefined;
    expiresAt?: string | null | undefined;
    intakeSchema?: SignDirectIntakeField[] | null | undefined;
    lastRotatedAt: string | null;
    createdAt: string;
    updatedAt: string;
  };
export const zSignTemplateDirectLinkDetail: z.ZodType<ZSignTemplateDirectLinkDetailShape, ZSignTemplateDirectLinkDetailShape> = z.strictObject({
  id: zId,
  enabled: z.boolean(),
  requireEmailOtp: z.boolean(),
  listedOnPublicHub: z.boolean().optional(),
  maxUses: z.number().int().min(1).max(100_000).nullable().optional(),
  usesCount: z.number().int().min(0).optional(),
  expiresAt: z.string().nullable().optional(),
  intakeSchema: zSignDirectIntakeSchema.nullable().optional(),
  lastRotatedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type ZSignTemplateRoleRecordShape = {
    id: string;
    roleKey: string;
    signerRole: (typeof SIGN_SIGNER_ROLES)[number];
    roleLabel: string;
    routingOrder: number;
    deliveryMode: (typeof SIGN_DELIVERY_MODES)[number];
    requireEmailOtp: boolean;
    fixedUserId?: string | null | undefined;
  };
export const zSignTemplateRoleRecord: z.ZodType<ZSignTemplateRoleRecordShape, ZSignTemplateRoleRecordShape> = z.strictObject({
  id: zId,
  roleKey: zSignTemplateRoleKey,
  signerRole: zSignSignerRole,
  roleLabel: z.string(),
  routingOrder: z.number().int(),
  deliveryMode: zSignDeliveryMode,
  requireEmailOtp: z.boolean(),
  fixedUserId: zId.nullable().optional(),
});

export const zSignTemplateFieldRecord = z.strictObject({
  id: zId,
  templateRoleId: zId,
  roleKey: zSignTemplateRoleKey,
  docIndex: z.number().int().min(1).max(SIGN_MAX_PACKET_DOCS).optional(),
  fieldKey: zSignFieldKey.nullable().optional(),
  fieldType: zSignFieldType,
  pageNumber: z.number().int(),
  xNorm: z.number(),
  yNorm: z.number(),
  wNorm: z.number(),
  hNorm: z.number(),
  label: z.string().nullable(),
  required: z.boolean(),
  fontSizePt: z.number().int().nullable(),
  options: z.union([z.array(z.string()), zSignPricingTableConfig]).nullable().optional(),
  condition: zSignFieldCondition.nullable().optional(),
  formula: zSignFieldFormula.nullable().optional(),
  validation: zSignFieldValidation.nullable().optional(),
});

export const zSignTemplateDocumentSummary = z.strictObject({
  id: zId.nullable(),
  docIndex: z.number().int().min(1).max(SIGN_MAX_PACKET_DOCS),
  title: z.string(),
  fileId: zId,
  sourceSha256: z.string(),
  sourceDocxFileId: zId.nullable().default(null),
  sourceDocxSha256: z.string().nullable().default(null),
  mergeVariables: z.array(zSignDocxVarKey).max(SIGN_DOCX_MAX_MERGE_VARS).default([]),
  inspectStatus: zSignInspectStatus,
  inspectError: z.string().nullable(),
  pageCount: z.number().int().nullable(),
  pageDimensions: z.array(zSignEnvelopePageDimension).nullable(),
  detectedTags: z.array(zSignDetectedTag),
  sizeBytes: z.number().int().nonnegative().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SignTemplateDocumentSummary = z.infer<typeof zSignTemplateDocumentSummary>;

// Wave 53C (#12995): Zero-Word Starter Template -> Public Web Form A4 PDF Auto-Reflow (starter_config_json).
export const SIGN_DYNAMIC_REFLOW_STARTER_KINDS = [
  'service_agreement',
  'freelancer_contract',
  'office_house_lease',
  'nda_mutual',
  'goods_purchase',
  'business_cooperation',
] as const;
export type SignDynamicReflowStarterKind = (typeof SIGN_DYNAMIC_REFLOW_STARTER_KINDS)[number];
export const zSignDynamicReflowStarterKind = z.enum(SIGN_DYNAMIC_REFLOW_STARTER_KINDS);

export const zSignTemplateStarterPartyConfig = z.strictObject({
  name: z.string().trim().min(1).max(200),
  taxCode: z.string().trim().max(32).nullable().optional(),
  address: z.string().trim().max(300).nullable().optional(),
  representative: z.string().trim().max(160).nullable().optional(),
  roleTitle: z.string().trim().max(120).nullable().optional(),
});

export const zSignTemplateStarterPartyPartialConfig = z.strictObject({
  name: z.string().trim().min(1).max(200).optional(),
  taxCode: z.string().trim().max(32).nullable().optional(),
  address: z.string().trim().max(300).nullable().optional(),
  representative: z.string().trim().max(160).nullable().optional(),
  roleTitle: z.string().trim().max(120).nullable().optional(),
});

export const zSignTemplateStarterClauseConfig = z.strictObject({
  heading: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(3000),
  proposedByAi: z.boolean(),
});

export const zSignTemplateStarterConfig = z.strictObject({
  version: z.literal(1),
  templateKind: zSignDynamicReflowStarterKind,
  partyA: zSignTemplateStarterPartyConfig,
  defaultPartyB: zSignTemplateStarterPartyPartialConfig.optional(),
  defaultScopeSummary: z.string().trim().min(1).max(3000),
  defaultContractValue: z
    .string()
    .trim()
    .regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/, 'Contract value must be a non-negative decimal string')
    .nullable()
    .optional(),
  currency: z.enum(['VND', 'USD']),
  defaultExpiryMonths: z.number().int().min(1).max(120).nullable().optional(),
  customClauses: z.array(zSignTemplateStarterClauseConfig).max(15),
});
export type SignTemplateStarterConfig = z.infer<typeof zSignTemplateStarterConfig>;

export const zSignStarterReflowValues = z
  .record(
    z.string().regex(/^[a-z0-9_]{1,64}$/, 'Invalid starter variable key'),
    z.string().max(1000),
  )
  .refine((v) => Object.keys(v).length <= SIGN_DIRECT_INTAKE_MAX_FIELDS, 'At most 30 starter values are allowed');
export type SignStarterReflowValues = z.infer<typeof zSignStarterReflowValues>;

export const zSignTemplateSummary = z.strictObject({
  id: zId,
  title: z.string(),
  description: z.string().nullable(),
  routingMode: zSignRoutingMode,
  subject: z.string().nullable(),
  message: z.string().nullable(),
  expiresInHours: z.number().int().nullable(),
  status: zSignTemplateStatus,
  inspectStatus: zSignInspectStatus,
  inspectError: z.string().nullable(),
  pageCount: z.number().int().nullable(),
  documentCount: z.number().int().min(1).max(SIGN_MAX_PACKET_DOCS).optional(),
  roleCount: z.number().int(),
  nonCcRoleCount: z.number().int(),
  signerRoleCount: z.number().int().nonnegative().optional(),
  signerRolesWithoutFields: z.number().int().nonnegative().optional(),
  signerRolesWithoutSignature: z.number().int().nonnegative().optional(),
  anyDocumentInspectFailed: z.boolean().optional(),
  anyDocumentInspectPending: z.boolean().optional(),
  fieldCount: z.number().int(),
  hasSourceDocx: z.boolean().default(false),
  mergeVariables: z.array(zSignDocxVarKey).max(SIGN_DOCX_MAX_MERGE_VARS).default([]),
  directLink: zSignTemplateDirectLinkSummary.nullable(),
  version: z.number().int(),
  archivedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  approvalMode: zSignApprovalMode.optional(),
  approverCount: z.number().int().nonnegative().optional(),
  isStarterReflow: z.boolean().optional(),
  starterKind: zSignDynamicReflowStarterKind.nullable().optional(),
});

export const zSignTemplateListInput = z.strictObject({
  status: zSignTemplateStatus.optional(),
  query: z.string().trim().max(120).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});

export const zSignTemplateListResult = z.strictObject({
  items: z.array(zSignTemplateSummary),
});

export const zSignTemplateDetail = z.strictObject({
  template: z.strictObject({
    id: zId,
    title: z.string(),
    description: z.string().nullable(),
    routingMode: zSignRoutingMode,
    allowDelegation: z.boolean().optional(),
    subject: z.string().nullable(),
    message: z.string().nullable(),
    expiresInHours: z.number().int().nullable(),
    status: zSignTemplateStatus,
    inspectStatus: zSignInspectStatus,
    inspectError: z.string().nullable(),
    sourceFileId: zId,
    sourceSha256: z.string(),
    sourceDocxFileId: zId.nullable().default(null),
    sourceDocxSha256: z.string().nullable().default(null),
    mergeVariables: z.array(zSignDocxVarKey).max(SIGN_DOCX_MAX_MERGE_VARS).default([]),
    pageCount: z.number().int().nullable(),
    pageDimensions: z.array(zSignEnvelopePageDimension).nullable(),
    detectedTags: z.array(zSignDetectedTag).default([]),
    shareSummaryWithSigners: z.boolean().default(false),
    sharedSummary: zSignSharedSummary.nullable().default(null),
    version: z.number().int(),
    archivedAt: z.string().nullable(),
    createdBy: zId,
    createdAt: z.string(),
    updatedAt: z.string(),
    approvalMode: zSignApprovalMode.optional(),
    starterConfig: zSignTemplateStarterConfig.nullable().optional(),
  }),
  documents: z.array(zSignTemplateDocumentSummary).optional(),
  roles: z.array(zSignTemplateRoleRecord),
  fields: z.array(zSignTemplateFieldRecord),
  approvers: z.array(zSignTemplateApproverRecord).optional(),
  directLink: zSignTemplateDirectLinkDetail.nullable(),
});

export const zSignTemplateCreateInput = z
  .strictObject({
    title: z.string().trim().min(1).max(300),
    description: z.string().trim().max(2000).nullable().optional(),
    routingMode: zSignRoutingMode.optional(),
    allowDelegation: z.boolean().optional(),
    subject: z.string().trim().max(300).nullable().optional(),
    message: z.string().trim().max(5000).nullable().optional(),
    expiresInHours: z.number().int().min(1).max(8760).nullable().optional(),
    sourceFileId: zId.optional(),
    sourceEnvelopeId: zId.optional(),
    sourceTemplateId: zId.optional(),
    sourceDocxFileId: zId.optional(),
    sourceDocxSha256: z.string().regex(SIGN_SHA256_HEX_PATTERN).optional(),
    copyRolesAndFields: z.boolean().default(true),
    copyFieldLogic: z.boolean().optional(),
    starterConfig: zSignTemplateStarterConfig.nullable().optional(),
    starterRenderDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    status: z.enum(['draft', 'active']).optional(),
    idempotencyKey: zId.optional(),
  })
  .superRefine((input, ctx) => {
    const sourceCount =
      (input.sourceFileId ? 1 : 0) +
      (input.sourceEnvelopeId ? 1 : 0) +
      (input.sourceTemplateId ? 1 : 0);
    if (sourceCount === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['sourceFileId'],
        message: 'One of sourceFileId, sourceEnvelopeId or sourceTemplateId is required',
      });
    }
    if (sourceCount > 1) {
      const conflictPath = input.sourceTemplateId ? 'sourceTemplateId' : 'sourceEnvelopeId';
      ctx.addIssue({
        code: 'custom',
        path: [conflictPath],
        message: 'Specify only one of sourceFileId, sourceEnvelopeId or sourceTemplateId',
      });
    }
    if (input.sourceTemplateId && (input.sourceDocxFileId || input.sourceDocxSha256)) {
      ctx.addIssue({
        code: 'custom',
        path: ['sourceDocxFileId'],
        message: 'Cannot override sourceDocx when cloning from sourceTemplateId',
      });
    }
  });

export type SignTemplateCreateInput = z.infer<typeof zSignTemplateCreateInput>;

export type ZSignTemplateCreateResultShape = {
    templateId: string;
    status: (typeof SIGN_TEMPLATE_STATUSES)[number];
    inspectStatus: (typeof SIGN_INSPECT_STATUSES)[number];
    version: number;
  };
export const zSignTemplateCreateResult: z.ZodType<ZSignTemplateCreateResultShape, ZSignTemplateCreateResultShape> = z.strictObject({
  templateId: zId,
  status: zSignTemplateStatus,
  inspectStatus: zSignInspectStatus,
  version: z.number().int(),
});

// Wave 39C (Slice 114, #12008): 1-click PII-stripped conversion from envelope to reusable template.
export const SIGN_TEMPLATE_ROLE_LABEL_STYLES = ['party_vi', 'signer_en'] as const;
export const zSignTemplateRoleLabelStyle = z.enum(SIGN_TEMPLATE_ROLE_LABEL_STYLES);
export type SignTemplateRoleLabelStyle = z.infer<typeof zSignTemplateRoleLabelStyle>;

export type SignTemplateCreateFromEnvelopeInput = {
  envelopeId: string;
  title?: string | undefined;
  description?: string | null | undefined;
  routingMode?: (typeof SIGN_ROUTING_MODES)[number] | undefined;
  allowDelegation?: boolean | undefined;
  subject?: string | null | undefined;
  message?: string | null | undefined;
  expiresInHours?: number | null | undefined;
  roleLabelStyle?: SignTemplateRoleLabelStyle | undefined;
  status?: 'draft' | 'active' | undefined;
  idempotencyKey?: string | undefined;
};

export const zSignTemplateCreateFromEnvelopeInput: z.ZodType<
  SignTemplateCreateFromEnvelopeInput,
  SignTemplateCreateFromEnvelopeInput
> = z.strictObject({
  envelopeId: zId,
  title: z.string().trim().min(1).max(300).optional(),
  description: z.string().trim().max(2000).nullable().optional(),
  routingMode: zSignRoutingMode.optional(),
  allowDelegation: z.boolean().optional(),
  subject: z.string().trim().max(300).nullable().optional(),
  message: z.string().trim().max(5000).nullable().optional(),
  expiresInHours: z.number().int().min(1).max(8760).nullable().optional(),
  roleLabelStyle: zSignTemplateRoleLabelStyle.optional(),
  status: z.enum(['draft', 'active']).optional(),
  idempotencyKey: zId.optional(),
});

export type SignTemplateCreateFromEnvelopeResult = {
  templateId: string;
  title: string;
  status: (typeof SIGN_TEMPLATE_STATUSES)[number];
  inspectStatus: (typeof SIGN_INSPECT_STATUSES)[number];
  version: number;
  rolesCount: number;
  fieldsCount: number;
  documentCount: number;
  strippedPii: true;
};

export const zSignTemplateCreateFromEnvelopeResult: z.ZodType<
  SignTemplateCreateFromEnvelopeResult,
  SignTemplateCreateFromEnvelopeResult
> = z.strictObject({
  templateId: zId,
  title: z.string(),
  status: zSignTemplateStatus,
  inspectStatus: zSignInspectStatus,
  version: z.number().int(),
  rolesCount: z.number().int().min(0),
  fieldsCount: z.number().int().min(0),
  documentCount: z.number().int().min(1),
  strippedPii: z.literal(true),
});

export const SIGN_DOCX_TO_PDF_WARNINGS = [
  'floating_shapes_skipped',
  'ole_objects_skipped',
  'complex_columns_simplified',
  'images_skipped',
  'headers_footers_simplified',
  'footnotes_skipped',
  'unsupported_glyphs_replaced',
] as const;
export type SignDocxToPdfWarning = (typeof SIGN_DOCX_TO_PDF_WARNINGS)[number];

export interface SignDocxConvertCompletedResult {
  status: 'completed';
  fileId: string;
  filename: string;
  pageCount: number;
  sourceDocxSha256: string;
  sourceDocxFileId: string | null;
  detectedVariables: string[];
  warnings: SignDocxToPdfWarning[];
}

export interface SignDocxConvertPendingResult {
  status: 'pending';
  jobId: string;
}

export type SignDocxConvertHttpResponse = SignDocxConvertCompletedResult | SignDocxConvertPendingResult;

export type ZSignTemplateUpdateInputShape = {
    templateId: string;
    title?: string | undefined;
    description?: string | null | undefined;
    routingMode?: (typeof SIGN_ROUTING_MODES)[number] | undefined;
    allowDelegation?: boolean | undefined;
    subject?: string | null | undefined;
    message?: string | null | undefined;
    expiresInHours?: number | null | undefined;
    sourceFileId?: string | undefined;
    sourceDocxFileId?: string | undefined;
    sourceDocxSha256?: string | undefined;
    starterConfig?: SignTemplateStarterConfig | null | undefined;
    status?: 'draft' | 'active' | undefined;
    idempotencyKey?: string | undefined;
  };
export const zSignTemplateUpdateInput: z.ZodType<ZSignTemplateUpdateInputShape, ZSignTemplateUpdateInputShape> = z.strictObject({
  templateId: zId,
  title: z.string().trim().min(1).max(300).optional(),
  description: z.string().trim().max(2000).nullable().optional(),
  routingMode: zSignRoutingMode.optional(),
  allowDelegation: z.boolean().optional(),
  subject: z.string().trim().max(300).nullable().optional(),
  message: z.string().trim().max(5000).nullable().optional(),
  expiresInHours: z.number().int().min(1).max(8760).nullable().optional(),
  sourceFileId: zId.optional(),
  sourceDocxFileId: zId.optional(),
  sourceDocxSha256: z.string().regex(SIGN_SHA256_HEX_PATTERN).optional(),
  starterConfig: zSignTemplateStarterConfig.nullable().optional(),
  status: z.enum(['draft', 'active']).optional(),
  idempotencyKey: zId.optional(),
});

export type ZSignTemplateUpdateResultShape = {
    templateId: string;
    status: (typeof SIGN_TEMPLATE_STATUSES)[number];
    version: number;
  };
export const zSignTemplateUpdateResult: z.ZodType<ZSignTemplateUpdateResultShape, ZSignTemplateUpdateResultShape> = z.strictObject({
  templateId: zId,
  status: zSignTemplateStatus,
  version: z.number().int(),
});

export const zSignTemplateRoleInput = z.strictObject({
  id: zId.optional(),
  roleKey: zSignTemplateRoleKey,
  signerRole: zSignSignerRole.default('signer'),
  roleLabel: z.string().trim().min(1).max(120),
  routingOrder: z.number().int().min(1).max(100).default(1),
  deliveryMode: zSignDeliveryMode.default('link'),
  requireEmailOtp: z.boolean().default(false),
  fixedUserId: zId.nullable().optional(),
});

export const zSignTemplateRolesSetInput = z.strictObject({
  templateId: zId,
  roles: z.array(zSignTemplateRoleInput).max(SIGN_MAX_SIGNERS),
  routingMode: zSignRoutingMode.optional(),
  idempotencyKey: zId.optional(),
});

export type ZSignTemplateRolesSetResultShape = {
    templateId: string;
    version: number;
    roles: ZSignTemplateRoleRecordShape[];
  };
export const zSignTemplateRolesSetResult: z.ZodType<ZSignTemplateRolesSetResultShape, ZSignTemplateRolesSetResultShape> = z.strictObject({
  templateId: zId,
  version: z.number().int(),
  roles: z.array(zSignTemplateRoleRecord),
});

export const zSignTemplateFieldItemInput = z
  .strictObject({
    templateRoleId: zId.optional(),
    roleKey: zSignTemplateRoleKey.optional(),
    docIndex: z.number().int().min(1).max(SIGN_MAX_PACKET_DOCS).default(1),
    fieldKey: zSignFieldKey.nullable().optional(),
    fieldType: zSignFieldType,
    pageNumber: z.number().int().min(1).max(SIGN_MAX_PAGES),
    xNorm: z.number().finite().min(0).lt(1),
    yNorm: z.number().finite().min(0).lt(1),
    wNorm: z.number().finite().gt(0).lte(1),
    hNorm: z.number().finite().gt(0).lte(1),
    label: z.string().trim().min(1).max(200).nullable().optional(),
    required: z.boolean().default(true),
    fontSizePt: z.number().int().min(6).max(36).nullable().optional(),
    options: zSignFieldOptionsValue.nullable().optional(),
    condition: zSignFieldCondition.nullable().optional(),
    formula: zSignFieldFormula.nullable().optional(),
    validation: zSignFieldValidation.nullable().optional(),
  })
  .superRefine((item, ctx) => {
    if (!item.templateRoleId && !item.roleKey) {
      ctx.addIssue({ code: 'custom', path: ['templateRoleId'], message: 'Either templateRoleId or roleKey is required' });
    }
    validateSignFieldTypeOptions(item, ctx);
    validateSignFieldLogicProps(item, ctx);
    validateSignNormBounds(item, ctx);
  });

export const zSignTemplateFieldsSetInput = z
  .strictObject({
    templateId: zId,
    fields: z.array(zSignTemplateFieldItemInput).max(SIGN_MAX_FIELDS),
    idempotencyKey: zId.optional(),
  })
  .superRefine((input, ctx) => {
    const imageCount = input.fields.filter((f) => f.fieldType === 'image').length;
    if (imageCount > SIGN_MAX_IMAGE_FIELDS) {
      ctx.addIssue({
        code: 'custom',
        path: ['fields'],
        message: `At most ${SIGN_MAX_IMAGE_FIELDS} inline image fields are allowed per template`,
      });
    }
  });

export type ZSignTemplateFieldsSetResultShape = {
    templateId: string;
    fieldCount: number;
    version: number;
  };
export const zSignTemplateFieldsSetResult: z.ZodType<ZSignTemplateFieldsSetResultShape, ZSignTemplateFieldsSetResultShape> = z.strictObject({
  templateId: zId,
  fieldCount: z.number().int(),
  version: z.number().int(),
});

export type ZSignTemplateArchiveInputShape = {
    templateId: string;
    idempotencyKey?: string | undefined;
  };
export const zSignTemplateArchiveInput: z.ZodType<ZSignTemplateArchiveInputShape, ZSignTemplateArchiveInputShape> = z.strictObject({
  templateId: zId,
  idempotencyKey: zId.optional(),
});

export type ZSignTemplateArchiveResultShape = {
    templateId: string;
    status: 'archived';
    version: number;
    revokedLinks: number;
  };
export const zSignTemplateArchiveResult: z.ZodType<ZSignTemplateArchiveResultShape, ZSignTemplateArchiveResultShape> = z.strictObject({
  templateId: zId,
  status: z.literal('archived'),
  version: z.number().int(),
  revokedLinks: z.number().int(),
});

export const zSignTemplateRecipientInput = z.strictObject({
  roleKey: zSignTemplateRoleKey,
  name: z.string().trim().min(1).max(200),
  email: z.email().max(254).nullable().optional(),
  phone: z.string().trim().min(6).max(32).nullable().optional(),
  deliveryMode: zSignDeliveryMode.optional(),
  requireEmailOtp: z.boolean().optional(),
});

export type SignQuoteTableRowInput = {
    description: string;
    unit?: string | undefined;
    quantity: string;
    unitPrice: string;
    discountPercent?: string | undefined;
    vatRate?: string | undefined;
  };
export const zSignQuoteTableRowInput: z.ZodType<SignQuoteTableRowInput, SignQuoteTableRowInput> = z.strictObject({
  description: z.string().trim().min(1).max(300),
  unit: z.string().trim().max(40).optional(),
  quantity: z.string().trim().regex(/^\d{1,12}(?:\.\d{1,4})?$/, 'Positive decimal quantity'),
  unitPrice: z.string().trim().regex(/^\d{1,16}(?:\.\d{1,4})?$/, 'Non-negative decimal unit price'),
  discountPercent: z.string().trim().regex(/^\d{1,3}(?:\.\d{1,4})?$/, 'Discount percent 0..100').optional(),
  vatRate: z.string().trim().regex(/^\d{1,3}(?:\.\d{1,4})?$/, 'VAT rate percent 0..100').optional(),
});

export type SignQuoteTableTotals = {
    subtotal: string;
    vatAmount: string;
    grandTotal: string;
    rowCount: number;
    currency: string;
  };
export const zSignQuoteTableTotals: z.ZodType<SignQuoteTableTotals, SignQuoteTableTotals> = z.strictObject({
  subtotal: z.string(),
  vatAmount: z.string(),
  grandTotal: z.string(),
  rowCount: z.number().int().min(0).max(SIGN_QUOTE_TABLE_MAX_ROWS),
  currency: z.string().min(1).max(12),
});

export const zSignTemplateInstantiateInput = z.strictObject({
  templateId: zId,
  title: z.string().trim().min(1).max(300).optional(),
  subject: z.string().trim().max(300).nullable().optional(),
  message: z.string().trim().max(5000).nullable().optional(),
  allowDelegation: z.boolean().optional(),
  sourceKind: zSignSourceKind.default('standalone'),
  sourceId: zId.nullable().optional(),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
  autoSend: z.boolean().default(false),
  recipients: z.array(zSignTemplateRecipientInput).max(SIGN_MAX_SIGNERS),
  mergeValues: zSignDocxMergeValues.optional(),
  quoteItems: z.array(zSignQuoteTableRowInput).max(SIGN_QUOTE_TABLE_MAX_ROWS).optional(),
  quoteCurrency: z.string().trim().regex(/^[A-Z]{3}$/, 'ISO 4217 currency code').optional(),
  starterValues: zSignStarterReflowValues.optional(),
  starterFileId: zId.optional(),
  starterRenderDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

export const SIGN_TEMPLATE_PREFILL_STATUSES = ['used', 'off', 'budget', 'busy', 'no_vars', 'failed'] as const;
export const zSignTemplatePrefillStatus = z.enum(SIGN_TEMPLATE_PREFILL_STATUSES);
export type SignTemplatePrefillStatus = z.infer<typeof zSignTemplatePrefillStatus>;

export type SignTemplatePrefillInput = {
    templateId: string;
    crmContactId?: string | undefined;
    crmQuoteId?: string | undefined;
    crmSalesOrderId?: string | undefined;
    notes?: string | undefined;
    language?: 'vi' | 'en' | undefined;
  };
export const zSignTemplatePrefillInput: z.ZodType<SignTemplatePrefillInput, SignTemplatePrefillInput> = z.strictObject({
  templateId: zId,
  crmContactId: zId.optional(),
  crmQuoteId: zId.optional(),
  crmSalesOrderId: zId.optional(),
  notes: z.string().trim().max(2000).optional(),
  language: z.enum(['vi', 'en']).optional(),
});

export type SignTemplatePrefillResult = {
    status: SignTemplatePrefillStatus;
    values: Record<string, string>;
    quoteItems?: SignQuoteTableRowInput[] | undefined;
    quoteTotals?: SignQuoteTableTotals | undefined;
    proposedByAi: boolean;
    summary: string | null;
    warning: string | null;
    costDisplay: string | null;
  };
export const zSignTemplatePrefillResult: z.ZodType<SignTemplatePrefillResult, SignTemplatePrefillResult> = z.strictObject({
  status: zSignTemplatePrefillStatus,
  values: zSignDocxMergeValues,
  quoteItems: z.array(zSignQuoteTableRowInput).max(SIGN_QUOTE_TABLE_MAX_ROWS).optional(),
  quoteTotals: zSignQuoteTableTotals.optional(),
  proposedByAi: z.boolean(),
  summary: z.string().nullable(),
  warning: z.string().nullable(),
  costDisplay: z.string().nullable(),
});

export type ZSignTemplateInstantiateResultShape = {
    envelopeId: string;
    status: 'draft' | 'sent';
    version: number;
    links: ZSignIssuedLinkShape[];
  };
export const zSignTemplateInstantiateResult: z.ZodType<ZSignTemplateInstantiateResultShape, ZSignTemplateInstantiateResultShape> = z.strictObject({
  envelopeId: zId,
  status: z.enum(['draft', 'sent']),
  version: z.number().int(),
  links: z.array(zSignIssuedLink),
});

export type ZSignTemplateDirectLinkSetInputShape = {
    templateId: string;
    enabled: boolean;
    requireEmailOtp?: boolean | undefined;
    listedOnPublicHub?: boolean | undefined;
    maxUses?: number | null | undefined;
    expiresAt?: string | null | undefined;
    intakeSchema?: SignDirectIntakeField[] | null | undefined;
  };
export const zSignTemplateDirectLinkSetInput: z.ZodType<ZSignTemplateDirectLinkSetInputShape, ZSignTemplateDirectLinkSetInputShape> = z.strictObject({
  templateId: zId,
  enabled: z.boolean(),
  requireEmailOtp: z.boolean().optional(),
  listedOnPublicHub: z.boolean().optional(),
  maxUses: z.number().int().min(1).max(100_000).nullable().optional(),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
  intakeSchema: zSignDirectIntakeSchema.nullable().optional(),
});

export type ZSignTemplateDirectLinkRotateInputShape = {
    templateId: string;
    requireEmailOtp?: boolean | undefined;
    listedOnPublicHub?: boolean | undefined;
    maxUses?: number | null | undefined;
    expiresAt?: string | null | undefined;
    intakeSchema?: SignDirectIntakeField[] | null | undefined;
  };
export const zSignTemplateDirectLinkRotateInput: z.ZodType<ZSignTemplateDirectLinkRotateInputShape, ZSignTemplateDirectLinkRotateInputShape> = z.strictObject({
  templateId: zId,
  requireEmailOtp: z.boolean().optional(),
  listedOnPublicHub: z.boolean().optional(),
  maxUses: z.number().int().min(1).max(100_000).nullable().optional(),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
  intakeSchema: zSignDirectIntakeSchema.nullable().optional(),
});

export type ZSignTemplateDirectLinkResultShape = {
    templateId: string;
    enabled: boolean;
    requireEmailOtp: boolean;
    listedOnPublicHub?: boolean | undefined;
    maxUses?: number | null | undefined;
    usesCount?: number | undefined;
    expiresAt?: string | null | undefined;
    intakeSchema?: SignDirectIntakeField[] | null | undefined;
    url: string | null;
    token: string | null;
    lastRotatedAt: string | null;
  };
export const zSignTemplateDirectLinkResult: z.ZodType<ZSignTemplateDirectLinkResultShape, ZSignTemplateDirectLinkResultShape> = z.strictObject({
  templateId: zId,
  enabled: z.boolean(),
  requireEmailOtp: z.boolean(),
  listedOnPublicHub: z.boolean().optional(),
  maxUses: z.number().int().min(1).max(100_000).nullable().optional(),
  usesCount: z.number().int().min(0).optional(),
  expiresAt: z.string().nullable().optional(),
  intakeSchema: zSignDirectIntakeSchema.nullable().optional(),
  url: z.string().nullable(),
  token: z.string().nullable(),
  lastRotatedAt: z.string().nullable(),
});

// eSign Slice 3b (#3812): Vy deliverable summary draft for Ludy Du an project acceptance minutes.
export const SIGN_ACCEPTANCE_DRAFT_STATUSES = ['used', 'off', 'budget', 'busy', 'no_tasks', 'failed'] as const;
export const zSignAcceptanceDraftStatus = z.enum(SIGN_ACCEPTANCE_DRAFT_STATUSES);
export type SignAcceptanceDraftStatus = z.infer<typeof zSignAcceptanceDraftStatus>;

export type SignAcceptanceDraftBullet = {
  text: string;
  taskIds: string[];
  proposedByAi: true;
};
export const zSignAcceptanceDraftBullet: z.ZodType<
  SignAcceptanceDraftBullet,
  SignAcceptanceDraftBullet
> = z.strictObject({
  text: z.string(),
  taskIds: z.array(zId).min(1),
  proposedByAi: z.literal(true),
});

export type SignAcceptanceDraftInput = {
    projectId: string;
    language?: 'vi' | 'en' | undefined;
  };
export const zSignAcceptanceDraftInput: z.ZodType<SignAcceptanceDraftInput, SignAcceptanceDraftInput> = z.strictObject({
  projectId: zId,
  language: z.enum(['vi', 'en']).optional(),
});

export type SignAcceptanceDraftResult = {
  status: SignAcceptanceDraftStatus;
  bullets: SignAcceptanceDraftBullet[];
};
export const zSignAcceptanceDraftResult: z.ZodType<
  SignAcceptanceDraftResult,
  SignAcceptanceDraftResult
> = z.strictObject({
  status: zSignAcceptanceDraftStatus,
  bullets: z.array(zSignAcceptanceDraftBullet),
});

// eSign Slice 4f (#3822):
// 1) Sender-approved counterparty summary (share_summary_with_signers)
// 2) Deterministic PDF contract version diff + optional metered Vy risk delta
// 3) Vietnamese SME starter contract drafter + optional metered Vy clause customization

export const zSignEnvelopeSharedSummarySetInput = z
  .strictObject({
    envelopeId: zId,
    shareSummaryWithSigners: z.boolean(),
    sharedSummary: zSignSharedSummary.nullable(),
    expectedVersion: z.number().int().positive().optional(),
    idempotencyKey: zId.optional(),
  })
  .superRefine((input, ctx) => {
    if (input.shareSummaryWithSigners && !input.sharedSummary) {
      ctx.addIssue({
        code: 'custom',
        path: ['sharedSummary'],
        message: 'sharedSummary is required when shareSummaryWithSigners is true',
      });
    }
  });

export const zSignEnvelopeSharedSummarySetResult = z.strictObject({
  envelopeId: zId,
  shareSummaryWithSigners: z.boolean(),
  sharedSummary: zSignSharedSummary.nullable(),
  version: z.number().int(),
});

export const zSignTemplateSharedSummarySetInput = z
  .strictObject({
    templateId: zId,
    shareSummaryWithSigners: z.boolean(),
    sharedSummary: zSignSharedSummary.nullable(),
    idempotencyKey: zId.optional(),
  })
  .superRefine((input, ctx) => {
    if (input.shareSummaryWithSigners && !input.sharedSummary) {
      ctx.addIssue({
        code: 'custom',
        path: ['sharedSummary'],
        message: 'sharedSummary is required when shareSummaryWithSigners is true',
      });
    }
  });

export const zSignTemplateSharedSummarySetResult = z.strictObject({
  templateId: zId,
  shareSummaryWithSigners: z.boolean(),
  sharedSummary: zSignSharedSummary.nullable(),
  version: z.number().int(),
});

export const SIGN_DIFF_CHANGE_KINDS = ['unchanged', 'added', 'removed', 'modified'] as const;
export type SignDiffChangeKind = (typeof SIGN_DIFF_CHANGE_KINDS)[number];
export const zSignDiffChangeKind = z.enum(SIGN_DIFF_CHANGE_KINDS);

export type SignDiffInlineSegment = {
  kind: 'equal' | 'removed' | 'added';
  text: string;
};
export const zSignDiffInlineSegment: z.ZodType<SignDiffInlineSegment, SignDiffInlineSegment> =
  z.strictObject({
    kind: z.enum(['equal', 'removed', 'added']),
    text: z.string(),
  });

export const zSignDiffChangeTag = z.enum(['money', 'date', 'term', 'party', 'clause']);
export type SignDiffChangeTag = z.infer<typeof zSignDiffChangeTag>;

export type SignDiffHunk = {
  index: number;
  kind: SignDiffChangeKind;
  pageV1: number | null;
  pageV2: number | null;
  beforeText: string | null;
  afterText: string | null;
  inlineSegments?: SignDiffInlineSegment[] | undefined;
  changeTags?: SignDiffChangeTag[] | undefined;
};
export const zSignDiffHunk: z.ZodType<SignDiffHunk, SignDiffHunk> = z.strictObject({
  index: z.number().int().min(0),
  kind: zSignDiffChangeKind,
  pageV1: z.number().int().min(1).max(SIGN_MAX_PAGES).nullable(),
  pageV2: z.number().int().min(1).max(SIGN_MAX_PAGES).nullable(),
  beforeText: z.string().nullable(),
  afterText: z.string().nullable(),
  inlineSegments: z.array(zSignDiffInlineSegment).optional(),
  changeTags: z.array(zSignDiffChangeTag).optional(),
});

export type SignVersionDiffSummary = {
  totalHunks: number;
  addedCount: number;
  removedCount: number;
  modifiedCount: number;
  unchangedCount: number;
  materialCount?: number | undefined;
  identical: boolean;
};
export const zSignVersionDiffSummary: z.ZodType<SignVersionDiffSummary, SignVersionDiffSummary> =
  z.strictObject({
    totalHunks: z.number().int().min(0),
    addedCount: z.number().int().min(0),
    removedCount: z.number().int().min(0),
    modifiedCount: z.number().int().min(0),
    unchangedCount: z.number().int().min(0),
    materialCount: z.number().int().min(0).optional(),
    identical: z.boolean(),
  });

export type SignVersionDiffResult = {
  pageCountV1: number;
  pageCountV2: number;
  stats: SignVersionDiffSummary;
  hunks: SignDiffHunk[];
};
export const zSignVersionDiffResult: z.ZodType<SignVersionDiffResult, SignVersionDiffResult> =
  z.strictObject({
    pageCountV1: z.number().int().min(0),
    pageCountV2: z.number().int().min(0),
    stats: zSignVersionDiffSummary,
    hunks: z.array(zSignDiffHunk),
  });

export type SignAiRiskDeltaItem = {
  title: string;
  severity: (typeof SIGN_AI_SEVERITIES)[number];
  pageV1: number | null;
  pageV2: number | null;
  beforeQuote: string | null;
  afterQuote: string | null;
  explanation: string;
  proposedByAi: true;
};
export const zSignAiRiskDeltaItem: z.ZodType<SignAiRiskDeltaItem, SignAiRiskDeltaItem> =
  z.strictObject({
    title: z.string(),
    severity: zSignAiSeverity,
    pageV1: z.number().int().nullable(),
    pageV2: z.number().int().nullable(),
    beforeQuote: z.string().nullable(),
    afterQuote: z.string().nullable(),
    explanation: z.string(),
    proposedByAi: z.literal(true),
  });

const zSignDiffPageInput = z.strictObject({
  page: z.number().int().min(1).max(SIGN_MAX_PAGES),
  text: z.string().max(250_000),
});

export const zSignDiffCompareInput = z.strictObject({
  titleV1: z.string().trim().max(300).optional(),
  titleV2: z.string().trim().max(300).optional(),
  fileIdV1: zId.optional(),
  fileIdV2: zId.optional(),
  pagesV1: z.array(zSignDiffPageInput).min(1).max(SIGN_MAX_PAGES),
  pagesV2: z.array(zSignDiffPageInput).min(1).max(SIGN_MAX_PAGES),
  includeAi: z.boolean().default(true),
});
export type SignDiffCompareInput = z.infer<typeof zSignDiffCompareInput>;

export const SIGN_DIFF_AI_STATES = ['used', 'off', 'budget', 'busy', 'no_changes', 'no_text', 'failed'] as const;
export type SignDiffAiState = (typeof SIGN_DIFF_AI_STATES)[number];
export const zSignDiffAiState = z.enum(SIGN_DIFF_AI_STATES);

export type SignDiffCompareResult = {
  diff: SignVersionDiffResult;
  ai: SignDiffAiState;
  summaryText: string | null;
  riskDeltas: SignAiRiskDeltaItem[];
};
export const zSignDiffCompareResult: z.ZodType<SignDiffCompareResult, SignDiffCompareResult> =
  z.strictObject({
    diff: zSignVersionDiffResult,
    ai: zSignDiffAiState,
    summaryText: z.string().nullable(),
    riskDeltas: z.array(zSignAiRiskDeltaItem),
  });

export const SIGN_STARTER_TEMPLATE_KINDS = [
  'service_agreement',
  'office_house_lease',
  'nda_mutual',
  'acceptance_minutes',
  'liquidation_minutes',
  'freelancer_contract',
  'goods_purchase',
  'business_cooperation',
  'combined_acceptance_liquidation',
  'internal_advance_request',
  'employee_asset_handover',
  'internal_employee_nda',
  'company_handbook_ack',
  'internal_signing_auth',
] as const;
export type SignStarterTemplateKind = (typeof SIGN_STARTER_TEMPLATE_KINDS)[number];
export const zSignStarterTemplateKind = z.enum(SIGN_STARTER_TEMPLATE_KINDS);

export const SIGN_CONTRACT_CURRENCIES = ['VND', 'USD'] as const;
export type SignContractCurrency = (typeof SIGN_CONTRACT_CURRENCIES)[number];
export const zSignContractCurrency = z.enum(SIGN_CONTRACT_CURRENCIES);

export const SIGN_CONTRACT_DECIMAL_VALUE_PATTERN = /^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/;
export const zSignContractDecimalValue = z
  .string()
  .trim()
  .regex(SIGN_CONTRACT_DECIMAL_VALUE_PATTERN, 'Contract value must be a non-negative decimal string');

export type SignContractPartyInput = {
    name: string;
    taxCode?: string | null | undefined;
    address?: string | null | undefined;
    representative?: string | null | undefined;
    roleTitle?: string | null | undefined;
  };
export const zSignContractPartyInput: z.ZodType<SignContractPartyInput, SignContractPartyInput> = z.strictObject({
  name: z.string().trim().min(1).max(200),
  taxCode: z.string().trim().max(32).nullable().optional(),
  address: z.string().trim().max(300).nullable().optional(),
  representative: z.string().trim().max(160).nullable().optional(),
  roleTitle: z.string().trim().max(120).nullable().optional(),
});

export const zSignContractClauseItem = z.strictObject({
  heading: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(3000),
  proposedByAi: z.boolean().default(false),
});
export type SignContractClauseItem = z.infer<typeof zSignContractClauseItem>;

export const zSignContractDraftVariables = z.strictObject({
  templateKind: zSignStarterTemplateKind,
  contractNumber: z.string().trim().max(80).nullable().optional(),
  partyA: zSignContractPartyInput,
  partyB: zSignContractPartyInput,
  scopeSummary: z.string().trim().min(1).max(3000),
  contractValue: zSignContractDecimalValue.nullable().optional(),
  currency: zSignContractCurrency.default('VND'),
  effectiveDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'effectiveDate must be YYYY-MM-DD'),
  expiryDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'expiryDate must be YYYY-MM-DD').nullable().optional(),
  customClauses: z.array(zSignContractClauseItem).max(15).default([]),
});
export type SignContractDraftVariables = z.infer<typeof zSignContractDraftVariables>;

export const zSignDrafterProposeInput = z.strictObject({
  variables: zSignContractDraftVariables,
  instructions: z.string().trim().min(1).max(1500),
});
export type SignDrafterProposeInput = z.infer<typeof zSignDrafterProposeInput>;

export type SignProposedClause = {
    heading: string;
    body: string;
    rationale: string | null;
    proposedByAi: true;
  };
export const zSignProposedClause: z.ZodType<SignProposedClause, SignProposedClause> = z.strictObject({
  heading: z.string(),
  body: z.string(),
  rationale: z.string().nullable(),
  proposedByAi: z.literal(true),
});

export const SIGN_DRAFTER_AI_STATES = ['used', 'off', 'budget', 'busy', 'failed'] as const;
export type SignDrafterAiState = (typeof SIGN_DRAFTER_AI_STATES)[number];
export const zSignDrafterAiState = z.enum(SIGN_DRAFTER_AI_STATES);

export type SignDrafterProposeResult = {
    ai: (typeof SIGN_DRAFTER_AI_STATES)[number];
    summaryNote: string | null;
    proposedClauses: SignProposedClause[];
  };
export const zSignDrafterProposeResult: z.ZodType<SignDrafterProposeResult, SignDrafterProposeResult> = z.strictObject({
  ai: zSignDrafterAiState,
  summaryNote: z.string().nullable(),
  proposedClauses: z.array(zSignProposedClause),
});

export const zSignDrafterRenderPdfInput = zSignContractDraftVariables.extend({});
export type SignDrafterRenderPdfInput = z.infer<typeof zSignDrafterRenderPdfInput>;

export type SignDrafterRenderPdfResult = {
    title: string;
    filename: string;
    pdfBase64: string;
    sha256: string;
    pageCount: number;
  };
export const zSignDrafterRenderPdfResult: z.ZodType<SignDrafterRenderPdfResult, SignDrafterRenderPdfResult> = z.strictObject({
  title: z.string(),
  filename: z.string(),
  pdfBase64: z.string(),
  sha256: z.string(),
  pageCount: z.number().int().min(1),
});

// eSign Slice 12a (#6667): Vietnamese SME starter template catalog, 1-click installStarter, and Vy brief prefill.
export const SIGN_STARTER_TEMPLATE_CATEGORIES = [
  'commercial',
  'lease',
  'confidentiality',
  'handover',
  'freelance',
  'internal_team',
] as const;
export type SignStarterTemplateCategory = (typeof SIGN_STARTER_TEMPLATE_CATEGORIES)[number];
export const zSignStarterTemplateCategory = z.enum(SIGN_STARTER_TEMPLATE_CATEGORIES);

export type SignStarterCatalogItem = {
    kind: (typeof SIGN_STARTER_TEMPLATE_KINDS)[number];
    category: (typeof SIGN_STARTER_TEMPLATE_CATEGORIES)[number];
    labelVi: string;
    labelEn: string;
    descriptionVi: string;
    descriptionEn: string;
    estimatedMinutes: number;
    requiresValue: boolean;
    defaultRolesCount: number;
    defaultFieldsCount: number;
    featuredOrder: number;
  };
export const zSignStarterCatalogItem: z.ZodType<SignStarterCatalogItem, SignStarterCatalogItem> = z.strictObject({
  kind: zSignStarterTemplateKind,
  category: zSignStarterTemplateCategory,
  labelVi: z.string(),
  labelEn: z.string(),
  descriptionVi: z.string(),
  descriptionEn: z.string(),
  estimatedMinutes: z.number().int().min(1),
  requiresValue: z.boolean(),
  defaultRolesCount: z.number().int().min(1),
  defaultFieldsCount: z.number().int().min(1),
  featuredOrder: z.number().int().min(1),
});

export const zSignStarterCatalogResult = z.array(zSignStarterCatalogItem);
export type SignStarterCatalogResult = z.infer<typeof zSignStarterCatalogResult>;

export type SignContractPartyPartialInput = {
    name?: string | undefined;
    taxCode?: string | null | undefined;
    address?: string | null | undefined;
    representative?: string | null | undefined;
    roleTitle?: string | null | undefined;
  };
export const zSignContractPartyPartialInput: z.ZodType<SignContractPartyPartialInput, SignContractPartyPartialInput> = z.strictObject({
  name: z.string().trim().min(1).max(200).optional(),
  taxCode: z.string().trim().max(32).nullable().optional(),
  address: z.string().trim().max(300).nullable().optional(),
  representative: z.string().trim().max(160).nullable().optional(),
  roleTitle: z.string().trim().max(120).nullable().optional(),
});

export const zSignStarterInstallVariablesInput = z.strictObject({
  contractNumber: z.string().trim().max(80).nullable().optional(),
  partyA: zSignContractPartyPartialInput.optional(),
  partyB: zSignContractPartyPartialInput.optional(),
  scopeSummary: z.string().trim().min(1).max(3000).optional(),
  contractValue: zSignContractDecimalValue.nullable().optional(),
  currency: zSignContractCurrency.optional(),
  effectiveDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'effectiveDate must be YYYY-MM-DD').optional(),
  expiryDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'expiryDate must be YYYY-MM-DD').nullable().optional(),
  customClauses: z.array(zSignContractClauseItem).max(15).optional(),
});
export type SignStarterInstallVariablesInput = z.infer<typeof zSignStarterInstallVariablesInput>;

export const zSignTemplateInstallStarterInput = z.strictObject({
  kind: zSignStarterTemplateKind,
  title: z.string().trim().min(1).max(300).optional(),
  variables: zSignStarterInstallVariablesInput.optional(),
  customClauses: z.array(zSignContractClauseItem).max(15).optional(),
  createDraftEnvelope: z.boolean().optional(),
  enableDynamicReflow: z.boolean().optional(),
  enableDirectLink: z.boolean().optional(),
  recipientEmail: z.string().trim().toLowerCase().pipe(z.email().max(254)).nullable().optional(),
  recipientName: z.string().trim().min(1).max(200).nullable().optional(),
});
export type SignTemplateInstallStarterInput = z.infer<typeof zSignTemplateInstallStarterInput>;

export type SignTemplateInstallStarterResult = {
    templateId: string;
    sourceFileId: string;
    version: number;
    rolesCount: number;
    fieldsCount: number;
    pageCount: number;
    envelopeId?: string | undefined;
    isStarterReflow?: boolean | undefined;
    directLinkToken?: string | undefined;
    intakeSchema?: SignDirectIntakeField[] | undefined;
  };
export const zSignTemplateInstallStarterResult: z.ZodType<SignTemplateInstallStarterResult, SignTemplateInstallStarterResult> = z.strictObject({
  templateId: zId,
  sourceFileId: zId,
  version: z.number().int(),
  rolesCount: z.number().int(),
  fieldsCount: z.number().int(),
  pageCount: z.number().int().min(1),
  envelopeId: zId.optional(),
  isStarterReflow: z.boolean().optional(),
  directLinkToken: z.string().optional(),
  intakeSchema: zSignDirectIntakeSchema.optional(),
});

export const SIGN_DRAFTER_PREFILL_STATUSES = ['ok', 'off', 'budget', 'fallback'] as const;
export type SignDrafterPrefillStatus = (typeof SIGN_DRAFTER_PREFILL_STATUSES)[number];
export const zSignDrafterPrefillStatus = z.enum(SIGN_DRAFTER_PREFILL_STATUSES);

export type SignDrafterPrefillFromBriefInput = {
    kind: (typeof SIGN_STARTER_TEMPLATE_KINDS)[number];
    brief?: string | undefined;
    crmContactId?: string | undefined;
    language?: 'vi' | 'en' | undefined;
  };
export const zSignDrafterPrefillFromBriefInput: z.ZodType<SignDrafterPrefillFromBriefInput, SignDrafterPrefillFromBriefInput> = z.strictObject({
  kind: zSignStarterTemplateKind,
  brief: z.string().trim().max(3000).optional(),
  crmContactId: zId.optional(),
  language: z.enum(['vi', 'en']).optional(),
});

export type SignDrafterPrefillCustomClause = {
    heading: string;
    body: string;
  };
export const zSignDrafterPrefillCustomClause: z.ZodType<SignDrafterPrefillCustomClause, SignDrafterPrefillCustomClause> = z.strictObject({
  heading: z.string(),
  body: z.string(),
});

export const zSignDrafterPrefillVariables = z.strictObject({
  templateKind: zSignStarterTemplateKind.optional(),
  contractNumber: z.string().nullable().optional(),
  partyA: zSignContractPartyInput.optional(),
  partyB: zSignContractPartyInput.optional(),
  scopeSummary: z.string().optional(),
  contractValue: zSignContractDecimalValue.nullable().optional(),
  currency: zSignContractCurrency.optional(),
  effectiveDate: z.string().optional(),
  expiryDate: z.string().nullable().optional(),
  customClauses: z.array(zSignContractClauseItem).optional(),
});
export type SignDrafterPrefillVariables = z.infer<typeof zSignDrafterPrefillVariables>;

export const zSignDrafterPrefillFromBriefResult = z.strictObject({
  status: zSignDrafterPrefillStatus,
  tainted: z.literal(true),
  variables: zSignDrafterPrefillVariables,
  customClauses: z.array(zSignDrafterPrefillCustomClause),
  aiSuggestedKeys: z.array(z.string()),
  summary: z.string(),
});
export type SignDrafterPrefillFromBriefResult = z.infer<typeof zSignDrafterPrefillFromBriefResult>;

// eSign Slice 7b-1 (#5662): follow-up contract PDFs (renewal, addendum, termination) and Vy addendum drafting.
export const SIGN_FOLLOWUP_TEMPLATE_KINDS = [
  'contract_renewal',
  'contract_addendum',
  'contract_liquidation',
] as const;
export type SignFollowupTemplateKind = (typeof SIGN_FOLLOWUP_TEMPLATE_KINDS)[number];
export const zSignFollowupTemplateKind = z.enum(SIGN_FOLLOWUP_TEMPLATE_KINDS);

export const zSignFollowupClauseInput = z.strictObject({
  heading: z.string().trim().max(200).optional(),
  body: z.string().trim().min(1).max(3000),
  proposedByAi: z.boolean().default(false),
});
export type SignFollowupClauseInput = z.infer<typeof zSignFollowupClauseInput>;

export const zSignFollowupRenderPdfInput = z.strictObject({
  parentEnvelopeId: zId,
  relationshipKind: zSignFollowupRelationshipKind,
  title: z.string().trim().min(1).max(300).optional(),
  effectiveDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'effectiveDate must be YYYY-MM-DD'),
  newExpiryDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'newExpiryDate must be YYYY-MM-DD').nullable().optional(),
  contractValue: zSignContractDecimalValue.nullable().optional(),
  currency: zSignContractCurrency.default('VND'),
  clauses: z.array(zSignFollowupClauseInput).min(1).max(8),
});
export type SignFollowupRenderPdfInput = z.infer<typeof zSignFollowupRenderPdfInput>;

export const zSignFollowupDraftAiInput = z.strictObject({
  parentEnvelopeId: zId,
  relationshipKind: zSignFollowupRelationshipKind,
  instructions: z.string().trim().max(1500).optional(),
  effectiveDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'effectiveDate must be YYYY-MM-DD').optional(),
  newExpiryDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'newExpiryDate must be YYYY-MM-DD').nullable().optional(),
  contractValue: zSignContractDecimalValue.nullable().optional(),
  currency: zSignContractCurrency.optional(),
});
export type SignFollowupDraftAiInput = z.infer<typeof zSignFollowupDraftAiInput>;

export type SignFollowupDraftClauseProposal = {
    heading: string;
    body: string;
    proposedByAi: true;
  };
export const zSignFollowupDraftClauseProposal: z.ZodType<SignFollowupDraftClauseProposal, SignFollowupDraftClauseProposal> = z.strictObject({
  heading: z.string(),
  body: z.string(),
  proposedByAi: z.literal(true),
});

export type SignFollowupChangeSummaryItem = {
    label: string;
    before: string;
    after: string;
  };
const zSignFollowupChangeSummaryItem: z.ZodType<SignFollowupChangeSummaryItem, SignFollowupChangeSummaryItem> = z.strictObject({
  label: z.string(),
  before: z.string(),
  after: z.string(),
});

export const zSignFollowupDraftAiResult = z.strictObject({
  ai: zSignDrafterAiState,
  suggestedTitle: z.string().nullable(),
  suggestedEffectiveDate: z.string().nullable(),
  suggestedExpiryDate: z.string().nullable(),
  clauses: z.array(zSignFollowupDraftClauseProposal),
  changeSummary: z.array(zSignFollowupChangeSummaryItem).max(3).default([]),
});
export type SignFollowupDraftAiResult = z.infer<typeof zSignFollowupDraftAiResult>;

// eSign Slice 2c (#3554): Vietnam CA provider connections, #62 legal gate state, and PAdES reconcile_only requests.
export const SIGN_CA_PROVIDERS = ['sandbox', 'vnpt_smartca', 'viettel_mysign', 'misa_wesign'] as const;
export type SignCaProvider = (typeof SIGN_CA_PROVIDERS)[number];
export const zSignCaProvider = z.enum(SIGN_CA_PROVIDERS);

export const SIGN_CA_CONNECTION_STATUSES = ['active', 'disabled'] as const;
export type SignCaConnectionStatus = (typeof SIGN_CA_CONNECTION_STATUSES)[number];
export const zSignCaConnectionStatus = z.enum(SIGN_CA_CONNECTION_STATUSES);

export const SIGN_CA_TEST_STATES = [
  'works',
  'wrong_credentials',
  'api_not_enabled',
  'ip_not_allowed',
  'unreachable',
  'signing_needs_person',
  'usb_token_unsupported',
] as const;
export type SignCaTestState = (typeof SIGN_CA_TEST_STATES)[number];
export const zSignCaTestState = z.enum(SIGN_CA_TEST_STATES);

export const SIGN_CA_REQUEST_STATUSES = ['pending', 'signed', 'rejected', 'expired', 'failed'] as const;
export type SignCaRequestStatus = (typeof SIGN_CA_REQUEST_STATUSES)[number];
export const zSignCaRequestStatus = z.enum(SIGN_CA_REQUEST_STATUSES);

export const SIGN_CA_SUBFILTERS = ['ETSI.CAdES.detached', 'adbe.pkcs7.detached'] as const;
export type SignCaSubFilter = (typeof SIGN_CA_SUBFILTERS)[number];
export const zSignCaSubFilter = z.enum(SIGN_CA_SUBFILTERS);

export const SIGN_CA_SCOPES = ['org', 'member'] as const;
export type SignCaScope = (typeof SIGN_CA_SCOPES)[number];
export const zSignCaScope = z.enum(SIGN_CA_SCOPES);

export type SignCaConnectionRecord = {
    id: string;
    provider: (typeof SIGN_CA_PROVIDERS)[number];
    label: string;
    certRef: string;
    status: (typeof SIGN_CA_CONNECTION_STATUSES)[number];
    lastTestState: (typeof SIGN_CA_TEST_STATES)[number] | null;
    lastTestedAt: string | null;
    createdBy: string | null;
    createdAt: string;
    updatedAt: string;
  };
export const zSignCaConnectionRecord: z.ZodType<SignCaConnectionRecord, SignCaConnectionRecord> = z.strictObject({
  id: zId,
  provider: zSignCaProvider,
  label: z.string(),
  certRef: z.string(),
  status: zSignCaConnectionStatus,
  lastTestState: zSignCaTestState.nullable(),
  lastTestedAt: z.string().nullable(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type SignCaSettingsResult = {
    liveCaEnabled: boolean;
    brokerAvailable: boolean;
    connections: SignCaConnectionRecord[];
  };
export const zSignCaSettingsResult: z.ZodType<SignCaSettingsResult, SignCaSettingsResult> = z.strictObject({
  liveCaEnabled: z.boolean(),
  brokerAvailable: z.boolean(),
  connections: z.array(zSignCaConnectionRecord),
});

const zSignCaBaseUrl = z.url({ protocol: /^https$/ }).max(512);

export const zSignCaVnptCredentialsInput = z.strictObject({
  provider: z.literal('vnpt_smartca'),
  spId: z.string().trim().min(1).max(256),
  spPassword: z.string().min(1).max(2048),
  userId: z.string().trim().min(1).max(256),
  serialNumber: z.string().trim().min(1).max(256).optional(),
  baseUrl: zSignCaBaseUrl.optional(),
});

export const zSignCaViettelCredentialsInput = z.strictObject({
  provider: z.literal('viettel_mysign'),
  clientId: z.string().trim().min(1).max(256),
  clientSecret: z.string().min(1).max(2048),
  userId: z.string().trim().min(1).max(256),
  profileId: z.string().trim().min(1).max(256),
  baseUrl: zSignCaBaseUrl.optional(),
});

export const zSignCaMisaCredentialsInput = z.strictObject({
  provider: z.literal('misa_wesign'),
  clientId: z.string().trim().min(1).max(256),
  clientKey: z.string().min(1).max(2048),
  username: z.string().trim().min(1).max(256),
  password: z.string().min(1).max(2048),
  taxCode: z.string().trim().min(1).max(64).optional(),
  userId: z.string().trim().min(1).max(256).optional(),
  baseUrl: zSignCaBaseUrl.optional(),
});

export const zSignCaCredentialsInput = z.discriminatedUnion('provider', [
  zSignCaVnptCredentialsInput,
  zSignCaViettelCredentialsInput,
  zSignCaMisaCredentialsInput,
]);
export type SignCaCredentialsInput = z.infer<typeof zSignCaCredentialsInput>;

// Credential-bearing saves never carry an idempotencyKey so secrets and ciphertext never enter idempotency replay rows.
export const zSignCaConnectionSaveInput = z
  .strictObject({
    provider: zSignCaProvider,
    label: z.string().trim().min(1).max(200),
    certRef: z.string().trim().min(1).max(300).optional(),
    status: zSignCaConnectionStatus.default('active'),
    credentials: zSignCaCredentialsInput.optional(),
  })
  .refine((v) => v.credentials === undefined || v.credentials.provider === v.provider, {
    message: 'CA credentials provider must match connection provider',
    path: ['credentials'],
  });
export type SignCaConnectionSaveInput = z.infer<typeof zSignCaConnectionSaveInput>;

export type ZSignCaConnectionDisableInputShape = {
    connectionId: string;
  };
export const zSignCaConnectionDisableInput: z.ZodType<ZSignCaConnectionDisableInputShape, ZSignCaConnectionDisableInputShape> = z.strictObject({
  connectionId: zId,
});

export type ZSignCaConnectionTestInputShape = {
    connectionId: string;
  };
export const zSignCaConnectionTestInput: z.ZodType<ZSignCaConnectionTestInputShape, ZSignCaConnectionTestInputShape> = z.strictObject({
  connectionId: zId,
});

export type SignCaSigningRequestRecord = {
    id: string;
    envelopeId: string;
    signerId: string | null;
    caConnectionId: string | null;
    memberCaConnectionId: string | null;
    caScope: SignCaScope;
    provider: (typeof SIGN_CA_PROVIDERS)[number];
    digestSha256: string;
    certRef: string;
    externalTxId: string | null;
    status: (typeof SIGN_CA_REQUEST_STATUSES)[number];
    retrySafety: 'reconcile_only';
    challengeCode: string | null;
    errorCode: string | null;
    subFilter: (typeof SIGN_CA_SUBFILTERS)[number] | null;
    padesFileId: string | null;
    padesSha256: string | null;
    pollAttempts: number;
    nextPollAt: string | null;
    signedAt: string | null;
    createdBy: string | null;
    createdAt: string;
    updatedAt: string;
  };
export const zSignCaSigningRequestRecord: z.ZodType<SignCaSigningRequestRecord, SignCaSigningRequestRecord> = z.strictObject({
  id: zId,
  envelopeId: zId,
  signerId: zId.nullable(),
  caConnectionId: zId.nullable(),
  memberCaConnectionId: zId.nullable(),
  caScope: zSignCaScope,
  provider: zSignCaProvider,
  digestSha256: z.string(),
  certRef: z.string(),
  externalTxId: z.string().nullable(),
  status: zSignCaRequestStatus,
  retrySafety: z.literal('reconcile_only'),
  challengeCode: z.string().nullable(),
  errorCode: z.string().nullable(),
  subFilter: zSignCaSubFilter.nullable(),
  padesFileId: zId.nullable(),
  padesSha256: z.string().nullable(),
  pollAttempts: z.number().int(),
  nextPollAt: z.string().nullable(),
  signedAt: z.string().nullable(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type ZSignCaRequestInitiateInputShape = {
    envelopeId: string;
    caScope?: SignCaScope | undefined;
    caConnectionId?: string | undefined;
    memberCaConnectionId?: string | undefined;
    signerId?: string | undefined;
    idempotencyKey?: string | undefined;
  };
export const zSignCaRequestInitiateInput: z.ZodType<ZSignCaRequestInitiateInputShape, ZSignCaRequestInitiateInputShape> = z.strictObject({
  envelopeId: zId,
  caScope: zSignCaScope.optional(),
  caConnectionId: zId.optional(),
  memberCaConnectionId: zId.optional(),
  signerId: zId.optional(),
  idempotencyKey: zId.optional(),
});

export type ZSignCaRequestListResultShape = {
    items: SignCaSigningRequestRecord[];
  };
export const zSignCaRequestListResult: z.ZodType<ZSignCaRequestListResultShape, ZSignCaRequestListResultShape> = z.strictObject({
  items: z.array(zSignCaSigningRequestRecord),
});

// eSign Slice 4e (#3821): post-signature structured agreement terms, renewal notice windows, and milestone obligations.
export const SIGN_OBLIGATION_STATUSES = ['proposed', 'confirmed', 'dismissed'] as const;
export const zSignObligationStatus = z.enum(SIGN_OBLIGATION_STATUSES);

export const SIGN_OBLIGATION_ITEM_STATUSES = ['pending', 'completed'] as const;
export const zSignObligationItemStatus = z.enum(SIGN_OBLIGATION_ITEM_STATUSES);

export const SIGN_OBLIGATION_CITATION_FIELDS = [
  'counterpartyName',
  'counterpartyTaxCode',
  'effectiveDate',
  'expiryDate',
  'renewalNoticeDays',
  'autoRenew',
  'contractValue',
] as const;
export const zSignObligationCitationField = z.enum(SIGN_OBLIGATION_CITATION_FIELDS);

export const SIGN_OBLIGATION_BATCH_CONFIRM_MAX = 20;
export const zSignObligationTaxCode = z
  .string()
  .regex(/^\d{10}(\d{3})?$/, 'Counterparty tax code (MST) must be 10 or 13 digits');

export const SIGN_OBLIGATION_AI_OUTCOMES = [
  'used',
  'off',
  'budget',
  'busy',
  'not_ready',
  'not_completed',
  'no_text',
  'empty',
  'failed',
] as const;
export const zSignObligationAiOutcome = z.enum(SIGN_OBLIGATION_AI_OUTCOMES);
export type SignObligationAiOutcome = z.infer<typeof zSignObligationAiOutcome>;

export const zSignObligationDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'ISO calendar date YYYY-MM-DD');
export const zSignCurrencyCode = z.string().regex(/^[A-Z]{3}$/, 'ISO 4217 3-letter currency code');

export type SignDepositProposalContract = {
  amount: string;
  currency: 'VND';
  dueDays: number | null;
  depositPercent?: number | null | undefined;
  pageNumber: number;
  quoteExcerpt: string;
  proposedByAi: true;
};
export const zSignDepositProposal: z.ZodType<
  SignDepositProposalContract,
  SignDepositProposalContract
> = z.strictObject({
  amount: zSignContractDecimal,
  currency: z.literal('VND'),
  dueDays: z.number().int().min(0).max(365).nullable(),
  depositPercent: z.number().int().min(1).max(100).nullable().optional(),
  pageNumber: z.number().int().min(1).max(SIGN_MAX_PAGES),
  quoteExcerpt: z.string().min(1).max(1000),
  proposedByAi: z.literal(true),
});

export type SignObligationCitationContract = {
  field: (typeof SIGN_OBLIGATION_CITATION_FIELDS)[number];
  pageNumber: number;
  quoteExcerpt: string;
};
export const zSignObligationCitation: z.ZodType<
  SignObligationCitationContract,
  SignObligationCitationContract
> = z.strictObject({
  field: zSignObligationCitationField,
  pageNumber: z.number().int().min(1).max(SIGN_MAX_PAGES),
  quoteExcerpt: z.string().min(1).max(1000),
});

export type SignObligationItemContract = {
  id: string;
  title: string;
  dueDate: string | null;
  status: (typeof SIGN_OBLIGATION_ITEM_STATUSES)[number];
  completedAt: string | null;
  pageNumber: number | null;
  quoteExcerpt: string | null;
  proposedByAi: boolean;
};
export const zSignObligationItem: z.ZodType<SignObligationItemContract, SignObligationItemContract> =
  z.strictObject({
    id: z.string().min(1).max(80),
    title: z.string().min(1).max(300),
    dueDate: zSignObligationDate.nullable(),
    status: zSignObligationItemStatus,
    completedAt: z.string().nullable(),
    pageNumber: z.number().int().min(1).max(SIGN_MAX_PAGES).nullable(),
    quoteExcerpt: z.string().max(1000).nullable(),
    proposedByAi: z.boolean(),
  });

export type ZSignProposedObligationItemShape = {
    id: string;
    title: string;
    dueDate: string | null;
    status: (typeof SIGN_OBLIGATION_ITEM_STATUSES)[number];
    pageNumber: number;
    quoteExcerpt: string;
    proposedByAi: true;
  };
export const zSignProposedObligationItem: z.ZodType<ZSignProposedObligationItemShape, ZSignProposedObligationItemShape> = z.strictObject({
  id: z.string().min(1).max(80),
  title: z.string().min(1).max(300),
  dueDate: zSignObligationDate.nullable(),
  status: zSignObligationItemStatus,
  pageNumber: z.number().int().min(1).max(SIGN_MAX_PAGES),
  quoteExcerpt: z.string().min(1).max(1000),
  proposedByAi: z.literal(true),
});

export type SignObligationProposalContract = {
  counterpartyName: string | null;
  counterpartyTaxCode?: string | null | undefined;
  effectiveDate: string | null;
  expiryDate: string | null;
  renewalNoticeDays: number | null;
  autoRenew: boolean;
  contractValue: string | null;
  currency: string;
  citations: SignObligationCitationContract[];
  obligations: {
    id: string;
    title: string;
    dueDate: string | null;
    status: (typeof SIGN_OBLIGATION_ITEM_STATUSES)[number];
    pageNumber: number;
    quoteExcerpt: string;
    proposedByAi: true;
  }[];
  depositProposal?: SignDepositProposalContract | null | undefined;
  proposedByAi: true;
};
export const zSignObligationProposal: z.ZodType<
  SignObligationProposalContract,
  SignObligationProposalContract
> = z.strictObject({
  counterpartyName: z.string().nullable(),
  counterpartyTaxCode: zSignObligationTaxCode.nullable().optional(),
  effectiveDate: zSignObligationDate.nullable(),
  expiryDate: zSignObligationDate.nullable(),
  renewalNoticeDays: z.number().int().min(0).max(365).nullable(),
  autoRenew: z.boolean(),
  contractValue: zSignContractDecimal.nullable(),
  currency: zSignCurrencyCode,
  citations: z.array(zSignObligationCitation),
  obligations: z.array(zSignProposedObligationItem),
  depositProposal: zSignDepositProposal.nullable().optional(),
  proposedByAi: z.literal(true),
});

export type SignEnvelopeObligationRecordContract = {
  id: string;
  orgId: string;
  envelopeId: string;
  status: (typeof SIGN_OBLIGATION_STATUSES)[number];
  counterpartyName: string | null;
  counterpartyTaxCode?: string | null | undefined;
  effectiveDate: string | null;
  expiryDate: string | null;
  renewalNoticeDays: number | null;
  autoRenew: boolean;
  contractValue: string | null;
  currency: string;
  obligations: SignObligationItemContract[];
  proposal: SignObligationProposalContract | null;
  promptVersion: string | null;
  confirmedBy: string | null;
  confirmedAt: string | null;
  supersededByEnvelopeId?: string | null | undefined;
  supersededByTitle?: string | null | undefined;
  supersededAt?: string | null | undefined;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
};
export const zSignEnvelopeObligationRecord: z.ZodType<
  SignEnvelopeObligationRecordContract,
  SignEnvelopeObligationRecordContract
> = z.strictObject({
  id: zId,
  orgId: zId,
  envelopeId: zId,
  status: zSignObligationStatus,
  counterpartyName: z.string().nullable(),
  counterpartyTaxCode: zSignObligationTaxCode.nullable().optional(),
  effectiveDate: zSignObligationDate.nullable(),
  expiryDate: zSignObligationDate.nullable(),
  renewalNoticeDays: z.number().int().min(0).max(365).nullable(),
  autoRenew: z.boolean(),
  contractValue: zSignContractDecimal.nullable(),
  currency: zSignCurrencyCode,
  obligations: z.array(zSignObligationItem),
  proposal: zSignObligationProposal.nullable(),
  promptVersion: z.string().nullable(),
  confirmedBy: zId.nullable(),
  confirmedAt: z.string().nullable(),
  supersededByEnvelopeId: zId.nullable().optional(),
  supersededByTitle: z.string().nullable().optional(),
  supersededAt: z.string().nullable().optional(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type ZSignObligationGetResultShape = {
    obligation: SignEnvelopeObligationRecordContract | null;
    canEdit: boolean;
  };
export const zSignObligationGetResult: z.ZodType<ZSignObligationGetResultShape, ZSignObligationGetResultShape> = z.strictObject({
  obligation: zSignEnvelopeObligationRecord.nullable(),
  canEdit: z.boolean(),
});

export type ZSignObligationRenewalsListInputShape = {
    limit?: number | undefined;
  };
export const zSignObligationRenewalsListInput: z.ZodType<ZSignObligationRenewalsListInputShape, ZSignObligationRenewalsListInputShape> = z.strictObject({
  limit: z.number().int().min(1).max(100).optional(),
});

export type SignObligationRenewalListItem = {
    envelope: ZSignEnvelopeSummaryShape;
    obligation: SignEnvelopeObligationRecordContract;
    renewalNoticeDate: string | null;
    daysUntilNotice: number | null;
    daysUntilExpiry: number | null;
    pendingObligationCount: number;
    overdueObligationCount: number;
    nextObligationDueDate: string | null;
  };
export const zSignObligationRenewalListItem: z.ZodType<SignObligationRenewalListItem, SignObligationRenewalListItem> = z.strictObject({
  envelope: zSignEnvelopeSummary,
  obligation: zSignEnvelopeObligationRecord,
  renewalNoticeDate: zSignObligationDate.nullable(),
  daysUntilNotice: z.number().int().nullable(),
  daysUntilExpiry: z.number().int().nullable(),
  pendingObligationCount: z.number().int().min(0),
  overdueObligationCount: z.number().int().min(0),
  nextObligationDueDate: zSignObligationDate.nullable(),
});

export type SignRadarDepositItem = {
  envelopeId: string;
  title: string;
  amount: string;
  currency: string;
  memoToken: string;
  dueDays: number | null;
  dueDate: string | null;
  daysUntilDue: number | null;
  completedAt: string | null;
  signerNoticeAt: string | null;
  financeBankAccount?: string | null | undefined;
  signerName?: string | null | undefined;
};
export const zSignRadarDepositItem: z.ZodType<SignRadarDepositItem, SignRadarDepositItem> =
  z.strictObject({
    envelopeId: zId,
    title: z.string(),
    amount: z.string(),
    currency: z.string(),
    memoToken: z.string(),
    dueDays: z.number().int().nullable(),
    dueDate: zSignObligationDate.nullable(),
    daysUntilDue: z.number().int().nullable(),
    completedAt: z.string().nullable(),
    signerNoticeAt: z.string().nullable(),
    financeBankAccount: z.string().nullable().optional(),
    signerName: z.string().nullable().optional(),
  });

export type SignObligationRenewalsSummary = {
  expiringCount: number;
  obligationCount: number;
  depositCount: number;
  overdueDepositCount: number;
  totalDepositAmount: string;
};
export const zSignObligationRenewalsSummary: z.ZodType<
  SignObligationRenewalsSummary,
  SignObligationRenewalsSummary
> = z.strictObject({
  expiringCount: z.number().int().min(0),
  obligationCount: z.number().int().min(0),
  depositCount: z.number().int().min(0),
  overdueDepositCount: z.number().int().min(0),
  totalDepositAmount: z.string(),
});

export type SignMonthlyValueCurrencyBucket = {
  currency: string;
  total: string;
  count: number;
};
export const zSignMonthlyValueCurrencyBucket: z.ZodType<
  SignMonthlyValueCurrencyBucket,
  SignMonthlyValueCurrencyBucket
> = z.strictObject({
  currency: z.string(),
  total: z.string(),
  count: z.number().int().min(0),
});

export type SignMonthlyValueRollupContract = {
  monthKey: string;
  timeZone: string;
  signedThisMonth: SignMonthlyValueCurrencyBucket[];
  awaitingSignature: SignMonthlyValueCurrencyBucket[];
  pendingDeposit: SignMonthlyValueCurrencyBucket[];
  signedThisMonthCount: number;
  awaitingSignatureCount: number;
  pendingDepositCount: number;
  excludedHrContractCount: number;
  excludedMeetingMinutesCount: number;
  hasAnyValue: boolean;
};
export const zSignMonthlyValueRollupContract: z.ZodType<
  SignMonthlyValueRollupContract,
  SignMonthlyValueRollupContract
> = z.strictObject({
  monthKey: z.string(),
  timeZone: z.string(),
  signedThisMonth: z.array(zSignMonthlyValueCurrencyBucket),
  awaitingSignature: z.array(zSignMonthlyValueCurrencyBucket),
  pendingDeposit: z.array(zSignMonthlyValueCurrencyBucket),
  signedThisMonthCount: z.number().int().min(0),
  awaitingSignatureCount: z.number().int().min(0),
  pendingDepositCount: z.number().int().min(0),
  excludedHrContractCount: z.number().int().min(0),
  excludedMeetingMinutesCount: z.number().int().min(0),
  hasAnyValue: z.boolean(),
});

export type SignObligationRenewalsListResult = {
    items: SignObligationRenewalListItem[];
    deposits?: SignRadarDepositItem[] | undefined;
    summary?: SignObligationRenewalsSummary | undefined;
    monthlyValue?: SignMonthlyValueRollupContract | undefined;
  };
export const zSignObligationRenewalsListResult: z.ZodType<SignObligationRenewalsListResult, SignObligationRenewalsListResult> = z.strictObject({
  items: z.array(zSignObligationRenewalListItem),
  deposits: z.array(zSignRadarDepositItem).optional(),
  summary: zSignObligationRenewalsSummary.optional(),
  monthlyValue: zSignMonthlyValueRollupContract.optional(),
});

export type SignRenewalBriefInput = {
    language?: 'vi' | 'en' | undefined;
  };
export const zSignRenewalBriefInput: z.ZodType<SignRenewalBriefInput, SignRenewalBriefInput> = z.strictObject({
  language: z.enum(['vi', 'en']).optional(),
});

export type SignRenewalBriefResult = {
  ai: 'used' | 'off' | 'budget' | 'busy' | 'failed';
  source: 'ai' | 'deterministic';
  tainted: true;
  proposedByAi: boolean;
  lines: string[];
  language: 'vi' | 'en';
};
export const zSignRenewalBriefResult: z.ZodType<SignRenewalBriefResult, SignRenewalBriefResult> =
  z.strictObject({
    ai: z.enum(['used', 'off', 'budget', 'busy', 'failed']),
    source: z.enum(['ai', 'deterministic']),
    tainted: z.literal(true),
    proposedByAi: z.boolean(),
    lines: z.array(z.string()).min(1).max(3),
    language: z.enum(['vi', 'en']),
  });

export const SIGN_OBLIGATION_VISION_MAX_PAGES = 3;
export const SIGN_OBLIGATION_VISION_MAX_DIM_PX = 1280;
export const SIGN_OBLIGATION_VISION_MAX_IMAGE_BYTES = 350 * 1024;
export const SIGN_OBLIGATION_VISION_MAX_BASE64_CHARS = 480_000;

export interface SignObligationVisionPageInput {
  page: number;
  mediaType: 'image/png' | 'image/jpeg';
  dataBase64: string;
  widthPx: number;
  heightPx: number;
}

export const zSignObligationVisionPage: z.ZodType<
  SignObligationVisionPageInput,
  SignObligationVisionPageInput
> = z.strictObject({
  page: z.number().int().min(1).max(SIGN_MAX_PAGES),
  mediaType: z.enum(['image/png', 'image/jpeg']),
  dataBase64: z.string().min(16).max(SIGN_OBLIGATION_VISION_MAX_BASE64_CHARS),
  widthPx: z.number().int().min(1).max(SIGN_OBLIGATION_VISION_MAX_DIM_PX),
  heightPx: z.number().int().min(1).max(SIGN_OBLIGATION_VISION_MAX_DIM_PX),
});

export const zSignObligationExtractInput = z.strictObject({
  envelopeId: zId,
  pages: z
    .array(z.strictObject({ page: z.number().int().min(1).max(SIGN_MAX_PAGES), text: z.string().max(250_000) }))
    .max(SIGN_MAX_PAGES)
    .optional(),
  visionPages: z.array(zSignObligationVisionPage).max(SIGN_OBLIGATION_VISION_MAX_PAGES).optional(),
});

export type ZSignObligationExtractResultShape = {
    ai: SignObligationAiOutcome;
    status: 'proposed' | 'confirmed' | 'off' | 'budget' | 'busy' | 'not_ready' | 'not_completed' | 'no_text' | 'empty' | 'failed';
    obligation: SignEnvelopeObligationRecordContract | null;
  };
export const zSignObligationExtractResult: z.ZodType<ZSignObligationExtractResultShape, ZSignObligationExtractResultShape> = z.strictObject({
  ai: zSignObligationAiOutcome,
  status: z.enum([
    'proposed',
    'confirmed',
    'off',
    'budget',
    'busy',
    'not_ready',
    'not_completed',
    'no_text',
    'empty',
    'failed',
  ]),
  obligation: zSignEnvelopeObligationRecord.nullable(),
});

export const zSignObligationItemInput = z.strictObject({
  id: z.string().trim().min(1).max(80).optional(),
  title: z.string().trim().min(1).max(300),
  dueDate: zSignObligationDate.nullable().optional(),
  status: zSignObligationItemStatus.default('pending'),
  pageNumber: z.number().int().min(1).max(SIGN_MAX_PAGES).nullable().optional(),
  quoteExcerpt: z.string().trim().max(1000).nullable().optional(),
  proposedByAi: z.boolean().optional(),
});

export const zSignObligationUpsertInput = z.strictObject({
  envelopeId: zId,
  counterpartyName: z.string().trim().min(1).max(300).nullable().optional(),
  counterpartyTaxCode: z.string().trim().max(32).nullable().optional(),
  effectiveDate: zSignObligationDate.nullable().optional(),
  expiryDate: zSignObligationDate.nullable().optional(),
  renewalNoticeDays: z.number().int().min(0).max(365).nullable().optional(),
  autoRenew: z.boolean().default(false),
  contractValue: z.string().trim().max(64).nullable().optional(),
  currency: zSignCurrencyCode.default('VND'),
  obligations: z.array(zSignObligationItemInput).max(50).default([]),
  idempotencyKey: zId.optional(),
});

export const zSignObligationBatchConfirmItem = z.strictObject({
  envelopeId: zId,
  counterpartyName: z.string().trim().min(1).max(300).nullable().optional(),
  counterpartyTaxCode: z.string().trim().max(32).nullable().optional(),
  effectiveDate: zSignObligationDate.nullable().optional(),
  expiryDate: zSignObligationDate.nullable().optional(),
  renewalNoticeDays: z.number().int().min(0).max(365).nullable().optional(),
  autoRenew: z.boolean().default(false),
  contractValue: z.string().trim().max(64).nullable().optional(),
  currency: zSignCurrencyCode.default('VND'),
  obligations: z.array(zSignObligationItemInput).max(50).default([]),
});

export const zSignObligationBatchConfirmInput = z.strictObject({
  items: z.array(zSignObligationBatchConfirmItem).min(1).max(SIGN_OBLIGATION_BATCH_CONFIRM_MAX),
  idempotencyKey: zId.optional(),
});

export type SignObligationBatchConfirmResult = {
  confirmedCount: number;
  obligations: SignEnvelopeObligationRecordContract[];
};
export const zSignObligationBatchConfirmResult: z.ZodType<
  SignObligationBatchConfirmResult,
  SignObligationBatchConfirmResult
> = z.strictObject({
  confirmedCount: z.number().int().min(0).max(SIGN_OBLIGATION_BATCH_CONFIRM_MAX),
  obligations: z.array(zSignEnvelopeObligationRecord),
});

export type SignObligationPendingProposalsListInput = {
  limit?: number | undefined;
  sourceKind?: (typeof SIGN_SOURCE_KINDS)[number] | undefined;
};
export const zSignObligationPendingProposalsListInput: z.ZodType<
  SignObligationPendingProposalsListInput,
  SignObligationPendingProposalsListInput
> = z.strictObject({
  limit: z.number().int().min(1).max(100).optional(),
  sourceKind: zSignSourceKind.optional(),
});

export type SignObligationPendingProposalItem = {
  envelope: ZSignEnvelopeSummaryShape;
  obligation: SignEnvelopeObligationRecordContract;
};
export const zSignObligationPendingProposalItem: z.ZodType<
  SignObligationPendingProposalItem,
  SignObligationPendingProposalItem
> = z.strictObject({
  envelope: zSignEnvelopeSummary,
  obligation: zSignEnvelopeObligationRecord,
});

export type SignObligationPendingProposalsListResult = {
  items: SignObligationPendingProposalItem[];
  totalCount: number;
};
export const zSignObligationPendingProposalsListResult: z.ZodType<
  SignObligationPendingProposalsListResult,
  SignObligationPendingProposalsListResult
> = z.strictObject({
  items: z.array(zSignObligationPendingProposalItem),
  totalCount: z.number().int().min(0),
});

export const zSignObligationDismissInput = z.strictObject({
  envelopeId: zId,
  idempotencyKey: zId.optional(),
});

export type ZSignObligationDismissResultShape = {
    envelopeId: string;
    dismissed: boolean;
    obligation: SignEnvelopeObligationRecordContract | null;
  };
export const zSignObligationDismissResult: z.ZodType<ZSignObligationDismissResultShape, ZSignObligationDismissResultShape> = z.strictObject({
  envelopeId: zId,
  dismissed: z.boolean(),
  obligation: zSignEnvelopeObligationRecord.nullable(),
});

export const zSignObligationCompleteItemInput = z.strictObject({
  envelopeId: zId,
  itemId: z.string().trim().min(1).max(80),
  completed: z.boolean().default(true),
  idempotencyKey: zId.optional(),
});

// ---------------------------------------------------------------------------
// Slice 4a (#3817): Saved member signatures/initials and org stamps
// ---------------------------------------------------------------------------

export type SignMemberSignatureKind = z.infer<typeof zSignMemberSignatureKind>;
export type SignOrgStampKind = z.infer<typeof zSignOrgStampKind>;
export type SignOrgStampStatus = z.infer<typeof zSignOrgStampStatus>;

export type SignMemberSignatureRecord = {
    id: string;
    kind: SignMemberSignatureKind;
    signatureKind: (typeof SIGN_SIGNATURE_KINDS)[number];
    signatureTypedText: string | null;
    signaturePngBase64: string;
    imageSha256: string;
    widthPx: number;
    heightPx: number;
    createdAt: string;
    updatedAt: string;
  };
export const zSignMemberSignatureRecord: z.ZodType<SignMemberSignatureRecord, SignMemberSignatureRecord> = z.strictObject({
  id: zId,
  kind: zSignMemberSignatureKind,
  signatureKind: zSignSignatureKind,
  signatureTypedText: z.string().nullable(),
  signaturePngBase64: z.string(),
  imageSha256: z.string(),
  widthPx: z.number().int(),
  heightPx: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const zSignMemberSignatureListInput = z.strictObject({});
export type SignMemberSignatureListResult = {
    items: SignMemberSignatureRecord[];
  };
export const zSignMemberSignatureListResult: z.ZodType<SignMemberSignatureListResult, SignMemberSignatureListResult> = z.strictObject({
  items: z.array(zSignMemberSignatureRecord),
});

export type SignMemberSignatureUpsertInput = {
    kind: SignMemberSignatureKind;
    signatureKind: (typeof SIGN_SIGNATURE_KINDS)[number];
    signatureTypedText?: string | null | undefined;
    signaturePngBase64: string;
    idempotencyKey?: string | undefined;
  };
export const zSignMemberSignatureUpsertInput: z.ZodType<SignMemberSignatureUpsertInput, SignMemberSignatureUpsertInput> = z.strictObject({
  kind: zSignMemberSignatureKind,
  signatureKind: zSignSignatureKind,
  signatureTypedText: z.string().trim().min(1).max(200).nullable().optional(),
  signaturePngBase64: z.string().min(60).max(380_000),
  idempotencyKey: zId.optional(),
});

export type SignMemberSignatureUpsertResult = {
    id: string;
    kind: SignMemberSignatureKind;
    signatureKind: (typeof SIGN_SIGNATURE_KINDS)[number];
    imageSha256: string;
    widthPx: number;
    heightPx: number;
    updatedAt: string;
  };
export const zSignMemberSignatureUpsertResult: z.ZodType<SignMemberSignatureUpsertResult, SignMemberSignatureUpsertResult> = z.strictObject({
  id: zId,
  kind: zSignMemberSignatureKind,
  signatureKind: zSignSignatureKind,
  imageSha256: z.string(),
  widthPx: z.number().int(),
  heightPx: z.number().int(),
  updatedAt: z.string(),
});

export type SignMemberSignatureDeleteInput = {
    kind: SignMemberSignatureKind;
    idempotencyKey?: string | undefined;
  };
export const zSignMemberSignatureDeleteInput: z.ZodType<SignMemberSignatureDeleteInput, SignMemberSignatureDeleteInput> = z.strictObject({
  kind: zSignMemberSignatureKind,
  idempotencyKey: zId.optional(),
});

export type SignMemberSignatureDeleteResult = {
    deleted: boolean;
  };
export const zSignMemberSignatureDeleteResult: z.ZodType<SignMemberSignatureDeleteResult, SignMemberSignatureDeleteResult> = z.strictObject({
  deleted: z.boolean(),
});

export type SignOrgStampRecord = {
    id: string;
    name: string;
    stampKind: SignOrgStampKind;
    fileId: string | null;
    stampPngBase64: string;
    imageSha256: string;
    widthPx: number;
    heightPx: number;
    status: SignOrgStampStatus;
    archivedAt: string | null;
    createdBy: string;
    createdAt: string;
    updatedAt: string;
  };
export const zSignOrgStampRecord: z.ZodType<SignOrgStampRecord, SignOrgStampRecord> = z.strictObject({
  id: zId,
  name: z.string(),
  stampKind: zSignOrgStampKind,
  fileId: zId.nullable(),
  stampPngBase64: z.string(),
  imageSha256: z.string(),
  widthPx: z.number().int(),
  heightPx: z.number().int(),
  status: zSignOrgStampStatus,
  archivedAt: z.string().nullable(),
  createdBy: zId,
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type SignOrgStampListInput = {
    status?: SignOrgStampStatus | undefined;
  };
export const zSignOrgStampListInput: z.ZodType<SignOrgStampListInput, SignOrgStampListInput> = z.strictObject({
  status: zSignOrgStampStatus.optional(),
});

export type SignOrgStampListResult = {
    items: SignOrgStampRecord[];
    canManage: boolean;
  };
export const zSignOrgStampListResult: z.ZodType<SignOrgStampListResult, SignOrgStampListResult> = z.strictObject({
  items: z.array(zSignOrgStampRecord),
  canManage: z.boolean(),
});

export const zSignOrgStampCreateInput = z.strictObject({
  name: z.string().trim().min(1).max(120),
  stampKind: zSignOrgStampKind.default('company'),
  fileId: zId.nullable().optional(),
  stampPngBase64: z.string().min(60).max(380_000),
  idempotencyKey: zId.optional(),
});
export type SignOrgStampCreateInput = z.infer<typeof zSignOrgStampCreateInput>;

export type SignOrgStampCreateResult = {
    id: string;
    name: string;
    stampKind: SignOrgStampKind;
    fileId: string | null;
    imageSha256: string;
    widthPx: number;
    heightPx: number;
    status: SignOrgStampStatus;
    createdAt: string;
    updatedAt: string;
  };
export const zSignOrgStampCreateResult: z.ZodType<SignOrgStampCreateResult, SignOrgStampCreateResult> = z.strictObject({
  id: zId,
  name: z.string(),
  stampKind: zSignOrgStampKind,
  fileId: zId.nullable(),
  imageSha256: z.string(),
  widthPx: z.number().int(),
  heightPx: z.number().int(),
  status: zSignOrgStampStatus,
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type SignOrgStampArchiveInput = {
    stampId: string;
    idempotencyKey?: string | undefined;
  };
export const zSignOrgStampArchiveInput: z.ZodType<SignOrgStampArchiveInput, SignOrgStampArchiveInput> = z.strictObject({
  stampId: zId,
  idempotencyKey: zId.optional(),
});

export type SignOrgStampArchiveResult = {
    stampId: string;
    status: 'archived';
    archivedAt: string;
  };
export const zSignOrgStampArchiveResult: z.ZodType<SignOrgStampArchiveResult, SignOrgStampArchiveResult> = z.strictObject({
  stampId: zId,
  status: z.literal('archived'),
  archivedAt: z.string(),
});

// ---------------------------------------------------------------------------
// Slice 5a (#4439): Permission-scoped Contract Vault search & metered Vy Q&A
// ---------------------------------------------------------------------------

export const SIGN_VAULT_CANDIDATES_MAX = 20;
export const SIGN_VAULT_CITATIONS_MAX = 8;
export const SIGN_VAULT_SNIPPET_MAX_CHARS = 1000;

export const SIGN_VAULT_SNIPPET_KINDS = [
  'title',
  'counterparty',
  'obligation',
  'clause',
  'summary',
  'shared_summary',
  'page_text',
  'playbook',
] as const;
export type SignVaultSnippetKind = (typeof SIGN_VAULT_SNIPPET_KINDS)[number];
export const zSignVaultSnippetKind = z.enum(SIGN_VAULT_SNIPPET_KINDS);

export const SIGN_VAULT_AI_OUTCOMES = [
  'used',
  'off',
  'budget',
  'busy',
  'no_matches',
  'empty',
  'failed',
] as const;
export type SignVaultAiOutcome = (typeof SIGN_VAULT_AI_OUTCOMES)[number];
export const zSignVaultAiOutcome = z.enum(SIGN_VAULT_AI_OUTCOMES);

export type SignVaultMatchSnippet = {
  kind: SignVaultSnippetKind;
  pageNumber: number | null;
  docIndex?: number | null | undefined;
  docPageNumber?: number | null | undefined;
  excerpt: string;
};
export const zSignVaultMatchSnippet: z.ZodType<SignVaultMatchSnippet, SignVaultMatchSnippet> =
  z.strictObject({
    kind: zSignVaultSnippetKind,
    pageNumber: z.number().int().min(1).max(SIGN_MAX_PAGES).nullable(),
    docIndex: z.number().int().min(1).max(SIGN_MAX_PACKET_DOCS).nullable().optional(),
    docPageNumber: z.number().int().min(1).max(SIGN_MAX_PAGES).nullable().optional(),
    excerpt: z.string().min(1).max(SIGN_VAULT_SNIPPET_MAX_CHARS),
  });

export type SignVaultMatchItem = {
  envelopeId: string;
  title: string;
  status: (typeof SIGN_ENVELOPE_STATUSES)[number];
  sourceKind: (typeof SIGN_SOURCE_KINDS)[number];
  pageCount: number | null;
  completedAt: string | null;
  updatedAt: string;
  counterpartyName: string | null;
  counterpartyTaxCode?: string | null | undefined;
  effectiveDate: string | null;
  expiryDate: string | null;
  renewalNoticeDays: number | null;
  autoRenew: boolean;
  contractValue: string | null;
  currency: string | null;
  score: number;
  snippets: SignVaultMatchSnippet[];
};
export const zSignVaultMatchItem: z.ZodType<SignVaultMatchItem, SignVaultMatchItem> = z.strictObject({
  envelopeId: zId,
  title: z.string(),
  status: zSignEnvelopeStatus,
  sourceKind: zSignSourceKind,
  pageCount: z.number().int().nullable(),
  completedAt: z.string().nullable(),
  updatedAt: z.string(),
  counterpartyName: z.string().nullable(),
  counterpartyTaxCode: zSignObligationTaxCode.nullable().optional(),
  effectiveDate: zSignObligationDate.nullable(),
  expiryDate: zSignObligationDate.nullable(),
  renewalNoticeDays: z.number().int().nullable(),
  autoRenew: z.boolean(),
  contractValue: z.string().nullable(),
  currency: z.string().nullable(),
  score: z.number().int().min(0),
  snippets: z.array(zSignVaultMatchSnippet).max(6),
});

export const zSignVaultSearchInput = z.strictObject({
  question: z.string().trim().min(1).max(500),
  status: zSignEnvelopeStatus.optional(),
  limit: z.number().int().min(1).max(SIGN_VAULT_CANDIDATES_MAX).default(SIGN_VAULT_CANDIDATES_MAX),
});
export type SignVaultSearchInput = z.infer<typeof zSignVaultSearchInput>;

export type SignVaultSearchResult = {
  items: SignVaultMatchItem[];
};
export const zSignVaultSearchResult: z.ZodType<SignVaultSearchResult, SignVaultSearchResult> =
  z.strictObject({
    items: z.array(zSignVaultMatchItem).max(SIGN_VAULT_CANDIDATES_MAX),
  });

export type SignVaultCitation = {
  envelopeId: string;
  envelopeTitle: string;
  pageNumber: number | null;
  quoteExcerpt: string;
};
export const zSignVaultCitation: z.ZodType<SignVaultCitation, SignVaultCitation> = z.strictObject({
  envelopeId: zId,
  envelopeTitle: z.string().min(1).max(300),
  pageNumber: z.number().int().min(1).max(SIGN_MAX_PAGES).nullable(),
  quoteExcerpt: z.string().min(1).max(SIGN_VAULT_SNIPPET_MAX_CHARS),
});

export type SignVaultAiSummary = {
  answer: string;
  proposedByAi: true;
  citations: SignVaultCitation[];
};
export const zSignVaultAiSummary: z.ZodType<SignVaultAiSummary, SignVaultAiSummary> = z.strictObject({
  answer: z.string().min(1).max(2000),
  proposedByAi: z.literal(true),
  citations: z.array(zSignVaultCitation).min(1).max(SIGN_VAULT_CITATIONS_MAX),
});

export const zSignVaultAskInput = z.strictObject({
  question: z.string().trim().min(1).max(500),
  status: zSignEnvelopeStatus.optional(),
  limit: z.number().int().min(1).max(SIGN_VAULT_CANDIDATES_MAX).default(12),
});
export type SignVaultAskInput = z.infer<typeof zSignVaultAskInput>;

export type SignVaultAskResult = {
  ai: SignVaultAiOutcome;
  items: SignVaultMatchItem[];
  summary: SignVaultAiSummary | null;
};
export const zSignVaultAskResult: z.ZodType<SignVaultAskResult, SignVaultAskResult> = z.strictObject({
  ai: zSignVaultAiOutcome,
  items: z.array(zSignVaultMatchItem).max(SIGN_VAULT_CANDIDATES_MAX),
  summary: zSignVaultAiSummary.nullable(),
});

export const zSignVaultPortfolioSummaryInput = z.strictObject({});
export type SignVaultPortfolioSummaryInput = z.infer<typeof zSignVaultPortfolioSummaryInput>;

export type SignVaultCurrencyAmount = {
  currency: string;
  amount: string;
  contractCount: number;
};
export const zSignVaultCurrencyAmount: z.ZodType<SignVaultCurrencyAmount, SignVaultCurrencyAmount> =
  z.strictObject({
    currency: zSignCurrencyCode,
    amount: z.string(),
    contractCount: z.number().int().min(0),
  });

export type SignVaultExpiryBucket = {
  count: number;
  valuesByCurrency: SignVaultCurrencyAmount[];
};
export const zSignVaultExpiryBucket: z.ZodType<SignVaultExpiryBucket, SignVaultExpiryBucket> =
  z.strictObject({
    count: z.number().int().min(0),
    valuesByCurrency: z.array(zSignVaultCurrencyAmount),
  });

export type SignVaultPortfolioCurrencySummary = {
  currency: string;
  totalValue: string;
  activeValue: string;
  completedValue: string;
  totalCount: number;
  activeCount: number;
  completedCount: number;
};
export const zSignVaultPortfolioCurrencySummary: z.ZodType<
  SignVaultPortfolioCurrencySummary,
  SignVaultPortfolioCurrencySummary
> = z.strictObject({
  currency: zSignCurrencyCode,
  totalValue: z.string(),
  activeValue: z.string(),
  completedValue: z.string(),
  totalCount: z.number().int().min(0),
  activeCount: z.number().int().min(0),
  completedCount: z.number().int().min(0),
});

export type SignVaultPortfolioSummaryResult = {
  asOfDate: string;
  totalEnvelopes: number;
  statusCounts: {
    activeCount: number;
    completedCount: number;
    draftCount: number;
    closedCount: number;
  };
  currencyTotals: SignVaultPortfolioCurrencySummary[];
  expiring: {
    overdueExpired: SignVaultExpiryBucket;
    within30Days: SignVaultExpiryBucket;
    within60Days: SignVaultExpiryBucket;
    within90Days: SignVaultExpiryBucket;
  };
  risks: {
    playbookOpenRiskEnvelopes: number;
    playbookFailFindings: number;
    playbookWarnFindings: number;
    kycPendingCount: number;
    kycMismatchCount: number;
    kycNeedsReviewCount: number;
  };
};
export const zSignVaultPortfolioSummaryResult: z.ZodType<
  SignVaultPortfolioSummaryResult,
  SignVaultPortfolioSummaryResult
> = z.strictObject({
  asOfDate: zSignObligationDate,
  totalEnvelopes: z.number().int().min(0),
  statusCounts: z.strictObject({
    activeCount: z.number().int().min(0),
    completedCount: z.number().int().min(0),
    draftCount: z.number().int().min(0),
    closedCount: z.number().int().min(0),
  }),
  currencyTotals: z.array(zSignVaultPortfolioCurrencySummary),
  expiring: z.strictObject({
    overdueExpired: zSignVaultExpiryBucket,
    within30Days: zSignVaultExpiryBucket,
    within60Days: zSignVaultExpiryBucket,
    within90Days: zSignVaultExpiryBucket,
  }),
  risks: z.strictObject({
    playbookOpenRiskEnvelopes: z.number().int().min(0),
    playbookFailFindings: z.number().int().min(0),
    playbookWarnFindings: z.number().int().min(0),
    kycPendingCount: z.number().int().min(0),
    kycMismatchCount: z.number().int().min(0),
    kycNeedsReviewCount: z.number().int().min(0),
  }),
});

// ---------------------------------------------------------------------------
// Slice 5b (#4440): Signed HMAC outbound webhooks, dual-secret rotation, and safe-metadata delivery logs
// ---------------------------------------------------------------------------
export const SIGN_MAX_WEBHOOKS = 20;

export const SIGN_WEBHOOK_EVENT_TYPES = [
  'sign.envelope.sent',
  'sign.signer.signed',
  'sign.envelope.completed',
  'sign.envelope.declined',
  'sign.envelope.expired',
] as const;
export type SignWebhookEventType = (typeof SIGN_WEBHOOK_EVENT_TYPES)[number];
export const zSignWebhookEventType = z.enum(SIGN_WEBHOOK_EVENT_TYPES);

export const SIGN_WEBHOOK_DELIVERY_EVENT_TYPES = [...SIGN_WEBHOOK_EVENT_TYPES, 'ping'] as const;
export type SignWebhookDeliveryEventType = (typeof SIGN_WEBHOOK_DELIVERY_EVENT_TYPES)[number];
export const zSignWebhookDeliveryEventType = z.enum(SIGN_WEBHOOK_DELIVERY_EVENT_TYPES);

export const SIGN_WEBHOOK_DELIVERY_STATUSES = ['queued', 'sent', 'failed', 'dropped'] as const;
export type SignWebhookDeliveryStatus = (typeof SIGN_WEBHOOK_DELIVERY_STATUSES)[number];
export const zSignWebhookDeliveryStatus = z.enum(SIGN_WEBHOOK_DELIVERY_STATUSES);

export const SIGN_WEBHOOK_LAST_STATUSES = ['sent', 'failed'] as const;
export type SignWebhookLastStatus = (typeof SIGN_WEBHOOK_LAST_STATUSES)[number];
export const zSignWebhookLastStatus = z.enum(SIGN_WEBHOOK_LAST_STATUSES);

export const SIGN_WEBHOOK_PAUSED_REASONS = ['failing'] as const;
export type SignWebhookPausedReason = (typeof SIGN_WEBHOOK_PAUSED_REASONS)[number];
export const zSignWebhookPausedReason = z.enum(SIGN_WEBHOOK_PAUSED_REASONS);

export const SIGN_WEBHOOK_PAYLOAD_ENVELOPE_STATUSES = [
  'sent',
  'in_progress',
  'completed',
  'declined',
  'expired',
] as const;

const zWebhookInstant = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/);
const zWebhookHint = z.string().regex(/^whk_[0-9a-f]{8}$/);
const zWebhookSignerRole = z.enum(['signer', 'approver']);
const zWebhookSha256 = z.string().regex(/^[0-9a-f]{64}$/);

export type ZSignWebhookPingPayloadShape = {
    eventId: string;
    eventType: 'ping';
    occurredAt: string;
    orgId: string;
    status: 'ok';
  };
export const zSignWebhookPingPayload: z.ZodType<ZSignWebhookPingPayloadShape, ZSignWebhookPingPayloadShape> = z.strictObject({
  eventId: zId,
  eventType: z.literal('ping'),
  occurredAt: zWebhookInstant,
  orgId: zId,
  status: z.literal('ok'),
});

export type ZSignWebhookEnvelopePayloadShape = {
    eventId: string;
    eventType: (typeof SIGN_WEBHOOK_EVENT_TYPES)[number];
    occurredAt: string;
    orgId: string;
    envelopeId: string;
    status: (typeof SIGN_WEBHOOK_PAYLOAD_ENVELOPE_STATUSES)[number];
    signerId?: string | undefined;
    signerRole?: 'signer' | 'approver' | undefined;
    signedAt?: string | undefined;
    completedAt?: string | undefined;
    certificateCode?: string | undefined;
    sealedSha256?: string | undefined;
  };
export const zSignWebhookEnvelopePayload: z.ZodType<ZSignWebhookEnvelopePayloadShape, ZSignWebhookEnvelopePayloadShape> = z.strictObject({
  eventId: zId,
  eventType: zSignWebhookEventType,
  occurredAt: zWebhookInstant,
  orgId: zId,
  envelopeId: zId,
  status: z.enum(SIGN_WEBHOOK_PAYLOAD_ENVELOPE_STATUSES),
  signerId: zId.optional(),
  signerRole: zWebhookSignerRole.optional(),
  signedAt: zWebhookInstant.optional(),
  completedAt: zWebhookInstant.optional(),
  certificateCode: z.string().min(1).max(64).optional(),
  sealedSha256: zWebhookSha256.optional(),
});

export const zSignWebhookPayload = z.union([zSignWebhookPingPayload, zSignWebhookEnvelopePayload]);
export type SignWebhookPayload = z.infer<typeof zSignWebhookPayload>;

// Rebuilds a validated webhook payload in canonical key order so signed bytes never depend on caller object order
// and no PDF, signing token, OTP, document title, email, or phone can ever ride in any field (#4440).
export function signWebhookPayload(input: unknown): SignWebhookPayload {
  const parsed = zSignWebhookPayload.parse(input);
  if (parsed.eventType === 'ping') {
    return {
      eventId: parsed.eventId,
      eventType: 'ping',
      occurredAt: parsed.occurredAt,
      orgId: parsed.orgId,
      status: 'ok',
    };
  }
  return {
    eventId: parsed.eventId,
    eventType: parsed.eventType,
    occurredAt: parsed.occurredAt,
    orgId: parsed.orgId,
    envelopeId: parsed.envelopeId,
    status: parsed.status,
    ...(parsed.signerId !== undefined ? { signerId: parsed.signerId } : {}),
    ...(parsed.signerRole !== undefined ? { signerRole: parsed.signerRole } : {}),
    ...(parsed.signedAt !== undefined ? { signedAt: parsed.signedAt } : {}),
    ...(parsed.completedAt !== undefined ? { completedAt: parsed.completedAt } : {}),
    ...(parsed.certificateCode !== undefined ? { certificateCode: parsed.certificateCode } : {}),
    ...(parsed.sealedSha256 !== undefined ? { sealedSha256: parsed.sealedSha256 } : {}),
  };
}

export function signWebhookBody(input: unknown): string {
  return JSON.stringify(signWebhookPayload(input));
}

export type SignWebhookSealedCredential = {
    keyId: string;
    secretEnvelope: string;
    secretHint: string;
  };
export const zSignWebhookSealedCredential: z.ZodType<SignWebhookSealedCredential, SignWebhookSealedCredential> = z.strictObject({
  keyId: z.string().min(1).max(128),
  secretEnvelope: z.string().min(16).max(16_384),
  secretHint: zWebhookHint,
});

export type SignWebhookRecord = {
  id: string;
  url: string;
  events: SignWebhookEventType[];
  enabled: boolean;
  secretHint: string;
  previousExpiresAt: string | null;
  consecutiveFailures: number;
  failingSince: string | null;
  pausedReason: SignWebhookPausedReason | null;
  lastDeliveryAt: string | null;
  lastStatus: SignWebhookLastStatus | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
};
export const zSignWebhookRecord: z.ZodType<SignWebhookRecord, SignWebhookRecord> = z.strictObject({
  id: zId,
  url: z.string(),
  events: z.array(zSignWebhookEventType),
  enabled: z.boolean(),
  secretHint: z.string(),
  previousExpiresAt: z.string().nullable(),
  consecutiveFailures: z.number().int().min(0),
  failingSince: z.string().nullable(),
  pausedReason: zSignWebhookPausedReason.nullable(),
  lastDeliveryAt: z.string().nullable(),
  lastStatus: zSignWebhookLastStatus.nullable(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const zSignWebhookListInput = z.strictObject({});
export type SignWebhookListInput = z.infer<typeof zSignWebhookListInput>;

export type SignWebhookListResult = {
  items: SignWebhookRecord[];
  brokerAvailable: boolean;
};
export const zSignWebhookListResult: z.ZodType<SignWebhookListResult, SignWebhookListResult> =
  z.strictObject({
    items: z.array(zSignWebhookRecord),
    brokerAvailable: z.boolean(),
  });

export const zSignWebhookCreateInput = z.strictObject({
  url: zMcpWakeUrl,
  events: z.array(zSignWebhookEventType).min(1).max(SIGN_WEBHOOK_EVENT_TYPES.length),
  enabled: z.boolean().default(true),
});
export type SignWebhookCreateInput = z.infer<typeof zSignWebhookCreateInput>;

export const zSignWebhookCreateCommandInput = z.strictObject({
  id: zId,
  url: zMcpWakeUrl,
  events: z.array(zSignWebhookEventType).min(1).max(SIGN_WEBHOOK_EVENT_TYPES.length),
  enabled: z.boolean().default(true),
  keyId: z.string().min(1).max(128),
  secretEnvelope: z.string().min(16).max(16_384),
  secretHint: zWebhookHint,
});
export type SignWebhookCreateCommandInput = z.infer<typeof zSignWebhookCreateCommandInput>;

export type SignWebhookWithSecretResult = {
  webhook: SignWebhookRecord;
  secret: string | null;
};
export const zSignWebhookWithSecretResult: z.ZodType<
  SignWebhookWithSecretResult,
  SignWebhookWithSecretResult
> = z.strictObject({
  webhook: zSignWebhookRecord,
  secret: z.string().nullable(),
});

export const zSignWebhookUpdateInput = z.strictObject({
  webhookId: zId,
  url: zMcpWakeUrl,
  events: z.array(zSignWebhookEventType).min(1).max(SIGN_WEBHOOK_EVENT_TYPES.length),
  enabled: z.boolean(),
  idempotencyKey: zId.optional(),
});
export type SignWebhookUpdateInput = z.infer<typeof zSignWebhookUpdateInput>;

export type SignWebhookRotateSecretInput = {
    webhookId: string;
  };
export const zSignWebhookRotateSecretInput: z.ZodType<SignWebhookRotateSecretInput, SignWebhookRotateSecretInput> = z.strictObject({
  webhookId: zId,
});

export type SignWebhookRotateSecretCommandInput = {
    webhookId: string;
    keyId: string;
    secretEnvelope: string;
    secretHint: string;
  };
export const zSignWebhookRotateSecretCommandInput: z.ZodType<SignWebhookRotateSecretCommandInput, SignWebhookRotateSecretCommandInput> = z.strictObject({
  webhookId: zId,
  keyId: z.string().min(1).max(128),
  secretEnvelope: z.string().min(16).max(16_384),
  secretHint: zWebhookHint,
});

export const zSignWebhookDeleteInput = z.strictObject({
  webhookId: zId,
  idempotencyKey: zId.optional(),
});
export type SignWebhookDeleteInput = z.infer<typeof zSignWebhookDeleteInput>;

export type SignWebhookDeleteResult = {
    webhookId: string;
    deleted: boolean;
  };
export const zSignWebhookDeleteResult: z.ZodType<SignWebhookDeleteResult, SignWebhookDeleteResult> = z.strictObject({
  webhookId: zId,
  deleted: z.boolean(),
});

export const zSignWebhookPingInput = z.strictObject({
  webhookId: zId,
  idempotencyKey: zId.optional(),
});
export type SignWebhookPingInput = z.infer<typeof zSignWebhookPingInput>;

export type SignWebhookPingResult = {
    deliveryId: string;
    webhookId: string;
    eventType: 'ping';
    status: 'queued';
    createdAt: string;
  };
export const zSignWebhookPingResult: z.ZodType<SignWebhookPingResult, SignWebhookPingResult> = z.strictObject({
  deliveryId: zId,
  webhookId: zId,
  eventType: z.literal('ping'),
  status: z.literal('queued'),
  createdAt: z.string(),
});

export const zSignWebhookDeliveriesInput = z.strictObject({
  webhookId: zId.optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type SignWebhookDeliveriesInput = z.infer<typeof zSignWebhookDeliveriesInput>;

export type SignWebhookDeliveryRecord = {
  id: string;
  webhookId: string;
  envelopeId: string | null;
  eventType: SignWebhookDeliveryEventType;
  status: SignWebhookDeliveryStatus;
  attempts: number;
  lastCode: number | null;
  handedAt: string | null;
  sentAt: string | null;
  createdAt: string;
  payload: SignWebhookPayload | null;
};
export const zSignWebhookDeliveryRecord: z.ZodType<
  SignWebhookDeliveryRecord,
  SignWebhookDeliveryRecord
> = z.strictObject({
  id: zId,
  webhookId: zId,
  envelopeId: zId.nullable(),
  eventType: zSignWebhookDeliveryEventType,
  status: zSignWebhookDeliveryStatus,
  attempts: z.number().int().min(0),
  lastCode: z.number().int().nullable(),
  handedAt: z.string().nullable(),
  sentAt: z.string().nullable(),
  createdAt: z.string(),
  payload: zSignWebhookPayload.nullable(),
});

export type SignWebhookDeliveriesResult = {
  items: SignWebhookDeliveryRecord[];
};
export const zSignWebhookDeliveriesResult: z.ZodType<
  SignWebhookDeliveriesResult,
  SignWebhookDeliveriesResult
> = z.strictObject({
  items: z.array(zSignWebhookDeliveryRecord),
});

// System-only worker queries & commands for sign-hook-sweep / sign-hook-deliver
export type ZSignHookEventRefShape = {
    id: string;
  };
export const zSignHookEventRef: z.ZodType<ZSignHookEventRefShape, ZSignHookEventRefShape> = z.strictObject({
  id: zId,
});
export type ZSignHookTargetRefShape = {
    webhookId: string;
  };
export const zSignHookTargetRef: z.ZodType<ZSignHookTargetRefShape, ZSignHookTargetRefShape> = z.strictObject({
  webhookId: zId,
});
export type ZSignHookRecordInputShape = {
    id: string;
    outcome: 'sent' | 'retry' | 'failed' | 'dropped' | 'expired';
    code?: number | undefined;
  };
export const zSignHookRecordInput: z.ZodType<ZSignHookRecordInputShape, ZSignHookRecordInputShape> = z.strictObject({
  id: zId,
  outcome: z.enum(['sent', 'retry', 'failed', 'dropped', 'expired']),
  code: z.number().int().min(100).max(599).optional(),
});
export interface SignHookDeliveryRow {
  id: string;
  webhookId: string;
  envelopeId: string | null;
  envelopeSourceKind: string | null;
  eventType: SignWebhookDeliveryEventType;
  payload: SignWebhookPayload | null;
  status: SignWebhookDeliveryStatus;
  attempts: number;
}
export interface SignHookTargetRow {
  id: string;
  url: string;
  sealed: { keyId: string; envelope: string };
  previous: { keyId: string; envelope: string } | null;
}

// ---------------------------------------------------------------------------
// Slice 95d / ADR-0069 (#9230): Post-seal independent hash anchoring contracts
// ---------------------------------------------------------------------------

export const SIGN_HASH_ANCHOR_KINDS = [
  'none',
  'opentimestamps',
  'rfc3161_tsa',
  'evm_json_rpc',
  'custom',
] as const;
export type SignHashAnchorKindContract = (typeof SIGN_HASH_ANCHOR_KINDS)[number];

export const SIGN_HASH_ANCHOR_RECEIPT_STATUSES = [
  'pending',
  'anchored',
  'failed',
  'skipped',
] as const;
export type SignHashAnchorReceiptStatusContract = (typeof SIGN_HASH_ANCHOR_RECEIPT_STATUSES)[number];

export type ZSignAnchorMerkleProofStepShape = {
  position: 'left' | 'right';
  siblingSha256: string;
};
export const zSignAnchorMerkleProofStep: z.ZodType<
  ZSignAnchorMerkleProofStepShape,
  ZSignAnchorMerkleProofStepShape
> = z.strictObject({
  position: z.enum(['left', 'right']),
  siblingSha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export type ZSignAnchorRecordInputShape = {
  envelopeId: string;
  sealedSha256: string;
  providerId: string;
  providerKind: SignHashAnchorKindContract;
  status: SignHashAnchorReceiptStatusContract;
  merkleRoot: string;
  merkleProof: ZSignAnchorMerkleProofStepShape[];
  txId?: string | null | undefined;
  blockRef?: string | null | undefined;
  explorerUrlTemplate?: string | null | undefined;
  anchoredAt?: string | null | undefined;
  errorMessage?: string | null | undefined;
  batchId?: string | null | undefined;
  incrementAttempt?: boolean | null | undefined;
};
export const zSignAnchorRecordInput: z.ZodType<ZSignAnchorRecordInputShape, ZSignAnchorRecordInputShape> =
  z.strictObject({
    envelopeId: zId,
    sealedSha256: z.string().regex(/^[0-9a-f]{64}$/),
    providerId: z.string().trim().min(1).max(64),
    providerKind: z.enum(SIGN_HASH_ANCHOR_KINDS),
    status: z.enum(SIGN_HASH_ANCHOR_RECEIPT_STATUSES),
    merkleRoot: z.string().regex(/^[0-9a-f]{64}$/),
    merkleProof: z.array(zSignAnchorMerkleProofStep).max(64),
    txId: z.string().trim().min(1).max(256).nullable().optional(),
    blockRef: z.string().trim().min(1).max(256).nullable().optional(),
    explorerUrlTemplate: z.string().trim().min(1).max(500).nullable().optional(),
    anchoredAt: z.string().trim().min(1).max(64).nullable().optional(),
    errorMessage: z.string().trim().min(1).max(500).nullable().optional(),
    batchId: zId.nullable().optional(),
    incrementAttempt: z.boolean().nullable().optional(),
  });
export type SignAnchorRecordInput = z.infer<typeof zSignAnchorRecordInput>;

export interface SignAnchorRecordResult {
  envelopeId: string;
  status: SignHashAnchorReceiptStatusContract;
  recorded: boolean;
}

// ---------------------------------------------------------------------------
// Slice 5d (#4442): SME contract playbook checklist and cited redline suggestions
// ---------------------------------------------------------------------------

export const SIGN_PLAYBOOK_SEVERITIES = ['info', 'warn', 'critical'] as const;
export const zSignPlaybookSeverity = z.enum(SIGN_PLAYBOOK_SEVERITIES);
export type SignPlaybookSeverityContract = z.infer<typeof zSignPlaybookSeverity>;

export const SIGN_PLAYBOOK_MODES = ['ai', 'deterministic', 'manual'] as const;
export const zSignPlaybookMode = z.enum(SIGN_PLAYBOOK_MODES);
export type SignPlaybookModeContract = z.infer<typeof zSignPlaybookMode>;

export const SIGN_PLAYBOOK_VERDICTS = ['pass', 'warn', 'fail', 'unknown'] as const;
export const zSignPlaybookVerdict = z.enum(SIGN_PLAYBOOK_VERDICTS);
export type SignPlaybookVerdictContract = z.infer<typeof zSignPlaybookVerdict>;

export const SIGN_PLAYBOOK_MAX_TOTAL_CHARS = 750_000;

export const SIGN_PLAYBOOK_AI_OUTCOMES = [
  'used',
  'off',
  'budget',
  'busy',
  'not_ready',
  'no_text',
  'no_rules',
  'empty',
  'failed',
] as const;
export const zSignPlaybookAiOutcome = z.enum(SIGN_PLAYBOOK_AI_OUTCOMES);
export type SignPlaybookAiOutcome = z.infer<typeof zSignPlaybookAiOutcome>;

export type SignPlaybookRuleRecord = {
    id: string;
    title: string;
    guidance: string;
    severity: SignPlaybookSeverityContract;
    matchKeywords: string[];
    active: boolean;
    isDefault: boolean;
    createdBy: string | null;
    createdAt: string;
    updatedAt: string;
  };
export const zSignPlaybookRuleRecord: z.ZodType<SignPlaybookRuleRecord, SignPlaybookRuleRecord> = z.strictObject({
  id: zId,
  title: z.string(),
  guidance: z.string(),
  severity: zSignPlaybookSeverity,
  matchKeywords: z.array(z.string()),
  active: z.boolean(),
  isDefault: z.boolean(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type SignPlaybookRulesListInput = {
    activeOnly?: boolean | undefined;
  };
export const zSignPlaybookRulesListInput: z.ZodType<SignPlaybookRulesListInput, SignPlaybookRulesListInput> = z.strictObject({
  activeOnly: z.boolean().optional(),
});

export type SignPlaybookRulesListResult = {
    items: SignPlaybookRuleRecord[];
    canManage: boolean;
    isSeeded: boolean;
  };
export const zSignPlaybookRulesListResult: z.ZodType<SignPlaybookRulesListResult, SignPlaybookRulesListResult> = z.strictObject({
  items: z.array(zSignPlaybookRuleRecord),
  canManage: z.boolean(),
  isSeeded: z.boolean(),
});

export const zSignPlaybookRuleUpsertInput = z.strictObject({
  ruleId: zId.optional(),
  title: z.string().trim().min(1).max(200),
  guidance: z.string().trim().min(1).max(2000),
  severity: zSignPlaybookSeverity.default('warn'),
  matchKeywords: z.array(z.string().trim().min(1).max(120)).max(25).default([]),
  active: z.boolean().default(true),
  idempotencyKey: zId.optional(),
});
export type SignPlaybookRuleUpsertInput = z.infer<typeof zSignPlaybookRuleUpsertInput>;

export const zSignPlaybookRuleDeleteInput = z.strictObject({
  ruleId: zId,
  idempotencyKey: zId.optional(),
});
export type SignPlaybookRuleDeleteInput = z.infer<typeof zSignPlaybookRuleDeleteInput>;

export type SignPlaybookRuleDeleteResult = {
    deleted: boolean;
  };
export const zSignPlaybookRuleDeleteResult: z.ZodType<SignPlaybookRuleDeleteResult, SignPlaybookRuleDeleteResult> = z.strictObject({
  deleted: z.boolean(),
});

export const zSignPlaybookSeedDefaultsInput = z.strictObject({
  idempotencyKey: zId.optional(),
});
export type SignPlaybookSeedDefaultsInput = z.infer<typeof zSignPlaybookSeedDefaultsInput>;

export type SignPlaybookFindingContract = {
  ruleId: string;
  ruleTitle: string;
  severity: SignPlaybookSeverityContract;
  verdict: SignPlaybookVerdictContract;
  rationale: string;
  pageNumber: number | null;
  quoteExcerpt: string | null;
  suggestedRedline: string | null;
  proposedByAi: boolean;
  manualNote: string | null;
  overriddenBy: string | null;
  overriddenAt: string | null;
};
export const zSignPlaybookFinding: z.ZodType<
  SignPlaybookFindingContract,
  SignPlaybookFindingContract
> = z.strictObject({
  ruleId: zId,
  ruleTitle: z.string(),
  severity: zSignPlaybookSeverity,
  verdict: zSignPlaybookVerdict,
  rationale: z.string(),
  pageNumber: z.number().int().min(1).max(SIGN_MAX_PAGES).nullable(),
  quoteExcerpt: z.string().nullable(),
  suggestedRedline: z.string().nullable(),
  proposedByAi: z.boolean(),
  manualNote: z.string().nullable(),
  overriddenBy: zId.nullable(),
  overriddenAt: z.string().nullable(),
});

export type SignEnvelopePlaybookCheckRecord = {
  id: string;
  envelopeId: string;
  sourceSha256: string;
  revision: string;
  isStale: boolean;
  mode: SignPlaybookModeContract;
  findings: SignPlaybookFindingContract[];
  promptVersion: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
};
export const zSignEnvelopePlaybookCheckRecord: z.ZodType<
  SignEnvelopePlaybookCheckRecord,
  SignEnvelopePlaybookCheckRecord
> = z.strictObject({
  id: zId,
  envelopeId: zId,
  sourceSha256: z.string(),
  revision: z.string(),
  isStale: z.boolean(),
  mode: zSignPlaybookMode,
  findings: z.array(zSignPlaybookFinding),
  promptVersion: z.string().nullable(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type SignPlaybookGetResult = {
  check: SignEnvelopePlaybookCheckRecord | null;
  canEdit: boolean;
  activeRulesCount: number;
};
export const zSignPlaybookGetResult: z.ZodType<SignPlaybookGetResult, SignPlaybookGetResult> =
  z.strictObject({
    check: zSignEnvelopePlaybookCheckRecord.nullable(),
    canEdit: z.boolean(),
    activeRulesCount: z.number().int().min(0),
  });

export const zSignPlaybookEvaluateInput = z.strictObject({
  envelopeId: zId,
  useAi: z.boolean().default(true),
  pages: z
    .array(z.strictObject({ page: z.number().int().min(1).max(SIGN_MAX_PAGES), text: z.string().max(250_000) }))
    .max(SIGN_MAX_PAGES)
    .refine(
      (pages) => pages.reduce((sum, item) => sum + item.text.length, 0) <= SIGN_PLAYBOOK_MAX_TOTAL_CHARS,
      `Total extracted text across all pages must not exceed ${SIGN_PLAYBOOK_MAX_TOTAL_CHARS} characters`,
    )
    .optional(),
  idempotencyKey: zId.optional(),
});
export type SignPlaybookEvaluateInput = z.infer<typeof zSignPlaybookEvaluateInput>;

export type SignPlaybookEvaluateResult = {
  ai: SignPlaybookAiOutcome;
  check: SignEnvelopePlaybookCheckRecord | null;
};
export const zSignPlaybookEvaluateResult: z.ZodType<
  SignPlaybookEvaluateResult,
  SignPlaybookEvaluateResult
> = z.strictObject({
  ai: zSignPlaybookAiOutcome,
  check: zSignEnvelopePlaybookCheckRecord.nullable(),
});

export const zSignPlaybookOverrideFindingInput = z.strictObject({
  envelopeId: zId,
  ruleId: zId,
  checkRevision: z.string().trim().min(1).max(128),
  verdict: zSignPlaybookVerdict,
  manualNote: z.string().trim().max(500).nullable().optional(),
  idempotencyKey: zId.optional(),
});
export type SignPlaybookOverrideFindingInput = z.infer<typeof zSignPlaybookOverrideFindingInput>;

// ---------------------------------------------------------------------------
// Slice 5e (#4443): Sender-side Signer KYC Attachment Verification Check
// ---------------------------------------------------------------------------

export const SIGN_KYC_CHECK_STATUSES = ['pending', 'matched', 'mismatch', 'needs_review'] as const;
export type SignKycCheckStatusContract = (typeof SIGN_KYC_CHECK_STATUSES)[number];
export const zSignKycCheckStatus = z.enum(SIGN_KYC_CHECK_STATUSES);

export const SIGN_KYC_CHECK_MODES = ['deterministic', 'ai', 'manual'] as const;
export type SignKycCheckModeContract = (typeof SIGN_KYC_CHECK_MODES)[number];
export const zSignKycCheckMode = z.enum(SIGN_KYC_CHECK_MODES);

export const SIGN_KYC_DOC_KINDS = ['cccd', 'dkkd', 'poa', 'other'] as const;
export type SignKycDocKindContract = (typeof SIGN_KYC_DOC_KINDS)[number];
export const zSignKycDocKind = z.enum(SIGN_KYC_DOC_KINDS);

export const SIGN_KYC_ITEM_STATUSES = ['matched', 'mismatch', 'needs_review'] as const;
export type SignKycItemStatusContract = (typeof SIGN_KYC_ITEM_STATUSES)[number];
export const zSignKycItemStatus = z.enum(SIGN_KYC_ITEM_STATUSES);

export const SIGN_KYC_FINDING_CATEGORIES = [
  'file_integrity',
  'tax_code',
  'national_id',
  'entity_name',
  'authorized_signer',
  'authority_scope',
  'validity_date',
] as const;
export type SignKycFindingCategoryContract = (typeof SIGN_KYC_FINDING_CATEGORIES)[number];
export const zSignKycFindingCategory = z.enum(SIGN_KYC_FINDING_CATEGORIES);

export const SIGN_KYC_AI_CATEGORIES = [
  'entity_name',
  'tax_code',
  'national_id',
  'authorized_signer',
  'authority_scope',
  'validity_date',
] as const;
export type SignKycAiCategoryContract = (typeof SIGN_KYC_AI_CATEGORIES)[number];
export const zSignKycAiCategory = z.enum(SIGN_KYC_AI_CATEGORIES);

export const SIGN_KYC_AI_OUTCOMES = [
  'used',
  'off',
  'budget',
  'busy',
  'not_ready',
  'no_text',
  'empty',
  'failed',
] as const;
export type SignKycAiOutcomeContract = (typeof SIGN_KYC_AI_OUTCOMES)[number];
export const zSignKycAiOutcome = z.enum(SIGN_KYC_AI_OUTCOMES);

export type SignKycDeterministicItemContract = {
  category: SignKycFindingCategoryContract;
  status: SignKycItemStatusContract;
  extractedValue: string | null;
  expectedValue: string | null;
  detail: string;
};
export const zSignKycDeterministicItem: z.ZodType<
  SignKycDeterministicItemContract,
  SignKycDeterministicItemContract
> = z.strictObject({
  category: zSignKycFindingCategory,
  status: zSignKycItemStatus,
  extractedValue: z.string().nullable(),
  expectedValue: z.string().nullable(),
  detail: z.string(),
});

export type SignKycAiDiscrepancyContract = {
  category: SignKycAiCategoryContract;
  assessment: 'match' | 'mismatch' | 'unclear';
  extractedValue: string | null;
  expectedValue: string | null;
  pageNumber: number;
  quoteExcerpt: string;
  explanation: string;
  proposedByAi: true;
};
export const zSignKycAiDiscrepancy: z.ZodType<
  SignKycAiDiscrepancyContract,
  SignKycAiDiscrepancyContract
> = z.strictObject({
  category: zSignKycAiCategory,
  assessment: z.enum(['match', 'mismatch', 'unclear']),
  extractedValue: z.string().nullable(),
  expectedValue: z.string().nullable(),
  pageNumber: z.number().int().min(1).max(SIGN_MAX_PAGES),
  quoteExcerpt: z.string(),
  explanation: z.string(),
  proposedByAi: z.literal(true),
});

export type SignKycAiProposalContract = {
  suggestedStatus: 'matched' | 'mismatch' | 'needs_review';
  summaryNote: string | null;
  documentKind?: SignKycDocKindContract | undefined;
  extractedSignerName?: string | null | undefined;
  maskedIdNumber?: string | null | undefined;
  findings: SignKycAiDiscrepancyContract[];
  promptVersion: string;
  proposedByAi: true;
};
export const zSignKycAiProposal: z.ZodType<SignKycAiProposalContract, SignKycAiProposalContract> =
  z.strictObject({
    suggestedStatus: z.enum(['matched', 'mismatch', 'needs_review']),
    summaryNote: z.string().nullable(),
    documentKind: zSignKycDocKind.optional(),
    extractedSignerName: z.string().nullable().optional(),
    maskedIdNumber: z.string().nullable().optional(),
    findings: z.array(zSignKycAiDiscrepancy),
    promptVersion: z.string(),
    proposedByAi: z.literal(true),
  });

export type SignKycFindingsContract = {
  documentKind: SignKycDocKindContract;
  mimeType: string;
  sizeBytes: number;
  sha256Verified: boolean;
  pageCount: number | null;
  inspectState: 'pending' | 'inspected' | 'image_metadata_only' | 'failed';
  inspectError: string | null;
  expectedSignerName: string | null;
  expectedEntityName: string | null;
  expectedTaxCode: string | null;
  extractedTaxCodes: string[];
  extractedNationalIds: string[];
  extractedTextPreview: string | null;
  extractedSignerName?: string | null | undefined;
  maskedIdNumber?: string | null | undefined;
  deterministicChecks: SignKycDeterministicItemContract[];
  aiProposal: SignKycAiProposalContract | null;
  manualNote: string | null;
};
export const zSignKycFindings: z.ZodType<SignKycFindingsContract, SignKycFindingsContract> =
  z.strictObject({
    documentKind: zSignKycDocKind,
    mimeType: z.string(),
    sizeBytes: z.number().int().min(0),
    sha256Verified: z.boolean(),
    pageCount: z.number().int().min(1).max(SIGN_MAX_PAGES).nullable(),
    inspectState: z.enum(['pending', 'inspected', 'image_metadata_only', 'failed']),
    inspectError: z.string().nullable(),
    expectedSignerName: z.string().nullable(),
    expectedEntityName: z.string().nullable(),
    expectedTaxCode: z.string().nullable(),
    extractedTaxCodes: z.array(z.string()),
    extractedNationalIds: z.array(z.string()),
    extractedTextPreview: z.string().nullable(),
    extractedSignerName: z.string().nullable().optional(),
    maskedIdNumber: z.string().nullable().optional(),
    deterministicChecks: z.array(zSignKycDeterministicItem),
    aiProposal: zSignKycAiProposal.nullable(),
    manualNote: z.string().nullable(),
  });

export type SignKycCheckRecordContract = {
  id: string;
  envelopeId: string;
  fieldId: string;
  fileId: string;
  fileSha256: string;
  status: SignKycCheckStatusContract;
  mode: SignKycCheckModeContract;
  findings: SignKycFindingsContract;
  checkedBy: string | null;
  checkedAt: string | null;
  createdAt: string;
  updatedAt: string;
};
export const zSignKycCheckRecord: z.ZodType<SignKycCheckRecordContract, SignKycCheckRecordContract> =
  z.strictObject({
    id: zId,
    envelopeId: zId,
    fieldId: zId,
    fileId: zId,
    fileSha256: z.string().regex(SIGN_SHA256_HEX_PATTERN),
    status: zSignKycCheckStatus,
    mode: zSignKycCheckMode,
    findings: zSignKycFindings,
    checkedBy: zId.nullable(),
    checkedAt: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  });

export type SignKycAttachmentSlotContract = {
  fieldId: string;
  signerId: string;
  signerName: string;
  signerEmail: string | null;
  signerRoleLabel: string;
  fieldLabel: string | null;
  fileId: string;
  filename: string;
  contentType: SignAttachmentContentType;
  sizeBytes: number;
  fileSha256: string;
  filledAt: string | null;
  obligationCounterpartyName: string | null;
  check: SignKycCheckRecordContract | null;
};
export const zSignKycAttachmentSlot: z.ZodType<
  SignKycAttachmentSlotContract,
  SignKycAttachmentSlotContract
> = z.strictObject({
  fieldId: zId,
  signerId: zId,
  signerName: z.string(),
  signerEmail: z.string().nullable(),
  signerRoleLabel: z.string(),
  fieldLabel: z.string().nullable(),
  fileId: zId,
  filename: z.string(),
  contentType: zSignAttachmentContentType,
  sizeBytes: z.number().int().min(0),
  fileSha256: z.string().regex(SIGN_SHA256_HEX_PATTERN),
  filledAt: z.string().nullable(),
  obligationCounterpartyName: z.string().nullable(),
  check: zSignKycCheckRecord.nullable(),
});

export type SignKycListResultContract = {
  envelopeId: string;
  canWrite: boolean;
  items: SignKycAttachmentSlotContract[];
};
export const zSignKycListResult: z.ZodType<SignKycListResultContract, SignKycListResultContract> =
  z.strictObject({
    envelopeId: zId,
    canWrite: z.boolean(),
    items: z.array(zSignKycAttachmentSlot),
  });

export type ZSignKycPageTextInputShape = {
    page: number;
    text: string;
  };
export const zSignKycPageTextInput: z.ZodType<ZSignKycPageTextInputShape, ZSignKycPageTextInputShape> = z.strictObject({
  page: z.number().int().min(1).max(SIGN_MAX_PAGES),
  text: z.string().max(250_000),
});

export type SignKycRunDeterministicInput = {
    envelopeId: string;
    fieldId: string;
    expectedEntityName?: string | null | undefined;
    expectedTaxCode?: string | null | undefined;
    expectedSignerName?: string | null | undefined;
    idQrOrText?: string | undefined;
    attachmentPages?: ZSignKycPageTextInputShape[] | undefined;
    idempotencyKey?: string | undefined;
  };
export const zSignKycRunDeterministicInput: z.ZodType<SignKycRunDeterministicInput, SignKycRunDeterministicInput> = z.strictObject({
  envelopeId: zId,
  fieldId: zId,
  expectedEntityName: z.string().trim().max(300).nullable().optional(),
  expectedTaxCode: z.string().trim().max(32).nullable().optional(),
  expectedSignerName: z.string().trim().max(200).nullable().optional(),
  idQrOrText: z.string().max(1000).optional(),
  attachmentPages: z.array(zSignKycPageTextInput).max(SIGN_MAX_PAGES).optional(),
  idempotencyKey: zId.optional(),
});

// Lightweight R0 polling status for the live counter QR host modal (Slice 14a, #6955).
export type ZSignInPersonStatusInputShape = {
    envelopeId: string;
    signerId: string;
  };
export const zSignInPersonStatusInput: z.ZodType<ZSignInPersonStatusInputShape, ZSignInPersonStatusInputShape> = z.strictObject({
  envelopeId: zId,
  signerId: zId,
});

const zSignInPersonStatusUploadedAttachment = z.strictObject({
  fieldId: zId,
  label: z.string().nullable(),
  filename: z.string(),
  contentType: z.string(),
  sha256: z.string(),
  kycStatus: zSignKycCheckStatus.nullable(),
});

const zSignInPersonStatusNextSigner = z.strictObject({
  id: zId,
  name: z.string(),
  roleLabel: z.string(),
});

export type SignInPersonStatusOutput = {
  envelopeId: string;
  envelopeStatus: (typeof SIGN_ENVELOPE_STATUSES)[number];
  sealStatus: (typeof SIGN_SEAL_STATUSES)[number] | null;
  certificateCode: string | null;
  sourceKind: (typeof SIGN_SOURCE_KINDS)[number];
  signerId: string;
  signerName: string;
  signerStatus: (typeof SIGN_SIGNER_STATUSES)[number];
  viewedAt: string | null;
  signedAt: string | null;
  activeInPersonExpiresAt: string | null;
  uploadedAttachments: {
    fieldId: string;
    label: string | null;
    filename: string;
    contentType: string;
    sha256: string;
    kycStatus: SignKycCheckStatusContract | null;
  }[];
  nextDueSigner: {
    id: string;
    name: string;
    roleLabel: string;
  } | null;
};
export const zSignInPersonStatusOutput: z.ZodType<
  SignInPersonStatusOutput,
  SignInPersonStatusOutput
> = z.strictObject({
  envelopeId: zId,
  envelopeStatus: zSignEnvelopeStatus,
  sealStatus: zSignSealStatus.nullable(),
  certificateCode: z.string().nullable(),
  sourceKind: zSignSourceKind,
  signerId: zId,
  signerName: z.string(),
  signerStatus: zSignSignerStatus,
  viewedAt: z.string().nullable(),
  signedAt: z.string().nullable(),
  activeInPersonExpiresAt: z.string().nullable(),
  uploadedAttachments: z.array(zSignInPersonStatusUploadedAttachment),
  nextDueSigner: zSignInPersonStatusNextSigner.nullable(),
});

export type SignKycAnalyzeInput = {
    envelopeId: string;
    fieldId: string;
    expectedEntityName?: string | null | undefined;
    expectedTaxCode?: string | null | undefined;
    expectedSignerName?: string | null | undefined;
    attachmentPages?: ZSignKycPageTextInputShape[] | undefined;
  };
export const zSignKycAnalyzeInput: z.ZodType<SignKycAnalyzeInput, SignKycAnalyzeInput> = z.strictObject({
  envelopeId: zId,
  fieldId: zId,
  expectedEntityName: z.string().trim().max(300).nullable().optional(),
  expectedTaxCode: z.string().trim().max(32).nullable().optional(),
  expectedSignerName: z.string().trim().max(200).nullable().optional(),
  attachmentPages: z.array(zSignKycPageTextInput).max(SIGN_MAX_PAGES).optional(),
});

export type SignKycAnalyzeResult = {
  ai: SignKycAiOutcomeContract;
  status:
    | 'needs_review'
    | 'matched'
    | 'mismatch'
    | 'pending'
    | 'off'
    | 'budget'
    | 'busy'
    | 'not_ready'
    | 'no_text'
    | 'empty'
    | 'failed';
  check: SignKycCheckRecordContract | null;
};
export const zSignKycAnalyzeResult: z.ZodType<SignKycAnalyzeResult, SignKycAnalyzeResult> =
  z.strictObject({
    ai: zSignKycAiOutcome,
    status: z.enum([
      'needs_review',
      'matched',
      'mismatch',
      'pending',
      'off',
      'budget',
      'busy',
      'not_ready',
      'no_text',
      'empty',
      'failed',
    ]),
    check: zSignKycCheckRecord.nullable(),
  });

export type SignKycConfirmInput = {
    envelopeId: string;
    fieldId: string;
    status: 'matched' | 'mismatch' | 'needs_review';
    manualNote?: string | null | undefined;
    expectedEntityName?: string | null | undefined;
    expectedTaxCode?: string | null | undefined;
    expectedSignerName?: string | null | undefined;
    idempotencyKey?: string | undefined;
  };
export const zSignKycConfirmInput: z.ZodType<SignKycConfirmInput, SignKycConfirmInput> = z.strictObject({
  envelopeId: zId,
  fieldId: zId,
  status: z.enum(['matched', 'mismatch', 'needs_review']),
  manualNote: z.string().trim().max(1000).nullable().optional(),
  expectedEntityName: z.string().trim().max(300).nullable().optional(),
  expectedTaxCode: z.string().trim().max(32).nullable().optional(),
  expectedSignerName: z.string().trim().max(200).nullable().optional(),
  idempotencyKey: zId.optional(),
});

// ---------------------------------------------------------------------------
// Slice 5c (#4441): Read-only MCP inputs, scoped org API keys, and /api/v1/sign/*
// ---------------------------------------------------------------------------

export const SIGN_API_KEY_SCOPES = ['sign:read', 'sign:draft', 'sign:send'] as const;
export const zSignApiKeyScope = z.enum(SIGN_API_KEY_SCOPES);
export type SignApiKeyScope = z.infer<typeof zSignApiKeyScope>;

export const SIGN_EMBED_ORIGINS_MAX = 10;
export const SIGN_EMBED_ORIGIN_RE =
  /^https:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?::[0-9]{1,5})?$/;

/** Validates and normalizes an HTTPS-only iframe embed origin (no wildcards, paths, queries, or credentials). */
export function normalizeSignEmbedOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 255 || /[\s\p{Cc}*?#]/u.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return null;
  const origin = parsed.origin.toLowerCase();
  if (origin !== trimmed.toLowerCase()) return null;
  if (!SIGN_EMBED_ORIGIN_RE.test(origin)) return null;
  if (parsed.port !== '') {
    if (parsed.port.startsWith('0')) return null;
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  return origin;
}

export type SignApiKeyRecord = {
    id: string;
    name: string;
    keyPrefix: string;
    scopes: SignApiKeyScope[];
    createdBy: string | null;
    expiresAt: string | null;
    revokedAt: string | null;
    lastUsedAt: string | null;
    createdAt: string;
    updatedAt: string;
  };
export const zSignApiKeyRecord: z.ZodType<SignApiKeyRecord, SignApiKeyRecord> = z.strictObject({
  id: zId,
  name: z.string(),
  keyPrefix: z.string(),
  scopes: z.array(zSignApiKeyScope),
  createdBy: zId.nullable(),
  expiresAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const zSignApiKeyListInput = z.strictObject({});
export type SignApiKeyListInput = z.infer<typeof zSignApiKeyListInput>;

export type SignApiKeyListResult = {
    items: SignApiKeyRecord[];
  };
export const zSignApiKeyListResult: z.ZodType<SignApiKeyListResult, SignApiKeyListResult> = z.strictObject({
  items: z.array(zSignApiKeyRecord),
});

function hasNoNul(value: string): boolean {
  return !value.includes('\u0000');
}

export type SignApiKeyCreateInput = {
    name: string;
    scopes: SignApiKeyScope[];
    expiresAt?: string | null | undefined;
  };
export const zSignApiKeyCreateInput: z.ZodType<SignApiKeyCreateInput, SignApiKeyCreateInput> = z.strictObject({
  name: z.string().trim().min(1).max(120).refine(hasNoNul, 'NUL characters are not permitted'),
  scopes: z.array(zSignApiKeyScope).min(1).max(3),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
});

export type SignApiKeyCreateResult = {
    apiKey: SignApiKeyRecord;
    secret: string;
  };
export const zSignApiKeyCreateResult: z.ZodType<SignApiKeyCreateResult, SignApiKeyCreateResult> = z.strictObject({
  apiKey: zSignApiKeyRecord,
  secret: z.string(),
});

export type SignApiKeyRevokeInput = {
    apiKeyId: string;
    idempotencyKey?: string | undefined;
  };
export const zSignApiKeyRevokeInput: z.ZodType<SignApiKeyRevokeInput, SignApiKeyRevokeInput> = z.strictObject({
  apiKeyId: zId,
  idempotencyKey: zId.optional(),
});

export const zMcpSignEnvelopesInput = z.strictObject({
  status: zSignEnvelopeStatus.optional(),
  limit: z.number().int().min(1).max(50).default(25),
});
export type McpSignEnvelopesInput = z.infer<typeof zMcpSignEnvelopesInput>;

export const zMcpSignEnvelopeGetInput = z.strictObject({
  envelopeId: zId,
});
export type McpSignEnvelopeGetInput = z.infer<typeof zMcpSignEnvelopeGetInput>;

export const zMcpSignRenewalsInput = z.strictObject({
  withinDays: z.number().int().min(1).max(365).default(90),
  limit: z.number().int().min(1).max(50).default(25),
});
export type McpSignRenewalsInput = z.infer<typeof zMcpSignRenewalsInput>;

export const zMcpSignTemplatesInput = z.strictObject({
  limit: z.number().int().min(1).max(50).default(25),
});
export type McpSignTemplatesInput = z.infer<typeof zMcpSignTemplatesInput>;

export const zSignApiV1FromTemplateInput = z
  .strictObject({
    templateId: zId,
    title: z.string().trim().min(1).max(300).refine(hasNoNul, 'NUL characters are not permitted').optional(),
    subject: z
      .string()
      .trim()
      .max(300)
      .refine(hasNoNul, 'NUL characters are not permitted')
      .nullable()
      .optional(),
    message: z
      .string()
      .trim()
      .max(5000)
      .refine(hasNoNul, 'NUL characters are not permitted')
      .nullable()
      .optional(),
    allowDelegation: z.boolean().optional(),
    expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
    recipients: z
      .array(
        zSignTemplateRecipientInput.refine(
          (r) =>
            hasNoNul(r.roleKey) &&
            hasNoNul(r.name) &&
            (r.email === undefined || r.email === null || hasNoNul(r.email)) &&
            (r.phone === undefined || r.phone === null || hasNoNul(r.phone)),
          'NUL characters are not permitted',
        ),
      )
      .max(SIGN_MAX_SIGNERS),
    textDefaults: z
      .record(
        z.string().min(1).max(160).refine(hasNoNul, 'NUL characters are not permitted'),
        z.string().max(2000).refine(hasNoNul, 'NUL characters are not permitted'),
      )
      .optional(),
  });
export type SignApiV1FromTemplateInput = z.infer<typeof zSignApiV1FromTemplateInput>;

// Slice 6c (#4722): Multi-document packet manipulation and Vy cross-document consistency checks.
export const zSignEnvelopeDocumentAddInput = z.strictObject({
  envelopeId: zId,
  sourceFileId: zId,
  title: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .refine(hasNoNul, 'NUL characters are not permitted')
    .optional(),
  sourceDocxSha256: z.string().regex(SIGN_SHA256_HEX_PATTERN).optional(),
  packetRole: zSignPacketRole.optional(),
  idempotencyKey: zId.optional(),
});
export type SignEnvelopeDocumentAddInput = z.infer<typeof zSignEnvelopeDocumentAddInput>;

export type SignEnvelopeDocumentAddResult = {
    envelopeId: string;
    documentId: string;
    docIndex: number;
    version: number;
  };
export const zSignEnvelopeDocumentAddResult: z.ZodType<SignEnvelopeDocumentAddResult, SignEnvelopeDocumentAddResult> = z.strictObject({
  envelopeId: zId,
  documentId: zId,
  docIndex: z.number().int().min(1).max(SIGN_MAX_PACKET_DOCS),
  version: z.number().int(),
});

export const zSignEnvelopeDocumentRemoveInput = z.strictObject({
  envelopeId: zId,
  documentId: zId,
  idempotencyKey: zId.optional(),
});
export type SignEnvelopeDocumentRemoveInput = z.infer<typeof zSignEnvelopeDocumentRemoveInput>;

export type SignEnvelopeDocumentRemoveResult = {
    envelopeId: string;
    removedDocumentId: string;
    version: number;
  };
export const zSignEnvelopeDocumentRemoveResult: z.ZodType<SignEnvelopeDocumentRemoveResult, SignEnvelopeDocumentRemoveResult> = z.strictObject({
  envelopeId: zId,
  removedDocumentId: zId,
  version: z.number().int(),
});

export const zSignEnvelopeDocumentReorderInput = z.strictObject({
  envelopeId: zId,
  documentIds: z.array(zId).min(1).max(SIGN_MAX_PACKET_DOCS),
  idempotencyKey: zId.optional(),
});
export type SignEnvelopeDocumentReorderInput = z.infer<typeof zSignEnvelopeDocumentReorderInput>;

export type SignEnvelopeDocumentReorderResult = {
    envelopeId: string;
    documentIds: string[];
    version: number;
  };
export const zSignEnvelopeDocumentReorderResult: z.ZodType<SignEnvelopeDocumentReorderResult, SignEnvelopeDocumentReorderResult> = z.strictObject({
  envelopeId: zId,
  documentIds: z.array(zId).min(1).max(SIGN_MAX_PACKET_DOCS),
  version: z.number().int(),
});

export const zSignTemplateDocumentAddInput = z.strictObject({
  templateId: zId,
  sourceFileId: zId,
  title: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .refine(hasNoNul, 'NUL characters are not permitted')
    .optional(),
  sourceDocxFileId: zId.optional(),
  sourceDocxSha256: z.string().regex(SIGN_SHA256_HEX_PATTERN).optional(),
  idempotencyKey: zId.optional(),
});
export type SignTemplateDocumentAddInput = z.infer<typeof zSignTemplateDocumentAddInput>;

export type SignTemplateDocumentAddResult = {
    templateId: string;
    documentId: string;
    docIndex: number;
    version: number;
  };
export const zSignTemplateDocumentAddResult: z.ZodType<SignTemplateDocumentAddResult, SignTemplateDocumentAddResult> = z.strictObject({
  templateId: zId,
  documentId: zId,
  docIndex: z.number().int().min(1).max(SIGN_MAX_PACKET_DOCS),
  version: z.number().int(),
});

export const zSignTemplateDocumentRemoveInput = z.strictObject({
  templateId: zId,
  documentId: zId,
  idempotencyKey: zId.optional(),
});
export type SignTemplateDocumentRemoveInput = z.infer<typeof zSignTemplateDocumentRemoveInput>;

export type SignTemplateDocumentRemoveResult = {
    templateId: string;
    removedDocumentId: string;
    version: number;
  };
export const zSignTemplateDocumentRemoveResult: z.ZodType<SignTemplateDocumentRemoveResult, SignTemplateDocumentRemoveResult> = z.strictObject({
  templateId: zId,
  removedDocumentId: zId,
  version: z.number().int(),
});

export const zSignTemplateDocumentReorderInput = z.strictObject({
  templateId: zId,
  documentIds: z.array(zId).min(1).max(SIGN_MAX_PACKET_DOCS),
  idempotencyKey: zId.optional(),
});
export type SignTemplateDocumentReorderInput = z.infer<typeof zSignTemplateDocumentReorderInput>;

export type SignTemplateDocumentReorderResult = {
    templateId: string;
    documentIds: string[];
    version: number;
  };
export const zSignTemplateDocumentReorderResult: z.ZodType<SignTemplateDocumentReorderResult, SignTemplateDocumentReorderResult> = z.strictObject({
  templateId: zId,
  documentIds: z.array(zId).min(1).max(SIGN_MAX_PACKET_DOCS),
  version: z.number().int(),
});

export const SIGN_PACKET_CONSISTENCY_SEVERITIES = ['info', 'warn', 'critical'] as const;
export const zSignPacketConsistencySeverity = z.enum(SIGN_PACKET_CONSISTENCY_SEVERITIES);
export type SignPacketConsistencySeverity = z.infer<typeof zSignPacketConsistencySeverity>;

export const SIGN_PACKET_CONSISTENCY_KINDS = [
  'mismatched_total',
  'mismatched_date',
  'mismatched_party',
  'missing_signature_field',
  'annex_gap',
  'other',
] as const;
export const zSignPacketConsistencyKind = z.enum(SIGN_PACKET_CONSISTENCY_KINDS);
export type SignPacketConsistencyKind = z.infer<typeof zSignPacketConsistencyKind>;

export type SignPacketConsistencyFinding = {
    kind: SignPacketConsistencyKind;
    severity: SignPacketConsistencySeverity;
    title: string;
    explanation: string;
    documentId: string | null;
    documentTitle: string;
    pageNumber: number | null;
    quoteExcerpt: string | null;
    source: 'deterministic' | 'ai';
    tainted: boolean;
  };
export const zSignPacketConsistencyFinding: z.ZodType<SignPacketConsistencyFinding, SignPacketConsistencyFinding> = z.strictObject({
  kind: zSignPacketConsistencyKind,
  severity: zSignPacketConsistencySeverity,
  title: z.string().min(1).max(200),
  explanation: z.string().min(1).max(800),
  documentId: zId.nullable(),
  documentTitle: z.string().min(1).max(300),
  pageNumber: z.number().int().min(1).max(SIGN_MAX_PAGES).nullable(),
  quoteExcerpt: z.string().max(1000).nullable(),
  source: z.enum(['deterministic', 'ai']),
  tainted: z.boolean(),
});

export const zSignPacketConsistencyDocumentPagesInput = z.strictObject({
  documentId: zId.nullable().optional(),
  pages: z
    .array(z.strictObject({ page: z.number().int().min(1).max(SIGN_MAX_PAGES), text: z.string().max(250_000) }))
    .max(SIGN_MAX_PAGES),
});

export const zSignPacketConsistencyCheckInput = z.strictObject({
  envelopeId: zId,
  documents: z.array(zSignPacketConsistencyDocumentPagesInput).min(1).max(SIGN_MAX_PACKET_DOCS).optional(),
});
export type SignPacketConsistencyCheckInput = z.infer<typeof zSignPacketConsistencyCheckInput>;

export type SignPacketConsistencyCheckResult = {
    envelopeId: string;
    ai: 'used' | 'off' | 'budget' | 'busy' | 'not_ready' | 'no_text' | 'failed';
    findings: SignPacketConsistencyFinding[];
    summaryText: string | null;
  };
export const zSignPacketConsistencyCheckResult: z.ZodType<SignPacketConsistencyCheckResult, SignPacketConsistencyCheckResult> = z.strictObject({
  envelopeId: zId,
  ai: z.enum(['used', 'off', 'budget', 'busy', 'not_ready', 'no_text', 'failed']),
  findings: z.array(zSignPacketConsistencyFinding),
  summaryText: z.string().nullable(),
});

// Slice 7c-5 (#5965): Per-envelope & quarterly tax/accountant audit dossier ZIP export & deterministic/Vy readiness checks.
export const SIGN_DOSSIER_MAX_ENVELOPES = 50;
export const SIGN_DOSSIER_MAX_ENTRIES = 65_535;
export const SIGN_DOSSIER_MAX_RAW_BYTES = 150 * 1024 * 1024;

const SIGN_DOSSIER_READINESS_LEVELS = ['ready', 'incomplete', 'attention'] as const;
export type SignDossierReadinessLevel = (typeof SIGN_DOSSIER_READINESS_LEVELS)[number];
const zSignDossierReadinessLevel = z.enum(SIGN_DOSSIER_READINESS_LEVELS);

const SIGN_DOSSIER_READINESS_ISSUE_CODES = [
  'not_completed',
  'not_sealed',
  'missing_contract_value',
  'formula_value_mismatch',
  'kyc_missing',
  'kyc_pending',
  'kyc_mismatch',
  'kyc_needs_review',
  'missing_followup_termination',
  'deposit_missing_proof',
  'core_evidence_restricted',
] as const;
const zSignDossierReadinessIssueCode = z.enum(SIGN_DOSSIER_READINESS_ISSUE_CODES);

function isIsoCalendarDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

const dossierFilterShape = {
  dateFrom: zSignObligationDate.optional(),
  dateTo: zSignObligationDate.optional(),
  status: zSignEnvelopeStatus.optional(),
  search: z.string().trim().max(120).refine(hasNoNul, 'NUL characters are not permitted').optional(),
  includeConfidential: z.boolean().optional(),
};

function refineDossierDateRange(
  val: { dateFrom?: string | undefined; dateTo?: string | undefined },
  ctx: z.RefinementCtx,
): void {
  if (val.dateFrom && !isIsoCalendarDate(val.dateFrom)) {
    ctx.addIssue({ code: 'custom', path: ['dateFrom'], message: 'dateFrom must be a valid calendar date' });
  }
  if (val.dateTo && !isIsoCalendarDate(val.dateTo)) {
    ctx.addIssue({ code: 'custom', path: ['dateTo'], message: 'dateTo must be a valid calendar date' });
  }
  if (val.dateFrom && val.dateTo && val.dateFrom > val.dateTo) {
    ctx.addIssue({ code: 'custom', path: ['dateTo'], message: 'dateTo must be on or after dateFrom' });
  }
}

export const zSignDossierFilterInput = z.strictObject(dossierFilterShape).superRefine(refineDossierDateRange);
export type SignDossierFilterInput = z.infer<typeof zSignDossierFilterInput>;

export type SignDossierReadinessIssue = {
  code:
    | 'not_completed'
    | 'not_sealed'
    | 'missing_contract_value'
    | 'formula_value_mismatch'
    | 'kyc_missing'
    | 'kyc_pending'
    | 'kyc_mismatch'
    | 'kyc_needs_review'
    | 'missing_followup_termination'
    | 'deposit_missing_proof'
    | 'core_evidence_restricted';
  severity: 'warn' | 'critical';
  detail: string;
};
const zSignDossierReadinessIssue: z.ZodType<SignDossierReadinessIssue, SignDossierReadinessIssue> =
  z.strictObject({
    code: zSignDossierReadinessIssueCode,
    severity: z.enum(['warn', 'critical']),
    detail: z.string().max(400),
  });

export const SIGN_DOSSIER_TAX_AUDIT_PIECES = [
  'contract',
  'acceptance',
  'invoice',
  'bank_proof',
] as const;
export type SignDossierTaxAuditPiece = (typeof SIGN_DOSSIER_TAX_AUDIT_PIECES)[number];
const zSignDossierTaxAuditPiece = z.enum(SIGN_DOSSIER_TAX_AUDIT_PIECES);

export const SIGN_DOSSIER_TAX_AUDIT_PIECE_STATUSES = [
  'present',
  'missing',
  'not_applicable',
] as const;
export type SignDossierTaxAuditPieceStatus = (typeof SIGN_DOSSIER_TAX_AUDIT_PIECE_STATUSES)[number];
const zSignDossierTaxAuditPieceStatus = z.enum(SIGN_DOSSIER_TAX_AUDIT_PIECE_STATUSES);

export const SIGN_DOSSIER_TAX_AUDIT_EVIDENCE_SOURCES = [
  'sealed_envelope',
  'external_archived',
  'project_acceptance',
  'standalone_acceptance',
  'parent_envelope',
  'child_acceptance',
  'post_seal_sales_invoice',
  'post_seal_sales_invoice_draft',
  'post_seal_expense_bill',
  'post_seal_expense_bill_unverified',
  'attachment_invoice',
  'attachment_invoice_unverified',
  'deposit_proof',
  'paid_installment',
  'paid_installment_unverified',
  'attachment_bank_proof',
  'attachment_bank_proof_unverified',
  'none',
] as const;
export type SignDossierTaxAuditEvidenceSource =
  (typeof SIGN_DOSSIER_TAX_AUDIT_EVIDENCE_SOURCES)[number];
const zSignDossierTaxAuditEvidenceSource = z.enum(SIGN_DOSSIER_TAX_AUDIT_EVIDENCE_SOURCES);

export type SignDossierTaxAuditPieceItem = {
  status: SignDossierTaxAuditPieceStatus;
  source: SignDossierTaxAuditEvidenceSource;
};
const zSignDossierTaxAuditPieceItem: z.ZodType<
  SignDossierTaxAuditPieceItem,
  SignDossierTaxAuditPieceItem
> = z.strictObject({
  status: zSignDossierTaxAuditPieceStatus,
  source: zSignDossierTaxAuditEvidenceSource,
});

export type SignDossierTaxAuditMatrix = {
  applicable: boolean;
  completeCount: number;
  totalCount: number;
  isComplete: boolean;
  contract: SignDossierTaxAuditPieceItem;
  acceptance: SignDossierTaxAuditPieceItem;
  invoice: SignDossierTaxAuditPieceItem;
  bankProof: SignDossierTaxAuditPieceItem;
  missingPieces: SignDossierTaxAuditPiece[];
};
const zSignDossierTaxAuditMatrix: z.ZodType<
  SignDossierTaxAuditMatrix,
  SignDossierTaxAuditMatrix
> = z.strictObject({
  applicable: z.boolean(),
  completeCount: z.number().int().min(0).max(4),
  totalCount: z.number().int().min(0).max(4),
  isComplete: z.boolean(),
  contract: zSignDossierTaxAuditPieceItem,
  acceptance: zSignDossierTaxAuditPieceItem,
  invoice: zSignDossierTaxAuditPieceItem,
  bankProof: zSignDossierTaxAuditPieceItem,
  missingPieces: z.array(zSignDossierTaxAuditPiece),
});

export type SignDossierEnvelopeReadiness = {
  envelopeId: string;
  title: string;
  status: (typeof SIGN_ENVELOPE_STATUSES)[number];
  sealStatus: (typeof SIGN_SEAL_STATUSES)[number] | null;
  certificateCode: string | null;
  sourceKind: string;
  counterpartyName: string | null;
  taxCode: string | null;
  contractValue: string | null;
  formulaTotal: string | null;
  currency: string;
  sentAt: string | null;
  completedAt: string | null;
  effectiveDate: string | null;
  expiryDate: string | null;
  depositMemo: string | null;
  depositAmount: string | null;
  depositCurrency: string | null;
  hasDepositProof: boolean;
  kycStatus: SignKycCheckStatusContract | null;
  hasChildFollowup: boolean;
  readinessStatus: SignDossierReadinessLevel;
  missingItems: string[];
  issues: SignDossierReadinessIssue[];
  taxAuditMatrix?: SignDossierTaxAuditMatrix | undefined;
};
const zSignDossierEnvelopeReadiness: z.ZodType<
  SignDossierEnvelopeReadiness,
  SignDossierEnvelopeReadiness
> = z.strictObject({
  envelopeId: zId,
  title: z.string(),
  status: zSignEnvelopeStatus,
  sealStatus: zSignSealStatus.nullable(),
  certificateCode: z.string().nullable(),
  sourceKind: z.string(),
  counterpartyName: z.string().nullable(),
  taxCode: z.string().nullable(),
  contractValue: z.string().nullable(),
  formulaTotal: z.string().nullable(),
  currency: z.string(),
  sentAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  effectiveDate: z.string().nullable(),
  expiryDate: z.string().nullable(),
  depositMemo: z.string().nullable(),
  depositAmount: z.string().nullable(),
  depositCurrency: z.string().nullable(),
  hasDepositProof: z.boolean(),
  kycStatus: zSignKycCheckStatus.nullable(),
  hasChildFollowup: z.boolean(),
  readinessStatus: zSignDossierReadinessLevel,
  missingItems: z.array(z.string()),
  issues: z.array(zSignDossierReadinessIssue),
  taxAuditMatrix: zSignDossierTaxAuditMatrix.optional(),
});

export type SignDossierReadinessResult = {
  totalMatched: number;
  truncated: boolean;
  readyCount: number;
  incompleteCount: number;
  attentionCount: number;
  items: SignDossierEnvelopeReadiness[];
};
export const zSignDossierReadinessResult: z.ZodType<
  SignDossierReadinessResult,
  SignDossierReadinessResult
> = z.strictObject({
  totalMatched: z.number().int().min(0),
  truncated: z.boolean(),
  readyCount: z.number().int().min(0),
  incompleteCount: z.number().int().min(0),
  attentionCount: z.number().int().min(0),
  items: z.array(zSignDossierEnvelopeReadiness),
});

export const zSignAuditReadinessAiInput = z
  .strictObject({
    ...dossierFilterShape,
    language: z.enum(['vi', 'en']).optional(),
  })
  .superRefine(refineDossierDateRange);
export type SignAuditReadinessAiInput = z.infer<typeof zSignAuditReadinessAiInput>;

const zSignAuditReadinessAiFinding = z.strictObject({
  envelopeId: zId,
  title: z.string().max(300),
  severity: z.enum(['info', 'warn', 'critical']),
  recommendation: z.string().max(600),
  proposedByAi: z.literal(true),
});

export type SignAuditReadinessAiResult = {
  ai: 'used' | 'off' | 'budget' | 'busy' | 'empty' | 'failed';
  readiness: SignDossierReadinessResult;
  summaryText: string | null;
  findings: {
    envelopeId: string;
    title: string;
    severity: 'info' | 'warn' | 'critical';
    recommendation: string;
    proposedByAi: true;
  }[];
};
export const zSignAuditReadinessAiResult: z.ZodType<
  SignAuditReadinessAiResult,
  SignAuditReadinessAiResult
> = z.strictObject({
  ai: z.enum(['used', 'off', 'budget', 'busy', 'empty', 'failed']),
  readiness: zSignDossierReadinessResult,
  summaryText: z.string().nullable(),
  findings: z.array(zSignAuditReadinessAiFinding),
});

// Slice 7c-2 (#6022): Signer-side clause Q&A comments, Vy negotiation reply assist, and tracked revisions.
export const zSignPublicCommentInput = z.strictObject({
  token: zSignToken,
  docIndex: z.number().int().min(1).max(SIGN_MAX_PACKET_DOCS).default(1),
  pageNumber: z.number().int().min(1).max(SIGN_MAX_PAGES).default(1),
  quoteExcerpt: z
    .string()
    .trim()
    .min(1)
    .max(SIGN_COMMENT_QUOTE_MAX)
    .refine(hasNoNul, 'NUL characters are not permitted')
    .optional(),
  body: z
    .string()
    .trim()
    .min(1)
    .max(SIGN_COMMENT_BODY_MAX)
    .refine(hasNoNul, 'NUL characters are not permitted'),
});
export type SignPublicCommentInput = z.infer<typeof zSignPublicCommentInput>;

export const zSignCommentAuthorType = z.enum(SIGN_COMMENT_AUTHOR_TYPES);
export type SignCommentAuthorType = z.infer<typeof zSignCommentAuthorType>;
export const zSignCommentStatus = z.enum(SIGN_COMMENT_STATUSES);
export type SignCommentStatus = z.infer<typeof zSignCommentStatus>;

export type SignEnvelopeCommentRecord = {
  id: string;
  envelopeId: string;
  signerId: string;
  signerName: string;
  signerRoleLabel: string;
  parentCommentId: string | null;
  documentId: string | null;
  docIndex: number;
  pageNumber: number;
  quoteExcerpt: string | null;
  authorType: SignCommentAuthorType;
  authorUserId: string | null;
  authorLabel: string | null;
  body: string;
  tainted: boolean;
  status: SignCommentStatus;
  canReply: boolean;
  resolvedBy: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
};
export const zSignEnvelopeCommentRecord: z.ZodType<
  SignEnvelopeCommentRecord,
  SignEnvelopeCommentRecord
> = z.strictObject({
  id: zId,
  envelopeId: zId,
  signerId: zId,
  signerName: z.string(),
  signerRoleLabel: z.string(),
  parentCommentId: zId.nullable(),
  documentId: zId.nullable(),
  docIndex: z.number().int().min(1).max(SIGN_MAX_PACKET_DOCS),
  pageNumber: z.number().int().min(1).max(SIGN_MAX_PAGES),
  quoteExcerpt: z.string().nullable(),
  authorType: zSignCommentAuthorType,
  authorUserId: zId.nullable(),
  authorLabel: z.string().nullable(),
  body: z.string(),
  tainted: z.boolean(),
  status: zSignCommentStatus,
  canReply: z.boolean(),
  resolvedBy: zId.nullable(),
  resolvedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type SignCommentListInput = {
    envelopeId: string;
  };
export const zSignCommentListInput: z.ZodType<SignCommentListInput, SignCommentListInput> = z.strictObject({
  envelopeId: zId,
});

export type SignCommentListResult = {
  comments: SignEnvelopeCommentRecord[];
};
export const zSignCommentListResult: z.ZodType<SignCommentListResult, SignCommentListResult> =
  z.strictObject({
    comments: z.array(zSignEnvelopeCommentRecord),
  });

export const zSignCommentReplyInput = z.strictObject({
  envelopeId: zId,
  parentCommentId: zId,
  body: z
    .string()
    .trim()
    .min(1)
    .max(SIGN_COMMENT_BODY_MAX)
    .refine(hasNoNul, 'NUL characters are not permitted'),
  proposedByAi: z.boolean().optional(),
  idempotencyKey: zId.optional(),
});
export type SignCommentReplyInput = z.infer<typeof zSignCommentReplyInput>;

export type SignCommentReplyResult = {
    commentId: string;
    parentStatus: SignCommentStatus;
    tainted: boolean;
    createdAt: string;
  };
export const zSignCommentReplyResult: z.ZodType<SignCommentReplyResult, SignCommentReplyResult> = z.strictObject({
  commentId: zId,
  parentStatus: zSignCommentStatus,
  tainted: z.boolean(),
  createdAt: z.string(),
});

export type SignCommentResolveInput = {
    envelopeId: string;
    commentId: string;
    idempotencyKey?: string | undefined;
  };
export const zSignCommentResolveInput: z.ZodType<SignCommentResolveInput, SignCommentResolveInput> = z.strictObject({
  envelopeId: zId,
  commentId: zId,
  idempotencyKey: zId.optional(),
});

export type SignCommentResolveResult = {
    commentId: string;
    status: 'resolved';
    resolvedAt: string;
  };
export const zSignCommentResolveResult: z.ZodType<SignCommentResolveResult, SignCommentResolveResult> = z.strictObject({
  commentId: zId,
  status: z.literal('resolved'),
  resolvedAt: z.string(),
});

export const zSignCommentDraftReplyInput = z.strictObject({
  envelopeId: zId,
  commentId: zId,
  language: z.enum(['vi', 'en']).optional(),
  pages: z
    .array(z.strictObject({ page: z.number().int().min(1).max(SIGN_MAX_PAGES), text: z.string().max(250_000) }))
    .max(SIGN_MAX_PAGES)
    .optional(),
});
export type SignCommentDraftReplyInput = z.infer<typeof zSignCommentDraftReplyInput>;

export type SignCommentDraftReplyResult = {
    ai: 'used' | 'off' | 'budget' | 'busy' | 'no_text' | 'failed';
    draftText: string | null;
    tainted: true;
  };
export const zSignCommentDraftReplyResult: z.ZodType<SignCommentDraftReplyResult, SignCommentDraftReplyResult> = z.strictObject({
  ai: z.enum(['used', 'off', 'budget', 'busy', 'no_text', 'failed']),
  draftText: z.string().nullable(),
  tainted: z.literal(true),
});

export const zSignEnvelopeCreateRevisionInput = z.strictObject({
  parentEnvelopeId: zId,
  title: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .refine(hasNoNul, 'NUL characters are not permitted')
    .optional(),
  subject: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .refine(hasNoNul, 'NUL characters are not permitted')
    .nullable()
    .optional(),
  message: z
    .string()
    .trim()
    .max(5000)
    .refine(hasNoNul, 'NUL characters are not permitted')
    .nullable()
    .optional(),
  sourceFileId: zId.optional(),
  sourceDocxSha256: z.string().regex(SIGN_SHA256_HEX_PATTERN).optional(),
  voidParent: z.boolean().default(false),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
  idempotencyKey: zId.optional(),
});
export type SignEnvelopeCreateRevisionInput = z.infer<typeof zSignEnvelopeCreateRevisionInput>;

export type SignEnvelopeCreateRevisionResult = {
    envelopeId: string;
    status: (typeof SIGN_ENVELOPE_STATUSES)[number];
    inspectStatus: (typeof SIGN_INSPECT_STATUSES)[number];
    version: number;
    parentVoided: boolean;
  };
export const zSignEnvelopeCreateRevisionResult: z.ZodType<SignEnvelopeCreateRevisionResult, SignEnvelopeCreateRevisionResult> = z.strictObject({
  envelopeId: zId,
  status: zSignEnvelopeStatus,
  inspectStatus: zSignInspectStatus,
  version: z.number().int(),
  parentVoided: z.boolean(),
});

// Custom org branding settings & Vy invite copy draft (Slice 10a, #6410).
export type SignBrandingSettings = {
    displayName: string | null;
    logoDataUrl: string | null;
    accentColor: string | null;
    footerText: string | null;
    defaultEmailGreeting: string | null;
    hideLudyBadge: boolean;
    embedEnabled: boolean;
    embedAllowedOrigins: string[];
    apiDirectSendEnabled: boolean;
    version: number;
    updatedAt: string;
  };
export const zSignBrandingSettings: z.ZodType<SignBrandingSettings, SignBrandingSettings> = z.strictObject({
  displayName: z.string().nullable(),
  logoDataUrl: z.string().nullable(),
  accentColor: z.string().regex(SIGN_BRAND_ACCENT_HEX_PATTERN).nullable(),
  footerText: z.string().nullable(),
  defaultEmailGreeting: z.string().nullable(),
  hideLudyBadge: z.boolean(),
  embedEnabled: z.boolean(),
  embedAllowedOrigins: z.array(z.string()),
  apiDirectSendEnabled: z.boolean(),
  version: z.number().int(),
  updatedAt: z.string(),
});

export type SignBrandingGetResult = {
    configured: boolean;
    branding: SignBrandingSettings | null;
  };
export const zSignBrandingGetResult: z.ZodType<SignBrandingGetResult, SignBrandingGetResult> = z.strictObject({
  configured: z.boolean(),
  branding: zSignBrandingSettings.nullable(),
});

export const zSignBrandingSaveInput = z.strictObject({
  displayName: z.string().max(SIGN_BRAND_DISPLAY_NAME_MAX * 2).nullable().optional(),
  logoDataUrl: z.string().max(SIGN_BRAND_LOGO_INPUT_MAX).nullable().optional(),
  accentColor: z.string().max(SIGN_BRAND_ACCENT_INPUT_MAX).nullable().optional(),
  footerText: z.string().max(SIGN_BRAND_FOOTER_TEXT_MAX * 2).nullable().optional(),
  defaultEmailGreeting: z.string().max(SIGN_BRAND_GREETING_MAX * 2).nullable().optional(),
  hideLudyBadge: z.boolean().default(false),
  embedEnabled: z.boolean().optional(),
  embedAllowedOrigins: z.array(z.string().max(255)).max(SIGN_EMBED_ORIGINS_MAX).optional(),
  apiDirectSendEnabled: z.boolean().optional(),
  idempotencyKey: zId.optional(),
});
export type SignBrandingSaveInput = z.infer<typeof zSignBrandingSaveInput>;

export type SignBrandingSaveResult = {
    configured: true;
    branding: SignBrandingSettings;
  };
export const zSignBrandingSaveResult: z.ZodType<SignBrandingSaveResult, SignBrandingSaveResult> = z.strictObject({
  configured: z.literal(true),
  branding: zSignBrandingSettings,
});

export type SignBrandingResetInput = {
    idempotencyKey?: string | undefined;
  };
export const zSignBrandingResetInput: z.ZodType<SignBrandingResetInput, SignBrandingResetInput> = z.strictObject({
  idempotencyKey: zId.optional(),
});

export type SignBrandingResetResult = {
    reset: true;
    removed: boolean;
  };
export const zSignBrandingResetResult: z.ZodType<SignBrandingResetResult, SignBrandingResetResult> = z.strictObject({
  reset: z.literal(true),
  removed: z.boolean(),
});

export const SIGN_INVITE_DRAFT_TONES = ['formal', 'friendly', 'concise'] as const;
export type SignInviteDraftTone = (typeof SIGN_INVITE_DRAFT_TONES)[number];
export const zSignInviteDraftTone = z.enum(SIGN_INVITE_DRAFT_TONES);

export const zSignInviteDraftInput = z
  .strictObject({
    envelopeId: zId.optional(),
    signerId: zId.optional(),
    docTitle: z.string().trim().min(1).max(300).refine(hasNoNul, 'NUL characters are not permitted').optional(),
    recipientRoleLabel: z.string().trim().min(1).max(120).refine(hasNoNul, 'NUL characters are not permitted').optional(),
    recipientName: z.string().trim().min(1).max(200).refine(hasNoNul, 'NUL characters are not permitted').optional(),
    hasPasscode: z.boolean().optional(),
    passcodeHint: z.string().trim().min(1).max(SIGN_PASSCODE_HINT_MAX).refine(hasNoNul, 'NUL characters are not permitted').nullable().optional(),
    tone: zSignInviteDraftTone.default('formal'),
    language: z.enum(['vi', 'en']).default('vi'),
    isReminder: z.boolean().default(false),
    focusPageNumber: z.number().int().min(1).max(500).optional(),
    focusPageDwellMs: z.number().int().min(100).max(86_400_000).optional(),
  })
  .refine((v) => Boolean(v.envelopeId || v.docTitle), {
    message: 'Either envelopeId or docTitle is required',
  });
export type SignInviteDraftInput = z.infer<typeof zSignInviteDraftInput>;

export type SignInviteDraftResult = {
    ai: 'used' | 'off' | 'budget' | 'busy' | 'failed';
    tainted: true;
    subject: string;
    message: string;
    passcodeBubble?: string | null | undefined;
    tone: (typeof SIGN_INVITE_DRAFT_TONES)[number];
    language: 'vi' | 'en';
  };
export const zSignInviteDraftResult: z.ZodType<SignInviteDraftResult, SignInviteDraftResult> = z.strictObject({
  ai: z.enum(['used', 'off', 'budget', 'busy', 'failed']),
  tainted: z.literal(true),
  subject: z.string(),
  message: z.string(),
  passcodeBubble: z.string().nullable().optional(),
  tone: zSignInviteDraftTone,
  language: z.enum(['vi', 'en']),
});

export const zSignIntakeCheckInput = z
  .strictObject({
    templateId: zId.optional(),
    envelopeId: zId.optional(),
    language: z.enum(['vi', 'en']).default('vi'),
  })
  .refine((v) => Boolean(v.templateId) !== Boolean(v.envelopeId), {
    message: 'Provide either templateId or envelopeId',
  });
export type SignIntakeCheckInput = z.infer<typeof zSignIntakeCheckInput>;

export type SignIntakeCheckFindingContract = {
    severity: 'info' | 'warn' | 'critical';
    code: string;
    fieldKey: string | null;
    title: string;
    detail: string;
    proposedByAi: boolean;
  };
export const zSignIntakeCheckFinding: z.ZodType<SignIntakeCheckFindingContract, SignIntakeCheckFindingContract> = z.strictObject({
  severity: z.enum(['info', 'warn', 'critical']),
  code: z.string(),
  fieldKey: z.string().nullable(),
  title: z.string(),
  detail: z.string(),
  proposedByAi: z.boolean(),
});

export type SignIntakeCheckResult = {
    ai: 'used' | 'off' | 'budget' | 'busy' | 'failed';
    mode: 'template' | 'envelope';
    tainted: true;
    proposedByAi: boolean;
    summary: string;
    findings: SignIntakeCheckFindingContract[];
    language: 'vi' | 'en';
  };
export const zSignIntakeCheckResult: z.ZodType<SignIntakeCheckResult, SignIntakeCheckResult> = z.strictObject({
  ai: z.enum(['used', 'off', 'budget', 'busy', 'failed']),
  mode: z.enum(['template', 'envelope']),
  tainted: z.literal(true),
  proposedByAi: z.boolean(),
  summary: z.string(),
  findings: z.array(zSignIntakeCheckFinding),
  language: z.enum(['vi', 'en']),
});

// Custom org auto-reminder cadence settings & per-envelope schedule (Slice 11a, #6519; Slice 11B-a, #6592; Slice 46, #8019).
export const SIGN_REMINDER_TEMPLATE_CATEGORIES = [
  'service_contract',
  'lease_contract',
  'sales_purchase',
  'nda',
  'acceptance_liquidation',
  'general',
] as const;
export const zSignReminderTemplateCategory = z.enum(SIGN_REMINDER_TEMPLATE_CATEGORIES);
export type SignReminderTemplateCategory = z.infer<typeof zSignReminderTemplateCategory>;

export const SIGN_REMINDER_TEMPLATE_SUBJECT_MAX = 200;
export const SIGN_REMINDER_TEMPLATE_BODY_MAX = 1000;
export const SIGN_REMINDER_TEMPLATE_ZALO_MAX = 1000;

export type SignReminderTemplateEntry = {
    emailSubject?: string | null | undefined;
    emailBody?: string | null | undefined;
    zaloMessage?: string | null | undefined;
  };
export const zSignReminderTemplateEntry: z.ZodType<SignReminderTemplateEntry, SignReminderTemplateEntry> = z.strictObject({
  emailSubject: z.string().max(SIGN_REMINDER_TEMPLATE_SUBJECT_MAX * 2).nullable().optional(),
  emailBody: z.string().max(SIGN_REMINDER_TEMPLATE_BODY_MAX * 2).nullable().optional(),
  zaloMessage: z.string().max(SIGN_REMINDER_TEMPLATE_ZALO_MAX * 2).nullable().optional(),
});

export type SignReminderTemplatesMap = {
    service_contract?: SignReminderTemplateEntry | undefined;
    lease_contract?: SignReminderTemplateEntry | undefined;
    sales_purchase?: SignReminderTemplateEntry | undefined;
    nda?: SignReminderTemplateEntry | undefined;
    acceptance_liquidation?: SignReminderTemplateEntry | undefined;
    general?: SignReminderTemplateEntry | undefined;
  };
export const zSignReminderTemplatesMap: z.ZodType<SignReminderTemplatesMap, SignReminderTemplatesMap> = z.strictObject({
  service_contract: zSignReminderTemplateEntry.optional(),
  lease_contract: zSignReminderTemplateEntry.optional(),
  sales_purchase: zSignReminderTemplateEntry.optional(),
  nda: zSignReminderTemplateEntry.optional(),
  acceptance_liquidation: zSignReminderTemplateEntry.optional(),
  general: zSignReminderTemplateEntry.optional(),
});

export type SignReminderSettings = {
    autoRemindEnabled: boolean;
    firstReminderDays: number;
    repeatEveryDays: number;
    maxReminders: number;
    defaultReminderNote: string | null;
    defaultExpiryDays: number | null;
    autoRemindBeforeExpiryDefault: boolean;
    zaloRemindEnabled: boolean;
    approvalThresholdEnabled: boolean;
    approvalThresholdVnd: string | null;
    reminderTemplates?: SignReminderTemplatesMap | undefined;
    version: number;
    updatedAt: string | null;
  };
export const zSignReminderSettings: z.ZodType<SignReminderSettings, SignReminderSettings> = z.strictObject({
  autoRemindEnabled: z.boolean(),
  firstReminderDays: z.number().int().min(SIGN_REMINDER_FIRST_DAYS_MIN).max(SIGN_REMINDER_FIRST_DAYS_MAX),
  repeatEveryDays: z.number().int().min(SIGN_REMINDER_REPEAT_DAYS_MIN).max(SIGN_REMINDER_REPEAT_DAYS_MAX),
  maxReminders: z.number().int().min(SIGN_REMINDER_MAX_COUNT_MIN).max(SIGN_REMINDER_MAX_COUNT_MAX),
  defaultReminderNote: z.string().nullable(),
  defaultExpiryDays: z.number().int().min(SIGN_DEFAULT_EXPIRY_DAYS_MIN).max(SIGN_DEFAULT_EXPIRY_DAYS_MAX).nullable(),
  autoRemindBeforeExpiryDefault: z.boolean(),
  zaloRemindEnabled: z.boolean(),
  approvalThresholdEnabled: z.boolean(),
  approvalThresholdVnd: z.string().nullable(),
  reminderTemplates: zSignReminderTemplatesMap.optional(),
  version: z.number().int(),
  updatedAt: z.string().nullable(),
});

export type SignReminderSettingsGetResult = {
    configured: boolean;
    settings: SignReminderSettings;
  };
export const zSignReminderSettingsGetResult: z.ZodType<SignReminderSettingsGetResult, SignReminderSettingsGetResult> = z.strictObject({
  configured: z.boolean(),
  settings: zSignReminderSettings,
});

export const zSignReminderSettingsSaveInput = z.strictObject({
  autoRemindEnabled: z.boolean(),
  firstReminderDays: z.number().int().min(SIGN_REMINDER_FIRST_DAYS_MIN).max(SIGN_REMINDER_FIRST_DAYS_MAX),
  repeatEveryDays: z.number().int().min(SIGN_REMINDER_REPEAT_DAYS_MIN).max(SIGN_REMINDER_REPEAT_DAYS_MAX),
  maxReminders: z.number().int().min(SIGN_REMINDER_MAX_COUNT_MIN).max(SIGN_REMINDER_MAX_COUNT_MAX),
  defaultReminderNote: z.string().max(SIGN_REMINDER_NOTE_MAX * 2).nullable().optional(),
  defaultExpiryDays: z
    .number()
    .int()
    .min(SIGN_DEFAULT_EXPIRY_DAYS_MIN)
    .max(SIGN_DEFAULT_EXPIRY_DAYS_MAX)
    .nullable()
    .optional(),
  autoRemindBeforeExpiryDefault: z.boolean().optional(),
  zaloRemindEnabled: z.boolean().optional(),
  approvalThresholdEnabled: z.boolean().optional(),
  approvalThresholdVnd: z.string().max(32).nullable().optional(),
  reminderTemplates: zSignReminderTemplatesMap.optional(),
  idempotencyKey: zId.optional(),
});
export type SignReminderSettingsSaveInput = z.infer<typeof zSignReminderSettingsSaveInput>;

export type SignReminderSettingsSaveResult = {
    configured: true;
    settings: SignReminderSettings;
  };
export const zSignReminderSettingsSaveResult: z.ZodType<SignReminderSettingsSaveResult, SignReminderSettingsSaveResult> = z.strictObject({
  configured: z.literal(true),
  settings: zSignReminderSettings,
});

export const zSignReminderSettingsResetInput = z.strictObject({
  idempotencyKey: zId.optional(),
});
export type SignReminderSettingsResetInput = z.infer<typeof zSignReminderSettingsResetInput>;

export type SignReminderSettingsResetResult = {
    reset: true;
    removed: boolean;
    settings: SignReminderSettings;
  };
export const zSignReminderSettingsResetResult: z.ZodType<SignReminderSettingsResetResult, SignReminderSettingsResetResult> = z.strictObject({
  reset: z.literal(true),
  removed: z.boolean(),
  settings: zSignReminderSettings,
});

export type SignEnvelopeReminderScheduleSetInput = {
    envelopeId: string;
    autoRemindCadenceEnabled: boolean;
    reminderFirstDays: number;
    reminderRepeatDays: number;
    reminderMaxCount: number;
    reminderCustomNote?: string | null | undefined;
    expectedVersion?: number | undefined;
    idempotencyKey?: string | undefined;
  };
export const zSignEnvelopeReminderScheduleSetInput: z.ZodType<SignEnvelopeReminderScheduleSetInput, SignEnvelopeReminderScheduleSetInput> = z.strictObject({
  envelopeId: zId,
  autoRemindCadenceEnabled: z.boolean(),
  reminderFirstDays: z.number().int().min(SIGN_REMINDER_FIRST_DAYS_MIN).max(SIGN_REMINDER_FIRST_DAYS_MAX),
  reminderRepeatDays: z.number().int().min(SIGN_REMINDER_REPEAT_DAYS_MIN).max(SIGN_REMINDER_REPEAT_DAYS_MAX),
  reminderMaxCount: z.number().int().min(SIGN_REMINDER_MAX_COUNT_MIN).max(SIGN_REMINDER_MAX_COUNT_MAX),
  reminderCustomNote: z.string().max(SIGN_REMINDER_NOTE_MAX * 2).nullable().optional(),
  expectedVersion: z.number().int().positive().optional(),
  idempotencyKey: zId.optional(),
});

export type SignEnvelopeReminderScheduleSetResult = {
    envelopeId: string;
    autoRemindCadenceEnabled: boolean;
    reminderFirstDays: number;
    reminderRepeatDays: number;
    reminderMaxCount: number;
    reminderCustomNote: string | null;
    version: number;
  };
export const zSignEnvelopeReminderScheduleSetResult: z.ZodType<SignEnvelopeReminderScheduleSetResult, SignEnvelopeReminderScheduleSetResult> = z.strictObject({
  envelopeId: zId,
  autoRemindCadenceEnabled: z.boolean(),
  reminderFirstDays: z.number().int(),
  reminderRepeatDays: z.number().int(),
  reminderMaxCount: z.number().int(),
  reminderCustomNote: z.string().nullable(),
  version: z.number().int(),
});

// Scheduled send ("send later", Slice 81, #8503). Scheduling records the member's approval to send
// the draft as it is now; the worker sweep sends it at the chosen time through the send path.
export const SIGN_SCHEDULE_MAX_DAYS = 60;
export const SIGN_SCHEDULE_MIN_LEAD_MINUTES = 2;
/** A schedule more than this late (worker down, app off) is not sent; the sender is told instead. */
export const SIGN_SCHEDULE_GRACE_HOURS = 24;
/** Error codes the sweep records when a scheduled send cannot go out. */
export const SIGN_SCHEDULED_SEND_FAILURE_CODES = [
  'SIGN_SCHEDULE_CONTENT_CHANGED',
  'SIGN_SCHEDULE_SENDER_INVALID',
  'SIGN_SCHEDULE_MISSED',
  'SIGN_APPROVAL_NOT_APPROVED',
  'SIGN_APPROVAL_STALE',
  'SIGN_APPROVAL_THRESHOLD_REQUIRED',
  'SIGN_SEND_REJECTED',
] as const;
export type SignScheduledSendFailureCode = (typeof SIGN_SCHEDULED_SEND_FAILURE_CODES)[number];
export const zSignScheduledSendFailureCode = z.enum(SIGN_SCHEDULED_SEND_FAILURE_CODES);

export const zSignEnvelopeScheduleSendInput = z.strictObject({
  envelopeId: zId,
  sendAt: z.iso.datetime({ offset: true }),
  expectedVersion: z.number().int().positive().optional(),
  idempotencyKey: zId.optional(),
});
export type SignEnvelopeScheduleSendInput = z.infer<typeof zSignEnvelopeScheduleSendInput>;
export type SignEnvelopeScheduleSendResult = {
    envelopeId: string;
    scheduledSendAt: string;
    rescheduled: boolean;
    version: number;
  };
export const zSignEnvelopeScheduleSendResult: z.ZodType<SignEnvelopeScheduleSendResult, SignEnvelopeScheduleSendResult> = z.strictObject({
  envelopeId: zId,
  scheduledSendAt: z.string(),
  rescheduled: z.boolean(),
  version: z.number().int(),
});

export const zSignEnvelopeCancelScheduledSendInput = z.strictObject({
  envelopeId: zId,
  expectedVersion: z.number().int().positive().optional(),
  idempotencyKey: zId.optional(),
});
export type SignEnvelopeCancelScheduledSendInput = z.infer<typeof zSignEnvelopeCancelScheduledSendInput>;
export type SignEnvelopeCancelScheduledSendResult = {
    envelopeId: string;
    cancelled: boolean;
    version: number;
  };
export const zSignEnvelopeCancelScheduledSendResult: z.ZodType<SignEnvelopeCancelScheduledSendResult, SignEnvelopeCancelScheduledSendResult> = z.strictObject({
  envelopeId: zId,
  cancelled: z.boolean(),
  version: z.number().int(),
});

/** Worker-only: send one due scheduled draft. */
export type ZSignEnvelopeScheduledSendRunInputShape = {
    envelopeId: string;
  };
export const zSignEnvelopeScheduledSendRunInput: z.ZodType<ZSignEnvelopeScheduledSendRunInputShape, ZSignEnvelopeScheduledSendRunInputShape> = z.strictObject({ envelopeId: zId });
export type SignEnvelopeScheduledSendRunResult = {
    envelopeId: string;
    status: 'sent' | 'skipped';
  };
export const zSignEnvelopeScheduledSendRunResult: z.ZodType<SignEnvelopeScheduledSendRunResult, SignEnvelopeScheduledSendRunResult> = z.strictObject({
  envelopeId: zId,
  status: z.enum(['sent', 'skipped']),
});

/** Worker-only: clear a scheduled send that cannot go out and tell the member who scheduled it. */
export type ZSignEnvelopeScheduledSendFailInputShape = {
    envelopeId: string;
    scheduledSendAt: string;
    errorCode: (typeof SIGN_SCHEDULED_SEND_FAILURE_CODES)[number];
  };
export const zSignEnvelopeScheduledSendFailInput: z.ZodType<ZSignEnvelopeScheduledSendFailInputShape, ZSignEnvelopeScheduledSendFailInputShape> = z.strictObject({
  envelopeId: zId,
  scheduledSendAt: z.iso.datetime({ offset: true }),
  errorCode: zSignScheduledSendFailureCode,
});
export type SignEnvelopeScheduledSendFailResult = {
    envelopeId: string;
    status: 'failed' | 'skipped';
  };
export const zSignEnvelopeScheduledSendFailResult: z.ZodType<SignEnvelopeScheduledSendFailResult, SignEnvelopeScheduledSendFailResult> = z.strictObject({
  envelopeId: zId,
  status: z.enum(['failed', 'skipped']),
});

// Active envelope expiry extension (Slice 11B-a, #6592).
export const zSignEnvelopeExtendExpiryInput = z.strictObject({
  envelopeId: zId,
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
  addDays: z.number().int().min(SIGN_DEFAULT_EXPIRY_DAYS_MIN).max(SIGN_DEFAULT_EXPIRY_DAYS_MAX).optional(),
  autoRemindBeforeExpiry: z.boolean().optional(),
  expectedVersion: z.number().int().positive().optional(),
  idempotencyKey: zId.optional(),
});
export type SignEnvelopeExtendExpiryInput = z.infer<typeof zSignEnvelopeExtendExpiryInput>;

export type SignEnvelopeExtendExpiryResult = {
    envelopeId: string;
    version: number;
    expiresAt: string | null;
    autoRemindBeforeExpiry: boolean;
    previousExpiresAt: string | null;
  };
export const zSignEnvelopeExtendExpiryResult: z.ZodType<SignEnvelopeExtendExpiryResult, SignEnvelopeExtendExpiryResult> = z.strictObject({
  envelopeId: zId,
  version: z.number().int(),
  expiresAt: z.string().nullable(),
  autoRemindBeforeExpiry: z.boolean(),
  previousExpiresAt: z.string().nullable(),
});

// Folders & Starred envelopes (Slice 15a, #7353).
export type SignFolderSummary = {
    id: string;
    name: string;
    color: (typeof SIGN_FOLDER_COLORS)[number] | null;
    envelopeCount: number;
    createdAt: string;
    updatedAt: string;
  };
export const zSignFolderSummary: z.ZodType<SignFolderSummary, SignFolderSummary> = z.strictObject({
  id: zId,
  name: z.string(),
  color: zSignFolderColor.nullable(),
  envelopeCount: z.number().int().min(0),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type SignFolderListResult = {
    items: SignFolderSummary[];
    unfiledCount: number;
    starredCount: number;
  };
export const zSignFolderListResult: z.ZodType<SignFolderListResult, SignFolderListResult> = z.strictObject({
  items: z.array(zSignFolderSummary),
  unfiledCount: z.number().int().min(0),
  starredCount: z.number().int().min(0),
});

export type SignFolderCreateInput = {
    name: string;
    color?: (typeof SIGN_FOLDER_COLORS)[number] | null | undefined;
    idempotencyKey?: string | undefined;
  };
export const zSignFolderCreateInput: z.ZodType<SignFolderCreateInput, SignFolderCreateInput> = z.strictObject({
  name: z.string().min(1).max(SIGN_FOLDER_NAME_MAX * 2),
  color: zSignFolderColor.nullable().optional(),
  idempotencyKey: zId.optional(),
});

export type SignFolderCreateResult = {
    id: string;
    name: string;
    color: (typeof SIGN_FOLDER_COLORS)[number] | null;
    createdAt: string;
    updatedAt: string;
  };
export const zSignFolderCreateResult: z.ZodType<SignFolderCreateResult, SignFolderCreateResult> = z.strictObject({
  id: zId,
  name: z.string(),
  color: zSignFolderColor.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type SignFolderRenameInput = {
    folderId: string;
    name: string;
    color?: (typeof SIGN_FOLDER_COLORS)[number] | null | undefined;
    idempotencyKey?: string | undefined;
  };
export const zSignFolderRenameInput: z.ZodType<SignFolderRenameInput, SignFolderRenameInput> = z.strictObject({
  folderId: zId,
  name: z.string().min(1).max(SIGN_FOLDER_NAME_MAX * 2),
  color: zSignFolderColor.nullable().optional(),
  idempotencyKey: zId.optional(),
});

export type SignFolderRenameResult = {
    id: string;
    name: string;
    color: (typeof SIGN_FOLDER_COLORS)[number] | null;
    updatedAt: string;
  };
export const zSignFolderRenameResult: z.ZodType<SignFolderRenameResult, SignFolderRenameResult> = z.strictObject({
  id: zId,
  name: z.string(),
  color: zSignFolderColor.nullable(),
  updatedAt: z.string(),
});

export type SignFolderDeleteInput = {
    folderId: string;
    idempotencyKey?: string | undefined;
  };
export const zSignFolderDeleteInput: z.ZodType<SignFolderDeleteInput, SignFolderDeleteInput> = z.strictObject({
  folderId: zId,
  idempotencyKey: zId.optional(),
});

export type SignFolderDeleteResult = {
    folderId: string;
    deleted: true;
  };
export const zSignFolderDeleteResult: z.ZodType<SignFolderDeleteResult, SignFolderDeleteResult> = z.strictObject({
  folderId: zId,
  deleted: z.literal(true),
});

export type SignEnvelopeFolderSetInput = {
    envelopeId: string;
    folderId: string | null;
    idempotencyKey?: string | undefined;
  };
export const zSignEnvelopeFolderSetInput: z.ZodType<SignEnvelopeFolderSetInput, SignEnvelopeFolderSetInput> = z.strictObject({
  envelopeId: zId,
  folderId: zId.nullable(),
  idempotencyKey: zId.optional(),
});

export type SignEnvelopeFolderSetResult = {
    envelopeId: string;
    folderId: string | null;
    folderName: string | null;
  };
export const zSignEnvelopeFolderSetResult: z.ZodType<SignEnvelopeFolderSetResult, SignEnvelopeFolderSetResult> = z.strictObject({
  envelopeId: zId,
  folderId: zId.nullable(),
  folderName: z.string().nullable(),
});

export type SignEnvelopeStarSetInput = {
    envelopeId: string;
    starred: boolean;
    idempotencyKey?: string | undefined;
  };
export const zSignEnvelopeStarSetInput: z.ZodType<SignEnvelopeStarSetInput, SignEnvelopeStarSetInput> = z.strictObject({
  envelopeId: zId,
  starred: z.boolean(),
  idempotencyKey: zId.optional(),
});

export type SignEnvelopeStarSetResult = {
    envelopeId: string;
    starred: boolean;
  };
export const zSignEnvelopeStarSetResult: z.ZodType<SignEnvelopeStarSetResult, SignEnvelopeStarSetResult> = z.strictObject({
  envelopeId: zId,
  starred: z.boolean(),
});

// Vy folder suggestion for an envelope (Slice 15b, #7483).
export type SignFolderSuggestInput = {
    envelopeId: string;
    language?: 'vi' | 'en' | undefined;
  };
export const zSignFolderSuggestInput: z.ZodType<SignFolderSuggestInput, SignFolderSuggestInput> = z.strictObject({
  envelopeId: zId,
  language: z.enum(['vi', 'en']).optional(),
});

export type SignFolderSuggestResult = {
    ai: 'used' | 'off' | 'budget' | 'busy' | 'failed';
    tainted: true;
    proposedByAi: boolean;
    folderId: string | null;
    suggestedName: string;
    reason: string;
    language: 'vi' | 'en';
  };
export const zSignFolderSuggestResult: z.ZodType<SignFolderSuggestResult, SignFolderSuggestResult> = z.strictObject({
  ai: z.enum(['used', 'off', 'budget', 'busy', 'failed']),
  tainted: z.literal(true),
  proposedByAi: z.boolean(),
  folderId: zId.nullable(),
  suggestedName: z.string(),
  reason: z.string(),
  language: z.enum(['vi', 'en']),
});

// Signer attachment checklist completeness check & Vy summary (Slice 23, #7785).
export type SignAttachmentChecklistCheckInput = {
    envelopeId: string;
    language?: 'vi' | 'en' | undefined;
    useAi?: boolean | undefined;
  };
export const zSignAttachmentChecklistCheckInput: z.ZodType<SignAttachmentChecklistCheckInput, SignAttachmentChecklistCheckInput> = z.strictObject({
  envelopeId: zId,
  language: z.enum(['vi', 'en']).optional(),
  useAi: z.boolean().optional(),
});

export type SignAttachmentChecklistFindingContract = {
    code: 'MISSING_REQUIRED' | 'SUSPICIOUS_TINY_FILE' | 'DUPLICATE_SHA256' | 'LABEL_FILENAME_MISMATCH' | 'KYC_MISMATCH';
    severity: 'blocker' | 'warning';
    fieldId: string;
    label: string;
    signerName: string;
    detail: string;
  };
export const zSignAttachmentChecklistFinding: z.ZodType<SignAttachmentChecklistFindingContract, SignAttachmentChecklistFindingContract> = z.strictObject({
  code: z.enum([
    'MISSING_REQUIRED',
    'SUSPICIOUS_TINY_FILE',
    'DUPLICATE_SHA256',
    'LABEL_FILENAME_MISMATCH',
    'KYC_MISMATCH',
  ]),
  severity: z.enum(['blocker', 'warning']),
  fieldId: zId,
  label: z.string(),
  signerName: z.string(),
  detail: z.string(),
});

export type SignAttachmentChecklistCheckResult = {
    ai: 'used' | 'off' | 'budget' | 'busy' | 'failed';
    source: 'ai' | 'deterministic';
    tainted: true;
    proposedByAi: boolean;
    totalSlots: number;
    requiredSlots: number;
    uploadedSlots: number;
    uploadedRequiredSlots: number;
    missingRequiredCount: number;
    ready: boolean;
    findings: SignAttachmentChecklistFindingContract[];
    summaryText: string;
    requestMessage: string | null;
    language: 'vi' | 'en';
  };
export const zSignAttachmentChecklistCheckResult: z.ZodType<SignAttachmentChecklistCheckResult, SignAttachmentChecklistCheckResult> = z.strictObject({
  ai: z.enum(['used', 'off', 'budget', 'busy', 'failed']),
  source: z.enum(['ai', 'deterministic']),
  tainted: z.literal(true),
  proposedByAi: z.boolean(),
  totalSlots: z.number().int().min(0),
  requiredSlots: z.number().int().min(0),
  uploadedSlots: z.number().int().min(0),
  uploadedRequiredSlots: z.number().int().min(0),
  missingRequiredCount: z.number().int().min(0),
  ready: z.boolean(),
  findings: z.array(zSignAttachmentChecklistFinding),
  summaryText: z.string(),
  requestMessage: z.string().nullable(),
  language: z.enum(['vi', 'en']),
});

// Saved signer directory & 1-click envelope duplicate (Slice 18, #7722).
export const SIGN_SIGNER_DIRECTORY_SEARCH_MAX = 200;
export const SIGN_SIGNER_DIRECTORY_LIMIT_MAX = 30;
export const SIGN_SIGNER_DIRECTORY_LIMIT_DEFAULT = 20;

export type SignSignerDirectoryInput = {
    search?: string | undefined;
    limit?: number | undefined;
  };
export const zSignSignerDirectoryInput: z.ZodType<SignSignerDirectoryInput, SignSignerDirectoryInput> = z.strictObject({
  search: z.string().max(SIGN_SIGNER_DIRECTORY_SEARCH_MAX).optional(),
  limit: z.number().int().min(1).max(SIGN_SIGNER_DIRECTORY_LIMIT_MAX).optional(),
});

export type SignSignerDirectoryItem = {
    name: string;
    email: string | null;
    phone: string | null;
    signerRole: (typeof SIGN_SIGNER_ROLES)[number];
    lastUsedAt: string;
  };
export const zSignSignerDirectoryItem: z.ZodType<SignSignerDirectoryItem, SignSignerDirectoryItem> = z.strictObject({
  name: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  signerRole: zSignSignerRole,
  lastUsedAt: z.string(),
});

export type SignSignerDirectoryResult = {
    items: SignSignerDirectoryItem[];
  };
export const zSignSignerDirectoryResult: z.ZodType<SignSignerDirectoryResult, SignSignerDirectoryResult> = z.strictObject({
  items: z.array(zSignSignerDirectoryItem),
});

export const zSignEnvelopeDuplicateInput = z.strictObject({
  envelopeId: zId,
  title: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .refine(hasNoNul, 'NUL characters are not permitted')
    .optional(),
  idempotencyKey: zId.optional(),
});
export type SignEnvelopeDuplicateInput = z.infer<typeof zSignEnvelopeDuplicateInput>;

export type SignEnvelopeDuplicateResult = {
    envelopeId: string;
    title: string;
    status: (typeof SIGN_ENVELOPE_STATUSES)[number];
    inspectStatus: (typeof SIGN_INSPECT_STATUSES)[number];
    version: number;
  };
export const zSignEnvelopeDuplicateResult: z.ZodType<SignEnvelopeDuplicateResult, SignEnvelopeDuplicateResult> = z.strictObject({
  envelopeId: zId,
  title: z.string(),
  status: zSignEnvelopeStatus,
  inspectStatus: zSignInspectStatus,
  version: z.number().int(),
});

// ---------------------------------------------------------------------------
// Slice 20 (#7731, Refs #3318): Reusable SME Clause Snippets Library
// ---------------------------------------------------------------------------

export const SIGN_CLAUSE_SNIPPET_CATEGORIES = [
  'payment',
  'penalty',
  'confidentiality',
  'termination',
  'warranty',
  'dispute',
  'custom',
] as const;
export const zSignClauseSnippetCategory = z.enum(SIGN_CLAUSE_SNIPPET_CATEGORIES);
export type SignClauseSnippetCategory = z.infer<typeof zSignClauseSnippetCategory>;

export const SIGN_CLAUSE_SNIPPET_TITLE_MAX = 200;
export const SIGN_CLAUSE_SNIPPET_BODY_MAX = 3000;
export const SIGN_CLAUSE_SNIPPET_LIST_LIMIT = 100;

export type SignClauseSnippetRecord = {
    id: string;
    title: string;
    category: SignClauseSnippetCategory;
    body: string;
    templateKinds: (typeof SIGN_STARTER_TEMPLATE_KINDS)[number][];
    createdBy: string;
    updatedBy: string;
    createdAt: string;
    updatedAt: string;
  };
export const zSignClauseSnippetRecord: z.ZodType<SignClauseSnippetRecord, SignClauseSnippetRecord> = z.strictObject({
  id: zId,
  title: z.string(),
  category: zSignClauseSnippetCategory,
  body: z.string(),
  templateKinds: z.array(zSignStarterTemplateKind),
  createdBy: zId,
  updatedBy: zId,
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type SignClauseSnippetListInput = {
    search?: string | undefined;
    category?: SignClauseSnippetCategory | undefined;
    templateKind?: (typeof SIGN_STARTER_TEMPLATE_KINDS)[number] | undefined;
  };
export const zSignClauseSnippetListInput: z.ZodType<SignClauseSnippetListInput, SignClauseSnippetListInput> = z.strictObject({
  search: z.string().trim().max(SIGN_CLAUSE_SNIPPET_TITLE_MAX).optional(),
  category: zSignClauseSnippetCategory.optional(),
  templateKind: zSignStarterTemplateKind.optional(),
});

export type SignClauseSnippetListResult = {
    items: SignClauseSnippetRecord[];
    canManage: boolean;
  };
export const zSignClauseSnippetListResult: z.ZodType<SignClauseSnippetListResult, SignClauseSnippetListResult> = z.strictObject({
  items: z.array(zSignClauseSnippetRecord),
  canManage: z.boolean(),
});

export const zSignClauseSnippetUpsertInput = z.strictObject({
  snippetId: zId.optional(),
  title: z.string().min(1).max(SIGN_CLAUSE_SNIPPET_TITLE_MAX * 2),
  category: zSignClauseSnippetCategory.default('custom'),
  body: z.string().min(1).max(SIGN_CLAUSE_SNIPPET_BODY_MAX * 2),
  templateKinds: z.array(zSignStarterTemplateKind).max(SIGN_STARTER_TEMPLATE_KINDS.length).optional(),
  idempotencyKey: zId.optional(),
});
export type SignClauseSnippetUpsertInput = z.infer<typeof zSignClauseSnippetUpsertInput>;

export const zSignClauseSnippetDeleteInput = z.strictObject({
  snippetId: zId,
  idempotencyKey: zId.optional(),
});
export type SignClauseSnippetDeleteInput = z.infer<typeof zSignClauseSnippetDeleteInput>;

export type SignClauseSnippetDeleteResult = {
    snippetId: string;
    deleted: boolean;
  };
export const zSignClauseSnippetDeleteResult: z.ZodType<SignClauseSnippetDeleteResult, SignClauseSnippetDeleteResult> = z.strictObject({
  snippetId: zId,
  deleted: z.boolean(),
});

export const zSignClauseSnippetSeedDefaultsInput = z.strictObject({
  idempotencyKey: zId.optional(),
});
export type SignClauseSnippetSeedDefaultsInput = z.infer<typeof zSignClauseSnippetSeedDefaultsInput>;

export type SignClauseSnippetSeedDefaultsResult = {
    insertedCount: number;
    items: SignClauseSnippetRecord[];
    canManage: boolean;
  };
export const zSignClauseSnippetSeedDefaultsResult: z.ZodType<SignClauseSnippetSeedDefaultsResult, SignClauseSnippetSeedDefaultsResult> = z.strictObject({
  insertedCount: z.number().int().min(0),
  items: z.array(zSignClauseSnippetRecord),
  canManage: z.boolean(),
});

// Vy form-field suggestion for an uploaded PDF template (Slice 21, #7736).
const zSignTemplateFormAiFieldType = z.enum(['signature', 'initials', 'stamp', 'date', 'text', 'number', 'checkbox']);

export type SignTemplateSuggestedField = {
    fieldKey: string;
    fieldType: 'signature' | 'initials' | 'stamp' | 'date' | 'text' | 'number' | 'checkbox';
    pageNumber: number;
    xNorm: number;
    yNorm: number;
    wNorm: number;
    hNorm: number;
    label: string;
    required: boolean;
    confidence: number | null;
    proposedByAi: boolean;
  };
export const zSignTemplateSuggestedField: z.ZodType<SignTemplateSuggestedField, SignTemplateSuggestedField> = z.strictObject({
  fieldKey: z.string().min(1).max(64),
  fieldType: zSignTemplateFormAiFieldType,
  pageNumber: z.number().int().min(1).max(SIGN_MAX_PAGES),
  xNorm: z.number().min(0).max(1),
  yNorm: z.number().min(0).max(1),
  wNorm: z.number().min(0.01).max(1),
  hNorm: z.number().min(0.01).max(1),
  label: z.string().min(1).max(120),
  required: z.boolean(),
  confidence: z.number().min(0).max(1).nullable(),
  proposedByAi: z.boolean(),
});

export const zSignTemplateSuggestFieldsInput = z.strictObject({
  templateId: zId,
  pages: z
    .array(z.strictObject({ page: z.number().int().min(1).max(SIGN_MAX_PAGES), text: z.string().max(250_000) }))
    .max(SIGN_MAX_PAGES)
    .optional(),
  language: z.enum(['vi', 'en']).optional(),
  // Send a neutral title to the model instead of the template's own (#8426): a
  // template saved from a sent contract can carry the counterparty's name.
  omitTitle: z.boolean().optional(),
});
export type SignTemplateSuggestFieldsInput = z.infer<typeof zSignTemplateSuggestFieldsInput>;

export type SignTemplateSuggestFieldsResult = {
    ai: (typeof SIGN_AI_OUTCOME_STATES)[number];
    source: 'ai' | 'deterministic';
    tainted: true;
    proposedByAi: boolean;
    fields: SignTemplateSuggestedField[];
    language: 'vi' | 'en';
  };
export const zSignTemplateSuggestFieldsResult: z.ZodType<SignTemplateSuggestFieldsResult, SignTemplateSuggestFieldsResult> = z.strictObject({
  ai: zSignAiOutcomeState,
  source: z.enum(['ai', 'deterministic']),
  tainted: z.literal(true),
  proposedByAi: z.boolean(),
  fields: z.array(zSignTemplateSuggestedField),
  language: z.enum(['vi', 'en']),
});

// ---------------------------------------------------------------------------
// Slice 22 (#7784): Saved signature & company stamp clarity check
// ---------------------------------------------------------------------------

export const zSignSignatureKitAssetKind = z.enum([
  'signature',
  'initials',
  'company_stamp',
  'title_stamp',
  'custom_stamp',
]);
export type SignSignatureKitAssetKindContract = z.infer<typeof zSignSignatureKitAssetKind>;

export const zSignSignatureKitIssueCode = z.enum([
  'LOW_RESOLUTION',
  'OPAQUE_BACKGROUND',
  'LOW_CONTRAST',
  'SPARSE_INK',
  'EXCESSIVE_INK',
  'TIGHT_CROP',
  'LOW_RED_INK',
  'LARGE_FILE',
]);
export type SignSignatureKitIssueCodeContract = z.infer<typeof zSignSignatureKitIssueCode>;

export type SignSignatureKitMetricsInput = {
    widthPx: number;
    heightPx: number;
    byteLength: number;
    transparentRatio: number;
    inkCoverageRatio: number;
    averageInkContrast: number;
    redInkRatio: number;
    minMarginRatio: number;
    clippedEdges: boolean;
  };
export const zSignSignatureKitMetricsInput: z.ZodType<SignSignatureKitMetricsInput, SignSignatureKitMetricsInput> = z.strictObject({
  widthPx: z.number().int().min(1).max(SIGN_SIGNATURE_PNG_MAX_WIDTH),
  heightPx: z.number().int().min(1).max(SIGN_SIGNATURE_PNG_MAX_HEIGHT),
  byteLength: z.number().int().min(0).max(512 * 1024),
  transparentRatio: z.number().min(0).max(1),
  inkCoverageRatio: z.number().min(0).max(1),
  averageInkContrast: z.number().min(0).max(1),
  redInkRatio: z.number().min(0).max(1),
  minMarginRatio: z.number().min(0).max(1),
  clippedEdges: z.boolean(),
});

export type SignSignatureKitCheckInput = {
    assetKind: SignSignatureKitAssetKindContract;
    label?: string | null | undefined;
    metrics: SignSignatureKitMetricsInput;
    language?: 'vi' | 'en' | undefined;
    includeAi?: boolean | undefined;
  };
export const zSignSignatureKitCheckInput: z.ZodType<SignSignatureKitCheckInput, SignSignatureKitCheckInput> = z.strictObject({
  assetKind: zSignSignatureKitAssetKind,
  label: z.string().trim().max(120).nullable().optional(),
  metrics: zSignSignatureKitMetricsInput,
  language: z.enum(['vi', 'en']).optional(),
  includeAi: z.boolean().optional(),
});

export type SignSignatureKitCheckIssueContract = {
    code: SignSignatureKitIssueCodeContract;
    severity: 'info' | 'warn';
    message: string;
  };
export const zSignSignatureKitCheckIssue: z.ZodType<SignSignatureKitCheckIssueContract, SignSignatureKitCheckIssueContract> = z.strictObject({
  code: zSignSignatureKitIssueCode,
  severity: z.enum(['info', 'warn']),
  message: z.string(),
});

export type SignSignatureKitCheckResult = {
    ai: (typeof SIGN_AI_OUTCOME_STATES)[number];
    source: 'ai' | 'deterministic';
    tainted: true;
    proposedByAi: boolean;
    readiness: 'ready' | 'needs_attention';
    score: number;
    issues: SignSignatureKitCheckIssueContract[];
    tips: string[];
    language: 'vi' | 'en';
  };
export const zSignSignatureKitCheckResult: z.ZodType<SignSignatureKitCheckResult, SignSignatureKitCheckResult> = z.strictObject({
  ai: zSignAiOutcomeState,
  source: z.enum(['ai', 'deterministic']),
  tainted: z.literal(true),
  proposedByAi: z.boolean(),
  readiness: z.enum(['ready', 'needs_attention']),
  score: z.number().int().min(0).max(100),
  issues: z.array(zSignSignatureKitCheckIssue),
  tips: z.array(z.string()).min(1).max(3),
  language: z.enum(['vi', 'en']),
});

// ---------------------------------------------------------------------------
// Wave 4B Slice 30 (#7840): Multi-installment payment schedule & per-milestone VietQR
// ---------------------------------------------------------------------------

export const SIGN_INSTALLMENT_MAX_ITEMS = 24;
export const SIGN_INSTALLMENT_LABEL_MAX = 200;
export const SIGN_INSTALLMENT_DUE_TRIGGER_MAX = 200;
export const SIGN_INSTALLMENT_PAID_NOTE_MAX = 300;
export const SIGN_INSTALLMENT_PRESETS = ['50_50', '30_40_30', '30_70'] as const;
export type SignInstallmentPreset = (typeof SIGN_INSTALLMENT_PRESETS)[number];
export const zSignInstallmentPreset = z.enum(SIGN_INSTALLMENT_PRESETS);

export const zSignInstallmentStatus = z.enum(['pending', 'paid', 'waived']);
export type SignInstallmentStatusContract = z.infer<typeof zSignInstallmentStatus>;

export const zSignInstallmentAmountString = z
  .string()
  .trim()
  .regex(/^\d+(?:\.0{1,4})?$/, 'Amount must be a positive whole VND integer');

export const zSignInstallmentPercentString = z
  .string()
  .trim()
  .regex(/^\d{1,3}(?:\.\d{1,2})?$/, 'Percent must be between 0.01 and 100');

export const zSignInstallmentDateString = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD');

export type SignInstallmentBankSummaryContract = {
  bankCode: string;
  bankName: string;
  accountNumber: string;
  accountHolder: string;
  financeBankAccount: string | null;
};
export const zSignInstallmentBankSummary: z.ZodType<
  SignInstallmentBankSummaryContract,
  SignInstallmentBankSummaryContract
> = z.strictObject({
  bankCode: z.string(),
  bankName: z.string(),
  accountNumber: z.string(),
  accountHolder: z.string(),
  financeBankAccount: z.string().nullable(),
});

export type SignEnvelopeInstallmentRecordContract = {
  id: string;
  orgId: string;
  envelopeId: string;
  seq: number;
  label: string;
  amount: string;
  currency: 'VND';
  percent: string | null;
  dueDate: string | null;
  dueTrigger: string | null;
  paymentCode: string;
  status: SignInstallmentStatusContract;
  paidAt: string | null;
  paidBy: string | null;
  paidNote: string | null;
  autoRemindEnabled: boolean;
  preDueRemindedAt: string | null;
  overdueRemindedAt: string | null;
  lastRemindedAt: string | null;
  reminderCount: number;
  emvcoPayload: string | null;
  createdBy: string | null;
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
};
export const zSignEnvelopeInstallmentRecord: z.ZodType<
  SignEnvelopeInstallmentRecordContract,
  SignEnvelopeInstallmentRecordContract
> = z.strictObject({
  id: zId,
  orgId: zId,
  envelopeId: zId,
  seq: z.number().int().min(1).max(SIGN_INSTALLMENT_MAX_ITEMS),
  label: z.string(),
  amount: z.string(),
  currency: z.literal('VND'),
  percent: z.string().nullable(),
  dueDate: z.string().nullable(),
  dueTrigger: z.string().nullable(),
  paymentCode: z.string(),
  status: zSignInstallmentStatus,
  paidAt: z.string().nullable(),
  paidBy: zId.nullable(),
  paidNote: z.string().nullable(),
  autoRemindEnabled: z.boolean(),
  preDueRemindedAt: z.string().nullable(),
  overdueRemindedAt: z.string().nullable(),
  lastRemindedAt: z.string().nullable(),
  reminderCount: z.number().int().min(0),
  emvcoPayload: z.string().nullable(),
  createdBy: zId.nullable(),
  updatedBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type SignInstallmentListInput = {
    envelopeId: string;
  };
export const zSignInstallmentListInput: z.ZodType<SignInstallmentListInput, SignInstallmentListInput> = z.strictObject({
  envelopeId: zId,
});

export type SignInstallmentListResult = {
  envelopeId: string;
  items: SignEnvelopeInstallmentRecordContract[];
  bank: SignInstallmentBankSummaryContract | null;
  totalAmount: string;
  paidAmount: string;
  pendingAmount: string;
  waivedAmount: string;
};
export const zSignInstallmentListResult: z.ZodType<
  SignInstallmentListResult,
  SignInstallmentListResult
> = z.strictObject({
  envelopeId: zId,
  items: z.array(zSignEnvelopeInstallmentRecord),
  bank: zSignInstallmentBankSummary.nullable(),
  totalAmount: z.string(),
  paidAmount: z.string(),
  pendingAmount: z.string(),
  waivedAmount: z.string(),
});

export type SignInstallmentDraftItemInput = {
    label: string;
    amount: string;
    percent?: string | null | undefined;
    dueDate?: string | null | undefined;
    dueTrigger?: string | null | undefined;
    paymentCode?: string | undefined;
    autoRemindEnabled?: boolean | undefined;
  };
export const zSignInstallmentDraftItemInput: z.ZodType<SignInstallmentDraftItemInput, SignInstallmentDraftItemInput> = z.strictObject({
  label: z.string().trim().min(1).max(SIGN_INSTALLMENT_LABEL_MAX),
  amount: zSignInstallmentAmountString,
  percent: zSignInstallmentPercentString.nullable().optional(),
  dueDate: zSignInstallmentDateString.nullable().optional(),
  dueTrigger: z.string().trim().min(1).max(SIGN_INSTALLMENT_DUE_TRIGGER_MAX).nullable().optional(),
  paymentCode: z.string().trim().regex(SIGN_DEPOSIT_MEMO_TOKEN_PATTERN).optional(),
  autoRemindEnabled: z.boolean().optional(),
});

export const zSignInstallmentReplaceInput = z
  .strictObject({
    envelopeId: zId,
    preset: zSignInstallmentPreset.optional(),
    totalAmount: zSignInstallmentAmountString.optional(),
    items: z.array(zSignInstallmentDraftItemInput).max(SIGN_INSTALLMENT_MAX_ITEMS).optional(),
    idempotencyKey: zId.optional(),
  })
  .superRefine((input, ctx) => {
    const hasPreset = input.preset !== undefined;
    const hasItems = input.items !== undefined;
    if (hasPreset && hasItems) {
      ctx.addIssue({
        code: 'custom',
        path: ['preset'],
        message: 'Provide either preset with totalAmount or explicit items, not both',
      });
    }
    if (hasPreset && !input.totalAmount) {
      ctx.addIssue({
        code: 'custom',
        path: ['totalAmount'],
        message: 'totalAmount is required when applying a preset',
      });
    }
    if (!hasPreset && !hasItems) {
      ctx.addIssue({
        code: 'custom',
        path: ['items'],
        message: 'Provide items or a preset with totalAmount',
      });
    }
  });
export type SignInstallmentReplaceInput = z.infer<typeof zSignInstallmentReplaceInput>;

export type SignInstallmentMarkPaidInput = {
    envelopeId: string;
    installmentId: string;
    paidAt?: string | undefined;
    paidNote?: string | null | undefined;
    idempotencyKey?: string | undefined;
  };
export const zSignInstallmentMarkPaidInput: z.ZodType<SignInstallmentMarkPaidInput, SignInstallmentMarkPaidInput> = z.strictObject({
  envelopeId: zId,
  installmentId: zId,
  paidAt: z.iso.datetime({ offset: true }).optional(),
  paidNote: z.string().trim().max(SIGN_INSTALLMENT_PAID_NOTE_MAX).nullable().optional(),
  idempotencyKey: zId.optional(),
});

export type SignInstallmentWaiveInput = {
    envelopeId: string;
    installmentId: string;
    paidNote?: string | null | undefined;
    idempotencyKey?: string | undefined;
  };
export const zSignInstallmentWaiveInput: z.ZodType<SignInstallmentWaiveInput, SignInstallmentWaiveInput> = z.strictObject({
  envelopeId: zId,
  installmentId: zId,
  paidNote: z.string().trim().max(SIGN_INSTALLMENT_PAID_NOTE_MAX).nullable().optional(),
  idempotencyKey: zId.optional(),
});

export type SignInstallmentExtractInput = {
    envelopeId: string;
    totalAmount?: string | null | undefined;
    language?: 'vi' | 'en' | undefined;
    includeAi?: boolean | undefined;
  };
export const zSignInstallmentExtractInput: z.ZodType<SignInstallmentExtractInput, SignInstallmentExtractInput> = z.strictObject({
  envelopeId: zId,
  totalAmount: zSignInstallmentAmountString.nullable().optional(),
  language: z.enum(['vi', 'en']).optional(),
  includeAi: z.boolean().optional(),
});

export type SignInstallmentExtractDraftItemContract = {
    seq: number;
    label: string;
    amount: string;
    percent: string | null;
    dueDate: string | null;
    dueTrigger: string | null;
  };
export const zSignInstallmentExtractDraftItem: z.ZodType<SignInstallmentExtractDraftItemContract, SignInstallmentExtractDraftItemContract> = z.strictObject({
  seq: z.number().int().min(1).max(SIGN_INSTALLMENT_MAX_ITEMS),
  label: z.string(),
  amount: z.string(),
  percent: z.string().nullable(),
  dueDate: z.string().nullable(),
  dueTrigger: z.string().nullable(),
});

export type SignInstallmentExtractResult = {
    envelopeId: string;
    ai: (typeof SIGN_AI_OUTCOME_STATES)[number];
    source: 'ai' | 'deterministic';
    tainted: true;
    proposedByAi: boolean;
    totalAmount: string | null;
    items: SignInstallmentExtractDraftItemContract[];
    note: string | null;
    language: 'vi' | 'en';
  };
export const zSignInstallmentExtractResult: z.ZodType<SignInstallmentExtractResult, SignInstallmentExtractResult> = z.strictObject({
  envelopeId: zId,
  ai: zSignAiOutcomeState,
  source: z.enum(['ai', 'deterministic']),
  tainted: z.literal(true),
  proposedByAi: z.boolean(),
  totalAmount: z.string().nullable(),
  items: z.array(zSignInstallmentExtractDraftItem),
  note: z.string().nullable(),
  language: z.enum(['vi', 'en']),
});

export const SIGN_INSTALLMENT_REMINDER_CHANNELS = ['email', 'zalo_oa'] as const;
export type SignInstallmentReminderChannel = (typeof SIGN_INSTALLMENT_REMINDER_CHANNELS)[number];
export const zSignInstallmentReminderChannel = z.enum(SIGN_INSTALLMENT_REMINDER_CHANNELS);

export type SignInstallmentSetAutoRemindInput = {
    envelopeId: string;
    installmentId: string;
    autoRemindEnabled: boolean;
    idempotencyKey?: string | undefined;
  };
export const zSignInstallmentSetAutoRemindInput: z.ZodType<SignInstallmentSetAutoRemindInput, SignInstallmentSetAutoRemindInput> = z.strictObject({
  envelopeId: zId,
  installmentId: zId,
  autoRemindEnabled: z.boolean(),
  idempotencyKey: zId.optional(),
});

export type SignInstallmentSendReminderInput = {
    envelopeId: string;
    installmentId: string;
    channel: (typeof SIGN_INSTALLMENT_REMINDER_CHANNELS)[number];
    recipientEmail?: string | null | undefined;
    recipientName?: string | null | undefined;
    subject?: string | null | undefined;
    message?: string | null | undefined;
    language?: 'vi' | 'en' | undefined;
    idempotencyKey?: string | undefined;
  };
export const zSignInstallmentSendReminderInput: z.ZodType<SignInstallmentSendReminderInput, SignInstallmentSendReminderInput> = z.strictObject({
  envelopeId: zId,
  installmentId: zId,
  channel: zSignInstallmentReminderChannel,
  recipientEmail: z.string().trim().email().max(254).nullable().optional(),
  recipientName: z.string().trim().max(200).nullable().optional(),
  subject: z.string().trim().max(200).nullable().optional(),
  message: z.string().trim().max(1500).nullable().optional(),
  language: z.enum(['vi', 'en']).optional(),
  idempotencyKey: zId.optional(),
});

export type SignInstallmentSendReminderResult = {
    installment: SignEnvelopeInstallmentRecordContract;
    channel: (typeof SIGN_INSTALLMENT_REMINDER_CHANNELS)[number];
    mailId: string | null;
    mailStatus: 'sending' | 'queued' | 'suppressed' | null;
    recipientEmail: string | null;
  };
export const zSignInstallmentSendReminderResult: z.ZodType<SignInstallmentSendReminderResult, SignInstallmentSendReminderResult> = z.strictObject({
  installment: zSignEnvelopeInstallmentRecord,
  channel: zSignInstallmentReminderChannel,
  mailId: zId.nullable(),
  mailStatus: z.enum(['sending', 'queued', 'suppressed']).nullable(),
  recipientEmail: z.string().nullable(),
});

export type SignInstallmentRemindSweepInput = {
    now?: string | undefined;
  };
export const zSignInstallmentRemindSweepInput: z.ZodType<SignInstallmentRemindSweepInput, SignInstallmentRemindSweepInput> = z.strictObject({
  now: z.iso.datetime({ offset: true }).optional(),
});

export type SignInstallmentRemindSweepResult = {
    installmentsReminded: number;
    preDueSent: number;
    overdueSent: number;
    queuedEmails: number;
    suppressedEmails: number;
  };
export const zSignInstallmentRemindSweepResult: z.ZodType<SignInstallmentRemindSweepResult, SignInstallmentRemindSweepResult> = z.strictObject({
  installmentsReminded: z.number().int().min(0),
  preDueSent: z.number().int().min(0),
  overdueSent: z.number().int().min(0),
  queuedEmails: z.number().int().min(0),
  suppressedEmails: z.number().int().min(0),
});

export type SignInstallmentReminderDraftInput = {
    envelopeId: string;
    installmentId: string;
    channel?: (typeof SIGN_INSTALLMENT_REMINDER_CHANNELS)[number] | undefined;
    language?: 'vi' | 'en' | undefined;
    includeAi?: boolean | undefined;
  };
export const zSignInstallmentReminderDraftInput: z.ZodType<SignInstallmentReminderDraftInput, SignInstallmentReminderDraftInput> = z.strictObject({
  envelopeId: zId,
  installmentId: zId,
  channel: zSignInstallmentReminderChannel.optional(),
  language: z.enum(['vi', 'en']).optional(),
  includeAi: z.boolean().optional(),
});

export type SignInstallmentReminderDraftResult = {
    envelopeId: string;
    installmentId: string;
    ai: (typeof SIGN_AI_OUTCOME_STATES)[number];
    source: 'ai' | 'deterministic';
    tainted: true;
    proposedByAi: boolean;
    subject: string;
    body: string;
    language: 'vi' | 'en';
  };
export const zSignInstallmentReminderDraftResult: z.ZodType<SignInstallmentReminderDraftResult, SignInstallmentReminderDraftResult> = z.strictObject({
  envelopeId: zId,
  installmentId: zId,
  ai: zSignAiOutcomeState,
  source: z.enum(['ai', 'deterministic']),
  tainted: z.literal(true),
  proposedByAi: z.boolean(),
  subject: z.string(),
  body: z.string(),
  language: z.enum(['vi', 'en']),
});

// Counterparty contract lineage view (Slice 37, #7882).
export const SIGN_COUNTERPARTY_LINEAGE_LIMIT_DEFAULT = 25;
export const SIGN_COUNTERPARTY_LINEAGE_LIMIT_MAX = 50;

export const zSignCounterpartyLineageInput = z.strictObject({
  search: z.string().trim().max(SIGN_ENVELOPE_SEARCH_MAX).optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(SIGN_COUNTERPARTY_LINEAGE_LIMIT_MAX)
    .default(SIGN_COUNTERPARTY_LINEAGE_LIMIT_DEFAULT),
});
export type SignCounterpartyLineageInput = z.infer<typeof zSignCounterpartyLineageInput>;

export type SignCounterpartyLineageNode = {
  id: string;
  title: string;
  status: (typeof SIGN_ENVELOPE_STATUSES)[number];
  sourceKind: (typeof SIGN_SOURCE_KINDS)[number];
  parentEnvelopeId: string | null;
  relationshipKind: SignRelationshipKind | null;
  depth: number;
  createdAt: string;
  completedAt: string | null;
  effectiveDate: string | null;
  expiryDate: string | null;
  contractValue: string | null;
  currency: string | null;
  obligationStatus: string | null;
  sourceFileId: string | null;
  signerEmails?: string[] | undefined;
  signerRoleLabels?: string[] | undefined;
};
export const zSignCounterpartyLineageNode: z.ZodType<
  SignCounterpartyLineageNode,
  SignCounterpartyLineageNode
> = z.strictObject({
  id: zId,
  title: z.string(),
  status: zSignEnvelopeStatus,
  sourceKind: zSignSourceKind,
  parentEnvelopeId: zId.nullable(),
  relationshipKind: zSignRelationshipKind.nullable(),
  depth: z.number().int().min(0),
  createdAt: z.string(),
  completedAt: z.string().nullable(),
  effectiveDate: z.string().nullable(),
  expiryDate: z.string().nullable(),
  contractValue: z.string().nullable(),
  currency: z.string().nullable(),
  obligationStatus: z.string().nullable(),
  sourceFileId: zId.nullable(),
  signerEmails: z.array(z.string()).optional(),
  signerRoleLabels: z.array(z.string()).optional(),
});

export type SignCounterpartyLatestTerms = {
  sourceEnvelopeId: string;
  sourceTitle: string;
  sourceStatus: (typeof SIGN_ENVELOPE_STATUSES)[number];
  relationshipKind: SignRelationshipKind | null;
  effectiveDate: string | null;
  expiryDate: string | null;
  contractValue: string | null;
  currency: string | null;
  isExpiringSoon: boolean;
  isExpired: boolean;
};
export const zSignCounterpartyLatestTerms: z.ZodType<
  SignCounterpartyLatestTerms,
  SignCounterpartyLatestTerms
> = z.strictObject({
  sourceEnvelopeId: zId,
  sourceTitle: z.string(),
  sourceStatus: zSignEnvelopeStatus,
  relationshipKind: zSignRelationshipKind.nullable(),
  effectiveDate: z.string().nullable(),
  expiryDate: z.string().nullable(),
  contractValue: z.string().nullable(),
  currency: z.string().nullable(),
  isExpiringSoon: z.boolean(),
  isExpired: z.boolean(),
});

export type SignCounterpartyChain = {
  rootEnvelopeId: string;
  nodes: SignCounterpartyLineageNode[];
  latestTerms: SignCounterpartyLatestTerms;
};
export const zSignCounterpartyChain: z.ZodType<SignCounterpartyChain, SignCounterpartyChain> =
  z.strictObject({
    rootEnvelopeId: zId,
    nodes: z.array(zSignCounterpartyLineageNode),
    latestTerms: zSignCounterpartyLatestTerms,
  });

export type SignCounterpartyGroup = {
  counterpartyKey: string;
  displayName: string;
  email: string | null;
  totalContracts: number;
  activeCount: number;
  expiringCount: number;
  chains: SignCounterpartyChain[];
  latestActivityAt: string;
};
export const zSignCounterpartyGroup: z.ZodType<SignCounterpartyGroup, SignCounterpartyGroup> =
  z.strictObject({
    counterpartyKey: z.string(),
    displayName: z.string(),
    email: z.string().nullable(),
    totalContracts: z.number().int().min(0),
    activeCount: z.number().int().min(0),
    expiringCount: z.number().int().min(0),
    chains: z.array(zSignCounterpartyChain),
    latestActivityAt: z.string(),
  });

export type SignCounterpartyLineageResult = {
  groups: SignCounterpartyGroup[];
  totalGroups: number;
  truncated: boolean;
};
export const zSignCounterpartyLineageResult: z.ZodType<
  SignCounterpartyLineageResult,
  SignCounterpartyLineageResult
> = z.strictObject({
  groups: z.array(zSignCounterpartyGroup),
  totalGroups: z.number().int().min(0),
  truncated: z.boolean(),
});

// eSign Wave 6 Package S / Slice 36 (#7881): Portfolio VietQR receivables dashboard & batch reminders.
export const SIGN_INSTALLMENT_PORTFOLIO_BUCKETS = [
  'all',
  'overdue',
  'due_soon',
  'pending',
  'paid',
  'waived',
] as const;
export type SignInstallmentPortfolioBucketFilter = (typeof SIGN_INSTALLMENT_PORTFOLIO_BUCKETS)[number];
export const zSignInstallmentPortfolioBucketFilter = z.enum(SIGN_INSTALLMENT_PORTFOLIO_BUCKETS);

export const SIGN_INSTALLMENT_ROW_BUCKETS = ['overdue', 'due_soon', 'pending', 'paid', 'waived'] as const;
export type SignInstallmentRowBucket = (typeof SIGN_INSTALLMENT_ROW_BUCKETS)[number];
export const zSignInstallmentRowBucket = z.enum(SIGN_INSTALLMENT_ROW_BUCKETS);

export const SIGN_INSTALLMENT_PORTFOLIO_QUARTERS = ['Q1', 'Q2', 'Q3', 'Q4'] as const;
export type SignInstallmentPortfolioQuarter = (typeof SIGN_INSTALLMENT_PORTFOLIO_QUARTERS)[number];
export const zSignInstallmentPortfolioQuarter = z.enum(SIGN_INSTALLMENT_PORTFOLIO_QUARTERS);

export const SIGN_INSTALLMENT_PORTFOLIO_DEFAULT_LIMIT = 50;
export const SIGN_INSTALLMENT_PORTFOLIO_MAX_LIMIT = 100;

export type SignInstallmentPortfolioListInput = {
    bucket?: (typeof SIGN_INSTALLMENT_PORTFOLIO_BUCKETS)[number] | undefined;
    search?: string | undefined;
    quarter?: (typeof SIGN_INSTALLMENT_PORTFOLIO_QUARTERS)[number] | undefined;
    year?: number | undefined;
    limit?: number | undefined;
  };
export const zSignInstallmentPortfolioListInput: z.ZodType<SignInstallmentPortfolioListInput, SignInstallmentPortfolioListInput> = z.strictObject({
  bucket: zSignInstallmentPortfolioBucketFilter.optional(),
  search: z.string().trim().max(200).optional(),
  quarter: zSignInstallmentPortfolioQuarter.optional(),
  year: z.number().int().min(2020).max(2100).optional(),
  limit: z.number().int().min(1).max(SIGN_INSTALLMENT_PORTFOLIO_MAX_LIMIT).optional(),
});

export type SignInstallmentPortfolioItem = {
  id: string;
  envelopeId: string;
  envelopeTitle: string;
  envelopeStatus: (typeof SIGN_ENVELOPE_STATUSES)[number];
  seq: number;
  label: string;
  amount: string;
  currency: 'VND';
  percent: string | null;
  dueDate: string | null;
  dueTrigger: string | null;
  paymentCode: string;
  status: SignInstallmentStatusContract;
  bucket: SignInstallmentRowBucket;
  paidAt: string | null;
  paidNote: string | null;
  autoRemindEnabled: boolean;
  lastRemindedAt: string | null;
  reminderCount: number;
  signerName: string | null;
  signerEmail: string | null;
};
export const zSignInstallmentPortfolioItem: z.ZodType<
  SignInstallmentPortfolioItem,
  SignInstallmentPortfolioItem
> = z.strictObject({
  id: zId,
  envelopeId: zId,
  envelopeTitle: z.string(),
  envelopeStatus: zSignEnvelopeStatus,
  seq: z.number().int().min(1).max(SIGN_INSTALLMENT_MAX_ITEMS),
  label: z.string(),
  amount: z.string(),
  currency: z.literal('VND'),
  percent: z.string().nullable(),
  dueDate: z.string().nullable(),
  dueTrigger: z.string().nullable(),
  paymentCode: z.string(),
  status: zSignInstallmentStatus,
  bucket: zSignInstallmentRowBucket,
  paidAt: z.string().nullable(),
  paidNote: z.string().nullable(),
  autoRemindEnabled: z.boolean(),
  lastRemindedAt: z.string().nullable(),
  reminderCount: z.number().int().min(0),
  signerName: z.string().nullable(),
  signerEmail: z.string().nullable(),
});

export type SignInstallmentPortfolioSummary = {
  overdueTotal: string;
  overdueCount: number;
  dueSoonTotal: string;
  dueSoonCount: number;
  pendingTotal: string;
  pendingCount: number;
  paidTotal: string;
  paidCount: number;
  waivedTotal: string;
  waivedCount: number;
};
export const zSignInstallmentPortfolioSummary: z.ZodType<
  SignInstallmentPortfolioSummary,
  SignInstallmentPortfolioSummary
> = z.strictObject({
  overdueTotal: z.string(),
  overdueCount: z.number().int().min(0),
  dueSoonTotal: z.string(),
  dueSoonCount: z.number().int().min(0),
  pendingTotal: z.string(),
  pendingCount: z.number().int().min(0),
  paidTotal: z.string(),
  paidCount: z.number().int().min(0),
  waivedTotal: z.string(),
  waivedCount: z.number().int().min(0),
});

export type SignInstallmentPortfolioContractSummary = {
  distinctContracts: number;
  signedContracts: number;
  totalContractValueVnd: string;
};
export const zSignInstallmentPortfolioContractSummary: z.ZodType<
  SignInstallmentPortfolioContractSummary,
  SignInstallmentPortfolioContractSummary
> = z.strictObject({
  distinctContracts: z.number().int().min(0),
  signedContracts: z.number().int().min(0),
  totalContractValueVnd: z.string(),
});

export type SignInstallmentPortfolioListResult = {
  items: SignInstallmentPortfolioItem[];
  totalMatched: number;
  summary: SignInstallmentPortfolioSummary;
  contractSummary?: SignInstallmentPortfolioContractSummary | undefined;
  orgName?: string | undefined;
  todayYmd: string;
};
export const zSignInstallmentPortfolioListResult: z.ZodType<
  SignInstallmentPortfolioListResult,
  SignInstallmentPortfolioListResult
> = z.strictObject({
  items: z.array(zSignInstallmentPortfolioItem),
  totalMatched: z.number().int().min(0),
  summary: zSignInstallmentPortfolioSummary,
  contractSummary: zSignInstallmentPortfolioContractSummary.optional(),
  orgName: z.string().optional(),
  todayYmd: z.string(),
});

// eSign Wave 23 Package B / Slice 84 (#8634): Collected signer form & pricing responses table + CSV export.
export const SIGN_FIELD_RESPONSES_ENVELOPES_MAX = 200;
export const SIGN_FIELD_RESPONSES_COLUMNS_MAX = 50;

export const SIGN_RESPONSE_FIELD_TYPES = [
  'text',
  'number',
  'formula',
  'dropdown',
  'radio',
  'checkbox',
  'date',
  'pricing_table',
] as const;
export type SignResponseFieldType = (typeof SIGN_RESPONSE_FIELD_TYPES)[number];
export const zSignResponseFieldType = z.enum(SIGN_RESPONSE_FIELD_TYPES);

function isRealSignCalendarDate(ymd: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isInteger(year) || year < 1990 || year > 2100) return false;
  if (!Number.isInteger(month) || month < 1 || month > 12) return false;
  if (!Number.isInteger(day) || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

export const zSignFieldResponseDate = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'ISO calendar date YYYY-MM-DD')
  .refine(isRealSignCalendarDate, 'Invalid calendar date');

export const zSignEnvelopeFieldResponsesInput = z
  .strictObject({
    templateId: zId.optional(),
    folderId: zId.optional(),
    dateFrom: zSignFieldResponseDate.optional(),
    dateTo: zSignFieldResponseDate.optional(),
    envelopeIds: z.array(zId).min(1).max(SIGN_FIELD_RESPONSES_ENVELOPES_MAX).optional(),
    limit: z.number().int().min(1).max(SIGN_FIELD_RESPONSES_ENVELOPES_MAX).optional(),
  })
  .refine((v) => !v.dateFrom || !v.dateTo || v.dateFrom <= v.dateTo, {
    message: 'dateFrom must be on or before dateTo',
    path: ['dateFrom'],
  });
export type SignEnvelopeFieldResponsesInput = z.infer<typeof zSignEnvelopeFieldResponsesInput>;

export type SignFieldResponseColumn = {
  columnKey: string;
  fieldKey: string | null;
  label: string;
  fieldType: SignResponseFieldType;
  currency: string | null;
  decimals: number | null;
};
export const zSignFieldResponseColumn: z.ZodType<SignFieldResponseColumn, SignFieldResponseColumn> =
  z.strictObject({
    columnKey: z.string().min(1).max(160),
    fieldKey: z.string().nullable(),
    label: z.string().min(1).max(240),
    fieldType: zSignResponseFieldType,
    currency: z.string().nullable(),
    decimals: z.number().int().min(0).max(4).nullable(),
  });

export type SignFieldResponseCell = {
  fieldType: SignResponseFieldType;
  displayValue: string;
  decimalValue: string | null;
  checkedValue: boolean | null;
  packageName: string | null;
  required: boolean;
  filled: boolean;
  conditionallyHidden: boolean;
};
export const zSignFieldResponseCell: z.ZodType<SignFieldResponseCell, SignFieldResponseCell> =
  z.strictObject({
    fieldType: zSignResponseFieldType,
    displayValue: z.string(),
    decimalValue: z.string().nullable(),
    checkedValue: z.boolean().nullable(),
    packageName: z.string().nullable(),
    required: z.boolean(),
    filled: z.boolean(),
    conditionallyHidden: z.boolean(),
  });

export type SignFieldResponseSigner = {
  signerId: string;
  name: string;
  email: string | null;
  signerRole: 'signer' | 'approver';
  roleKey: string | null;
  roleLabel: string;
  signedAt: string | null;
};
export const zSignFieldResponseSigner: z.ZodType<SignFieldResponseSigner, SignFieldResponseSigner> =
  z.strictObject({
    signerId: zId,
    name: z.string(),
    email: z.string().nullable(),
    signerRole: z.enum(['signer', 'approver']),
    roleKey: z.string().nullable(),
    roleLabel: z.string(),
    signedAt: z.string().nullable(),
  });

export type SignFieldResponseRow = {
  envelopeId: string;
  title: string;
  contractNumber: string | null;
  sourceKind: (typeof SIGN_SOURCE_KINDS)[number];
  completedAt: string | null;
  certificateCode: string | null;
  templateId: string | null;
  templateTitle: string | null;
  folderId: string | null;
  folderName: string | null;
  signerName: string | null;
  signerEmail: string | null;
  signerRole: string | null;
  signers: SignFieldResponseSigner[];
  totalDecimal: string | null;
  totalCurrency: string | null;
  cells: Record<string, SignFieldResponseCell>;
};
export const zSignFieldResponseRow: z.ZodType<SignFieldResponseRow, SignFieldResponseRow> =
  z.strictObject({
    envelopeId: zId,
    title: z.string(),
    contractNumber: z.string().nullable(),
    sourceKind: zSignSourceKind,
    completedAt: z.string().nullable(),
    certificateCode: z.string().nullable(),
    templateId: zId.nullable(),
    templateTitle: z.string().nullable(),
    folderId: zId.nullable(),
    folderName: z.string().nullable(),
    signerName: z.string().nullable(),
    signerEmail: z.string().nullable(),
    signerRole: z.string().nullable(),
    signers: z.array(zSignFieldResponseSigner),
    totalDecimal: z.string().nullable(),
    totalCurrency: z.string().nullable(),
    cells: z.record(z.string(), zSignFieldResponseCell),
  });

export type SignEnvelopeFieldResponsesResult = {
  columns: SignFieldResponseColumn[];
  rows: SignFieldResponseRow[];
  totalMatched: number;
  truncated: boolean;
  envelopesTruncated: boolean;
  columnsTruncated: boolean;
  hasConfidentialRows: boolean;
};
export const zSignEnvelopeFieldResponsesResult: z.ZodType<
  SignEnvelopeFieldResponsesResult,
  SignEnvelopeFieldResponsesResult
> = z.strictObject({
  columns: z.array(zSignFieldResponseColumn).max(SIGN_FIELD_RESPONSES_COLUMNS_MAX),
  rows: z.array(zSignFieldResponseRow).max(SIGN_FIELD_RESPONSES_ENVELOPES_MAX),
  totalMatched: z.number().int().min(0),
  truncated: z.boolean(),
  envelopesTruncated: z.boolean(),
  columnsTruncated: z.boolean(),
  hasConfidentialRows: z.boolean(),
});

// Pre-send PDF page prep (rotate, delete, reorder in studio) (Slice 97, #9615).
export const zSignEnvelopePrepPageOp = z.strictObject({
  sourcePage: z.number().int().min(1).max(200),
  rotateDeg: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
});
export type SignEnvelopePrepPageOp = z.infer<typeof zSignEnvelopePrepPageOp>;

export const zSignEnvelopePrepPagesInput = z
  .strictObject({
    envelopeId: zId,
    documentId: zId.nullable().optional(),
    pages: z.array(zSignEnvelopePrepPageOp).min(1).max(200),
    confirmDropAffectedFields: z.boolean().optional(),
    idempotencyKey: z.string().min(1).max(128).optional(),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<number>();
    for (let i = 0; i < value.pages.length; i += 1) {
      const pageOp = value.pages[i];
      if (!pageOp) continue;
      if (seen.has(pageOp.sourcePage)) {
        ctx.addIssue({
          code: 'custom',
          path: ['pages', i, 'sourcePage'],
          message: `Duplicate sourcePage ${pageOp.sourcePage} is not allowed`,
        });
      }
      seen.add(pageOp.sourcePage);
    }
  });
export type SignEnvelopePrepPagesInput = z.infer<typeof zSignEnvelopePrepPagesInput>;

export const zSignEnvelopePrepPagesResult = z.strictObject({
  envelopeId: zId,
  documentId: zId.nullable(),
  fileId: zId,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  pageCount: z.number().int().min(1).max(200),
  version: z.number().int().min(1),
  droppedFieldCount: z.number().int().min(0),
  remappedFieldCount: z.number().int().min(0),
});
export type SignEnvelopePrepPagesResult = z.infer<typeof zSignEnvelopePrepPagesResult>;

// Opt-in BYO Zalo ZNS & SMS OTP / signer push delivery with monthly caps (Wave 35B Slice 102, #10247, Gap A10).
export const SIGN_MESSAGING_CHANNELS = ['zns', 'sms'] as const;
export type SignMessagingChannel = (typeof SIGN_MESSAGING_CHANNELS)[number];

export const SIGN_MESSAGING_KINDS = ['otp', 'invite', 'reminder'] as const;
export type SignMessagingKind = (typeof SIGN_MESSAGING_KINDS)[number];

export const SIGN_MESSAGING_STATUSES = ['queued', 'claimed', 'sent', 'failed', 'unknown'] as const;
export type SignMessagingStatus = (typeof SIGN_MESSAGING_STATUSES)[number];

export const SIGN_MESSAGING_TEMPLATE_ID_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;

const zSignMessagingVnd = z
  .string()
  .trim()
  .regex(/^\d{1,11}(\.\d{1,4})?$/, 'Invalid VND amount');

const zSignMessagingTemplateId = z
  .string()
  .trim()
  .regex(SIGN_MESSAGING_TEMPLATE_ID_PATTERN, 'Invalid Zalo ZNS template ID')
  .nullable();

export const zSignMessagingZaloConnectionOption = z.strictObject({
  id: zId,
  displayName: z.string(),
  status: z.string(),
});
export type SignMessagingZaloConnectionOption = z.infer<typeof zSignMessagingZaloConnectionOption>;

export const zSignMessagingSettingsView = z.strictObject({
  configured: z.boolean(),
  znsEnabled: z.boolean(),
  smsEnabled: z.boolean(),
  znsChannelConnectionId: zId.nullable(),
  znsChannelActive: z.boolean(),
  znsOtpTemplateId: z.string().nullable(),
  znsInviteTemplateId: z.string().nullable(),
  znsReminderTemplateId: z.string().nullable(),
  znsUnitCostVnd: z.string(),
  znsMonthlyCapVnd: z.string(),
  smsWebhookUrl: z.string().nullable(),
  smsCredentialConfigured: z.boolean(),
  smsCredentialHint: z.string().nullable(),
  smsMonthlyCap: z.number().int().min(0),
  monthKey: z.string(),
  monthZnsSpentVnd: z.string(),
  monthZnsSent: z.number().int().min(0),
  monthZnsQueued: z.number().int().min(0),
  monthSmsCount: z.number().int().min(0),
  monthSmsSent: z.number().int().min(0),
  monthSmsQueued: z.number().int().min(0),
  zaloConnections: z.array(zSignMessagingZaloConnectionOption),
  updatedAt: z.string().nullable(),
});
export type SignMessagingSettingsView = z.infer<typeof zSignMessagingSettingsView>;

export const zSignMessagingSettingsSaveInput = z.strictObject({
  znsEnabled: z.boolean(),
  smsEnabled: z.boolean(),
  znsChannelConnectionId: zId.nullable().optional(),
  znsOtpTemplateId: zSignMessagingTemplateId.optional(),
  znsInviteTemplateId: zSignMessagingTemplateId.optional(),
  znsReminderTemplateId: zSignMessagingTemplateId.optional(),
  znsUnitCostVnd: zSignMessagingVnd,
  znsMonthlyCapVnd: zSignMessagingVnd,
  smsWebhookUrl: z.string().trim().min(8).max(2048).nullable().optional(),
  smsWebhookSecret: z.string().trim().min(8).max(256).optional(),
  clearSmsWebhookSecret: z.boolean().optional(),
  smsMonthlyCap: z.number().int().min(0).max(1_000_000),
  idempotencyKey: z.string().min(1).max(128).optional(),
});
export type SignMessagingSettingsSaveInput = z.infer<typeof zSignMessagingSettingsSaveInput>;

export const zSignEnvelopePushNoticeInput = z.strictObject({
  envelopeId: zId,
  signerId: zId,
  channel: z.enum(SIGN_MESSAGING_CHANNELS),
  kind: z.enum(['invite', 'reminder']),
  pdplConsentConfirmed: z.boolean().optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
});
export type SignEnvelopePushNoticeInput = z.infer<typeof zSignEnvelopePushNoticeInput>;

export const zSignEnvelopePushNoticeResult = z.strictObject({
  deliveryId: zId,
  envelopeId: zId,
  signerId: zId,
  channel: z.enum(SIGN_MESSAGING_CHANNELS),
  kind: z.enum(['invite', 'reminder']),
  monthKey: z.string(),
  costVnd: z.string(),
  status: z.literal('queued'),
});
export type SignEnvelopePushNoticeResult = z.infer<typeof zSignEnvelopePushNoticeResult>;

// Wave 35A (Slice 101, #10245): Google Drive PDF/DOCX/Docs import via ADR-0025 drive.file Picker.
export const SIGN_GOOGLE_DRIVE_FILE_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
export const SIGN_DRIVE_IMPORT_SOURCE_KINDS = ['pdf', 'docx', 'google_doc'] as const;
export type SignDriveImportSourceKind = (typeof SIGN_DRIVE_IMPORT_SOURCE_KINDS)[number];

export const zSignDriveImportStartInput = z.strictObject({
  fileId: z.string().regex(SIGN_GOOGLE_DRIVE_FILE_ID_PATTERN, 'Invalid Google Drive file ID'),
});
export type SignDriveImportStartInput = z.infer<typeof zSignDriveImportStartInput>;

export const zSignDriveImportStatusInput = z.strictObject({
  jobId: zId,
});
export type SignDriveImportStatusInput = z.infer<typeof zSignDriveImportStatusInput>;

export const zSignDriveImportCompletedResult = z.strictObject({
  status: z.literal('completed'),
  fileId: zId,
  filename: z.string().min(1).max(255),
  pageCount: z.number().int().min(1).max(200),
  sourceKind: z.enum(SIGN_DRIVE_IMPORT_SOURCE_KINDS),
  sourceDocxSha256: z.string().regex(SIGN_SHA256_HEX_PATTERN).nullable(),
  sourceDocxFileId: zId.nullable(),
  detectedVariables: z.array(z.string().regex(SIGN_DOCX_VAR_KEY_PATTERN)).max(SIGN_DOCX_MAX_MERGE_VARS),
  warnings: z.array(z.enum(SIGN_DOCX_TO_PDF_WARNINGS)).max(SIGN_DOCX_TO_PDF_WARNINGS.length),
});
export type SignDriveImportCompletedResult = z.infer<typeof zSignDriveImportCompletedResult>;

export const zSignDriveImportPendingResult = z.strictObject({
  status: z.literal('pending'),
  jobId: zId,
});
export type SignDriveImportPendingResult = z.infer<typeof zSignDriveImportPendingResult>;

export const zSignDriveImportResult = z.discriminatedUnion('status', [
  zSignDriveImportCompletedResult,
  zSignDriveImportPendingResult,
]);
export type SignDriveImportResult = z.infer<typeof zSignDriveImportResult>;

// Wave 37D (Slice 106, #11286): Opt-in BYO PDF Document Sealing (PKCS#12 / CSC Cloud HSM) + MISA eSign 2FA OTP (122).
export const SIGN_SEAL_MODES = ['self_signed', 'pkcs12', 'csc'] as const;
export type SignSealMode = (typeof SIGN_SEAL_MODES)[number];

export const SIGN_SEAL_EXPIRY_STATUSES = ['none', 'valid', 'expiring_soon', 'expired'] as const;
export type SignSealExpiryStatus = (typeof SIGN_SEAL_EXPIRY_STATUSES)[number];

export const zSignSealConfigView = z.strictObject({
  configured: z.boolean(),
  mode: z.enum(SIGN_SEAL_MODES),
  enabled: z.boolean(),
  label: z.string().nullable(),
  cscBaseUrl: z.string().nullable(),
  cscCredentialId: z.string().nullable(),
  credentialConfigured: z.boolean(),
  credentialHint: z.string().nullable(),
  certSubject: z.string().nullable(),
  certIssuer: z.string().nullable(),
  certSerial: z.string().nullable(),
  certValidFrom: z.string().nullable(),
  certValidUntil: z.string().nullable(),
  daysUntilExpiry: z.number().int().nullable(),
  expiryStatus: z.enum(SIGN_SEAL_EXPIRY_STATUSES),
  updatedAt: z.string().nullable(),
});
export type SignSealConfigView = z.infer<typeof zSignSealConfigView>;

export const zSignSealConfigUpsertInput = z.strictObject({
  mode: z.enum(SIGN_SEAL_MODES),
  enabled: z.boolean(),
  label: z.string().trim().min(1).max(120).nullable().optional(),
  pkcs12Base64: z.string().trim().min(1).max(200_000).optional(),
  pkcs12Passphrase: z.string().max(512).optional(),
  certPem: z.string().trim().min(32).max(65_536).optional(),
  privateKeyPem: z.string().trim().min(32).max(65_536).optional(),
  cscBaseUrl: z.string().trim().min(8).max(2048).nullable().optional(),
  cscCredentialId: z.string().trim().min(1).max(256).nullable().optional(),
  cscApiSecret: z.string().trim().min(1).max(4096).optional(),
  clearCredential: z.boolean().optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
});
export type SignSealConfigUpsertInput = z.infer<typeof zSignSealConfigUpsertInput>;

export const zSignSealConfigDisableInput = z.strictObject({
  clearCredential: z.boolean().optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
});
export type SignSealConfigDisableInput = z.infer<typeof zSignSealConfigDisableInput>;

export const zSignSealConfigExplainInput = z.strictObject({
  language: z.enum(['vi', 'en']).optional(),
});
export type SignSealConfigExplainInput = z.infer<typeof zSignSealConfigExplainInput>;

export const zSignSealConfigExplainResult = z.strictObject({
  ai: z.enum(['ok', 'off', 'busy', 'over_budget', 'failed']),
  source: z.enum(['ai', 'deterministic']),
  tainted: z.literal(true),
  proposedByAi: z.boolean(),
  summary: z.string().min(1).max(1000),
  adobeTrustStatus: z.string().min(1).max(600),
  renewalSteps: z.array(z.string().min(1).max(400)).max(6),
  language: z.enum(['vi', 'en']),
});
export type SignSealConfigExplainResult = z.infer<typeof zSignSealConfigExplainResult>;

export const zSignCaMisaVerifyOtpInput = z.strictObject({
  connectionId: zId,
  otp: z.string().trim().regex(/^[A-Za-z0-9]{4,16}$/, 'Mã OTP MISA phải gồm 4 đến 16 ký tự chữ hoặc số'),
  challengeId: z.string().trim().min(1).max(128).optional(),
});
export type SignCaMisaVerifyOtpInput = z.infer<typeof zSignCaMisaVerifyOtpInput>;

// Wave 37A-1 (Slice 103, #11263): 10 offline Vietnam SME starter templates + sign.template.list_starters & install_starter.
export const SIGN_VN_SME_STARTER_KEYS = [
  'service_agreement',
  'nda_mutual',
  'quote_order',
  'acceptance_handover',
  'office_lease',
  'freelancer_contract',
  'renewal_addendum',
  'liquidation_minutes',
  'goods_purchase',
  'corporate_poa',
  'internal_advance_request',
  'employee_asset_handover',
  'internal_employee_nda',
  'company_handbook_ack',
  'internal_signing_auth',
] as const;
export type SignVnSmeStarterKey = (typeof SIGN_VN_SME_STARTER_KEYS)[number];
export const zSignVnSmeStarterKey = z.enum(SIGN_VN_SME_STARTER_KEYS);

export const SIGN_VN_SME_STARTER_CATEGORIES = [
  'commercial',
  'confidentiality',
  'sales',
  'handover',
  'lease',
  'freelance',
  'amendment',
  'corporate',
  'internal_team',
] as const;
export type SignVnSmeStarterCategory = (typeof SIGN_VN_SME_STARTER_CATEGORIES)[number];
export const zSignVnSmeStarterCategory = z.enum(SIGN_VN_SME_STARTER_CATEGORIES);

export const SIGN_VN_SME_VARIABLE_SOURCE_HINTS = [
  'org_name',
  'org_tax_code',
  'org_address',
  'org_representative',
  'crm_company',
  'crm_contact',
  'crm_tax_code',
  'crm_address',
  'today',
  'manual',
] as const;
export type SignVnSmeVariableSourceHint = (typeof SIGN_VN_SME_VARIABLE_SOURCE_HINTS)[number];

export const zSignVnSmeStarterVariable = z.strictObject({
  key: z.string().regex(SIGN_DOCX_VAR_KEY_PATTERN),
  labelVi: z.string().min(1).max(160),
  labelEn: z.string().min(1).max(160),
  required: z.boolean(),
  example: z.string().max(240),
  sourceHint: z.enum(SIGN_VN_SME_VARIABLE_SOURCE_HINTS),
});
export type SignVnSmeStarterVariable = z.infer<typeof zSignVnSmeStarterVariable>;

export const zSignVnSmeStarterItem = z.strictObject({
  key: zSignVnSmeStarterKey,
  title: z.string().min(1).max(200),
  titleEn: z.string().min(1).max(200),
  category: zSignVnSmeStarterCategory,
  description: z.string().min(1).max(500),
  descriptionEn: z.string().min(1).max(500),
  legalBasis: z.string().min(1).max(240),
  disclaimerVi: z.string().min(1).max(600),
  disclaimerEn: z.string().min(1).max(600),
  drafterKind: zSignStarterTemplateKind,
  variableCount: z.number().int().min(1),
  fieldCount: z.number().int().min(1),
  roleCount: z.number().int().min(1),
  variables: z.array(zSignVnSmeStarterVariable),
});
export type SignVnSmeStarterItem = z.infer<typeof zSignVnSmeStarterItem>;

export const zSignTemplateListStartersInput = z.strictObject({
  category: zSignVnSmeStarterCategory.optional(),
});
export type SignTemplateListStartersInput = z.infer<typeof zSignTemplateListStartersInput>;

export const zSignTemplateListStartersResult = z.strictObject({
  items: z.array(zSignVnSmeStarterItem),
});
export type SignTemplateListStartersResult = z.infer<typeof zSignTemplateListStartersResult>;

export const zSignStarterVariableValues = z
  .record(z.string().regex(SIGN_DOCX_VAR_KEY_PATTERN), z.string().max(1000))
  .refine((obj) => Object.keys(obj).length <= 40, 'At most 40 starter variable values are allowed');

export const zSignTemplateInstallStarterCommandInput = z.strictObject({
  key: zSignVnSmeStarterKey,
  sourceFileId: zId,
  title: z.string().trim().min(1).max(300).optional(),
  variableValues: zSignStarterVariableValues.optional(),
  status: z.enum(['draft', 'active']).optional(),
});
export type SignTemplateInstallStarterCommandInput = z.infer<typeof zSignTemplateInstallStarterCommandInput>;

export const zSignTemplateInstallStarterRpcInput = z.strictObject({
  key: zSignVnSmeStarterKey,
  title: z.string().trim().min(1).max(300).optional(),
  variableValues: zSignStarterVariableValues.optional(),
  status: z.enum(['draft', 'active']).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
});
export type SignTemplateInstallStarterRpcInput = z.infer<typeof zSignTemplateInstallStarterRpcInput>;

export const zSignTemplateInstallStarterCommandResult = z.strictObject({
  templateId: zId,
  starterKey: zSignVnSmeStarterKey,
  title: z.string(),
  sourceFileId: zId,
  version: z.number().int(),
  rolesCount: z.number().int().min(1),
  fieldsCount: z.number().int().min(1),
  pageCount: z.number().int().min(1),
  variableCount: z.number().int().min(1),
  blankVariables: z.array(z.string()),
  blankClauses: z.array(z.string()),
});
export type SignTemplateInstallStarterCommandResult = z.infer<typeof zSignTemplateInstallStarterCommandResult>;

// ---------------------------------------------------------------------------
// Wave 37C Slice 105 (#11285): Privacy-preserving page-by-page signer engagement
// ---------------------------------------------------------------------------

export const SIGN_PAGE_ENGAGEMENT_MIN_PAGE = 1;
export const SIGN_PAGE_ENGAGEMENT_MAX_PAGE = 500;
export const SIGN_PAGE_ENGAGEMENT_MIN_DWELL_MS = 100;
export const SIGN_PAGE_ENGAGEMENT_MAX_DWELL_MS = 600_000;

export const zSignPublicPageEngagementInput = z.strictObject({
  token: zSignToken,
  pageNumber: z.number().int().min(-100_000).max(100_000),
  dwellMs: z.number().int().min(-100_000).max(100_000_000),
});
export type SignPublicPageEngagementInput = z.infer<typeof zSignPublicPageEngagementInput>;

export type SignEnvelopeEngagementInput = {
  envelopeId: string;
};
export const zSignEnvelopeEngagementInput: z.ZodType<
  SignEnvelopeEngagementInput,
  SignEnvelopeEngagementInput
> = z.strictObject({
  envelopeId: zId,
});

export type SignEnvelopeEngagementPageItem = {
  pageNumber: number;
  viewCount: number;
  dwellMs: number;
  lastViewedAt: string | null;
};
export const zSignEnvelopeEngagementPageItem: z.ZodType<
  SignEnvelopeEngagementPageItem,
  SignEnvelopeEngagementPageItem
> = z.strictObject({
  pageNumber: z.number().int().min(1).max(SIGN_PAGE_ENGAGEMENT_MAX_PAGE),
  viewCount: z.number().int().min(0),
  dwellMs: z.number().int().min(0),
  lastViewedAt: z.string().nullable(),
});

export type SignEnvelopeEngagementSignerItem = {
  signerId: string;
  signerName: string;
  roleLabel: string;
  status: string;
  totalViewCount: number;
  totalDwellMs: number;
  topPageNumber: number | null;
  lastViewedAt: string | null;
  pages: SignEnvelopeEngagementPageItem[];
};
export const zSignEnvelopeEngagementSignerItem: z.ZodType<
  SignEnvelopeEngagementSignerItem,
  SignEnvelopeEngagementSignerItem
> = z.strictObject({
  signerId: zId,
  signerName: z.string(),
  roleLabel: z.string(),
  status: z.string(),
  totalViewCount: z.number().int().min(0),
  totalDwellMs: z.number().int().min(0),
  topPageNumber: z.number().int().min(1).max(SIGN_PAGE_ENGAGEMENT_MAX_PAGE).nullable(),
  lastViewedAt: z.string().nullable(),
  pages: z.array(zSignEnvelopeEngagementPageItem),
});

export type SignEnvelopeEngagementResult = {
  envelopeId: string;
  pageCount: number | null;
  totalViewCount: number;
  totalDwellMs: number;
  topPageNumber: number | null;
  pages: SignEnvelopeEngagementPageItem[];
  signers: SignEnvelopeEngagementSignerItem[];
};
export const zSignEnvelopeEngagementResult: z.ZodType<
  SignEnvelopeEngagementResult,
  SignEnvelopeEngagementResult
> = z.strictObject({
  envelopeId: zId,
  pageCount: z.number().int().min(1).nullable(),
  totalViewCount: z.number().int().min(0),
  totalDwellMs: z.number().int().min(0),
  topPageNumber: z.number().int().min(1).max(SIGN_PAGE_ENGAGEMENT_MAX_PAGE).nullable(),
  pages: z.array(zSignEnvelopeEngagementPageItem),
  signers: z.array(zSignEnvelopeEngagementSignerItem),
});
// Wave 37A-2 (Slice 103 Part 2, #11284): Opt-in open-standard External Template Catalog adapter (ready for luat.app).
export const SIGN_TEMPLATE_CATALOG_MAX_SOURCES = 20;
export const SIGN_TEMPLATE_CATALOG_MAX_ITEMS = 50;
export const SIGN_TEMPLATE_CATALOG_MAX_VARIABLES = 40;
export const SIGN_TEMPLATE_CATALOG_MAX_FIELDS = 100;
export const SIGN_TEMPLATE_CATALOG_ITEM_ID_PATTERN = /^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,128}$/;
export const SIGN_TEMPLATE_CATALOG_VARIABLE_TYPES = [
  'text',
  'date',
  'number',
  'money',
  'email',
  'phone',
  'textarea',
] as const;
export type SignTemplateCatalogVariableType = (typeof SIGN_TEMPLATE_CATALOG_VARIABLE_TYPES)[number];

export const zSignTemplateCatalogSourceView = z.strictObject({
  id: zId,
  name: z.string().min(1).max(120),
  baseUrl: z.string().min(8).max(2048),
  enabled: z.boolean(),
  credentialConfigured: z.boolean(),
  credentialHint: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SignTemplateCatalogSourceView = z.infer<typeof zSignTemplateCatalogSourceView>;

export const zSignTemplateCatalogUpsertInput = z.strictObject({
  sourceId: zId.optional(),
  name: z.string().trim().min(1).max(120),
  baseUrl: z.string().trim().min(8).max(2048),
  enabled: z.boolean().default(false),
  apiKey: z.string().trim().min(1).max(512).optional(),
  clearApiKey: z.boolean().optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
});
export type SignTemplateCatalogUpsertInput = z.infer<typeof zSignTemplateCatalogUpsertInput>;

export const zSignTemplateCatalogListInput = z.strictObject({
  onlyEnabled: z.boolean().optional(),
});
export type SignTemplateCatalogListInput = z.infer<typeof zSignTemplateCatalogListInput>;

export const zSignTemplateCatalogListResult = z.strictObject({
  items: z.array(zSignTemplateCatalogSourceView),
});
export type SignTemplateCatalogListResult = z.infer<typeof zSignTemplateCatalogListResult>;

export const zSignTemplateCatalogDeleteInput = z.strictObject({
  sourceId: zId,
  idempotencyKey: z.string().min(1).max(128).optional(),
});
export type SignTemplateCatalogDeleteInput = z.infer<typeof zSignTemplateCatalogDeleteInput>;

export const zSignTemplateCatalogDeleteResult = z.strictObject({
  deleted: z.boolean(),
  sourceId: zId,
});
export type SignTemplateCatalogDeleteResult = z.infer<typeof zSignTemplateCatalogDeleteResult>;

export const zSignTemplateCatalogRemoteVariable = z.object({
  key: z.string().regex(SIGN_DOCX_VAR_KEY_PATTERN, 'Invalid template variable key'),
  label: z.string().trim().min(1).max(120),
  type: z.enum(SIGN_TEMPLATE_CATALOG_VARIABLE_TYPES).default('text'),
  required: z.boolean().default(false),
});
export type SignTemplateCatalogRemoteVariable = z.infer<typeof zSignTemplateCatalogRemoteVariable>;

export const zSignTemplateCatalogRemoteDefaultField = z.object({
  roleKey: z.enum(['r1', 'r2', 'r3', 'r4']).default('r1'),
  fieldType: z.enum(['signature', 'initials', 'date', 'text', 'checkbox']).default('signature'),
  pageNumber: z.number().int().min(1).max(SIGN_MAX_PAGES).optional(),
  xNorm: z.number().min(0).max(0.99).optional(),
  yNorm: z.number().min(0).max(0.99).optional(),
  wNorm: z.number().min(0.01).max(1).optional(),
  hNorm: z.number().min(0.01).max(1).optional(),
  label: z.string().trim().min(1).max(120).optional(),
  required: z.boolean().default(true),
});
export type SignTemplateCatalogRemoteDefaultField = z.infer<typeof zSignTemplateCatalogRemoteDefaultField>;

export const zSignTemplateCatalogRemoteItemSummary = z.object({
  id: z.string().regex(SIGN_TEMPLATE_CATALOG_ITEM_ID_PATTERN, 'Invalid catalog item ID'),
  title: z.string().trim().min(1).max(300),
  category: z.string().trim().max(120).nullable().optional(),
  description: z.string().trim().max(2000).nullable().optional(),
  variableCount: z.number().int().min(0).max(SIGN_TEMPLATE_CATALOG_MAX_VARIABLES).optional(),
  updatedAt: z.string().max(64).nullable().optional(),
});
export type SignTemplateCatalogRemoteItemSummary = z.infer<typeof zSignTemplateCatalogRemoteItemSummary>;

export const zSignTemplateCatalogRemoteItemDetail = z.object({
  id: z.string().regex(SIGN_TEMPLATE_CATALOG_ITEM_ID_PATTERN, 'Invalid catalog item ID'),
  title: z.string().trim().min(1).max(300),
  category: z.string().trim().max(120).nullable().optional(),
  description: z.string().trim().max(2000).nullable().optional(),
  bodyText: z.string().min(1).max(100_000),
  variables: z.array(zSignTemplateCatalogRemoteVariable).max(SIGN_TEMPLATE_CATALOG_MAX_VARIABLES).default([]),
  defaultFields: z.array(zSignTemplateCatalogRemoteDefaultField).max(SIGN_TEMPLATE_CATALOG_MAX_FIELDS).default([]),
});
export type SignTemplateCatalogRemoteItemDetail = z.infer<typeof zSignTemplateCatalogRemoteItemDetail>;

export const zSignTemplateCatalogSearchInput = z.strictObject({
  sourceId: zId,
  q: z.string().trim().max(120).optional(),
  category: z.string().trim().max(80).optional(),
});
export type SignTemplateCatalogSearchInput = z.infer<typeof zSignTemplateCatalogSearchInput>;

export const zSignTemplateCatalogSearchResult = z.strictObject({
  sourceId: zId,
  sourceName: z.string(),
  items: z.array(zSignTemplateCatalogRemoteItemSummary),
});
export type SignTemplateCatalogSearchResult = z.infer<typeof zSignTemplateCatalogSearchResult>;

export const zSignTemplateCatalogImportItemInput = z.strictObject({
  sourceId: zId,
  itemId: z.string().regex(SIGN_TEMPLATE_CATALOG_ITEM_ID_PATTERN, 'Invalid catalog item ID'),
  titleOverride: z.string().trim().min(1).max(300).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
});
export type SignTemplateCatalogImportItemInput = z.infer<typeof zSignTemplateCatalogImportItemInput>;

export const zSignTemplateCatalogImportItemResult = z.strictObject({
  templateId: zId,
  title: z.string(),
  sourceId: zId,
  itemId: z.string(),
  pageCount: z.number().int().min(1),
  variableCount: z.number().int().min(0),
  fieldCount: z.number().int().min(0),
  status: z.enum(['draft', 'active']),
});
export type SignTemplateCatalogImportItemResult = z.infer<typeof zSignTemplateCatalogImportItemResult>;

// ---------------------------------------------------------------------------
// Wave 38B Slice 108 (#11871): Counterparty Clause Change-Request Thread before Signing
// ---------------------------------------------------------------------------

export const SIGN_CHANGE_REQUEST_STATUSES = ['open', 'addressed', 'dismissed'] as const;
export const zSignChangeRequestStatus = z.enum(SIGN_CHANGE_REQUEST_STATUSES);
export type SignChangeRequestStatus = z.infer<typeof zSignChangeRequestStatus>;

export const SIGN_CHANGE_REQUEST_RESOLVE_STATUSES = ['addressed', 'dismissed'] as const;
export const zSignChangeRequestResolveStatus = z.enum(SIGN_CHANGE_REQUEST_RESOLVE_STATUSES);
export type SignChangeRequestResolveStatus = z.infer<typeof zSignChangeRequestResolveStatus>;

export const SIGN_CHANGE_REQUEST_MAX_PAGE = 500;
export const SIGN_CHANGE_REQUEST_MAX_EXCERPT = 400;
export const SIGN_CHANGE_REQUEST_MAX_COMMENT = 2000;
export const SIGN_CHANGE_REQUEST_MAX_OPEN_PER_SIGNER = 20;

export const zSignPublicChangeRequestInput = z.strictObject({
  token: zSignToken,
  pageNumber: z.number().int().min(1).max(SIGN_CHANGE_REQUEST_MAX_PAGE),
  clauseExcerpt: z.string().max(SIGN_CHANGE_REQUEST_MAX_EXCERPT).optional().default(''),
  comment: z.string().trim().min(1).max(SIGN_CHANGE_REQUEST_MAX_COMMENT),
});
export type SignPublicChangeRequestInput = z.infer<typeof zSignPublicChangeRequestInput>;

export const zSignPublicChangeRequestResult = z.strictObject({
  id: zId,
  pageNumber: z.number().int().min(1).max(SIGN_CHANGE_REQUEST_MAX_PAGE),
  status: zSignChangeRequestStatus,
  createdAt: z.string(),
});
export type SignPublicChangeRequestResult = z.infer<typeof zSignPublicChangeRequestResult>;

export type SignEnvelopeChangeRequestItem = {
  id: string;
  envelopeId: string;
  signerId: string;
  signerName: string;
  signerRoleLabel: string;
  pageNumber: number;
  clauseExcerpt: string;
  comment: string;
  status: SignChangeRequestStatus;
  resolvedBy: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
};
export const zSignEnvelopeChangeRequestItem: z.ZodType<
  SignEnvelopeChangeRequestItem,
  SignEnvelopeChangeRequestItem
> = z.strictObject({
  id: zId,
  envelopeId: zId,
  signerId: zId,
  signerName: z.string(),
  signerRoleLabel: z.string(),
  pageNumber: z.number().int().min(1).max(SIGN_CHANGE_REQUEST_MAX_PAGE),
  clauseExcerpt: z.string(),
  comment: z.string(),
  status: zSignChangeRequestStatus,
  resolvedBy: zId.nullable(),
  resolvedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type SignEnvelopeChangeRequestsListInput = {
  envelopeId: string;
};
export const zSignEnvelopeChangeRequestsListInput: z.ZodType<
  SignEnvelopeChangeRequestsListInput,
  SignEnvelopeChangeRequestsListInput
> = z.strictObject({
  envelopeId: zId,
});

export type SignEnvelopeChangeRequestsListResult = {
  items: SignEnvelopeChangeRequestItem[];
  openCount: number;
};
export const zSignEnvelopeChangeRequestsListResult: z.ZodType<
  SignEnvelopeChangeRequestsListResult,
  SignEnvelopeChangeRequestsListResult
> = z.strictObject({
  items: z.array(zSignEnvelopeChangeRequestItem),
  openCount: z.number().int().min(0),
});

export type SignEnvelopeChangeRequestResolveInput = {
  envelopeId: string;
  requestId: string;
  status: SignChangeRequestResolveStatus;
  idempotencyKey?: string | undefined;
};
export const zSignEnvelopeChangeRequestResolveInput: z.ZodType<
  SignEnvelopeChangeRequestResolveInput,
  SignEnvelopeChangeRequestResolveInput
> = z.strictObject({
  envelopeId: zId,
  requestId: zId,
  status: zSignChangeRequestResolveStatus,
  idempotencyKey: z.string().min(1).max(128).optional(),
});

export type SignEnvelopeChangeRequestResolveResult = {
  requestId: string;
  status: SignChangeRequestResolveStatus;
  resolvedAt: string;
};
export const zSignEnvelopeChangeRequestResolveResult: z.ZodType<
  SignEnvelopeChangeRequestResolveResult,
  SignEnvelopeChangeRequestResolveResult
> = z.strictObject({
  requestId: zId,
  status: zSignChangeRequestResolveStatus,
  resolvedAt: z.string(),
});

export const zSignEnvelopeChangeRequestsSummarizeInput = z.strictObject({
  envelopeId: zId,
  language: z.enum(['vi', 'en']).optional(),
});
export type SignEnvelopeChangeRequestsSummarizeInput = z.infer<typeof zSignEnvelopeChangeRequestsSummarizeInput>;

export type SignEnvelopeChangeRequestsSummarizeResult = {
  ai: 'used' | 'off' | 'budget' | 'busy' | 'failed' | 'no_requests';
  summaryText: string | null;
  tainted: true;
};
export const zSignEnvelopeChangeRequestsSummarizeResult: z.ZodType<
  SignEnvelopeChangeRequestsSummarizeResult,
  SignEnvelopeChangeRequestsSummarizeResult
> = z.strictObject({
  ai: z.enum(['used', 'off', 'budget', 'busy', 'failed', 'no_requests']),
  summaryText: z.string().nullable(),
  tainted: z.literal(true),
});

export const SIGN_COUNTERPARTY_MST_LOOKUP_SOURCES = [
  'crm_party',
  'sign_history',
  'tax_cache',
  'tax_registry',
  'none',
] as const;
export type SignCounterpartyMstLookupSource = (typeof SIGN_COUNTERPARTY_MST_LOOKUP_SOURCES)[number];
export const zSignCounterpartyMstLookupSource = z.enum(SIGN_COUNTERPARTY_MST_LOOKUP_SOURCES);

export const SIGN_COUNTERPARTY_MST_TAX_STATUSES = ['active', 'inactive', 'unknown'] as const;
export type SignCounterpartyMstTaxStatus = (typeof SIGN_COUNTERPARTY_MST_TAX_STATUSES)[number];
export const zSignCounterpartyMstTaxStatus = z.enum(SIGN_COUNTERPARTY_MST_TAX_STATUSES);

export const SIGN_COUNTERPARTY_MST_EXTERNAL_NOTES = [
  'disabled',
  'org_disabled',
  'rate_limited',
  'unavailable',
  'household_skipped',
] as const;
export type SignCounterpartyMstExternalNote = (typeof SIGN_COUNTERPARTY_MST_EXTERNAL_NOTES)[number];
export const zSignCounterpartyMstExternalNote = z.enum(SIGN_COUNTERPARTY_MST_EXTERNAL_NOTES);

export type SignCounterpartyMstLookupInput = {
  taxCode: string;
};
export const zSignCounterpartyMstLookupInput: z.ZodType<
  SignCounterpartyMstLookupInput,
  SignCounterpartyMstLookupInput
> = z.strictObject({
  taxCode: z.string().trim().min(1).max(40),
});

export type SignCounterpartyMstLookupResult = {
  found: boolean;
  normalizedTaxCode: string;
  codeKind: 'enterprise_10' | 'branch_13';
  source: SignCounterpartyMstLookupSource;
  legalName: string | null;
  address: string | null;
  taxStatus: SignCounterpartyMstTaxStatus;
  taxStatusText: string | null;
  inactiveWarning: boolean;
  externalLookupAvailable: boolean;
  externalLookupAttempted: boolean;
  externalLookupNote: SignCounterpartyMstExternalNote | null;
  fetchedAt: string | null;
};
export const zSignCounterpartyMstLookupResult: z.ZodType<
  SignCounterpartyMstLookupResult,
  SignCounterpartyMstLookupResult
> = z.strictObject({
  found: z.boolean(),
  normalizedTaxCode: z.string().min(10).max(14),
  codeKind: z.enum(['enterprise_10', 'branch_13']),
  source: zSignCounterpartyMstLookupSource,
  legalName: z.string().nullable(),
  address: z.string().nullable(),
  taxStatus: zSignCounterpartyMstTaxStatus,
  taxStatusText: z.string().nullable(),
  inactiveWarning: z.boolean(),
  externalLookupAvailable: z.boolean(),
  externalLookupAttempted: z.boolean(),
  externalLookupNote: zSignCounterpartyMstExternalNote.nullable(),
  fetchedAt: z.string().nullable(),
});

// --- Ludy Flows x eSign proposal-only draft contract (#13686) ---
export const SIGN_FLOW_DRAFT_PROPOSAL_KIND = 'sign.envelope_draft_create' as const;
export const SIGN_FLOW_DRAFT_COMMAND = 'sign.envelope_draft.create_approved' as const;
export const SIGN_FLOW_PROPOSE_DRAFT_COMMAND = 'sign.flow.propose_draft' as const;
export const SIGN_FLOW_CONFIDENTIAL_SOURCE_KINDS = ['hr_contract', 'meeting_minutes'] as const;
export const SIGN_FLOW_ALLOWED_SOURCE_KINDS = [
  'standalone',
  'crm_quote',
  'crm_order',
  'project_acceptance',
] as const;
export const zSignFlowAllowedSourceKind = z.enum(SIGN_FLOW_ALLOWED_SOURCE_KINDS);
export type SignFlowAllowedSourceKind = z.infer<typeof zSignFlowAllowedSourceKind>;

export const zSignFlowDraftRecipient = z.strictObject({
  roleKey: zSignTemplateRoleKey,
  signerRole: zSignSignerRole.default('signer'),
  roleLabel: z.string().trim().min(1).max(120).optional(),
  routingOrder: z.number().int().min(1).max(100).optional(),
  name: z.string().trim().min(1).max(200),
  email: z.email().max(254).nullable().optional(),
  phone: z.string().trim().min(6).max(32).nullable().optional(),
  deliveryMode: zSignDeliveryMode.default('email'),
  requireEmailOtp: z.boolean().default(false),
});
export type SignFlowDraftRecipient = z.infer<typeof zSignFlowDraftRecipient>;

export const zSignFlowProposeDraftPayload = z.strictObject({
  templateId: zId.nullable().optional(),
  sourceEnvelopeId: zId.nullable().optional(),
  sourceFileId: zId.nullable().optional(),
  sourceKind: zSignSourceKind.optional(),
  sourceId: zId.nullable().optional(),
  dealId: zId.nullable().optional(),
  quoteId: zId.nullable().optional(),
  salesOrderId: zId.nullable().optional(),
  partyId: zId.nullable().optional(),
  title: z.string().trim().min(1).max(300).optional(),
  subject: z.string().trim().max(300).nullable().optional(),
  message: z.string().trim().max(5000).nullable().optional(),
  // Accept up to 2000 chars before sanitizeRenewalBrief() truncates to 600 chars on the approved payload.
  renewalBrief: z.string().trim().max(2000).nullable().optional(),
  relationshipKind: z.enum(SIGN_FOLLOWUP_RELATIONSHIP_KINDS).nullable().optional(),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
  recipients: z.array(zSignFlowDraftRecipient).max(SIGN_MAX_SIGNERS).optional(),
  mergeValues: zSignDocxMergeValues.optional(),
});
export type SignFlowProposeDraftPayload = z.infer<typeof zSignFlowProposeDraftPayload>;

export const zSignEnvelopeDraftCreateApprovedPayload = z.strictObject({
  templateId: zId.nullable().optional(),
  sourceEnvelopeId: zId.nullable().optional(),
  sourceFileId: zId.nullable().optional(),
  sourceKind: zSignFlowAllowedSourceKind.default('standalone'),
  sourceId: zId.nullable().optional(),
  title: z.string().trim().min(1).max(300),
  subject: z.string().trim().max(300).nullable().optional(),
  message: z.string().trim().max(5000).nullable().optional(),
  renewalBrief: z.string().trim().max(600).nullable().optional(),
  relationshipKind: z.enum(SIGN_FOLLOWUP_RELATIONSHIP_KINDS).nullable().optional(),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
  routingMode: z.enum(['sequential', 'parallel']).default('sequential'),
  allowDelegation: z.boolean().default(false),
  recipients: z.array(zSignFlowDraftRecipient).max(SIGN_MAX_SIGNERS).default([]),
  mergeValues: zSignDocxMergeValues.optional(),
  partyId: zId.nullable().optional(),
  dealId: zId.nullable().optional(),
  contractValue: z.string().regex(/^\d{1,16}(\.\d{1,6})?$/).nullable().optional(),
  currency: z.string().trim().regex(/^[A-Z]{3}$/).nullable().optional(),
});
export type SignEnvelopeDraftCreateApprovedPayload = z.infer<
  typeof zSignEnvelopeDraftCreateApprovedPayload
>;

export const zSignFlowCrmContext = z.strictObject({
  partyId: zId.nullable().optional(),
  dealAmount: z.string().regex(/^\d{1,16}(\.\d{1,6})?$/).nullable().optional(),
  dealCurrency: z.string().trim().regex(/^[A-Za-z]{3}$/).nullable().optional(),
  quoteTotal: z.string().regex(/^\d{1,16}(\.\d{1,6})?$/).nullable().optional(),
  quoteCurrency: z.string().trim().regex(/^[A-Za-z]{3}$/).nullable().optional(),
  quoteIsExplicit: z.boolean().optional(),
});
export type SignFlowCrmContext = z.infer<typeof zSignFlowCrmContext>;

export const zSignFlowProposeDraftInput = z.strictObject({
  actingUserId: zId,
  payload: zSignFlowProposeDraftPayload,
  title: z.string().trim().min(1).max(300).optional(),
  crmContext: zSignFlowCrmContext.optional(),
});
export type SignFlowProposeDraftInput = z.infer<typeof zSignFlowProposeDraftInput>;
