import { isSimulatedSandboxAnchorReceipt } from '@ludy/sign';
// SPDX-License-Identifier: AGPL-3.0-only
// Orgless HTTP edge helpers for public eSign Slice 1b links (#3324, docs/plan/esign.md).
// Reads tokens strictly from JSON POST bodies, checks org_app_on + billing entitlements inside orgless
// SECURITY DEFINER resolution (returning an identical opaque 404 across invalid/expired/waiting/MODULE_OFF),
// and enforces per-IP + per-token-hash rate limits plus bounded PDF read concurrency without CAPTCHA (#203).
import { inflateSync } from 'node:zlib';
import { sql } from 'kysely';
import { type ResourceQuotaSnapshotReader } from '@ludy/kernel';
import { EXTRACT_LIMITS } from '@ludy/extract-contract';
import { DEFAULT_MESSAGE_ID_DOMAIN } from '@ludy/kernel';
import { Decimal, bankByCode, vietQrBinOf } from '@ludy/l10n-vn';
import { formatSafeExplorerUrl, verifyMerkleProof, type MerkleProofStep } from '@ludy/sign';
import {
  SIGN_DEPOSIT_DUE_DAYS_MAX,
  SIGN_DEPOSIT_MEMO_TOKEN_PATTERN,
  SIGN_DEPOSIT_NOTE_MAX,
  SIGN_DEPOSIT_PROOF_MAX_BYTES,
  SIGN_IMAGE_PNG_BASE64_MAX,
  SIGN_IMAGE_PNG_MAX_BYTES,
  SIGN_IMAGE_PNG_MAX_HEIGHT,
  SIGN_IMAGE_PNG_MAX_WIDTH,
  SIGN_NUMERIC_MAX_LENGTH,
  SIGN_NUMERIC_VALUE_PATTERN,
  SIGN_SIGNATURE_PNG_MAX_BYTES,
  evaluateSignFieldLogic,
  normalizeSignEmbedOrigin,
  parseSignPricingTableComputed,
  sanitizePublicPaymentCollection,
  sanitizeSignSellerContact,
  serializeSignPricingTableComputed,
  validateSignTextFieldValue,
  zSignPublicChangeRequestInput,
  zSignPublicCommentInput,
  zSignPublicDeclineInput,
  zSignPublicDelegateInput,
  zSignPublicOtpRequestInput,
  zSignPublicOtpVerifyInput,
  zSignPublicPageEngagementInput,
  zSignPublicPasscodeVerifyInput,
  zSignPublicPdfInput,
  zSignPublicSubmitInput,
  zSignPublicVerifyInput,
  zSignPublicViewInput,
  zSignPublicBranding,
  zSignToken,
  type SignAttachmentContentType,
  type SignDependencyFieldValue,
  type SignDepositProofContentType,
  type SignFieldAnswerInput,
  type SignFieldCondition,
  type SignFieldFormula,
  type SignFieldValidation,
  type SignPublicAttachmentUploadResult,
  type SignPublicBranding,
  type SignPublicChangeRequestResult,
  type SignPublicCommentItem,
  type SignPublicCommentResult,
  type SignPublicDeclineResult,
  type SignPublicDelegateResult,
  type SignPublicDepositNoticeResult,
  type SignPublicInstallmentBank,
  type SignPublicInstallmentItem,
  type SignPublicDepositSummary,
  type SignPublicOtpRequestResult,
  type SignPublicOtpVerifyResult,
  type SignPublicPasscodeVerifyResult,
  type SignPublicSignerProgress,
  type SignPublicSubmitResult,
  type SignPublicVerifyResult,
  type SignPublicView,
} from '@ludy/kernel-contract';
import { DomainError, entitledTo, fileKey, putFile, readVerified, sha256Hex, type BlobStore, type ErrorStatus, type Runtime } from '@ludy/kernel-runtime';
import {
  buildVietQrEmvcoPayload,
  deriveSignPasscodeKey,
  expectedPngIdatByteLength,
  normalizeSignPageDimensions,
  parseSharedSummary,
  pngCrc32,
  sanitizeSignUserAgent,
  validPngColorAndDepth,
  validatePngBase64,
  validatePngScanlines,
  validateSignaturePngBase64,
  buildAuditCertificateAnchorLines,
} from '@ludy/mod-sign';
import { hasVideoTrack, imageSize, sniffVideo } from './media-probe.ts';
import { safeFilename, sniffType } from './sniff.ts';

export const SIGN_VIEWS_PER_MINUTE = 60;
export const SIGN_TOKEN_VIEWS_PER_MINUTE = 30;
export const SIGN_PDFS_PER_MINUTE = 30;
export const SIGN_TOKEN_PDFS_PER_MINUTE = 20;
export const SIGN_PDF_READS_MAX = 8;
export const SIGN_OTP_REQUESTS_PER_MINUTE = 10;
export const SIGN_TOKEN_OTP_REQUESTS_PER_MINUTE = 3;
export const SIGN_OTP_VERIFIES_PER_MINUTE = 20;
export const SIGN_TOKEN_OTP_VERIFIES_PER_MINUTE = 10;
export const SIGN_PASSCODE_VERIFIES_PER_MINUTE = 20;
export const SIGN_TOKEN_PASSCODE_VERIFIES_PER_MINUTE = 10;
export const SIGN_SUBMITS_PER_MINUTE = 20;
export const SIGN_TOKEN_SUBMITS_PER_MINUTE = 10;
export const SIGN_DELEGATES_PER_MINUTE = 10;
export const SIGN_CHANGE_REQUESTS_PER_MINUTE = 20;
export const SIGN_TOKEN_CHANGE_REQUESTS_PER_MINUTE = 10;
export const SIGN_TOKEN_DELEGATES_PER_MINUTE = 5;
export const SIGN_ATTACHMENTS_PER_MINUTE = 15;
export const SIGN_TOKEN_ATTACHMENTS_PER_MINUTE = 10;
export const SIGN_ATTACHMENT_UPLOADS_MAX = 4;
export const SIGN_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
export const SIGN_VERIFY_PER_MINUTE = 30;
export const SIGN_PDF_MAX_BYTES = EXTRACT_LIMITS.maxFileBytes;
export const SIGN_DEPOSIT_QR_PER_MINUTE = 30;
export const SIGN_TOKEN_DEPOSIT_QR_PER_MINUTE = 20;
export const SIGN_DEPOSIT_NOTICE_PER_MINUTE = 15;
export const SIGN_TOKEN_DEPOSIT_NOTICE_PER_MINUTE = 10;
export const SIGN_DEPOSIT_NOTICE_UPLOADS_MAX = 4;
export const SIGN_COMMENTS_PER_MINUTE = 15;
export const SIGN_TOKEN_COMMENTS_PER_MINUTE = 10;
export const SIGN_ENGAGEMENT_PER_MINUTE = 120;
export const SIGN_TOKEN_ENGAGEMENT_PER_MINUTE = 60;

const SIGN_ATTACHMENT_MAX_IMAGE_DIMENSION = 20_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SIGN_SEALED_PDF_SENTINEL_ID = '00000000-0000-0000-0000-000000000001';
export const SIGN_CERTIFICATE_PDF_SENTINEL_ID = '00000000-0000-0000-0000-000000000002';

interface SqlErrorPayload {
  status: 'error';
  code?: string;
  httpStatus?: number;
  message?: string;
}

function toErrorStatus(status: number | undefined): ErrorStatus {
  if (
    status === 400 ||
    status === 401 ||
    status === 403 ||
    status === 404 ||
    status === 409 ||
    status === 413 ||
    status === 415 ||
    status === 422 ||
    status === 429 ||
    status === 500 ||
    status === 503
  ) {
    return status;
  }
  return 422;
}

function throwSqlDomainError(row: SqlErrorPayload): never {
  const status = toErrorStatus(row.httpStatus);
  const message = row.message ?? 'Request rejected';
  switch (row.code) {
    case 'FILE_SOURCE_CONFLICT':
      throw new DomainError('FILE_SOURCE_CONFLICT', status, message);
    case 'SIGN_ATTACHMENT_RATE_LIMITED':
      throw new DomainError('SIGN_ATTACHMENT_RATE_LIMITED', status, message);
    case 'SIGN_ATTACHMENT_REQUIRED':
      throw new DomainError('SIGN_ATTACHMENT_REQUIRED', status, message);
    case 'SIGN_CONSENT_REQUIRED':
      throw new DomainError('SIGN_CONSENT_REQUIRED', status, message);
    case 'SIGN_DUPLICATE_FIELD':
      throw new DomainError('SIGN_DUPLICATE_FIELD', status, message);
    case 'SIGN_EMAIL_SUPPRESSED':
      throw new DomainError('SIGN_EMAIL_SUPPRESSED', status, message);
    case 'SIGN_FIELD_REQUIRED':
      throw new DomainError('SIGN_FIELD_REQUIRED', status, message);
    case 'SIGN_INVALID_FIELD':
      throw new DomainError('SIGN_INVALID_FIELD', status, message);
    case 'SIGN_INVALID_FIELD_OPTION':
      throw new DomainError('SIGN_INVALID_FIELD_OPTION', status, message);
    case 'SIGN_INVALID_SIGNATURE_PNG':
      throw new DomainError('SIGN_INVALID_SIGNATURE_PNG', status, message);
    case 'SIGN_OTP_NOT_REQUIRED':
      throw new DomainError('SIGN_OTP_NOT_REQUIRED', status, message);
    case 'SIGN_OTP_RATE_LIMITED':
      throw new DomainError('SIGN_OTP_RATE_LIMITED', status, message);
    case 'SIGN_OTP_REQUIRED':
      throw new DomainError('SIGN_OTP_REQUIRED', status, message);
    case 'PASSCODE_REQUIRED':
      throw new DomainError('PASSCODE_REQUIRED', status, message);
    case 'SIGN_DELEGATION_DISABLED':
      throw new DomainError('SIGN_DELEGATION_DISABLED', status, message);
    case 'SIGN_DELEGATION_LIMIT_REACHED':
      throw new DomainError('SIGN_DELEGATION_LIMIT_REACHED', status, message);
    case 'SIGN_DELEGATE_SAME_EMAIL':
      throw new DomainError('SIGN_DELEGATE_SAME_EMAIL', status, message);
    case 'SIGN_COMMENT_LIMIT_REACHED':
      throw new DomainError('SIGN_COMMENT_LIMIT_REACHED', status, message);
    case 'SIGN_COUNTERSIGNER_UNAVAILABLE':
      throw new DomainError('SIGN_COUNTERSIGNER_UNAVAILABLE', status, message);
    default:
      throw new DomainError(row.code ?? 'VALIDATION', status, message);
  }
}

export interface SignBilling {
  entitlements(orgId: string): Promise<readonly string[]>;
  snapshot?: ResourceQuotaSnapshotReader | undefined;
}

export interface SignTokenLimitDecision {
  allowed: boolean;
  retryAfterSeconds: number;
}

export type SignTokenLimiterFn = (tokenHash: string) => SignTokenLimitDecision;

export interface SignResolvedToken {
  orgId: string;
  orgName: string;
  branding?: SignPublicBranding | null;
  tokenId: string;
  envelopeId: string;
  signerId: string;
  tokenUsed: boolean;
  tokenExpiresAt: string;
  inPerson?: boolean;
  envelopeStatus: string;
  signerStatus: string;
  signerRole: string;
  routingMode: string;
  routingOrder: number;
  requireEmailOtp?: boolean;
  otpVerifiedAt?: string | null;
  passcodeRequired?: boolean;
  /** Strictly server-internal scrypt salt; NEVER include in any HTTP response. */
  passcodeSalt?: string | null;
  passcodeHint?: string | null;
  passcodeLockedUntil?: string | null;
  allowDelegation?: boolean;
  delegationCount?: number;
  delegatedFromName?: string | null;
  title: string;
  message: string | null;
  roleLabel: string;
  signerName: string;
  hasEmail: boolean;
  pageCount: number | null;
  pageDimensions: unknown;
  sourceSha256: string;
}

export interface SignPdfSource {
  storageKey: string;
  generation: string;
  sha256: string;
}

export interface SignRequestMeta {
  ip: string | null;
  userAgent: string | null;
}

// Two-stage IP keying: Node hashes with a domain prefix so raw client IPs never appear in SQL queries or logs, then
// ludy_sign.public_keyed_ip_hash(org_id, p_ip_hash) applies HMAC-SHA256 under ludy_kernel.mail_hash_key scoped to org_id.
export function signIpHash(ip: string | null): string | null {
  const trimmed = ip?.trim() ?? '';
  if (!trimmed) return null;
  return sha256Hex(`crove:sign:ip:v1:${trimmed}`);
}

function tokenHashOf(rawToken: string): string {
  return sha256Hex(rawToken);
}

async function isEntitled(billing: SignBilling, orgId: string): Promise<boolean> {
  const entitlements = await billing.entitlements(orgId);
  return entitledTo(entitlements, 'sign');
}

const RASTER_DATA_URL_MAX_LEN = 87407;
const RASTER_DATA_URL_PATTERN =
  /^data:image\/(?:png|webp|jpeg);base64,(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function parsePublicBranding(raw: unknown): SignPublicBranding | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const parsed = zSignPublicBranding.safeParse(raw);
  if (!parsed.success) return null;
  const { logoDataUrl } = parsed.data;
  if (
    logoDataUrl !== null &&
    (logoDataUrl.length > RASTER_DATA_URL_MAX_LEN || !RASTER_DATA_URL_PATTERN.test(logoDataUrl))
  ) {
    return { ...parsed.data, logoDataUrl: null };
  }
  return parsed.data;
}

export async function resolvePublicToken(
  runtime: Runtime,
  billing: SignBilling,
  tokenHash: string,
  allowUsed = false,
): Promise<SignResolvedToken | null> {
  const resolved = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ resolved: SignResolvedToken | null }>`
      SELECT ludy_sign.public_token_resolve(${tokenHash}, ${allowUsed}) AS resolved
    `.execute(db);
    return rows[0]?.resolved ?? null;
  });
  if (!resolved) return null;
  if (!(await isEntitled(billing, resolved.orgId))) return null;
  return resolved;
}

export type SignPdfLookup =
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'passcode_required' }
  | { status: 'otp_required' }
  | { status: 'preparing' }
  | { status: 'prepare_failed' }
  | { status: 'ok'; source: SignPdfSource };

export async function resolvePublicPdf(
  runtime: Runtime,
  billing: SignBilling,
  body: unknown,
  limitToken?: SignTokenLimiterFn,
): Promise<SignPdfLookup> {
  const parsed = zSignPublicPdfInput.safeParse(body);
  if (!parsed.success) return { status: 'not_found' };
  const requestedDocumentId =
    parsed.data.artifact === 'sealed'
      ? SIGN_SEALED_PDF_SENTINEL_ID
      : parsed.data.artifact === 'certificate'
        ? SIGN_CERTIFICATE_PDF_SENTINEL_ID
        : parsed.data.documentId ?? null;
  if (
    parsed.data.artifact === undefined &&
    (requestedDocumentId === SIGN_SEALED_PDF_SENTINEL_ID ||
      requestedDocumentId === SIGN_CERTIFICATE_PDF_SENTINEL_ID)
  ) {
    return { status: 'not_found' };
  }
  const tokenHash = tokenHashOf(parsed.data.token);
  const decision = limitToken?.(tokenHash);
  if (decision && !decision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: decision.retryAfterSeconds };
  }
  const row = await runtime.orgless(async (db) => {
    const { rows } = await sql<{
      source: {
        orgId: string;
        otpRequired: boolean;
        passcodeRequired?: boolean;
        preparing?: boolean;
        prepareFailed?: boolean;
        storageKey?: string;
        generation?: string;
        sha256?: string;
      } | null;
    }>`
      SELECT ludy_sign.public_pdf_source(${tokenHash}, ${requestedDocumentId}::uuid) AS source
    `.execute(db);
    return rows[0]?.source ?? null;
  });
  if (!row) return { status: 'not_found' };
  if (!(await isEntitled(billing, row.orgId))) return { status: 'not_found' };
  if (row.passcodeRequired) return { status: 'passcode_required' };
  if (row.otpRequired) return { status: 'otp_required' };
  if (row.preparing) return { status: 'preparing' };
  if (row.prepareFailed) return { status: 'prepare_failed' };
  if (!row.storageKey || !row.generation || !row.sha256) return { status: 'not_found' };
  return {
    status: 'ok',
    source: {
      storageKey: row.storageKey,
      generation: row.generation,
      sha256: row.sha256,
    },
  };
}

export async function readPublicPdfBytes(store: BlobStore, source: SignPdfSource): Promise<Uint8Array> {
  return readVerified(
    store,
    {
      key: source.storageKey,
      generation: source.generation,
      sha256: source.sha256,
    },
    SIGN_PDF_MAX_BYTES,
  );
}

function parsePublicSignerProgress(raw: unknown): SignPublicSignerProgress[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const items: SignPublicSignerProgress[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const e = entry as Record<string, unknown>;
    if (
      typeof e.name !== 'string' ||
      typeof e.roleLabel !== 'string' ||
      typeof e.routingOrder !== 'number' ||
      typeof e.status !== 'string'
    ) {
      continue;
    }
    items.push({
      name: e.name,
      roleLabel: e.roleLabel,
      signerRole: e.signerRole === 'approver' ? 'approver' : 'signer',
      routingOrder: e.routingOrder,
      status: e.status,
      signedAt: typeof e.signedAt === 'string' ? e.signedAt : null,
    });
  }
  return items.length > 0 ? items : undefined;
}

function parsePublicInstallmentBank(raw: unknown): SignPublicInstallmentBank | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.bankCode !== 'string' ||
    typeof r.bankName !== 'string' ||
    typeof r.accountNumber !== 'string' ||
    typeof r.accountHolder !== 'string'
  ) {
    return null;
  }
  return {
    bankCode: r.bankCode,
    bankName: r.bankName,
    accountNumber: r.accountNumber,
    accountHolder: r.accountHolder,
  };
}

function parsePublicInstallments(
  raw: unknown,
  bank: SignPublicInstallmentBank | null,
): SignPublicInstallmentItem[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const items: SignPublicInstallmentItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const e = entry as Record<string, unknown>;
    if (
      typeof e.seq !== 'number' ||
      typeof e.label !== 'string' ||
      typeof e.amount !== 'string' ||
      typeof e.paymentCode !== 'string' ||
      (e.status !== 'pending' && e.status !== 'paid' && e.status !== 'waived')
    ) {
      continue;
    }
    const emvcoPayload =
      bank && e.status === 'pending'
        ? buildVietQrEmvcoPayload({
            bankCode: bank.bankCode,
            accountNumber: bank.accountNumber,
            amount: e.amount,
            memoToken: e.paymentCode,
          })
        : null;
    const paymentCollection = sanitizePublicPaymentCollection(e.paymentCollection);
    items.push({
      seq: e.seq,
      label: e.label,
      amount: e.amount,
      currency: 'VND',
      percent: typeof e.percent === 'string' ? e.percent : null,
      dueDate: typeof e.dueDate === 'string' ? e.dueDate : null,
      dueTrigger: typeof e.dueTrigger === 'string' ? e.dueTrigger : null,
      paymentCode: e.paymentCode,
      status: e.status,
      paidAt: typeof e.paidAt === 'string' ? e.paidAt : null,
      emvcoPayload,
      ...(paymentCollection ? { paymentCollection } : {}),
    });
  }
  return items.length > 0 ? items : undefined;
}

function parsePublicCountersignerMeta(
  raw: unknown,
): { hasCountersigner: boolean; countersignerRoleLabel: string | null } | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as { hasCountersigner?: unknown; countersignerRoleLabel?: unknown };
  const hasCountersigner = obj.hasCountersigner === true;
  const countersignerRoleLabel =
    hasCountersigner &&
    typeof obj.countersignerRoleLabel === 'string' &&
    obj.countersignerRoleLabel.trim().length > 0
      ? obj.countersignerRoleLabel.trim()
      : null;
  return { hasCountersigner, countersignerRoleLabel };
}

export async function runSignView(
  runtime: Runtime,
  billing: SignBilling,
  body: unknown,
  meta: SignRequestMeta,
  limitToken?: SignTokenLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'ok'; view: SignPublicView }
> {
  const parsed = zSignPublicViewInput.safeParse(body);
  if (!parsed.success) return { status: 'not_found' };
  const tokenHash = tokenHashOf(parsed.data.token);
  const decision = limitToken?.(tokenHash);
  if (decision && !decision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: decision.retryAfterSeconds };
  }
  const resolved = await resolvePublicToken(runtime, billing, tokenHash, true);
  if (!resolved) return { status: 'not_found' };
  if (parsed.data.embedOrgSlug !== undefined) {
    const embedOrgSlug = parsed.data.embedOrgSlug;
    const embedRow = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ resolved: { orgId?: string; origins?: unknown } | null }>`
        SELECT ludy_sign.public_embed_frame_ancestors(${embedOrgSlug}::text) AS resolved
      `.execute(db);
      return rows[0]?.resolved ?? null;
    });
    if (
      !embedRow?.orgId ||
      embedRow.orgId !== resolved.orgId ||
      !Array.isArray(embedRow.origins) ||
      embedRow.origins.length === 0
    ) {
      return { status: 'not_found' };
    }
  }
  const view = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ view: SignPublicView | null }>`
      SELECT ludy_sign.public_record_view(
        ${tokenHash},
        ${signIpHash(meta.ip)},
        ${sanitizeSignUserAgent(meta.userAgent)}
      ) AS view
    `.execute(db);
    return rows[0]?.view ?? null;
  });
  if (!view) return { status: 'not_found' };
  const branding = parsePublicBranding(resolved.branding);
  const brandingProp = branding !== undefined ? { branding } : {};
  const inPerson = Boolean(('inPerson' in view && view.inPerson) || resolved.inPerson);
  if (view.state === 'ready') {
    const sharedSummary = parseSharedSummary(view.sharedSummary ?? null, view.pageCount);
    const installmentBank = parsePublicInstallmentBank((view as { installmentBank?: unknown }).installmentBank ?? null);
    const installments = parsePublicInstallments((view as { installments?: unknown }).installments ?? null, installmentBank);
    const normalizedDocs = Array.isArray(view.documents)
      ? view.documents.map((doc) => {
          const packetRole =
            doc.packetRole === 'intro_deck'
              ? ('intro_deck' as const)
              : doc.packetRole === 'appendix'
                ? ('appendix' as const)
                : ('contract' as const);
          return {
            ...doc,
            pageDimensions: normalizeSignPageDimensions(doc.pageDimensions),
            packetRole,
            isReadOnly: packetRole === 'intro_deck',
          };
        })
      : undefined;
    const sellerContact = inPerson
      ? null
      : sanitizeSignSellerContact(
          (view as { sellerContact?: unknown }).sellerContact,
          branding?.displayName || view.orgName,
        );
    let countersignerMeta: { hasCountersigner: boolean; countersignerRoleLabel: string | null } | null = null;
    if (!inPerson) {
      try {
        countersignerMeta = await runtime.orgless(async (db) => {
          const { rows } = await sql<{ meta: unknown }>`
            SELECT ludy_sign.public_countersigner_meta(${tokenHash}) AS meta
          `.execute(db);
          return parsePublicCountersignerMeta(rows[0]?.meta);
        });
      } catch {
        countersignerMeta = null;
      }
    }
    return {
      status: 'ok',
      view: {
        ...view,
        ...brandingProp,
        ...(sellerContact ? { sellerContact } : {}),
        signerRole: view.signerRole === 'approver' || resolved.signerRole === 'approver' ? 'approver' : 'signer',
        pageDimensions: normalizeSignPageDimensions(view.pageDimensions),
        ...(normalizedDocs ? { documents: normalizedDocs } : {}),
        ...(typeof view.commentsEnabled === 'boolean' ? { commentsEnabled: view.commentsEnabled } : {}),
        ...(Array.isArray(view.comments) ? { comments: view.comments } : {}),
        ...(installments ? { installments, installmentBank } : {}),
        ...(countersignerMeta ? countersignerMeta : {}),
        sharedSummary,
        ...(inPerson ? { inPerson: true } : {}),
      },
    };
  }
  if (view.state === 'passcode_required') {
    return {
      status: 'ok',
      view: {
        state: 'passcode_required',
        passcodeRequired: true,
        orgName: view.orgName,
        ...brandingProp,
        title: view.title,
        passcodeHint: view.passcodeHint ?? null,
        passcodeLockedUntil: view.passcodeLockedUntil ?? null,
        ...(inPerson ? { inPerson: true } : {}),
      },
    };
  }
  if (view.state === 'preparing' || view.state === 'prepare_failed') {
    return {
      status: 'ok',
      view: {
        state: view.state,
        orgName: view.orgName,
        ...brandingProp,
        title: view.title,
      },
    };
  }
  if (view.state === 'already_completed') {
    const rawCompleted = view as {
      orgName?: unknown;
      completedAt?: unknown;
      hasSealedPdf?: unknown;
      hasCertificate?: unknown;
      signers?: unknown;
      deposit?: unknown;
      installmentBank?: unknown;
      installments?: unknown;
      sellerContact?: unknown;
    };
    const deposit = parsePublicDepositSummary(rawCompleted.deposit ?? null);
    const installmentBank = parsePublicInstallmentBank(rawCompleted.installmentBank ?? null);
    const installments = parsePublicInstallments(rawCompleted.installments ?? null, installmentBank);
    const signers = parsePublicSignerProgress(rawCompleted.signers ?? null);
    const completedAt = typeof rawCompleted.completedAt === 'string' ? rawCompleted.completedAt : null;
    const hasSealedPdf = rawCompleted.hasSealedPdf === true;
    const hasCertificate = rawCompleted.hasCertificate === true;
    const sellerContact = inPerson
      ? null
      : sanitizeSignSellerContact(
          rawCompleted.sellerContact,
          branding?.displayName || (typeof rawCompleted.orgName === 'string' ? rawCompleted.orgName : null),
        );
    let countersignerMeta: { hasCountersigner: boolean; countersignerRoleLabel: string | null } | null = null;
    if (!inPerson && view.status !== 'completed') {
      try {
        countersignerMeta = await runtime.orgless(async (db) => {
          const { rows } = await sql<{ meta: unknown }>`
            SELECT ludy_sign.public_countersigner_meta(${tokenHash}) AS meta
          `.execute(db);
          return parsePublicCountersignerMeta(rows[0]?.meta);
        });
      } catch {
        countersignerMeta = null;
      }
    }
    return {
      status: 'ok',
      view: {
        state: 'already_completed',
        ...(typeof rawCompleted.orgName === 'string' ? { orgName: rawCompleted.orgName } : {}),
        ...brandingProp,
        ...(sellerContact ? { sellerContact } : {}),
        title: view.title,
        status: view.status,
        signerRole: view.signerRole === 'approver' || resolved.signerRole === 'approver' ? 'approver' : 'signer',
        completedAt,
        hasSealedPdf,
        hasCertificate,
        ...(countersignerMeta ? countersignerMeta : {}),
        ...(signers ? { signers } : {}),
        deposit,
        ...(installments ? { installments, installmentBank } : {}),
      },
    };
  }
  return {
    status: 'ok',
    view: {
      state: 'otp_required',
      orgName: view.orgName,
      ...brandingProp,
      title: view.title,
      maskedEmail: view.maskedEmail,
      ...(typeof view.maskedPhone === 'string' || view.maskedPhone === null ? { maskedPhone: view.maskedPhone } : {}),
      ...(typeof view.smsOtpAvailable === 'boolean' ? { smsOtpAvailable: view.smsOtpAvailable } : {}),
      ...(typeof view.znsOtpAvailable === 'boolean' ? { znsOtpAvailable: view.znsOtpAvailable } : {}),
      ...(inPerson ? { inPerson: true } : {}),
    },
  };
}

export async function runSignOtpRequest(
  runtime: Runtime,
  billing: SignBilling,
  body: unknown,
  limitToken?: SignTokenLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'ok'; result: SignPublicOtpRequestResult }
> {
  const parsed = zSignPublicOtpRequestInput.safeParse(body);
  if (!parsed.success) return { status: 'not_found' };
  const tokenHash = tokenHashOf(parsed.data.token);
  const decision = limitToken?.(tokenHash);
  if (decision && !decision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: decision.retryAfterSeconds };
  }
  const resolved = await resolvePublicToken(runtime, billing, tokenHash, false);
  if (!resolved || resolved.passcodeRequired) return { status: 'not_found' };
  type SqlOtpRequestRow =
    | ({ status: 'ok' } & SignPublicOtpRequestResult)
    | SqlErrorPayload
    | null;
  const channel = parsed.data.channel ?? 'email';
  const res = await runtime.orgless(async (db) => {
    if (channel === 'email') {
      const { rows } = await sql<{ result: SqlOtpRequestRow }>`
        SELECT ludy_sign.public_request_otp(${tokenHash}, ${DEFAULT_MESSAGE_ID_DOMAIN}) AS result
      `.execute(db);
      return rows[0]?.result ?? null;
    }
    const { rows } = await sql<{ result: SqlOtpRequestRow }>`
      SELECT ludy_sign.public_request_otp(${tokenHash}, ${DEFAULT_MESSAGE_ID_DOMAIN}, ${channel}) AS result
    `.execute(db);
    return rows[0]?.result ?? null;
  });
  if (!res) return { status: 'not_found' };
  if (res.status === 'error') throwSqlDomainError(res);
  return {
    status: 'ok',
    result: {
      sent: res.sent,
      expiresInMinutes: res.expiresInMinutes,
      maskedEmail: res.maskedEmail,
      ...(res.channel ? { channel: res.channel } : { channel }),
      ...(res.maskedPhone !== undefined ? { maskedPhone: res.maskedPhone } : {}),
    },
  };
}

export async function runSignOtpVerify(
  runtime: Runtime,
  billing: SignBilling,
  body: unknown,
  meta: SignRequestMeta,
  limitToken?: SignTokenLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'validation_error'; message: string }
  | { status: 'result'; result: SignPublicOtpVerifyResult }
> {
  const rawToken = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).token : undefined;
  if (!zSignToken.safeParse(rawToken).success) {
    return { status: 'not_found' };
  }
  const tokenHash = tokenHashOf(rawToken as string);
  const decision = limitToken?.(tokenHash);
  if (decision && !decision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: decision.retryAfterSeconds };
  }
  const resolved = await resolvePublicToken(runtime, billing, tokenHash, false);
  if (!resolved || resolved.passcodeRequired) return { status: 'not_found' };

  const parsed = zSignPublicOtpVerifyInput.safeParse(body);
  if (!parsed.success) {
    return { status: 'validation_error', message: parsed.error.issues[0]?.message ?? 'Invalid verification code' };
  }

  type SqlOtpVerifyRow =
    | SignPublicOtpVerifyResult
    | { status: 'validation_error'; message: string }
    | null;
  const result = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlOtpVerifyRow }>`
      SELECT ludy_sign.public_verify_otp(
        ${tokenHash},
        ${parsed.data.code},
        ${signIpHash(meta.ip)},
        ${sanitizeSignUserAgent(meta.userAgent)}
      ) AS result
    `.execute(db);
    return rows[0]?.result ?? null;
  });
  if (!result) return { status: 'not_found' };
  if ('status' in result && result.status === 'validation_error') {
    return { status: 'validation_error', message: result.message };
  }
  return { status: 'result', result: result as SignPublicOtpVerifyResult };
}

export async function runSignPasscodeVerify(
  runtime: Runtime,
  billing: SignBilling,
  body: unknown,
  meta: SignRequestMeta,
  limitToken?: SignTokenLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'validation_error'; message: string }
  | { status: 'result'; result: SignPublicPasscodeVerifyResult }
> {
  const rawToken = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).token : undefined;
  if (!zSignToken.safeParse(rawToken).success) {
    return { status: 'not_found' };
  }
  const tokenHash = tokenHashOf(rawToken as string);
  const decision = limitToken?.(tokenHash);
  if (decision && !decision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: decision.retryAfterSeconds };
  }
  const resolved = await resolvePublicToken(runtime, billing, tokenHash, true);
  if (!resolved) return { status: 'not_found' };

  const parsed = zSignPublicPasscodeVerifyInput.safeParse(body);
  if (!parsed.success) {
    return {
      status: 'validation_error',
      message: parsed.error.issues[0]?.message ?? 'Passcode must be 4 to 12 characters',
    };
  }

  if (!resolved.passcodeRequired) {
    return {
      status: 'result',
      result: {
        verified: true,
        locked: false,
        lockedUntil: null,
        remainingAttempts: 5,
      },
    };
  }
  if (!resolved.passcodeSalt || !/^[0-9a-f]{32}$/.test(resolved.passcodeSalt)) {
    return { status: 'not_found' };
  }

  const derivedKeyHex = await deriveSignPasscodeKey(parsed.data.passcode, resolved.passcodeSalt);

  type SqlPasscodeVerifyRow =
    | SignPublicPasscodeVerifyResult
    | { status: 'validation_error'; message: string }
    | null;
  const result = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlPasscodeVerifyRow }>`
      SELECT ludy_sign.public_verify_passcode(
        ${tokenHash},
        ${derivedKeyHex},
        ${signIpHash(meta.ip)},
        ${sanitizeSignUserAgent(meta.userAgent)}
      ) AS result
    `.execute(db);
    return rows[0]?.result ?? null;
  });
  if (!result) return { status: 'not_found' };
  if ('status' in result && result.status === 'validation_error') {
    return { status: 'validation_error', message: result.message };
  }
  return { status: 'result', result: result as SignPublicPasscodeVerifyResult };
}

export async function runSignSubmit(
  runtime: Runtime,
  billing: SignBilling,
  body: unknown,
  meta: SignRequestMeta,
  limitToken?: SignTokenLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'already_used' }
  | { status: 'validation_error'; message: string }
  | { status: 'ok'; result: SignPublicSubmitResult }
> {
  const rawToken = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).token : undefined;
  if (!zSignToken.safeParse(rawToken).success) {
    return { status: 'not_found' };
  }
  const tokenHash = tokenHashOf(rawToken as string);
  const decision = limitToken?.(tokenHash);
  if (decision && !decision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: decision.retryAfterSeconds };
  }
  const resolved = await resolvePublicToken(runtime, billing, tokenHash, true);
  if (!resolved) return { status: 'not_found' };
  if (resolved.tokenUsed) return { status: 'already_used' };

  const parsed = zSignPublicSubmitInput.safeParse(body);
  if (!parsed.success) {
    return { status: 'validation_error', message: parsed.error.issues[0]?.message ?? 'Invalid submission payload' };
  }
  if (
    parsed.data.signatureTypedText?.includes('\u0000') ||
    parsed.data.fields.some((field) => field.valueText?.includes('\u0000'))
  ) {
    return { status: 'validation_error', message: 'NUL is not allowed' };
  }
  if (!parsed.data.consentAccepted) {
    throw new DomainError(
      'SIGN_CONSENT_REQUIRED',
      422,
      'Electronic signature consent must be accepted before submitting',
    );
  }
  if (resolved.passcodeRequired) {
    throw new DomainError(
      'PASSCODE_REQUIRED',
      403,
      'Passcode verification is required before signing',
    );
  }
  if (resolved.requireEmailOtp && !resolved.otpVerifiedAt) {
    throw new DomainError(
      'SIGN_OTP_REQUIRED',
      403,
      'Email OTP verification is required before signing',
    );
  }

  const rawFields = parsed.data.fields;

  interface SubmitContextField {
    id: string;
    fieldKey: string | null;
    fieldType: string;
    required: boolean;
    valueText: string | null;
    valueChecked: boolean | null;
    options?: unknown;
    condition: SignFieldCondition | null;
    formula: SignFieldFormula | null;
    validation?: SignFieldValidation | null;
    hasAttachment: boolean;
  }

  interface FormulaDepositContext {
    signerId: string;
    formulaFieldKey: string;
    depositPercent: number;
    bankCode: string;
    accountNumber: string;
    memoToken: string;
    targetField: {
      id: string;
      signerId: string;
      fieldType: string;
      valueText: string | null;
      filled: boolean;
    } | null;
    targetHash: string;
  }

  type SubmitContextRow =
    | { status: 'already_used' }
    | { status: 'passcode_required' }
    | { status: 'otp_required' }
    | { status: 'not_inspected' }
    | {
        status: 'ready';
        orgId: string;
        signerId: string;
        hasLogic: boolean;
        hasNumber: boolean;
        dependencyHash: string;
        dependencyValues: Record<string, SignDependencyFieldValue>;
        fields: SubmitContextField[];
        formulaDeposit?: FormulaDepositContext | null;
      };

  type SubmitContextReady = Extract<SubmitContextRow, { status: 'ready' }>;

  type SqlSubmitRow =
    | { status: 'not_found' }
    | { status: 'already_used' }
    | SqlErrorPayload
    | ({ status: 'ok' } & SignPublicSubmitResult);

  const loadSubmitContext = async (): Promise<SubmitContextRow | null> =>
    runtime.orgless(async (db) => {
      const { rows } = await sql<{ ctx: SubmitContextRow | null }>`
        SELECT ludy_sign.public_submit_context(${tokenHash}) AS ctx
      `.execute(db);
      return rows[0]?.ctx ?? null;
    });

  interface ServerEvalPayload {
    dependencyHash: string;
    hiddenFieldIds: string[];
    computedFormulas: Record<string, string>;
    computedPricingTables?: Record<string, string>;
    formulaDeposit?: {
      targetHash: string;
      amount: string | null;
      emvcoPayload: string | null;
    };
  }

  const buildEvaluatedSubmission = (
    submitCtx: SubmitContextReady,
  ):
    | {
        ok: true;
        fieldsToSend: typeof rawFields;
        serverEval: ServerEvalPayload | null;
      }
    | { ok: false; message: string } => {
    const ctxFieldById = new Map(submitCtx.fields.map((f) => [f.id.toLowerCase(), f]));
    const seenFieldIds = new Set<string>();
    for (const field of rawFields) {
      const normId = field.fieldId.toLowerCase();
      if (seenFieldIds.has(normId)) {
        throw new DomainError('SIGN_DUPLICATE_FIELD', 422, 'Duplicate submission for the same field');
      }
      seenFieldIds.add(normId);
      if (!ctxFieldById.has(normId)) {
        throw new DomainError('SIGN_INVALID_FIELD', 422, 'Submitted field is not assigned to this signer');
      }
    }
    const cleanFields = rawFields.map((field) => {
      const normId = field.fieldId.toLowerCase();
      const normalizedField = normId === field.fieldId ? field : { ...field, fieldId: normId };
      if (normalizedField.signaturePngBase64 === undefined) return normalizedField;
      const meta = ctxFieldById.get(normId);
      const validated =
        meta?.fieldType === 'image'
          ? validatePngBase64(normalizedField.signaturePngBase64, {
              maxBytes: SIGN_IMAGE_PNG_MAX_BYTES,
              maxBase64Chars: SIGN_IMAGE_PNG_BASE64_MAX,
              maxWidth: SIGN_IMAGE_PNG_MAX_WIDTH,
              maxHeight: SIGN_IMAGE_PNG_MAX_HEIGHT,
            })
          : validateSignaturePngBase64(normalizedField.signaturePngBase64);
      return { ...normalizedField, signaturePngBase64: validated.base64 };
    });
    const submittedById = new Map(cleanFields.map((f) => [f.fieldId, f]));

    // Validate all submitted number fields upfront before evaluating any formulas or conditions.
    for (const entry of cleanFields) {
      const meta = ctxFieldById.get(entry.fieldId);
      if (meta?.fieldType === 'number' && entry.valueText !== undefined) {
        const trimmed = entry.valueText.trim();
        if (
          trimmed.length > 0 &&
          (trimmed.length > SIGN_NUMERIC_MAX_LENGTH || !SIGN_NUMERIC_VALUE_PATTERN.test(trimmed))
        ) {
          return { ok: false, message: 'Number field must contain a valid decimal number' };
        }
      }
    }

    let serverEval: ServerEvalPayload | null = null;
    let hiddenSet = new Set<string>();
    let computedPricingTotals: Record<string, string> = {};

    if (submitCtx.hasLogic) {
      const answersById: Record<string, SignFieldAnswerInput> = {};
      for (const f of submitCtx.fields) {
        const sub = submittedById.get(f.id);
        const valueText =
          f.fieldType === 'text'
            ? sub && sub.valueText !== undefined
              ? sub.valueText
              : f.valueText
            : sub?.valueText;
        answersById[f.id] = {
          valueText: valueText ?? null,
          valueChecked: sub?.valueChecked ?? f.valueChecked ?? null,
          signaturePngBase64: sub?.signaturePngBase64 ?? null,
          hasAttachment: f.hasAttachment,
        };
      }
      const evalRes = evaluateSignFieldLogic({
        fields: submitCtx.fields,
        answers: answersById,
        dependencyValues: submitCtx.dependencyValues ?? {},
        Decimal,
      });
      const firstPricingErr = Object.entries(evalRes.pricingTableErrors)[0];
      if (firstPricingErr) {
        return { ok: false, message: firstPricingErr[1] };
      }
      const firstErr = Object.entries(evalRes.formulaErrors)[0];
      if (firstErr) {
        const [, errCode] = firstErr;
        if (errCode === 'DIVISION_BY_ZERO') {
          return { ok: false, message: 'Formula evaluation failed: division by zero' };
        }
        if (errCode === 'NON_NUMERIC_DEPENDENCY') {
          return { ok: false, message: 'Formula evaluation failed: referenced field is not a valid number' };
        }
        if (errCode === 'OVERFLOW') {
          return { ok: false, message: 'Formula evaluation failed: numeric result exceeds supported range' };
        }
        return { ok: false, message: 'Formula evaluation failed' };
      }
      hiddenSet = new Set(evalRes.hiddenFieldIds);
      const serializedPricingTables: Record<string, string> = {};
      computedPricingTotals = {};
      for (const [fieldId, computed] of Object.entries(evalRes.computedPricingTables)) {
        serializedPricingTables[fieldId] = serializeSignPricingTableComputed(computed);
        computedPricingTotals[fieldId] = computed.grandTotal;
      }
      serverEval = {
        dependencyHash: submitCtx.dependencyHash,
        hiddenFieldIds: evalRes.hiddenFieldIds,
        computedFormulas: evalRes.computedFormulas,
        ...(Object.keys(serializedPricingTables).length > 0
          ? { computedPricingTables: serializedPricingTables }
          : {}),
      };
    }

    // Authoritative server-side text validation on visible text fields (skipping hidden conditional fields).
    for (const f of submitCtx.fields) {
      if (hiddenSet.has(f.id)) continue;
      if (f.fieldType !== 'text' || !f.validation) continue;
      const sub = submittedById.get(f.id);
      const effectiveText =
        sub && sub.valueText !== undefined ? sub.valueText : (f.valueText ?? '');
      const check = validateSignTextFieldValue(effectiveText, f.validation);
      if (!check.ok) {
        return { ok: false, message: `Field ${f.id}: ${check.message}` };
      }
    }

    if (submitCtx.formulaDeposit) {
      const fd = submitCtx.formulaDeposit;
      let rawTargetValue: string | null = null;
      if (fd.targetField) {
        if (fd.targetField.signerId === submitCtx.signerId) {
          if (!hiddenSet.has(fd.targetField.id)) {
            if (fd.targetField.fieldType === 'formula') {
              rawTargetValue = serverEval?.computedFormulas[fd.targetField.id] ?? null;
            } else if (fd.targetField.fieldType === 'pricing_table') {
              rawTargetValue = computedPricingTotals[fd.targetField.id] ?? null;
            } else if (fd.targetField.fieldType === 'number') {
              const submittedText = submittedById.get(fd.targetField.id)?.valueText?.trim();
              rawTargetValue =
                submittedText && submittedText.length > 0
                  ? submittedText
                  : (fd.targetField.valueText?.trim() ?? null);
            }
          }
        } else if (fd.targetField.filled && fd.targetField.valueText) {
          if (fd.targetField.fieldType === 'pricing_table') {
            rawTargetValue = parseSignPricingTableComputed(fd.targetField.valueText)?.grandTotal ?? null;
          } else {
            rawTargetValue = fd.targetField.valueText.trim();
          }
        }
      }

      let depositAmount: string | null = null;
      let emvcoPayload: string | null = null;
      if (rawTargetValue && SIGN_NUMERIC_VALUE_PATTERN.test(rawTargetValue)) {
        try {
          const base = new Decimal(rawTargetValue);
          if (base.isFinite() && base.gt(0)) {
            const computed = base
              .times(fd.depositPercent)
              .div(100)
              .toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
            if (computed.isFinite() && computed.gt(0) && computed.lte('9999999999999999')) {
              depositAmount = computed.toFixed(0);
              const normalizedBankCode = fd.bankCode.trim().toUpperCase();
              const bank = bankByCode(normalizedBankCode);
              emvcoPayload = buildVietQrEmvcoPayload({
                bankCode: fd.bankCode,
                accountNumber: fd.accountNumber,
                amount: depositAmount,
                memoToken: fd.memoToken,
                napasBin: bank?.napasBin ?? vietQrBinOf(normalizedBankCode) ?? null,
              });
            }
          }
        } catch {
          depositAmount = null;
          emvcoPayload = null;
        }
      }

      serverEval = {
        dependencyHash: serverEval?.dependencyHash ?? submitCtx.dependencyHash,
        hiddenFieldIds: serverEval?.hiddenFieldIds ?? [],
        computedFormulas: serverEval?.computedFormulas ?? {},
        ...(serverEval?.computedPricingTables ? { computedPricingTables: serverEval.computedPricingTables } : {}),
        formulaDeposit: {
          targetHash: fd.targetHash,
          amount: depositAmount,
          emvcoPayload,
        },
      };
    }

    const fieldsToSend = cleanFields
      .filter((entry) => {
        if (hiddenSet.has(entry.fieldId)) return false;
        const meta = ctxFieldById.get(entry.fieldId);
        if (meta?.fieldType === 'formula' || meta?.fieldType === 'pricing_table') return false;
        return true;
      })
      .map((entry) => {
        const meta = ctxFieldById.get(entry.fieldId);
        if (meta?.fieldType === 'number' && entry.valueText !== undefined) {
          const trimmed = entry.valueText.trim();
          if (trimmed.length > 0) {
            return { ...entry, valueText: trimmed };
          }
        }
        return entry;
      });

    return { ok: true, fieldsToSend, serverEval };
  };

  const resolveReadySubmitContext = async (): Promise<
    | { status: 'not_found' }
    | { status: 'already_used' }
    | { status: 'ready'; ctx: SubmitContextReady }
  > => {
    const ctx = await loadSubmitContext();
    if (!ctx) return { status: 'not_found' };
    if (ctx.status === 'already_used') return { status: 'already_used' };
    if (ctx.status === 'not_inspected') {
      throw new DomainError(
        'SIGN_DOCUMENT_NOT_INSPECTED',
        409,
        'Document inspection has not passed yet',
      );
    }
    if (ctx.status === 'passcode_required') {
      throw new DomainError(
        'PASSCODE_REQUIRED',
        403,
        'Passcode verification is required before signing',
      );
    }
    if (ctx.status === 'otp_required') {
      throw new DomainError(
        'SIGN_OTP_REQUIRED',
        403,
        'Email OTP verification is required before signing',
      );
    }
    return { status: 'ready', ctx };
  };

  const initialCtxRes = await resolveReadySubmitContext();
  if (initialCtxRes.status === 'not_found') return { status: 'not_found' };
  if (initialCtxRes.status === 'already_used') return { status: 'already_used' };

  let prepared = buildEvaluatedSubmission(initialCtxRes.ctx);
  if (!prepared.ok) {
    return { status: 'validation_error', message: prepared.message };
  }

  const executeSqlSubmit = async (
    fieldsToSend: typeof rawFields,
    serverEval: ServerEvalPayload | null,
  ): Promise<SqlSubmitRow> =>
    runtime.orgless(async (db) => {
      if (serverEval !== null) {
        const { rows } = await sql<{ result: SqlSubmitRow }>`
          SELECT ludy_sign.public_submit_evaluated(
            ${tokenHash},
            ${parsed.data.consentAccepted},
            ${parsed.data.signatureKind ?? null},
            ${parsed.data.signatureTypedText ?? null},
            ${JSON.stringify(fieldsToSend)}::jsonb,
            ${signIpHash(meta.ip)},
            ${sanitizeSignUserAgent(meta.userAgent)},
            ${DEFAULT_MESSAGE_ID_DOMAIN},
            ${JSON.stringify(serverEval)}::jsonb
          ) AS result
        `.execute(db);
        return rows[0]?.result ?? { status: 'not_found' as const };
      }
      const { rows } = await sql<{ result: SqlSubmitRow }>`
        SELECT ludy_sign.public_submit(
          ${tokenHash},
          ${parsed.data.consentAccepted},
          ${parsed.data.signatureKind ?? null},
          ${parsed.data.signatureTypedText ?? null},
          ${JSON.stringify(fieldsToSend)}::jsonb,
          ${signIpHash(meta.ip)},
          ${sanitizeSignUserAgent(meta.userAgent)},
          ${DEFAULT_MESSAGE_ID_DOMAIN}
        ) AS result
      `.execute(db);
      return rows[0]?.result ?? { status: 'not_found' as const };
    });

  let res = await executeSqlSubmit(prepared.fieldsToSend, prepared.serverEval);
  if (res.status === 'error' && res.code === 'STALE_DEPENDENCY') {
    const retryCtxRes = await resolveReadySubmitContext();
    if (retryCtxRes.status === 'not_found') return { status: 'not_found' };
    if (retryCtxRes.status === 'already_used') return { status: 'already_used' };
    prepared = buildEvaluatedSubmission(retryCtxRes.ctx);
    if (!prepared.ok) {
      return { status: 'validation_error', message: prepared.message };
    }
    res = await executeSqlSubmit(prepared.fieldsToSend, prepared.serverEval);
  }

  if (res.status === 'not_found') return { status: 'not_found' };
  if (res.status === 'already_used') return { status: 'already_used' };
  if (res.status === 'error') throwSqlDomainError(res);

  const deposit = parsePublicDepositSummary((res as { deposit?: unknown }).deposit ?? null);
  let countersignerMeta: { hasCountersigner: boolean; countersignerRoleLabel: string | null } | null = null;
  if (!res.completed && !res.inPerson && !resolved.inPerson) {
    try {
      countersignerMeta = await runtime.orgless(async (db) => {
        const { rows } = await sql<{ meta: unknown }>`
          SELECT ludy_sign.public_countersigner_meta(${tokenHash}) AS meta
        `.execute(db);
        return parsePublicCountersignerMeta(rows[0]?.meta);
      });
    } catch {
      // Receipt metadata is optional; never fail an already-committed signature submission.
      countersignerMeta = null;
    }
  }

  return {
    status: 'ok',
    result: {
      signerId: res.signerId,
      signerStatus: res.signerStatus,
      envelopeStatus: res.envelopeStatus,
      completed: res.completed,
      signedAt: res.signedAt,
      ...(countersignerMeta ? countersignerMeta : {}),
      ...(res.inPerson || resolved.inPerson ? { inPerson: true } : {}),
      ...(deposit ? { deposit } : {}),
    },
  };
}

export async function runSignDecline(
  runtime: Runtime,
  billing: SignBilling,
  body: unknown,
  meta: SignRequestMeta,
  limitToken?: SignTokenLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'already_used' }
  | { status: 'validation_error'; message: string }
  | { status: 'ok'; result: SignPublicDeclineResult }
> {
  const rawToken = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).token : undefined;
  if (!zSignToken.safeParse(rawToken).success) {
    return { status: 'not_found' };
  }
  const tokenHash = tokenHashOf(rawToken as string);
  const decision = limitToken?.(tokenHash);
  if (decision && !decision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: decision.retryAfterSeconds };
  }
  const resolved = await resolvePublicToken(runtime, billing, tokenHash, true);
  if (!resolved) return { status: 'not_found' };
  if (resolved.tokenUsed) return { status: 'already_used' };

  const parsed = zSignPublicDeclineInput.safeParse(body);
  if (!parsed.success) {
    return { status: 'validation_error', message: parsed.error.issues[0]?.message ?? 'Invalid decline payload' };
  }
  if (parsed.data.reason?.includes('\u0000')) {
    return { status: 'validation_error', message: 'NUL is not allowed' };
  }

  type SqlDeclineRow =
    | { status: 'not_found' }
    | { status: 'already_used' }
    | SqlErrorPayload
    | ({ status: 'ok' } & SignPublicDeclineResult);

  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlDeclineRow }>`
      SELECT ludy_sign.public_decline(
        ${tokenHash},
        ${parsed.data.reason ?? null},
        ${signIpHash(meta.ip)},
        ${sanitizeSignUserAgent(meta.userAgent)}
      ) AS result
    `.execute(db);
    return rows[0]?.result ?? { status: 'not_found' as const };
  });

  if (res.status === 'not_found') return { status: 'not_found' };
  if (res.status === 'already_used') return { status: 'already_used' };
  if (res.status === 'error') throwSqlDomainError(res);

  return {
    status: 'ok',
    result: {
      signerId: res.signerId,
      signerStatus: res.signerStatus,
      envelopeStatus: res.envelopeStatus,
      declinedAt: res.declinedAt,
    },
  };
}

export async function runSignDelegate(
  runtime: Runtime,
  billing: SignBilling,
  body: unknown,
  meta: SignRequestMeta,
  limitToken?: SignTokenLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'already_used' }
  | { status: 'validation_error'; message: string }
  | { status: 'ok'; result: SignPublicDelegateResult }
> {
  const rawToken = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).token : undefined;
  if (!zSignToken.safeParse(rawToken).success) {
    return { status: 'not_found' };
  }
  const tokenHash = tokenHashOf(rawToken as string);
  const decision = limitToken?.(tokenHash);
  if (decision && !decision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: decision.retryAfterSeconds };
  }
  const resolved = await resolvePublicToken(runtime, billing, tokenHash, true);
  if (!resolved) return { status: 'not_found' };
  if (resolved.tokenUsed) return { status: 'already_used' };
  if (resolved.inPerson) {
    throw new DomainError(
      'SIGN_DELEGATION_DISABLED',
      403,
      'Signer delegation is disabled for in-person signing sessions',
    );
  }

  const parsed = zSignPublicDelegateInput.safeParse(body);
  if (!parsed.success) {
    return { status: 'validation_error', message: parsed.error.issues[0]?.message ?? 'Invalid delegation payload' };
  }
  if (
    parsed.data.delegateName.includes('\u0000') ||
    parsed.data.delegateEmail.includes('\u0000') ||
    parsed.data.reason.includes('\u0000')
  ) {
    return { status: 'validation_error', message: 'NUL is not allowed' };
  }

  type SqlDelegateRow =
    | { status: 'not_found' }
    | { status: 'already_used' }
    | SqlErrorPayload
    | ({ status: 'ok' } & SignPublicDelegateResult);

  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlDelegateRow }>`
      SELECT ludy_sign.public_delegate(
        ${tokenHash},
        ${parsed.data.delegateName},
        ${parsed.data.delegateEmail},
        ${parsed.data.reason},
        ${signIpHash(meta.ip)},
        ${sanitizeSignUserAgent(meta.userAgent)},
        ${DEFAULT_MESSAGE_ID_DOMAIN}
      ) AS result
    `.execute(db);
    return rows[0]?.result ?? { status: 'not_found' as const };
  });

  if (res.status === 'not_found') return { status: 'not_found' };
  if (res.status === 'already_used') return { status: 'already_used' };
  if (res.status === 'error') throwSqlDomainError(res);

  return {
    status: 'ok',
    result: {
      signerId: res.signerId,
      delegateName: res.delegateName,
      maskedDelegateEmail: res.maskedDelegateEmail,
      delegationCount: res.delegationCount,
      delegatedAt: res.delegatedAt,
    },
  };
}

export async function runSignVerify(
  runtime: Runtime,
  billing: SignBilling,
  body: unknown,
): Promise<SignPublicVerifyResult | null> {
  const parsed = zSignPublicVerifyInput.safeParse(body);
  if (!parsed.success) return null;
  const verified = await runtime.orgless(async (db) => {
    const { rows } = await sql<{
      verified: {
        orgId: string;
        matched: true;
        envelopeStatus: 'completed';
        completedAt: string;
        signerCount: number;
        sealedSha256: string;
        anchorReceipt?: {
          providerId: string;
          providerKind: 'none' | 'opentimestamps' | 'rfc3161_tsa' | 'evm_json_rpc' | 'custom';
          status: 'pending' | 'anchored' | 'failed' | 'skipped';
          txId: string | null;
          blockRef: string | null;
          merkleRoot: string;
          merkleProof?: MerkleProofStep[] | null;
          anchoredAt: string | null;
          explorerUrlTemplate: string | null;
        } | null;
      } | null;
    }>`
      SELECT ludy_sign.public_verify_certificate(${parsed.data.certificateCode}, ${parsed.data.fileSha256}) AS verified
    `.execute(db);
    return rows[0]?.verified ?? null;
  });
  if (!verified) return null;
  if (!(await isEntitled(billing, verified.orgId))) return null;
  const rawAnchor = verified.anchorReceipt;
  const isSimulated = rawAnchor ? isSimulatedSandboxAnchorReceipt({ providerId: rawAnchor.providerId, txId: rawAnchor.txId }) : false;
  const proofValid =
    rawAnchor !== null &&
    rawAnchor !== undefined &&
    rawAnchor.providerKind !== 'none' &&
    rawAnchor.status === 'anchored' &&
    !isSimulated &&
    verifyMerkleProof(verified.sealedSha256, rawAnchor.merkleProof ?? [], rawAnchor.merkleRoot);
  const anchorReceipt =
    rawAnchor && proofValid
      ? {
          providerId: rawAnchor.providerId,
          providerKind: rawAnchor.providerKind,
          status: rawAnchor.status,
          txId: rawAnchor.txId ?? null,
          blockRef: rawAnchor.blockRef ?? null,
          merkleRoot: rawAnchor.merkleRoot,
          anchoredAt: rawAnchor.anchoredAt ?? null,
          explorerUrl: formatSafeExplorerUrl(rawAnchor.explorerUrlTemplate, rawAnchor.txId),
          anchorLines: rawAnchor.status === 'anchored' && rawAnchor.providerKind !== 'none' ? buildAuditCertificateAnchorLines({
            status: rawAnchor.status,
            providerId: rawAnchor.providerId,
            providerKind: rawAnchor.providerKind as any,
            txId: rawAnchor.txId ?? null,
            blockRef: rawAnchor.blockRef ?? null,
            merkleRoot: rawAnchor.merkleRoot,
            anchoredAtIso: rawAnchor.anchoredAt ?? null,
            explorerUrl: formatSafeExplorerUrl(rawAnchor.explorerUrlTemplate, rawAnchor.txId),
          }) : undefined,
        }
      : undefined;
  return {
    matched: true,
    envelopeStatus: verified.envelopeStatus,
    completedAt: verified.completedAt,
    signerCount: verified.signerCount,
    sealedSha256: verified.sealedSha256,
    ...(anchorReceipt ? { anchorReceipt } : {}),
  };
}

const JPEG_MAX_MARKERS = 10_000;
const JPEG_MAX_ZERO_PADDING = 64;
const JPEG_MAX_MPF_IMAGES = 4;
const JPEG_MAX_IFD_ENTRIES = 64;
const JPEG_MAX_XMP_ITEMS = 16;
const JPEG_MAX_XMP_APP1_SEGMENTS = 4;
const MP4_MAX_TOP_BOXES = 256;
const SEF_MAX_DIRECTORY_ENTRIES = 32;
const SEF_MAX_METADATA_BYTES = 4096;
const MOTION_PHOTO_DATA_PREFIX = new TextEncoder().encode('MotionPhoto_Data');
const SEFH_MAGIC = new TextEncoder().encode('SEFH');
const SEFT_MAGIC = new TextEncoder().encode('SEFT');
const MPF_APP2_PREFIX = new Uint8Array([0x4d, 0x50, 0x46, 0x00]); // "MPF\0"
const XMP_APP1_PREFIX = new TextEncoder().encode('http://ns.adobe.com/xap/1.0/\0');
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false });

type XmpItemField = 'Semantic' | 'Mime' | 'Length' | 'Padding';

const XMP_ITEM_FIELD_PATTERNS: Record<XmpItemField, { attr: RegExp; elem: RegExp }> = {
  Semantic: {
    attr: /(?:^|\s)(?:Item|GContainer):Semantic\s*=\s*(?:"([^"]*)"|'([^']*)')/,
    elem: /<(?:Item|GContainer):Semantic>([^<]*)<\/(?:Item|GContainer):Semantic>/,
  },
  Mime: {
    attr: /(?:^|\s)(?:Item|GContainer):Mime\s*=\s*(?:"([^"]*)"|'([^']*)')/,
    elem: /<(?:Item|GContainer):Mime>([^<]*)<\/(?:Item|GContainer):Mime>/,
  },
  Length: {
    attr: /(?:^|\s)(?:Item|GContainer):Length\s*=\s*(?:"([^"]*)"|'([^']*)')/,
    elem: /<(?:Item|GContainer):Length>([^<]*)<\/(?:Item|GContainer):Length>/,
  },
  Padding: {
    attr: /(?:^|\s)(?:Item|GContainer):Padding\s*=\s*(?:"([^"]*)"|'([^']*)')/,
    elem: /<(?:Item|GContainer):Padding>([^<]*)<\/(?:Item|GContainer):Padding>/,
  },
};

interface DeclaredJpegRange {
  start: number;
  end: number;
}

interface XmpGainMapDecl {
  length: number;
  padding: number;
}

interface XmpGContainerInfo {
  primaryPadding: number;
  gainMaps: XmpGainMapDecl[];
}

interface PrimaryJpegInspection {
  eoiEnd: number;
  mpfSecondaryRanges: DeclaredJpegRange[] | null;
  xmpGContainer: XmpGContainerInfo | null;
}

function isAsciiFourcc(bytes: Uint8Array, at: number): boolean {
  for (let i = 0; i < 4; i += 1) {
    const c = bytes[at + i] ?? 0;
    if (c < 0x20 || c > 0x7e) return false;
  }
  return true;
}

function readU16Order(bytes: Uint8Array, at: number, little: boolean): number {
  return little
    ? ((bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8)) >>> 0
    : (((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0)) >>> 0;
}

function readU32Be(bytes: Uint8Array, at: number): number {
  return (
    (((bytes[at] ?? 0) << 24) >>> 0) +
    ((bytes[at + 1] ?? 0) << 16) +
    ((bytes[at + 2] ?? 0) << 8) +
    (bytes[at + 3] ?? 0)
  );
}

function readU32Order(bytes: Uint8Array, at: number, little: boolean): number {
  if (!little) return readU32Be(bytes, at);
  return (
    ((bytes[at] ?? 0) |
      ((bytes[at + 1] ?? 0) << 8) |
      ((bytes[at + 2] ?? 0) << 16) |
      ((bytes[at + 3] ?? 0) << 24)) >>>
    0
  );
}

function readU64Be(bytes: Uint8Array, at: number): number {
  return readU32Be(bytes, at) * 2 ** 32 + readU32Be(bytes, at + 4);
}

function bytesEqualPrefix(bytes: Uint8Array, prefix: Uint8Array): boolean {
  if (bytes.byteLength < prefix.byteLength) return false;
  for (let i = 0; i < prefix.byteLength; i += 1) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

function parseMpfApp2Segment(
  bytes: Uint8Array,
  segStart: number,
  segEnd: number,
): { status: 'none' } | { status: 'invalid' } | { status: 'ok'; secondaryRanges: DeclaredJpegRange[] } {
  if (segEnd - segStart < MPF_APP2_PREFIX.byteLength) return { status: 'none' };
  if (!bytesEqualPrefix(bytes.subarray(segStart, segEnd), MPF_APP2_PREFIX)) return { status: 'none' };

  const tiffStart = segStart + MPF_APP2_PREFIX.byteLength;
  if (tiffStart + 8 > segEnd) return { status: 'invalid' };

  let little: boolean;
  if (
    bytes[tiffStart] === 0x49 &&
    bytes[tiffStart + 1] === 0x49 &&
    bytes[tiffStart + 2] === 0x2a &&
    bytes[tiffStart + 3] === 0x00
  ) {
    little = true;
  } else if (
    bytes[tiffStart] === 0x4d &&
    bytes[tiffStart + 1] === 0x4d &&
    bytes[tiffStart + 2] === 0x00 &&
    bytes[tiffStart + 3] === 0x2a
  ) {
    little = false;
  } else {
    return { status: 'invalid' };
  }

  const firstIfdOffset = readU32Order(bytes, tiffStart + 4, little);
  const ifdAt = tiffStart + firstIfdOffset;
  if (firstIfdOffset < 8 || !Number.isSafeInteger(ifdAt) || ifdAt + 2 > segEnd) {
    return { status: 'invalid' };
  }

  const entryCount = readU16Order(bytes, ifdAt, little);
  if (entryCount < 2 || entryCount > JPEG_MAX_IFD_ENTRIES || ifdAt + 2 + entryCount * 12 > segEnd) {
    return { status: 'invalid' };
  }

  let imageCount: number | null = null;
  let mpEntryByteCount: number | null = null;
  let mpEntryRelOffset: number | null = null;

  for (let i = 0; i < entryCount; i += 1) {
    const entryAt = ifdAt + 2 + i * 12;
    const tag = readU16Order(bytes, entryAt, little);
    const type = readU16Order(bytes, entryAt + 2, little);
    const count = readU32Order(bytes, entryAt + 4, little);

    if (tag === 0xb001) {
      if (imageCount !== null) return { status: 'invalid' };
      if (type !== 4 || count !== 1) return { status: 'invalid' };
      const val = readU32Order(bytes, entryAt + 8, little);
      if (val < 1 || val > JPEG_MAX_MPF_IMAGES) return { status: 'invalid' };
      imageCount = val;
    } else if (tag === 0xb002) {
      if (mpEntryByteCount !== null) return { status: 'invalid' };
      if (type !== 7 || count < 16 || count > JPEG_MAX_MPF_IMAGES * 16) return { status: 'invalid' };
      mpEntryByteCount = count;
      mpEntryRelOffset = readU32Order(bytes, entryAt + 8, little);
    }
  }

  if (
    imageCount === null ||
    mpEntryByteCount === null ||
    mpEntryRelOffset === null ||
    mpEntryByteCount !== imageCount * 16 ||
    mpEntryRelOffset < 8
  ) {
    return { status: 'invalid' };
  }

  const mpStart = tiffStart + mpEntryRelOffset;
  if (!Number.isSafeInteger(mpStart) || mpStart + mpEntryByteCount > segEnd) {
    return { status: 'invalid' };
  }

  const secondaryRanges: DeclaredJpegRange[] = [];
  for (let i = 0; i < imageCount; i += 1) {
    const recAt = mpStart + i * 16;
    const size = readU32Order(bytes, recAt + 4, little);
    const dataOffset = readU32Order(bytes, recAt + 8, little);
    if (dataOffset === 0) {
      if (i !== 0) return { status: 'invalid' };
      continue;
    }
    const start = tiffStart + dataOffset;
    const end = start + size;
    if (size < 20 || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      return { status: 'invalid' };
    }
    secondaryRanges.push({ start, end });
  }

  return { status: 'ok', secondaryRanges };
}

function readXmpItemField(attrs: string, body: string, field: XmpItemField): string | null {
  const { attr, elem } = XMP_ITEM_FIELD_PATTERNS[field];
  const attrMatch = attr.exec(attrs);
  if (attrMatch) return (attrMatch[1] ?? attrMatch[2] ?? '').trim();

  if (!body) return null;
  const elemMatch = elem.exec(body);
  return elemMatch ? (elemMatch[1] ?? '').trim() : null;
}

function parseStrictNonNegativeInt(raw: string, max: number): number | null {
  if (!/^\d{1,9}$/.test(raw)) return null;
  const num = Number(raw);
  return Number.isSafeInteger(num) && num >= 0 && num <= max ? num : null;
}

function parseXmpApp1Segment(
  bytes: Uint8Array,
  segStart: number,
  segEnd: number,
): { status: 'none' } | { status: 'invalid' } | { status: 'ok'; info: XmpGContainerInfo } {
  if (segEnd - segStart < XMP_APP1_PREFIX.byteLength) return { status: 'none' };
  if (!bytesEqualPrefix(bytes.subarray(segStart, segEnd), XMP_APP1_PREFIX)) return { status: 'none' };

  const xml = UTF8_DECODER.decode(bytes.subarray(segStart + XMP_APP1_PREFIX.byteLength, segEnd));
  if (!xml.includes('Container:Item') && !xml.includes('GContainer:Item')) {
    return { status: 'none' };
  }

  let primaryPadding = 0;
  const gainMaps: XmpGainMapDecl[] = [];
  const itemTagRegex = /<(Container|GContainer):Item\b([^<>]*)>/g;
  let itemCount = 0;
  let match: RegExpExecArray | null;

  while ((match = itemTagRegex.exec(xml)) !== null) {
    itemCount += 1;
    if (itemCount > JPEG_MAX_XMP_ITEMS) return { status: 'invalid' };
    const prefix = match[1]!;
    const rawAttrs = match[2] ?? '';
    const isSelfClosing = rawAttrs.endsWith('/');
    const attrs = isSelfClosing ? rawAttrs.slice(0, -1) : rawAttrs;
    let body = '';
    if (!isSelfClosing) {
      const closeTag = `</${prefix}:Item>`;
      const closeIdx = xml.indexOf(closeTag, itemTagRegex.lastIndex);
      if (closeIdx < 0) return { status: 'invalid' };
      body = xml.slice(itemTagRegex.lastIndex, closeIdx);
      itemTagRegex.lastIndex = closeIdx + closeTag.length;
    }

    const semantic = readXmpItemField(attrs, body, 'Semantic');
    const mime = readXmpItemField(attrs, body, 'Mime');
    const lengthRaw = readXmpItemField(attrs, body, 'Length');
    const paddingRaw = readXmpItemField(attrs, body, 'Padding');

    if (semantic === 'Primary') {
      if (mime !== null && mime !== 'image/jpeg') return { status: 'invalid' };
      if (paddingRaw !== null) {
        const pad = parseStrictNonNegativeInt(paddingRaw, JPEG_MAX_ZERO_PADDING);
        if (pad === null) return { status: 'invalid' };
        primaryPadding = pad;
      }
    } else if (semantic === 'GainMap') {
      if (mime !== 'image/jpeg' || lengthRaw === null) return { status: 'invalid' };
      const length = parseStrictNonNegativeInt(lengthRaw, SIGN_ATTACHMENT_MAX_BYTES);
      if (length === null || length < 20) return { status: 'invalid' };
      let padding = 0;
      if (paddingRaw !== null) {
        const pad = parseStrictNonNegativeInt(paddingRaw, JPEG_MAX_ZERO_PADDING);
        if (pad === null) return { status: 'invalid' };
        padding = pad;
      }
      if (gainMaps.length >= JPEG_MAX_MPF_IMAGES - 1) return { status: 'invalid' };
      gainMaps.push({ length, padding });
    }
  }

  if (gainMaps.length === 0) return { status: 'none' };
  return { status: 'ok', info: { primaryPadding, gainMaps } };
}

function inspectJpegStream(bytes: Uint8Array, collectMetadata: boolean): PrimaryJpegInspection | null {
  if (bytes.byteLength < 20 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let at = 2;
  let hasSof = false;
  let hasSos = false;
  let xmpApp1Count = 0;
  let mpfSecondaryRanges: DeclaredJpegRange[] | null = null;
  let xmpGContainer: XmpGContainerInfo | null = null;

  for (let seen = 0; seen < JPEG_MAX_MARKERS && at < bytes.byteLength; seen += 1) {
    if (bytes[at] !== 0xff) return null;
    while (at < bytes.byteLength && bytes[at] === 0xff) at += 1;
    if (at >= bytes.byteLength) return null;
    const marker = bytes[at]!;
    at += 1;

    if (marker === 0x00 || marker === 0xd8) return null;
    if (marker === 0xd9) {
      if (!hasSof || !hasSos) return null;
      return { eoiEnd: at, mpfSecondaryRanges, xmpGContainer };
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }

    if (at + 2 > bytes.byteLength) return null;
    const segLen = ((bytes[at]! << 8) | bytes[at + 1]!) >>> 0;
    if (segLen < 2 || at + segLen > bytes.byteLength) return null;
    const segStart = at + 2;
    const segEnd = at + segLen;
    at = segEnd;

    if (marker === 0xe1 && bytesEqualPrefix(bytes.subarray(segStart, segEnd), XMP_APP1_PREFIX)) {
      xmpApp1Count += 1;
      if (xmpApp1Count > JPEG_MAX_XMP_APP1_SEGMENTS) return null;
    }

    if (collectMetadata) {
      if (marker === 0xe2) {
        const mpf = parseMpfApp2Segment(bytes, segStart, segEnd);
        if (mpf.status === 'invalid') return null;
        if (mpf.status === 'ok') {
          if (mpfSecondaryRanges !== null) return null;
          mpfSecondaryRanges = mpf.secondaryRanges;
        }
      } else if (marker === 0xe1) {
        const xmp = parseXmpApp1Segment(bytes, segStart, segEnd);
        if (xmp.status === 'invalid') return null;
        if (xmp.status === 'ok') {
          if (xmpGContainer !== null) return null;
          xmpGContainer = xmp.info;
        }
      }
    }

    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      hasSof = true;
      continue;
    }
    if (marker === 0xda) {
      if (!hasSof) return null;
      hasSos = true;
      let foundNextMarker = false;
      while (at + 1 < bytes.byteLength) {
        if (bytes[at] !== 0xff) {
          at += 1;
          continue;
        }
        const markerPos = at;
        let scanAt = at + 1;
        while (scanAt < bytes.byteLength && bytes[scanAt] === 0xff) scanAt += 1;
        if (scanAt >= bytes.byteLength) return null;
        const nextByte = bytes[scanAt]!;
        // FF 00 is byte-stuffed entropy data; FF D0..D7 are restart markers inside the scan.
        if (nextByte === 0x00 || (nextByte >= 0xd0 && nextByte <= 0xd7)) {
          at = scanAt + 1;
          continue;
        }
        at = markerPos;
        foundNextMarker = true;
        break;
      }
      if (!foundNextMarker) return null;
    }
  }
  return null;
}

function isValidMotionPhotoMp4Trailer(mp4Payload: Uint8Array): boolean {
  const mp4Bytes = bytesEqualPrefix(mp4Payload, MOTION_PHOTO_DATA_PREFIX)
    ? mp4Payload.subarray(MOTION_PHOTO_DATA_PREFIX.byteLength)
    : mp4Payload;
  if (sniffVideo(mp4Bytes) !== 'video/mp4') return false;

  let at = 0;
  let boxIndex = 0;
  let sawMoov = false;
  let sawMdat = false;

  for (; boxIndex < MP4_MAX_TOP_BOXES && at < mp4Bytes.byteLength; boxIndex += 1) {
    if (at + 8 > mp4Bytes.byteLength || !isAsciiFourcc(mp4Bytes, at + 4)) return false;
    let size = readU32Be(mp4Bytes, at);
    const type = String.fromCharCode(mp4Bytes[at + 4]!, mp4Bytes[at + 5]!, mp4Bytes[at + 6]!, mp4Bytes[at + 7]!);
    let header = 8;
    if (size === 1) {
      if (at + 16 > mp4Bytes.byteLength) return false;
      size = readU64Be(mp4Bytes, at + 8);
      header = 16;
    } else if (size === 0) {
      return false;
    }
    if (size < header || at + size > mp4Bytes.byteLength || !Number.isSafeInteger(at + size)) return false;
    if (boxIndex === 0 && type !== 'ftyp') return false;
    if (type === 'moov') sawMoov = true;
    if (type === 'mdat') sawMdat = true;
    at += size;
  }

  return at === mp4Bytes.byteLength && sawMoov && sawMdat && hasVideoTrack(mp4Bytes);
}

const SEF_IMAGE_UTC_PAYLOAD_RE = /^\d{10,16}$/;

function isAllowedSefEntry(key: string, typeWord: number, payload: Uint8Array): boolean {
  if (payload.byteLength > SEF_MAX_METADATA_BYTES) return false;
  if (key === 'Image_UTC_Data') {
    if (typeWord !== 0x0a01_0000 && typeWord !== 0x0a01) return false;
    return SEF_IMAGE_UTC_PAYLOAD_RE.test(UTF8_DECODER.decode(payload));
  }
  return false;
}

function parseSefKeyName(bytes: Uint8Array, start: number, len: number): string | null {
  if (len < 1 || len > 64 || start + len > bytes.byteLength) return null;
  let key = '';
  for (let i = 0; i < len; i += 1) {
    const code = bytes[start + i]!;
    const valid =
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      code === 0x5f ||
      code === 0x2d ||
      code === 0x2e;
    if (!valid) return null;
    key += String.fromCharCode(code);
  }
  return key;
}

function isAllowedSamsungSefTrailer(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 28) return false;
  if (!bytesEqualPrefix(bytes.subarray(bytes.byteLength - 4), SEFT_MAGIC)) return false;

  const sefSize = readU32Order(bytes, bytes.byteLength - 8, true);
  if (sefSize < 24 || sefSize % 12 !== 0) return false;
  const sefhPos = bytes.byteLength - 8 - sefSize;
  if (sefhPos <= 0) return false;
  if (!bytesEqualPrefix(bytes.subarray(sefhPos, sefhPos + 4), SEFH_MAGIC)) return false;

  const version = readU32Order(bytes, sefhPos + 4, true);
  const count = readU32Order(bytes, sefhPos + 8, true);
  if (version < 1 || version > 0x10_000) return false;
  if (count < 1 || count > SEF_MAX_DIRECTORY_ENTRIES) return false;
  if (12 + count * 12 !== sefSize) return false;

  const intervals: Array<{ typeWord: number; start: number; end: number }> = [];
  for (let i = 0; i < count; i += 1) {
    const entryBase = sefhPos + 12 + i * 12;
    const typeWord = readU32Order(bytes, entryBase, true);
    const negOffset = readU32Order(bytes, entryBase + 4, true);
    const chunkSize = readU32Order(bytes, entryBase + 8, true);
    if (chunkSize < 8 || negOffset === 0 || negOffset > sefhPos) return false;
    const start = sefhPos - negOffset;
    const end = start + chunkSize;
    if (end > sefhPos) return false;
    intervals.push({ typeWord, start, end });
  }

  intervals.sort((a, b) => a.start - b.start);
  let cursor = 0;
  let motionPhotoCount = 0;
  for (const chunk of intervals) {
    if (chunk.start !== cursor) return false;
    cursor = chunk.end;
    if (readU32Order(bytes, chunk.start, true) !== chunk.typeWord) return false;
    const keyLen = readU32Order(bytes, chunk.start + 4, true);
    if (8 + keyLen > chunk.end - chunk.start) return false;
    const key = parseSefKeyName(bytes, chunk.start + 8, keyLen);
    if (!key) return false;
    const payload = bytes.subarray(chunk.start + 8 + keyLen, chunk.end);
    if (key === 'MotionPhoto_Data') {
      if (chunk.typeWord !== 0x0a30_0000 && chunk.typeWord !== 0x0a30) return false;
      if (!isValidMotionPhotoMp4Trailer(payload)) return false;
      motionPhotoCount += 1;
    } else if (!isAllowedSefEntry(key, chunk.typeWord, payload)) {
      return false;
    }
  }

  return cursor === sefhPos && motionPhotoCount >= 1;
}

function isAllowedJpegTrailer(trailer: Uint8Array): boolean {
  if (trailer.byteLength === 0) return true;
  // Allow up to 64 leading 0x00 padding bytes alone or preceding MotionPhoto_Data / an MP4 ftyp box / Samsung SEF trailer.
  for (let pad = 0; pad <= JPEG_MAX_ZERO_PADDING && pad <= trailer.byteLength; pad += 1) {
    if (pad === trailer.byteLength) return true;
    const rest = trailer.subarray(pad);
    if (
      rest.byteLength >= 28 &&
      bytesEqualPrefix(rest.subarray(rest.byteLength - 4), SEFT_MAGIC) &&
      isAllowedSamsungSefTrailer(rest)
    ) {
      return true;
    }
    if (bytesEqualPrefix(rest, MOTION_PHOTO_DATA_PREFIX)) {
      return isValidMotionPhotoMp4Trailer(rest);
    }
    if (rest.byteLength >= 8 && String.fromCharCode(rest[4]!, rest[5]!, rest[6]!, rest[7]!) === 'ftyp') {
      return isValidMotionPhotoMp4Trailer(rest);
    }
    if (trailer[pad] !== 0x00) {
      return false;
    }
  }
  return false;
}

function resolveAndVerifyDeclaredSecondaryJpegs(
  bytes: Uint8Array,
  inspection: PrimaryJpegInspection,
): number | null {
  const mpfRanges = inspection.mpfSecondaryRanges;
  const xmpInfo = inspection.xmpGContainer;
  let ranges: DeclaredJpegRange[] = [];

  if (mpfRanges && mpfRanges.length > 0) {
    ranges = mpfRanges;
    if (xmpInfo && xmpInfo.gainMaps.length > 0) {
      if (mpfRanges.length !== xmpInfo.gainMaps.length) return null;
      for (let i = 0; i < mpfRanges.length; i += 1) {
        if (mpfRanges[i]!.end - mpfRanges[i]!.start !== xmpInfo.gainMaps[i]!.length) return null;
      }
    }
  } else if (xmpInfo && xmpInfo.gainMaps.length > 0) {
    let cursor = inspection.eoiEnd;
    for (let i = 0; i < xmpInfo.gainMaps.length; i += 1) {
      const gm = xmpInfo.gainMaps[i]!;
      let gap = i === 0 ? xmpInfo.primaryPadding : xmpInfo.gainMaps[i - 1]!.padding;
      if (
        i === 0 &&
        gap === 0 &&
        gm.padding > 0 &&
        cursor + gm.padding + 2 <= bytes.byteLength &&
        bytes[cursor] === 0x00 &&
        bytes[cursor + gm.padding] === 0xff &&
        bytes[cursor + gm.padding + 1] === 0xd8
      ) {
        gap = gm.padding;
      }
      const start = cursor + gap;
      const end = start + gm.length;
      if (end > bytes.byteLength) return null;
      ranges.push({ start, end });
      cursor = end;
    }
  }

  let cursor = inspection.eoiEnd;
  for (const range of ranges) {
    const gap = range.start - cursor;
    if (gap < 0 || gap > JPEG_MAX_ZERO_PADDING || range.end > bytes.byteLength) return null;
    for (let z = cursor; z < range.start; z += 1) {
      if (bytes[z] !== 0x00) return null;
    }
    const sec = bytes.subarray(range.start, range.end);
    const secInspection = inspectJpegStream(sec, false);
    if (!secInspection || secInspection.eoiEnd !== sec.byteLength) return null;
    const secSize = imageSize(sec, 'image/jpeg');
    if (
      !secSize ||
      secSize.width > SIGN_ATTACHMENT_MAX_IMAGE_DIMENSION ||
      secSize.height > SIGN_ATTACHMENT_MAX_IMAGE_DIMENSION
    ) {
      return null;
    }
    cursor = range.end;
  }

  return cursor;
}

export function verifySignAttachmentBytes(bytes: Uint8Array): SignAttachmentContentType | null {
  if (bytes.byteLength < 1 || bytes.byteLength > SIGN_ATTACHMENT_MAX_BYTES) return null;
  const detected = sniffType(bytes);
  if (detected === 'application/pdf') {
    if (bytes.byteLength < 16) return null;
    if ((bytes[5] !== 0x31 && bytes[5] !== 0x32) || bytes[6] !== 0x2e) return null;
    const tail = new TextDecoder('latin1').decode(bytes.subarray(Math.max(0, bytes.byteLength - 2048)));
    if (!tail.includes('%%EOF')) return null;
    return 'application/pdf';
  }
  if (detected === 'image/png') {
    if (bytes.byteLength < 37) return null;
    const size = imageSize(bytes, 'image/png');
    if (!size || size.width > SIGN_ATTACHMENT_MAX_IMAGE_DIMENSION || size.height > SIGN_ATTACHMENT_MAX_IMAGE_DIMENSION) {
      return null;
    }
    const iendAt = bytes.byteLength - 8;
    if (bytes[iendAt] !== 0x49 || bytes[iendAt + 1] !== 0x45 || bytes[iendAt + 2] !== 0x4e || bytes[iendAt + 3] !== 0x44) {
      return null;
    }
    return 'image/png';
  }
  if (detected === 'image/jpeg') {
    const size = imageSize(bytes, 'image/jpeg');
    if (!size || size.width > SIGN_ATTACHMENT_MAX_IMAGE_DIMENSION || size.height > SIGN_ATTACHMENT_MAX_IMAGE_DIMENSION) {
      return null;
    }
    const inspection = inspectJpegStream(bytes, true);
    if (!inspection) return null;
    const trailerStart = resolveAndVerifyDeclaredSecondaryJpegs(bytes, inspection);
    if (trailerStart === null) return null;
    if (!isAllowedJpegTrailer(bytes.subarray(trailerStart))) return null;
    return 'image/jpeg';
  }
  return null;
}

export interface SignAttachmentUploadInput {
  token: unknown;
  fieldId: unknown;
  filename: unknown;
  bytes: Uint8Array | null;
  oversize?: boolean;
  invalidEncoding?: boolean;
}

export async function runSignAttachmentUpload(
  runtime: Runtime,
  store: BlobStore,
  billing: SignBilling,
  input: SignAttachmentUploadInput,
  meta: SignRequestMeta,
  limitToken?: SignTokenLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'already_used' }
  | { status: 'ok'; result: SignPublicAttachmentUploadResult }
> {
  const parsedToken = zSignToken.safeParse(input.token);
  if (!parsedToken.success) {
    return { status: 'not_found' };
  }
  const tokenHash = tokenHashOf(parsedToken.data);
  const decision = limitToken?.(tokenHash);
  if (decision && !decision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: decision.retryAfterSeconds };
  }

  const rawFieldId = typeof input.fieldId === 'string' ? input.fieldId.trim() : '';
  const validFieldId = UUID_PATTERN.test(rawFieldId) ? rawFieldId.toLowerCase() : null;

  type SqlPreflightRow =
    | { status: 'already_used'; orgId: string }
    | ({ status: 'error'; orgId: string } & SqlErrorPayload)
    | { status: 'ok'; orgId: string; envelopeId: string; signerId: string; fieldId: string }
    | null;

  const preflight = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlPreflightRow }>`
      SELECT ludy_sign.public_attachment_preflight(${tokenHash}, ${validFieldId}::uuid) AS result
    `.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!preflight) return { status: 'not_found' };
  if (!(await isEntitled(billing, preflight.orgId))) return { status: 'not_found' };
  if (preflight.status === 'already_used') return { status: 'already_used' };
  if (preflight.status === 'error') throwSqlDomainError(preflight);

  if (input.oversize) {
    throw new DomainError('TOO_LARGE', 413, 'Supporting attachment exceeds 10 MB');
  }
  if (input.invalidEncoding) {
    throw new DomainError('UNSUPPORTED_TYPE', 415, 'Supporting attachment must be a valid PDF, PNG, or JPEG file');
  }
  if (!input.bytes || input.bytes.byteLength === 0) {
    throw new DomainError('NO_FILE', 400, 'Supporting attachment file is required');
  }
  const verifiedBytes = input.bytes;
  if (verifiedBytes.byteLength > SIGN_ATTACHMENT_MAX_BYTES) {
    throw new DomainError('TOO_LARGE', 413, 'Supporting attachment exceeds 10 MB');
  }
  const contentType = verifySignAttachmentBytes(verifiedBytes);
  if (!contentType) {
    throw new DomainError('UNSUPPORTED_TYPE', 415, 'Supporting attachment must be a valid PDF, PNG, or JPEG file');
  }

  const rawFilename = typeof input.filename === 'string' && input.filename.trim() ? input.filename.trim() : 'attachment';
  if (rawFilename.includes('\u0000')) {
    throw new DomainError('VALIDATION', 422, 'NUL is not allowed');
  }
  const filename = safeFilename(rawFilename, contentType);
  const sha256 = sha256Hex(verifiedBytes);
  const storageKey = fileKey(preflight.orgId, sha256);
  const generation = await putFile(store, storageKey, verifiedBytes, contentType, sha256);

  type SqlRecordAttachmentRow =
    | { status: 'not_found' }
    | { status: 'already_used' }
    | SqlErrorPayload
    | ({ status: 'ok'; orgId: string } & SignPublicAttachmentUploadResult);

  const recorded = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlRecordAttachmentRow }>`
      SELECT ludy_sign.public_record_attachment(
        ${tokenHash},
        ${preflight.fieldId}::uuid,
        ${filename},
        ${contentType},
        ${verifiedBytes.byteLength}::integer,
        ${sha256},
        ${storageKey},
        ${generation},
        ${signIpHash(meta.ip)},
        ${sanitizeSignUserAgent(meta.userAgent)}
      ) AS result
    `.execute(db);
    return rows[0]?.result ?? { status: 'not_found' as const };
  });

  if (recorded.status === 'not_found') return { status: 'not_found' };
  if (recorded.status === 'already_used') return { status: 'already_used' };
  if (recorded.status === 'error') throwSqlDomainError(recorded);

  return {
    status: 'ok',
    result: {
      fieldId: recorded.fieldId,
      fileId: recorded.fileId,
      filename: recorded.filename,
      contentType: recorded.contentType,
      sizeBytes: recorded.sizeBytes,
      sha256: recorded.sha256,
      uploadedAt: recorded.uploadedAt,
    },
  };
}

function parsePublicDepositSummary(raw: unknown): SignPublicDepositSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const amount = typeof obj.amount === 'string' ? obj.amount.trim() : '';
  const memoToken = typeof obj.memoToken === 'string' ? obj.memoToken.trim() : '';
  const bankCode = typeof obj.bankCode === 'string' ? obj.bankCode.trim() : '';
  const bankName = typeof obj.bankName === 'string' ? obj.bankName.trim() : '';
  const accountNumber = typeof obj.accountNumber === 'string' ? obj.accountNumber.trim() : '';
  const accountHolder = typeof obj.accountHolder === 'string' ? obj.accountHolder.trim() : '';
  if (
    !amount ||
    obj.currency !== 'VND' ||
    !SIGN_DEPOSIT_MEMO_TOKEN_PATTERN.test(memoToken) ||
    !bankCode ||
    !bankName ||
    !accountNumber ||
    !accountHolder
  ) {
    return null;
  }
  const dueDays =
    typeof obj.dueDays === 'number' &&
    Number.isInteger(obj.dueDays) &&
    obj.dueDays >= 0 &&
    obj.dueDays <= SIGN_DEPOSIT_DUE_DAYS_MAX
      ? obj.dueDays
      : null;
  const paymentCollection = sanitizePublicPaymentCollection(obj.paymentCollection);
  return {
    amount,
    currency: 'VND',
    memoToken,
    dueDays,
    note: typeof obj.note === 'string' ? obj.note : null,
    bankCode,
    bankName,
    accountNumber,
    accountHolder,
    hasQrPng: Boolean(obj.hasQrPng),
    emvcoPayload: typeof obj.emvcoPayload === 'string' && obj.emvcoPayload.length > 0 ? obj.emvcoPayload : null,
    signerNoticeAt: typeof obj.signerNoticeAt === 'string' ? obj.signerNoticeAt : null,
    signerNoticeNote: typeof obj.signerNoticeNote === 'string' ? obj.signerNoticeNote : null,
    signerProofFilename: typeof obj.signerProofFilename === 'string' ? obj.signerProofFilename : null,
    signerProofSha256: typeof obj.signerProofSha256 === 'string' ? obj.signerProofSha256 : null,
    ...(paymentCollection ? { paymentCollection } : {}),
  };
}

const PNG_MAGIC = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
const PNG_DEPOSIT_PROOF_MAX_DECOMPRESSED = 48 * 1024 * 1024;
const PNG_ALLOWED_ANCILLARY_CHUNKS = new Set([
  'iCCP',
  'pHYs',
  'sRGB',
  'gAMA',
  'cHRM',
  'eXIf',
  'tEXt',
  'iTXt',
  'zTXt',
  'tRNS',
  'bKGD',
  'tIME',
  'sBIT',
]);

function hasValidPngImageData(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 45) return false;
  for (let i = 0; i < PNG_MAGIC.length; i += 1) {
    if (bytes[i] !== PNG_MAGIC[i]) return false;
  }
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = PNG_MAGIC.length;
  let chunkIndex = 0;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let sawPlte = false;
  let plteEntries = 0;
  let sawIdat = false;
  let totalIdat = 0;
  let sawIend = false;
  let lastChunkType = '';
  const idatChunks: Buffer[] = [];

  while (offset < buf.byteLength) {
    if (sawIend) return false;
    if (offset + 12 > buf.byteLength) return false;
    const length = buf.readUInt32BE(offset);
    if (length > buf.byteLength - (offset + 12)) return false;
    const typeStart = offset + 4;
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const crcOffset = dataEnd;
    for (let i = typeStart; i < dataStart; i += 1) {
      const byte = buf[i]!;
      if (!((byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a))) {
        return false;
      }
    }
    const chunkType = buf.subarray(typeStart, dataStart).toString('latin1');
    const expectedCrc = buf.readUInt32BE(crcOffset);
    if (expectedCrc !== pngCrc32(buf, typeStart, dataEnd)) {
      return false;
    }

    if (chunkIndex === 0) {
      if (chunkType !== 'IHDR' || length !== 13) return false;
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8]!;
      colorType = buf[dataStart + 9]!;
      const compression = buf[dataStart + 10]!;
      const filter = buf[dataStart + 11]!;
      interlace = buf[dataStart + 12]!;
      if (
        width < 1 ||
        width > SIGN_ATTACHMENT_MAX_IMAGE_DIMENSION ||
        height < 1 ||
        height > SIGN_ATTACHMENT_MAX_IMAGE_DIMENSION ||
        !validPngColorAndDepth(colorType, bitDepth) ||
        compression !== 0 ||
        filter !== 0 ||
        (interlace !== 0 && interlace !== 1)
      ) {
        return false;
      }
    } else if (chunkType === 'IHDR') {
      return false;
    } else if (chunkType === 'PLTE') {
      if (colorType === 0 || colorType === 4 || sawIdat || sawPlte || length < 3 || length > 256 * 3 || length % 3 !== 0) {
        return false;
      }
      sawPlte = true;
      plteEntries = length / 3;
    } else if (chunkType === 'IDAT') {
      if (sawIdat && lastChunkType !== 'IDAT') return false;
      sawIdat = true;
      if (length > 0) {
        idatChunks.push(buf.subarray(dataStart, dataEnd));
        totalIdat += length;
      }
    } else if (chunkType === 'IEND') {
      if (length !== 0) return false;
      sawIend = true;
    } else if (!PNG_ALLOWED_ANCILLARY_CHUNKS.has(chunkType)) {
      return false;
    }

    lastChunkType = chunkType;
    offset = crcOffset + 4;
    chunkIndex += 1;
  }

  if (!sawIend || offset !== buf.byteLength || totalIdat <= 0) return false;
  if (colorType === 3 && (!sawPlte || plteEntries > 2 ** bitDepth)) return false;

  const expectedBytes = expectedPngIdatByteLength(width, height, colorType, bitDepth, interlace);
  if (expectedBytes <= 0 || expectedBytes > PNG_DEPOSIT_PROOF_MAX_DECOMPRESSED) return false;

  let inflated: Buffer;
  try {
    inflated = inflateSync(Buffer.concat(idatChunks), { maxOutputLength: expectedBytes });
  } catch {
    return false;
  }
  if (inflated.byteLength !== expectedBytes) return false;
  return validatePngScanlines(inflated, width, height, colorType, bitDepth, interlace);
}

export function verifySignDepositProofBytes(bytes: Uint8Array): SignDepositProofContentType | null {
  if (bytes.byteLength < 1 || bytes.byteLength > SIGN_DEPOSIT_PROOF_MAX_BYTES) {
    return null;
  }
  const detected = verifySignAttachmentBytes(bytes);
  if (detected === 'image/png') {
    return hasValidPngImageData(bytes) ? detected : null;
  }
  if (detected === 'image/jpeg') {
    return detected;
  }
  return null;
}

export type SignDepositQrSource = {
  storageKey: string;
  generation: string;
  sha256: string;
};

export type SignDepositQrLookup =
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'passcode_required' }
  | { status: 'otp_required' }
  | { status: 'ok'; source: SignDepositQrSource };

export async function resolvePublicDepositQr(
  runtime: Runtime,
  billing: SignBilling,
  body: unknown,
  limitToken?: SignTokenLimiterFn,
): Promise<SignDepositQrLookup> {
  const parsed = zSignPublicPdfInput.safeParse(body);
  if (!parsed.success) return { status: 'not_found' };
  const tokenHash = tokenHashOf(parsed.data.token);
  const decision = limitToken?.(tokenHash);
  if (decision && !decision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: decision.retryAfterSeconds };
  }

  const row = await runtime.orgless(async (db) => {
    const { rows } = await sql<{
      source: {
        orgId: string;
        otpRequired: boolean;
        passcodeRequired?: boolean;
        storageKey?: string;
        generation?: string;
        sha256?: string;
      } | null;
    }>`
      SELECT ludy_sign.public_deposit_qr_source(${tokenHash}) AS source
    `.execute(db);
    return rows[0]?.source ?? null;
  });

  if (!row) return { status: 'not_found' };
  if (!(await isEntitled(billing, row.orgId))) return { status: 'not_found' };
  if (row.passcodeRequired) return { status: 'passcode_required' };
  if (row.otpRequired) return { status: 'otp_required' };
  if (!row.storageKey || !row.generation || !row.sha256) return { status: 'not_found' };

  return {
    status: 'ok',
    source: {
      storageKey: row.storageKey,
      generation: row.generation,
      sha256: row.sha256,
    },
  };
}

export async function readPublicDepositQrBytes(
  store: BlobStore,
  source: SignDepositQrSource,
): Promise<Uint8Array | null> {
  const bytes = await readVerified(
    store,
    { key: source.storageKey, generation: source.generation, sha256: source.sha256 },
    SIGN_SIGNATURE_PNG_MAX_BYTES,
  );
  if (
    bytes.byteLength < 45 ||
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47
  ) {
    return null;
  }
  return bytes;
}

export interface SignDepositNoticeInput {
  token: unknown;
  note: unknown;
  filename: unknown;
  bytes: Uint8Array | null;
  oversize?: boolean;
  invalidEncoding?: boolean;
  emptyFile?: boolean;
}

export async function runSignDepositNotice(
  runtime: Runtime,
  store: BlobStore,
  billing: SignBilling,
  input: SignDepositNoticeInput,
  meta: SignRequestMeta,
  limitToken?: SignTokenLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'ok'; result: SignPublicDepositNoticeResult }
> {
  const parsedToken = zSignToken.safeParse(input.token);
  if (!parsedToken.success) {
    return { status: 'not_found' };
  }
  const tokenHash = tokenHashOf(parsedToken.data);
  const decision = limitToken?.(tokenHash);
  if (decision && !decision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: decision.retryAfterSeconds };
  }

  type SqlNoticePreflightRow =
    | { status: 'not_found' }
    | { status: 'ok'; orgId: string; otpRequired: boolean; passcodeRequired?: boolean; alreadyNoticed?: boolean; deposit?: unknown };

  const preflight = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlNoticePreflightRow }>`
      SELECT ludy_sign.public_deposit_notice_preflight(${tokenHash}) AS result
    `.execute(db);
    return rows[0]?.result ?? { status: 'not_found' as const };
  });

  if (preflight.status === 'not_found') {
    return { status: 'not_found' };
  }
  if (!(await isEntitled(billing, preflight.orgId))) {
    return { status: 'not_found' };
  }
  if (preflight.passcodeRequired) {
    throw new DomainError('PASSCODE_REQUIRED', 403, 'Passcode verification is required before reporting transfer');
  }
  if (preflight.otpRequired) {
    throw new DomainError('SIGN_OTP_REQUIRED', 403, 'Email OTP verification is required before reporting transfer');
  }
  if (preflight.alreadyNoticed) {
    const deposit = parsePublicDepositSummary(preflight.deposit);
    if (deposit) {
      return { status: 'ok', result: { deposit } };
    }
  }

  let cleanNote: string | null = null;
  if (input.note !== undefined && input.note !== null) {
    if (typeof input.note !== 'string') {
      throw new DomainError('VALIDATION', 422, 'Transfer note must be text');
    }
    if (input.note.includes('\u0000')) {
      throw new DomainError('VALIDATION', 422, 'NUL is not allowed');
    }
    const stripped = input.note.replace(/\p{Cc}+/gu, ' ').trim();
    if (stripped.length > SIGN_DEPOSIT_NOTE_MAX) {
      throw new DomainError('VALIDATION', 422, `Transfer note must not exceed ${SIGN_DEPOSIT_NOTE_MAX} characters`);
    }
    cleanNote = stripped.length > 0 ? stripped : null;
  }

  if (input.oversize) {
    throw new DomainError('TOO_LARGE', 413, 'Deposit transfer proof exceeds 2 MB');
  }
  if (input.invalidEncoding || input.emptyFile) {
    throw new DomainError('UNSUPPORTED_TYPE', 415, 'Deposit transfer proof must be a valid PNG or JPEG image');
  }

  let proofFilename: string | null = null;
  let proofContentType: SignDepositProofContentType | null = null;
  let proofSizeBytes: number | null = null;
  let proofSha256: string | null = null;
  let proofStorageKey: string | null = null;
  let proofGeneration: string | null = null;

  if (input.bytes && input.bytes.byteLength > 0) {
    if (input.bytes.byteLength > SIGN_DEPOSIT_PROOF_MAX_BYTES) {
      throw new DomainError('TOO_LARGE', 413, 'Deposit transfer proof exceeds 2 MB');
    }
    const detected = verifySignDepositProofBytes(input.bytes);
    if (!detected) {
      throw new DomainError('UNSUPPORTED_TYPE', 415, 'Deposit transfer proof must be a valid PNG or JPEG image');
    }
    const rawFilename = typeof input.filename === 'string' && input.filename.trim() ? input.filename.trim() : 'deposit-proof';
    if (rawFilename.includes('\u0000')) {
      throw new DomainError('VALIDATION', 422, 'NUL is not allowed');
    }
    proofFilename = safeFilename(rawFilename, detected);
    proofContentType = detected;
    proofSizeBytes = input.bytes.byteLength;
    proofSha256 = sha256Hex(input.bytes);
    proofStorageKey = fileKey(preflight.orgId, proofSha256);
    proofGeneration = await putFile(store, proofStorageKey, input.bytes, detected, proofSha256);
  }

  type SqlNoticeRow =
    | { status: 'not_found' }
    | SqlErrorPayload
    | { status: 'ok'; orgId: string; deposit: unknown };

  const recorded = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlNoticeRow }>`
      SELECT ludy_sign.public_record_deposit_notice(
        ${tokenHash},
        ${cleanNote},
        ${proofFilename},
        ${proofContentType},
        ${proofSizeBytes},
        ${proofSha256},
        ${proofStorageKey},
        ${proofGeneration},
        ${signIpHash(meta.ip)}
      ) AS result
    `.execute(db);
    return rows[0]?.result ?? { status: 'not_found' as const };
  });

  if (recorded.status === 'not_found') return { status: 'not_found' };
  if (recorded.status === 'error') throwSqlDomainError(recorded);
  const deposit = parsePublicDepositSummary(recorded.deposit);
  if (!deposit) return { status: 'not_found' };
  return { status: 'ok', result: { deposit } };
}

export async function runSignComment(
  runtime: Runtime,
  billing: SignBilling,
  body: unknown,
  meta: SignRequestMeta,
  limitToken?: SignTokenLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'already_used' }
  | { status: 'validation_error'; message: string }
  | { status: 'ok'; result: SignPublicCommentResult }
> {
  const rawToken = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).token : undefined;
  if (!zSignToken.safeParse(rawToken).success) {
    return { status: 'not_found' };
  }
  const tokenHash = tokenHashOf(rawToken as string);
  const decision = limitToken?.(tokenHash);
  if (decision && !decision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: decision.retryAfterSeconds };
  }

  const resolved = await resolvePublicToken(runtime, billing, tokenHash, true);
  if (!resolved) return { status: 'not_found' };
  if (resolved.inPerson) return { status: 'not_found' };
  if (resolved.tokenUsed) return { status: 'already_used' };

  const parsed = zSignPublicCommentInput.safeParse(body);
  if (!parsed.success) {
    return { status: 'validation_error', message: parsed.error.issues[0]?.message ?? 'Invalid comment payload' };
  }
  if (parsed.data.body.includes('\u0000') || parsed.data.quoteExcerpt?.includes('\u0000')) {
    return { status: 'validation_error', message: 'NUL is not allowed' };
  }
  if (resolved.passcodeRequired) {
    throw new DomainError(
      'PASSCODE_REQUIRED',
      403,
      'Passcode verification is required before commenting',
    );
  }
  if (!resolved.requireEmailOtp || !resolved.otpVerifiedAt) {
    throw new DomainError(
      'SIGN_OTP_REQUIRED',
      403,
      'Email OTP verification is required before commenting',
    );
  }

  type SqlCommentRow =
    | { status: 'not_found' }
    | { status: 'already_used' }
    | SqlErrorPayload
    | { status: 'ok'; orgId: string; comment: SignPublicCommentItem };

  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlCommentRow }>`
      SELECT ludy_sign.public_add_comment(
        ${tokenHash},
        ${parsed.data.docIndex}::integer,
        ${parsed.data.pageNumber}::integer,
        ${parsed.data.quoteExcerpt ?? null},
        ${parsed.data.body},
        ${signIpHash(meta.ip)},
        ${sanitizeSignUserAgent(meta.userAgent)}
      ) AS result
    `.execute(db);
    return rows[0]?.result ?? { status: 'not_found' as const };
  });

  if (res.status === 'not_found') return { status: 'not_found' };
  if (res.status === 'already_used') return { status: 'already_used' };
  if (res.status === 'error') throwSqlDomainError(res);
  return {
    status: 'ok',
    result: { comment: res.comment },
  };
}

export async function runSignPageEngagement(
  runtime: Runtime,
  billing: SignBilling,
  body: unknown,
  limitToken?: SignTokenLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'ok' }
> {
  const parsed = zSignPublicPageEngagementInput.safeParse(body);
  if (!parsed.success) {
    return { status: 'not_found' };
  }
  const tokenHash = tokenHashOf(parsed.data.token);
  const decision = limitToken?.(tokenHash);
  if (decision && !decision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: decision.retryAfterSeconds };
  }

  const resolved = await resolvePublicToken(runtime, billing, tokenHash, false);
  if (!resolved) return { status: 'not_found' };
  if (resolved.passcodeRequired) return { status: 'not_found' };
  if (resolved.requireEmailOtp && !resolved.otpVerifiedAt) return { status: 'not_found' };

  const recorded = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ recorded: boolean | null }>`
      SELECT ludy_sign.public_record_page_engagement(
        ${tokenHash}::text,
        ${parsed.data.pageNumber}::integer,
        ${parsed.data.dwellMs}::integer
      ) AS recorded
    `.execute(db);
    return rows[0]?.recorded === true;
  });

  if (!recorded) return { status: 'not_found' };
  return { status: 'ok' };
}

export async function runSignChangeRequest(
  runtime: Runtime,
  billing: SignBilling,
  body: unknown,
  limitToken?: SignTokenLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'limit_reached' }
  | { status: 'validation_error'; message: string }
  | { status: 'ok'; result: SignPublicChangeRequestResult }
> {
  if (!body || typeof body !== 'object') {
    return { status: 'not_found' };
  }
  const rawToken = (body as Record<string, unknown>).token;
  const tokenCheck = zSignToken.safeParse(rawToken);
  if (!tokenCheck.success) {
    return { status: 'not_found' };
  }
  const tokenHash = tokenHashOf(tokenCheck.data);
  const decision = limitToken?.(tokenHash);
  if (decision && !decision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: decision.retryAfterSeconds };
  }

  const resolved = await resolvePublicToken(runtime, billing, tokenHash, false);
  if (!resolved) return { status: 'not_found' };
  if (resolved.passcodeRequired) return { status: 'not_found' };
  if (resolved.requireEmailOtp && !resolved.otpVerifiedAt) return { status: 'not_found' };

  const parsed = zSignPublicChangeRequestInput.safeParse(body);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    return { status: 'validation_error', message: firstIssue?.message ?? 'Invalid change request payload' };
  }

  // Strip NUL and control characters in Node before binding to PostgreSQL (PG rejects 0x00 in UTF-8 text with 22021).
  const stripControlChars = (raw: string): string => {
    let out = '';
    for (let i = 0; i < raw.length; i += 1) {
      const code = raw.charCodeAt(i);
      const isAllowedWhitespace = code === 0x09 || code === 0x0a || code === 0x0d;
      if (!isAllowedWhitespace && (code <= 0x1f || code === 0x7f)) continue;
      out += raw[i]!;
    }
    return out.trim();
  };
  const sanitizedExcerpt = stripControlChars(parsed.data.clauseExcerpt);
  const sanitizedComment = stripControlChars(parsed.data.comment);
  if (sanitizedComment.length < 1) {
    return { status: 'validation_error', message: 'Comment must not be empty' };
  }

  type SqlChangeRequestRow = SignPublicChangeRequestResult | { error: 'limit_reached' };
  const inserted = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlChangeRequestRow | null }>`
      SELECT ludy_sign.public_submit_change_request(
        ${tokenHash}::text,
        ${parsed.data.pageNumber}::integer,
        ${sanitizedExcerpt}::text,
        ${sanitizedComment}::text
      ) AS result
    `.execute(db);
    return rows[0]?.result ?? null;
  });
  if (!inserted) return { status: 'not_found' };
  if ('error' in inserted && inserted.error === 'limit_reached') {
    return { status: 'limit_reached' };
  }
  return { status: 'ok', result: inserted as SignPublicChangeRequestResult };
}

const SIGN_EMBED_ORG_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Resolves validated HTTPS CSP frame-ancestors for /-/sign?embed=1&org=<orgSlug> (#9930).
 * Returns null (keeping frame-ancestors 'none') unless sign is installed, org_app_on('sign'),
 * billing is entitled to sign, embed_enabled = true, and >= 1 strict HTTPS origin is configured.
 */
export async function resolveSignEmbedFrameAncestors(
  runtime: Runtime,
  billing: SignBilling,
  rawOrgSlug: string | undefined,
): Promise<string[] | null> {
  if (!runtime.installed('sign') || !rawOrgSlug) return null;
  const slug = rawOrgSlug.trim().toLowerCase();
  if (!SIGN_EMBED_ORG_SLUG_RE.test(slug)) return null;

  type SqlEmbedRow = { orgId?: string; origins?: unknown };
  const row = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ resolved: SqlEmbedRow | null }>`
      SELECT ludy_sign.public_embed_frame_ancestors(${slug}::text) AS resolved
    `.execute(db);
    return rows[0]?.resolved ?? null;
  });

  if (!row?.orgId || !Array.isArray(row.origins)) return null;
  if (!(await isEntitled(billing, row.orgId))) return null;

  const origins = [
    ...new Set(
      row.origins
        .filter((item): item is string => typeof item === 'string')
        .map((item) => normalizeSignEmbedOrigin(item))
        .filter((item): item is string => item !== null),
    ),
  ];
  return origins.length > 0 ? origins : null;
}
