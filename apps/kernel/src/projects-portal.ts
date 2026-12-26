// SPDX-License-Identifier: AGPL-3.0-only
// Orgless HTTP edge helpers for Projects Client Portals (#5893 Slice 1, #5894 Slice 2, parent #2603, ADR-0062, ADR-0053).
// Every public route enforces publicPageAllowed (token_hash lookup + org_app_on + active creator + billing entitlement) -> uniform 404,
// zero query tokens, zero CAPTCHA (#203), SHA-256 cookie binding, and explicit security headers.
import { createHmac, hkdfSync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import { DEFAULT_MESSAGE_ID_DOMAIN } from '@ludy/kernel';
import {
  PROJECT_DRAWING_REVISION_MAX_BYTES,
  PROJECT_PORTAL_DOC_REQUEST_ALLOWED_MIMES,
  PROJECT_PORTAL_DOC_REQUEST_MAX_BYTES,
  PROJECT_PORTAL_DOC_REQUEST_UPLOADER_NAME_MAX,
  PROJECT_PORTAL_MILESTONE_BILLING_STATUSES,
  PROJECT_PORTAL_PAYMENT_BILLING_STATUSES,
  PROJECT_PORTAL_PAYMENT_INTENT_STATUSES,
  PROJECT_PORTAL_PAYMENT_MILESTONES_MAX,
  PROJECT_PORTAL_RETAINER_CADENCES,
  PROJECT_PORTAL_RETAINER_CYCLES_MAX,
  PROJECT_PORTAL_RETAINER_ROLLOVER_MODES,
  PROJECT_PORTAL_TOKEN_PATTERN,
  PROJECT_PROOF_REVISION_MAX_BYTES,
  PROJECT_SITE_LOG_PHOTO_MAX_BYTES,
  PROJECT_SNAG_PHOTO_ALLOWED_MIMES,
  PROJECT_SNAG_PHOTO_MAX_BYTES,
  PROJECT_TASK_ATTACHMENT_MAX_BYTES,
  isSafeHttpsUrl,
  zId,
  zLocalDate,
  zProjectPortalChangeOrderDecideInput,
  zProjectPortalChangeOrderDecideResult,
  zProjectPortalCsatSubmitInput,
  zProjectPortalCsatSubmitResult,
  zProjectPortalDefectSubmitInput,
  zProjectPortalDefectSubmitResult,
  zProjectPortalDeliverableDownloadInput,
  zProjectPortalDocumentRequestUploadResult,
  zProjectPortalFeedbackSubmitInput,
  zProjectPortalFeedbackSubmitResult,
  zProjectPortalOtpRequestInput,
  zProjectPortalOtpVerifyInput,
  zProjectPortalProofDecideInput,
  zProjectPortalProofDecideResult,
  zProjectPortalProofFileInput,
  zProjectPortalProofPinCreateInput,
  zProjectPortalProofPinCreateResult,
  zProjectPortalPublicView,
  zProjectPortalRfiSubmittalDecideInput,
  zProjectPortalRfiSubmittalDecideResult,
  zProjectPortalSiteLogPhotoInput,
  type ProjectPortalChangeOrderDecideResult,
  type ProjectPortalRfiSubmittalDecideResult,
  type ProjectPortalCsatSubmitResult,
  type ProjectPortalDefectSubmitResult,
  type ProjectPortalDocRequestDownloadMetaResult,
  type ProjectPortalDocumentRequestUploadResult,
  type ProjectPortalFeedbackSubmitResult,
  type ProjectPortalOtpRequestResult,
  type ProjectPortalOtpVerifyResult,
  type ProjectPortalProofDecideResult,
  type ProjectPortalProofPinCreateResult,
  type ProjectPortalPublicPaymentBankAccount,
  type ProjectPortalPublicPaymentIntent,
  type ProjectPortalPublicPaymentMilestone,
  type ProjectPortalPublicPaymentStrip,
  type ProjectPortalPublicRetainerCycle,
  type ProjectPortalPublicRetainerStatement,
  type ProjectPortalPublicView,
} from '@ludy/kernel-contract';
import {
  Decimal,
  VIETQR_MEMO_PATTERN,
  bankByCode,
  computeRetainerCycleBurnSummary,
  money,
  toMoney,
  vietQrBinOf,
  vietQrForBank,
} from '@ludy/l10n-vn';
import {
  BlobNotFoundError,
  DomainError,
  projectTaskAttachmentKey,
  readVerified,
  sha256Hex,
  type BlobStore,
  type CredentialBroker,
  type Runtime,
} from '@ludy/kernel-runtime';
import {
  classifyAttachmentBytes,
  formatAttachmentContentDisposition,
  sanitizeAttachmentFilename,
} from './attachment-helpers.ts';
import { actorOf, type AuthUser } from './auth.ts';
import { PROJECT_ATTACHMENT_CSP } from './project-attachments.ts';
import { publicPageAllowed, publicPageAllowedOrg } from './public-page-gate.ts';
import type { RateLimitDecision } from './rate-limit.ts';

export const PORTAL_PUBLIC_VIEWS_PER_MINUTE = 60;
export const PORTAL_PUBLIC_OTP_REQUESTS_PER_MINUTE = 5;
export const PORTAL_PUBLIC_OTP_EMAIL_REQUESTS_PER_MINUTE = 3;
export const PORTAL_PUBLIC_OTP_VERIFIES_PER_MINUTE = 10;
export const PORTAL_PUBLIC_OTP_EMAIL_VERIFIES_PER_MINUTE = 5;
export const PORTAL_PUBLIC_FEEDBACK_PER_MINUTE = 10;
export const PORTAL_PUBLIC_DELIVERABLE_DOWNLOADS_PER_MINUTE = 30;
export const PORTAL_PUBLIC_DOC_REQUEST_UPLOADS_PER_MINUTE = 10;
export const PORTAL_PUBLIC_DOC_REQUEST_TOKEN_UPLOADS_PER_MINUTE = 10;
export const PORTAL_PUBLIC_DOC_REQUEST_UPLOAD_MAX_CONCURRENT = 16;
export const PORTAL_PUBLIC_DOC_REQUEST_UPLOAD_PER_IP_CONCURRENT = 2;
export const PORTAL_PUBLIC_CHANGE_ORDER_DECIDES_PER_MINUTE = 10;
export const PORTAL_PUBLIC_CHANGE_ORDER_TOKEN_DECIDES_PER_MINUTE = 10;
export const PORTAL_PUBLIC_RFI_SUBMITTAL_DECIDES_PER_MINUTE = 10;
export const PORTAL_PUBLIC_RFI_SUBMITTAL_TOKEN_DECIDES_PER_MINUTE = 10;
export const PORTAL_PUBLIC_CSAT_SUBMITS_PER_MINUTE = 10;
export const PORTAL_PUBLIC_CSAT_TOKEN_SUBMITS_PER_MINUTE = 10;
export const PORTAL_PUBLIC_DEFECT_SUBMITS_PER_MINUTE = 10;
export const PORTAL_PUBLIC_DEFECT_TOKEN_SUBMITS_PER_MINUTE = 10;
export const PORTAL_PUBLIC_DEFECT_PHOTO_UPLOADS_PER_MINUTE = 10;
export const PORTAL_PUBLIC_DEFECT_PHOTO_TOKEN_UPLOADS_PER_MINUTE = 10;
export const PORTAL_PUBLIC_DEFECT_PHOTO_UPLOAD_MAX_CONCURRENT = 16;
export const PORTAL_PUBLIC_DEFECT_PHOTO_UPLOAD_PER_IP_CONCURRENT = 2;
export const PORTAL_PUBLIC_PROOF_FILES_PER_MINUTE = 30;
export const PORTAL_PUBLIC_PROOF_TOKEN_FILES_PER_MINUTE = 30;
export const PORTAL_PUBLIC_PROOF_FILE_MAX_CONCURRENT = 16;
export const PORTAL_PUBLIC_PROOF_FILE_PER_IP_CONCURRENT = 4;
export const PORTAL_PUBLIC_PROOF_PINS_PER_MINUTE = 20;
export const PORTAL_PUBLIC_PROOF_TOKEN_PINS_PER_MINUTE = 20;
export const PORTAL_PUBLIC_PROOF_DECIDES_PER_MINUTE = 10;
export const PORTAL_PUBLIC_PROOF_TOKEN_DECIDES_PER_MINUTE = 10;
export const PORTAL_PUBLIC_SITE_LOG_PHOTOS_PER_MINUTE = 120;
export const PORTAL_PUBLIC_SITE_LOG_TOKEN_PHOTOS_PER_MINUTE = 120;
export const PORTAL_PUBLIC_SITE_LOG_PHOTO_MAX_CONCURRENT = 16;
export const PORTAL_PUBLIC_SITE_LOG_PHOTO_PER_IP_CONCURRENT = 4;

export const PORTAL_SESSION_COOKIE_NAME = 'ludy_portal_session';
export const PORTAL_SESSION_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export type PortalRateLimiterFn = (bucket: string) => RateLimitDecision;

const PORTAL_SESSION_INFO = 'ludy.projects.portal-session.v1';
const COOKIE_SHAPE = /^pp1\.([A-Za-z0-9_-]{1,512})\.([A-Za-z0-9_-]{43})$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

interface PortalSessionPayload {
  orgId?: string;
  portalLinkId: string;
  tokenHash: string;
  emailHash: string;
  iat: number;
  exp: number;
}

const zPortalViewInput = z.strictObject({
  token: z.string().regex(PROJECT_PORTAL_TOKEN_PATTERN),
});

const zPortalTokenOnly = z.object({
  token: z.string().regex(PROJECT_PORTAL_TOKEN_PATTERN),
});

export function derivePortalSessionKey(
  broker: CredentialBroker | undefined,
  authJwtSecret: string | undefined,
): Buffer {
  if (broker && broker.id !== 'none' && broker.derive) {
    return broker.derive(PORTAL_SESSION_INFO);
  }
  const baseSecret =
    authJwtSecret && authJwtSecret.length > 0 ? Buffer.from(authJwtSecret, 'utf8') : randomBytes(32);
  return Buffer.from(hkdfSync('sha256', baseSecret, Buffer.alloc(0), Buffer.from(PORTAL_SESSION_INFO, 'utf8'), 32));
}

export function mintPortalSessionCookie(
  key: Buffer,
  params: {
    orgId?: string;
    portalLinkId: string;
    tokenHash: string;
    emailHash: string;
    linkExpiresAt: string;
    nowMs?: number;
  },
): { value: string; maxAgeSeconds: number } {
  const nowMs = params.nowMs ?? Date.now();
  const linkExpMs = Date.parse(params.linkExpiresAt);
  const maxExpMs = Number.isFinite(linkExpMs)
    ? Math.min(nowMs + PORTAL_SESSION_DEFAULT_TTL_MS, linkExpMs)
    : nowMs + PORTAL_SESSION_DEFAULT_TTL_MS;
  const iat = Math.floor(nowMs / 1000);
  const exp = Math.max(iat + 1, Math.floor(maxExpMs / 1000));
  const payload: PortalSessionPayload = {
    ...(params.orgId ? { orgId: params.orgId } : {}),
    portalLinkId: params.portalLinkId,
    tokenHash: params.tokenHash,
    emailHash: params.emailHash,
    iat,
    exp,
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signed = `pp1.${body}`;
  const sig = createHmac('sha256', key).update(signed, 'utf8').digest().toString('base64url');
  return {
    value: `${signed}.${sig}`,
    maxAgeSeconds: Math.max(1, exp - iat),
  };
}

function readCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    if (k !== name) continue;
    return part.slice(eq + 1).trim();
  }
  return null;
}

export function verifyPortalSessionToken(
  rawToken: string | null | undefined,
  key: Buffer,
  expectedTokenHash: string,
  nowMs = Date.now(),
): { orgId?: string; portalLinkId: string; emailHash: string } | null {
  const trimmed = rawToken?.trim();
  if (!trimmed || trimmed.length > 700 || !SHA256_RE.test(expectedTokenHash)) return null;
  const match = COOKIE_SHAPE.exec(trimmed);
  if (!match) return null;
  const bodyB64 = match[1] as string;
  const sigB64 = match[2] as string;
  if (Buffer.from(bodyB64, 'base64url').toString('base64url') !== bodyB64) return null;
  if (Buffer.from(sigB64, 'base64url').toString('base64url') !== sigB64) return null;

  const expectedSig = createHmac('sha256', key).update(`pp1.${bodyB64}`, 'utf8').digest();
  const providedSig = Buffer.from(sigB64, 'base64url');
  if (providedSig.length !== expectedSig.length || !timingSafeEqual(providedSig, expectedSig)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(bodyB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const payload = parsed as Partial<PortalSessionPayload>;
  const nowSec = Math.floor(nowMs / 1000);
  if (
    (payload.orgId !== undefined && (typeof payload.orgId !== 'string' || payload.orgId.length === 0)) ||
    typeof payload.portalLinkId !== 'string' ||
    typeof payload.tokenHash !== 'string' ||
    typeof payload.emailHash !== 'string' ||
    !SHA256_RE.test(payload.emailHash) ||
    payload.tokenHash !== expectedTokenHash ||
    typeof payload.exp !== 'number' ||
    !Number.isFinite(payload.exp) ||
    payload.exp <= nowSec
  ) {
    return null;
  }
  return {
    ...(payload.orgId ? { orgId: payload.orgId } : {}),
    portalLinkId: payload.portalLinkId,
    emailHash: payload.emailHash,
  };
}

export function verifyPortalSessionCookie(
  cookieHeader: string | undefined,
  key: Buffer,
  expectedTokenHash: string,
  nowMs = Date.now(),
): { orgId?: string; portalLinkId: string; emailHash: string } | null {
  return verifyPortalSessionToken(readCookieValue(cookieHeader, PORTAL_SESSION_COOKIE_NAME), key, expectedTokenHash, nowMs);
}

export function verifyPortalSessionForBody(
  body: unknown,
  sessionHeader: string | undefined,
  cookieHeader: string | undefined,
  key: Buffer,
  nowMs = Date.now(),
): { orgId?: string; portalLinkId: string; emailHash: string } | null {
  const parsed = zPortalTokenOnly.safeParse(body);
  if (!parsed.success) return null;
  const expectedTokenHash = sha256Hex(parsed.data.token);
  if (sessionHeader !== undefined && sessionHeader.trim().length > 0) {
    const fromHeader = verifyPortalSessionToken(sessionHeader, key, expectedTokenHash, nowMs);
    if (fromHeader) return fromHeader;
  }
  return verifyPortalSessionCookie(cookieHeader, key, expectedTokenHash, nowMs);
}

export function formatPortalSessionSetCookie(
  value: string,
  maxAgeSeconds: number,
  secure: boolean,
): string {
  return `${PORTAL_SESSION_COOKIE_NAME}=${value}; Path=/api/projects/portal; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

export function formatClearPortalSessionCookie(secure: boolean): string {
  return `${PORTAL_SESSION_COOKIE_NAME}=; Path=/api/projects/portal; Max-Age=0; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

const zRawPortalPaymentIntent = z.strictObject({
  status: z.enum(PROJECT_PORTAL_PAYMENT_INTENT_STATUSES),
  amount: z.string().max(40),
  paidAmount: z.string().max(40),
  currency: z.string().max(16),
  paymentUrl: z.string().nullable(),
  qrData: z.string().nullable(),
  virtualAccountNumber: z.string().nullable(),
  bankCode: z.string().nullable(),
  expiresAt: z.string().nullable(),
});

const zRawPortalPaymentStrip = z.strictObject({
  currency: z.string().max(16),
  bankAccount: z
    .strictObject({
      bankCode: z.string().nullable(),
      accountNumber: z.string().min(1).max(64),
    })
    .nullable(),
  milestones: z
    .array(
      z.strictObject({
        milestoneId: zId,
        name: z.string(),
        billingStatus: z.enum(PROJECT_PORTAL_PAYMENT_BILLING_STATUSES),
        dueOn: zLocalDate.nullable(),
        currency: z.string().max(16),
        billedAmount: z.string().max(40),
        collectedAmount: z.string().max(40),
        invoiceRef: z.string().nullable(),
        paymentIntent: zRawPortalPaymentIntent.nullable(),
      }),
    )
    .max(PROJECT_PORTAL_PAYMENT_MILESTONES_MAX),
});

const zRawPortalRetainerStatement = z.strictObject({
  cadence: z.enum(PROJECT_PORTAL_RETAINER_CADENCES).nullable(),
  hoursCap: z.string().max(32).nullable(),
  rolloverMode: z.enum(PROJECT_PORTAL_RETAINER_ROLLOVER_MODES).nullable(),
  rolloverCapHours: z.string().max(32).nullable(),
  renewalOn: zLocalDate.nullable(),
  todayVn: zLocalDate,
  cycles: z
    .array(
      z.strictObject({
        milestoneId: zId,
        name: z.string(),
        periodKey: z.string().max(32),
        startOn: zLocalDate.nullable(),
        endOn: zLocalDate.nullable(),
        billingStatus: z.enum(PROJECT_PORTAL_MILESTONE_BILLING_STATUSES),
        hoursCap: z.string().max(32).nullable(),
        carryInHours: z.string().max(32),
        billableMinutes: z.number().int().nonnegative(),
      }),
    )
    .max(PROJECT_PORTAL_RETAINER_CYCLES_MAX),
});

function clampText(value: string, maxLen: number): string {
  const trimmed = value.trim();
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function clampNullableText(value: string | null, maxLen: number): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

/**
 * Builds a bank-safe ASCII alphanumeric VietQR transfer memo (<= 25 chars, VIETQR_MEMO_PATTERN)
 * from an invoice reference or milestone UUID. Pure and deterministic.
 */
export function buildPortalVietQrMemo(invoiceRef: string | null, milestoneId: string): string {
  const refCleaned = (invoiceRef ?? '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (refCleaned.length > 0) {
    const candidate = refCleaned.startsWith('LDY') ? refCleaned.slice(0, 25) : `LDY${refCleaned.slice(0, 22)}`;
    if (VIETQR_MEMO_PATTERN.test(candidate)) return candidate;
  }
  const idClean = milestoneId.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  const idPart = idClean.slice(-12);
  return `LDY${idPart || 'PAY'}`;
}

function enrichPortalPaymentStrip(
  rawStrip: unknown,
  financeEntitled: boolean,
): ProjectPortalPublicPaymentStrip | null {
  const parsed = zRawPortalPaymentStrip.safeParse(rawStrip);
  if (!parsed.success) return null;
  const data = parsed.data;

  let bankAccount: ProjectPortalPublicPaymentBankAccount | null = null;
  if (financeEntitled && data.bankAccount) {
    const normalizedCode = clampNullableText(data.bankAccount.bankCode, 32)?.toUpperCase() ?? null;
    const vnBank = normalizedCode ? bankByCode(normalizedCode) : undefined;
    bankAccount = {
      bankCode: normalizedCode,
      bankName: vnBank?.shortName ?? null,
      accountNumber: data.bankAccount.accountNumber,
      vietQrSupported: normalizedCode !== null && vietQrBinOf(normalizedCode) !== undefined,
    };
  }

  let totalBilled = new Decimal(0);
  let totalCollected = new Decimal(0);
  let totalRemaining = new Decimal(0);
  const stripCurrency = data.currency.trim().toUpperCase();

  const milestones: ProjectPortalPublicPaymentMilestone[] = data.milestones.map((m) => {
    const billedDec = money(m.billedAmount);
    const baseCollectedDec = money(m.collectedAmount);
    const mCurrency = m.currency.trim().toUpperCase();
    const rawIntent = financeEntitled ? m.paymentIntent : null;

    // Reconcile Finance collection intent paid_amount and paid status ahead of async
    // projects.milestone.sync_collection_from_event so clients never receive stale VietQR or pay links.
    let effectiveCollectedDec = baseCollectedDec;
    if (rawIntent) {
      const intentCurrency = rawIntent.currency.trim().toUpperCase();
      const intentPaidDec = money(rawIntent.paidAmount);
      if (intentCurrency === mCurrency && intentPaidDec.gt(effectiveCollectedDec)) {
        effectiveCollectedDec = intentPaidDec;
      }
      if (rawIntent.status === 'paid' && intentCurrency === mCurrency && billedDec.gt(effectiveCollectedDec)) {
        effectiveCollectedDec = billedDec;
      }
    }

    const intentPaidSameCurrency =
      rawIntent?.status === 'paid' && rawIntent.currency.trim().toUpperCase() === mCurrency;
    const diff = billedDec.minus(effectiveCollectedDec);
    const remainingDec = intentPaidSameCurrency || !diff.gt(0) ? new Decimal(0) : diff;

    if (mCurrency === stripCurrency) {
      totalBilled = totalBilled.plus(billedDec);
      totalCollected = totalCollected.plus(effectiveCollectedDec);
      totalRemaining = totalRemaining.plus(remainingDec);
    }

    let paymentIntent: ProjectPortalPublicPaymentIntent | null = null;
    if (rawIntent) {
      const isPayableIntent = remainingDec.gt(0) && rawIntent.status !== 'paid';
      const intentCurrency = rawIntent.currency.trim().toUpperCase();
      const intentAmountDec = money(rawIntent.amount);
      const intentPaidDec = money(rawIntent.paidAmount);
      const canReuseFixedIntentQr =
        isPayableIntent &&
        rawIntent.status === 'pending' &&
        !intentPaidDec.gt(0) &&
        !effectiveCollectedDec.gt(0) &&
        intentCurrency === mCurrency &&
        intentAmountDec.eq(remainingDec);
      const trimmedUrl = rawIntent.paymentUrl?.trim() ?? null;
      const safeUrl =
        isPayableIntent && trimmedUrl && trimmedUrl.length <= 2048 && isSafeHttpsUrl(trimmedUrl)
          ? trimmedUrl
          : null;
      const safeQrData =
        canReuseFixedIntentQr && rawIntent.qrData && rawIntent.qrData.trim().length > 0 && rawIntent.qrData.trim().length <= 2000
          ? rawIntent.qrData.trim()
          : null;
      paymentIntent = {
        status: rawIntent.status,
        amount: toMoney(intentAmountDec),
        paidAmount: toMoney(intentPaidDec),
        currency: rawIntent.currency,
        paymentUrl: safeUrl,
        qrData: safeQrData,
        virtualAccountNumber: isPayableIntent ? clampNullableText(rawIntent.virtualAccountNumber, 64) : null,
        bankCode: clampNullableText(rawIntent.bankCode, 32),
        expiresAt: rawIntent.expiresAt,
      };
    }

    const safeInvoiceRef = clampNullableText(m.invoiceRef, 120);
    const isInvoicedOrBilled =
      m.billingStatus === 'invoiced' ||
      m.billingStatus === 'partially_collected' ||
      m.billingStatus === 'collected' ||
      billedDec.gt(0);

    let vietQrMemo: string | null = null;
    let vietQrPayload: string | null = null;
    if (
      financeEntitled &&
      bankAccount &&
      bankAccount.bankCode &&
      isInvoicedOrBilled &&
      remainingDec.gt(0) &&
      mCurrency === 'VND' &&
      remainingDec.isInteger()
    ) {
      const memo = buildPortalVietQrMemo(safeInvoiceRef, m.milestoneId);
      const qr = vietQrForBank(bankAccount.bankCode, {
        accountNumber: bankAccount.accountNumber,
        amount: remainingDec.toFixed(0),
        memo,
      });
      if (qr !== null) {
        vietQrPayload = qr;
        vietQrMemo = memo;
      }
    }

    return {
      milestoneId: m.milestoneId,
      name: clampText(m.name, 120),
      billingStatus: m.billingStatus,
      dueOn: m.dueOn,
      currency: m.currency,
      billedAmount: toMoney(billedDec),
      collectedAmount: toMoney(effectiveCollectedDec),
      remainingAmount: toMoney(remainingDec),
      invoiceRef: safeInvoiceRef,
      vietQrPayload,
      vietQrMemo,
      paymentUrl: paymentIntent?.paymentUrl ?? null,
      paymentIntent,
    };
  });

  return {
    currency: data.currency,
    totalBilledAmount: toMoney(totalBilled),
    totalCollectedAmount: toMoney(totalCollected),
    totalRemainingAmount: toMoney(totalRemaining),
    bankAccount,
    milestones,
  };
}

function enrichPortalRetainerStatement(rawStatement: unknown): ProjectPortalPublicRetainerStatement | null {
  const parsed = zRawPortalRetainerStatement.safeParse(rawStatement);
  if (!parsed.success) return null;
  const data = parsed.data;

  const renewalSummary = computeRetainerCycleBurnSummary({
    hoursCap: data.hoursCap,
    carryInHours: '0',
    billableMinutes: 0,
    nonBillableMinutes: 0,
    renewalOn: data.renewalOn,
    todayVn: data.todayVn,
  });

  const cycles: ProjectPortalPublicRetainerCycle[] = data.cycles.map((c) => {
    const burn = computeRetainerCycleBurnSummary({
      hoursCap: c.hoursCap,
      carryInHours: c.carryInHours,
      billableMinutes: c.billableMinutes,
      nonBillableMinutes: 0,
      renewalOn: null,
      todayVn: data.todayVn,
    });
    return {
      milestoneId: c.milestoneId,
      name: clampText(c.name, 120),
      periodKey: c.periodKey,
      startOn: c.startOn,
      endOn: c.endOn,
      billingStatus: c.billingStatus,
      hoursCap: burn.hoursCap,
      carryInHours: burn.carryInHours,
      effectiveCapHours: burn.effectiveCapHours,
      billableMinutes: burn.billableMinutes,
      usedBillableHours: burn.usedBillableHours,
      remainingHours: burn.remainingHours,
      overageHours: burn.overageHours,
      burnPct: burn.burnPct,
      burnStatus: burn.burnStatus,
    };
  });

  return {
    cadence: data.cadence,
    hoursCap: data.hoursCap,
    rolloverMode: data.rolloverMode,
    rolloverCapHours: data.rolloverCapHours,
    renewalOn: renewalSummary.renewalOn,
    daysUntilRenewal: renewalSummary.daysUntilRenewal,
    renewalStatus: renewalSummary.renewalStatus,
    cycles,
  };
}

export async function portalView(
  runtime: Runtime,
  body: unknown,
  verifiedEmailHash: string | null = null,
): Promise<ProjectPortalPublicView | null> {
  const input = zPortalViewInput.safeParse(body);
  if (!input.success) return null;
  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'portal_link' }, input.data.token))) {
    return null;
  }
  const tokenHash = sha256Hex(input.data.token);
  const page = await runtime.orgless(async (db) => {
    const { rows } = verifiedEmailHash
      ? await sql<{ page: unknown }>`
          SELECT page FROM ludy_projects.portal_link_open_v2(${tokenHash}, ${verifiedEmailHash})`.execute(db)
      : await sql<{ page: unknown }>`
          SELECT page FROM ludy_projects.portal_link_view_v2(${tokenHash})`.execute(db);
    return rows[0]?.page ?? null;
  });
  if (page === null || typeof page !== 'object') return null;

  const raw = { ...(page as Record<string, unknown>) };
  if (raw.requiresEmailOtp === false) {
    const needsWikiEntitlement = raw.wikiGuide !== null && raw.wikiGuide !== undefined;
    const needsFinanceEntitlement = raw.paymentStrip !== null && raw.paymentStrip !== undefined;
    let orgId: string | null = null;
    if (needsWikiEntitlement || needsFinanceEntitlement) {
      orgId = await publicPageAllowedOrg(runtime, { module: 'projects', kind: 'portal_link' }, input.data.token);
      if (!orgId) {
        return null;
      }
    }
    if (needsWikiEntitlement && orgId) {
      if (!(await runtime.appEntitled(orgId, 'notes'))) {
        raw.wikiGuide = null;
      }
    }
    if (needsFinanceEntitlement && orgId) {
      const financeEntitled = await runtime.appEntitled(orgId, 'finance');
      raw.paymentStrip = enrichPortalPaymentStrip(raw.paymentStrip, financeEntitled);
    }
    if (raw.retainerStatement !== null && raw.retainerStatement !== undefined) {
      raw.retainerStatement = enrichPortalRetainerStatement(raw.retainerStatement);
    }
  }

  const parsed = zProjectPortalPublicView.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export async function portalViewLegacyV1(
  runtime: Runtime,
  body: unknown,
  verifiedEmailHash: string | null = null,
): Promise<ProjectPortalPublicView | null> {
  const input = zPortalViewInput.safeParse(body);
  if (!input.success) return null;
  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'portal_link' }, input.data.token))) {
    return null;
  }
  const tokenHash = sha256Hex(input.data.token);
  const page = await runtime.orgless(async (db) => {
    const { rows } = verifiedEmailHash
      ? await sql<{ page: unknown }>`
          SELECT page FROM ludy_projects.portal_link_open(${tokenHash}, ${verifiedEmailHash})`.execute(db)
      : await sql<{ page: unknown }>`
          SELECT page FROM ludy_projects.portal_link_view(${tokenHash})`.execute(db);
    return rows[0]?.page ?? null;
  });
  if (page === null) return null;
  const parsed = zProjectPortalPublicView.safeParse(page);
  return parsed.success ? parsed.data : null;
}

interface SqlErrorPayload {
  orgId?: string;
  status: 'error';
  code?: string;
  httpStatus?: number;
  message?: string;
}

type SqlOtpRequestRow =
  | { orgId: string; issued: boolean; status?: string }
  | SqlErrorPayload
  | null;

export async function portalOtpRequest(
  runtime: Runtime,
  body: unknown,
  ip: string | null,
  limitEmail?: PortalRateLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'validation_error'; message: string }
  | { status: 'ok'; result: ProjectPortalOtpRequestResult }
> {
  const input = zProjectPortalOtpRequestInput.safeParse(body);
  if (!input.success) {
    return { status: 'validation_error', message: input.error.issues[0]?.message ?? 'Email không hợp lệ' };
  }
  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'portal_link' }, input.data.token))) {
    return { status: 'not_found' };
  }
  const tokenHash = sha256Hex(input.data.token);
  const normalizedEmail = input.data.email.trim().toLowerCase();
  const emailHash = sha256Hex(normalizedEmail);
  const ipHash = sha256Hex(ip?.trim() || 'unknown');

  const emailDecision = limitEmail?.(`${tokenHash}:${emailHash}`);
  if (emailDecision && !emailDecision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: emailDecision.retryAfterSeconds };
  }

  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlOtpRequestRow }>`
      SELECT ludy_projects.portal_otp_request(
        ${tokenHash},
        ${normalizedEmail},
        ${emailHash},
        ${ipHash},
        ${DEFAULT_MESSAGE_ID_DOMAIN}
      ) AS result`.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!res) return { status: 'not_found' };
  if ('status' in res && res.status === 'error') {
    return { status: 'validation_error', message: (res as SqlErrorPayload).message ?? 'Dữ liệu yêu cầu OTP không hợp lệ' };
  }
  // Anti-enumeration (ADR-0062 / plan §2.2): DB hourly mail caps (status === 'rate_limited',
  // evaluated only after verifying allowed_emails) intentionally suppress queueing in mail_message
  // while keeping HTTP identical to unlisted/suppressed addresses (200 { sent: true }).
  // Returning 429 post-allowlist would let slow/distributed probes enumerate allowed_emails;
  // pre-allowlist 429 caps run in the HTTP edge limiters (portalOtpReqLimit / portalOtpEmailLimit).
  return { status: 'ok', result: { sent: true } };
}

type SqlOtpVerifyRow =
  | {
      orgId: string;
      portalLinkId?: string;
      verified: boolean;
      emailHash?: string;
      expiresAt?: string;
      reason?: string;
    }
  | null;

export async function portalOtpVerify(
  runtime: Runtime,
  body: unknown,
  ip: string | null,
  sessionKey: Buffer,
  limitEmail?: PortalRateLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'validation_error'; message: string }
  | { status: 'invalid'; reason: 'invalid' }
  | {
      status: 'ok';
      result: ProjectPortalOtpVerifyResult;
      cookie: { value: string; maxAgeSeconds: number };
    }
> {
  const input = zProjectPortalOtpVerifyInput.safeParse(body);
  if (!input.success) {
    return { status: 'validation_error', message: input.error.issues[0]?.message ?? 'Mã OTP hoặc email không hợp lệ' };
  }
  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'portal_link' }, input.data.token))) {
    return { status: 'not_found' };
  }

  const tokenHash = sha256Hex(input.data.token);
  const normalizedEmail = input.data.email.trim().toLowerCase();
  const emailHash = sha256Hex(normalizedEmail);
  const ipHash = sha256Hex(ip?.trim() || 'unknown');

  const emailDecision = limitEmail?.(`${tokenHash}:${emailHash}`);
  if (emailDecision && !emailDecision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: emailDecision.retryAfterSeconds };
  }

  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlOtpVerifyRow }>`
      SELECT ludy_projects.portal_otp_verify(
        ${tokenHash},
        ${emailHash},
        ${ipHash},
        ${input.data.code}
      ) AS result`.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!res) return { status: 'not_found' };
  if (res.verified === true && res.portalLinkId && res.expiresAt) {
    const cookie = mintPortalSessionCookie(sessionKey, {
      orgId: res.orgId,
      portalLinkId: res.portalLinkId,
      tokenHash,
      emailHash: res.emailHash ?? emailHash,
      linkExpiresAt: res.expiresAt,
    });
    return { status: 'ok', result: { verified: true, sessionToken: cookie.value }, cookie };
  }
  return {
    status: 'invalid',
    reason: 'invalid',
  };
}

type SqlFeedbackSubmitRow =
  | { orgId: string; status: 'ok'; feedback: unknown }
  | SqlErrorPayload
  | null;

export async function portalFeedbackSubmit(
  runtime: Runtime,
  body: unknown,
  cookieHeader: string | undefined,
  sessionKey: Buffer,
  sessionHeader?: string | undefined,
): Promise<
  | { status: 'not_found' }
  | { status: 'otp_required'; message: string }
  | { status: 'forbidden'; message: string }
  | { status: 'task_not_found'; message: string }
  | { status: 'feedback_limit'; message: string }
  | { status: 'validation_error'; message: string }
  | { status: 'ok'; result: ProjectPortalFeedbackSubmitResult }
> {
  const input = zProjectPortalFeedbackSubmitInput.safeParse(body);
  if (!input.success) {
    return { status: 'validation_error', message: input.error.issues[0]?.message ?? 'Nội dung phản hồi không hợp lệ' };
  }
  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'portal_link' }, input.data.token))) {
    return { status: 'not_found' };
  }

  const tokenHash = sha256Hex(input.data.token);
  const verified =
    (sessionHeader !== undefined && sessionHeader.trim().length > 0
      ? verifyPortalSessionToken(sessionHeader, sessionKey, tokenHash)
      : null) ?? verifyPortalSessionCookie(cookieHeader, sessionKey, tokenHash);
  const submitterEmailHash = verified
    ? createHmac('sha256', sessionKey)
        .update(`submitter:${verified.portalLinkId}:${verified.emailHash}`, 'utf8')
        .digest('hex')
    : null;

  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlFeedbackSubmitRow }>`
      SELECT ludy_projects.portal_feedback_submit(
        ${tokenHash},
        ${input.data.portalTaskId ?? null}::uuid,
        ${input.data.verdict},
        ${input.data.authorName},
        ${input.data.body ?? null},
        ${verified?.emailHash ?? null},
        ${submitterEmailHash}
      ) AS result`.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!res) return { status: 'not_found' };
  if (res.status === 'error') {
    const msg = res.message ?? 'Không gửi được phản hồi';
    if (res.code === 'PORTAL_OTP_REQUIRED') return { status: 'otp_required', message: msg };
    if (res.code === 'PORTAL_FEEDBACK_DISABLED') return { status: 'forbidden', message: msg };
    if (res.code === 'PORTAL_TASK_NOT_FOUND') return { status: 'task_not_found', message: msg };
    if (res.code === 'PORTAL_FEEDBACK_LIMIT') return { status: 'feedback_limit', message: msg };
    return { status: 'validation_error', message: msg };
  }
  const parsed = zProjectPortalFeedbackSubmitResult.parse({ feedback: res.feedback });
  return { status: 'ok', result: parsed };
}

type SqlDeliverableDownloadRow =
  | {
      orgId?: string;
      kind?: 'attachment' | 'drawing_revision';
      status: 'ok';
      storageKey: string;
      filename: string;
      contentType: string;
      sizeBytes: number;
      sha256: string;
    }
  | SqlErrorPayload
  | null;

export async function portalDeliverableDownload(
  runtime: Runtime,
  store: BlobStore,
  body: unknown,
  cookieHeader: string | undefined,
  sessionKey: Buffer,
  sessionHeader?: string | undefined,
): Promise<
  | { status: 'not_found' }
  | { status: 'otp_required'; message: string }
  | { status: 'validation_error'; message: string }
  | {
      status: 'ok';
      bytes: Uint8Array;
      filename: string;
      contentType: string;
      sizeBytes: number;
    }
> {
  const input = zProjectPortalDeliverableDownloadInput.safeParse(body);
  if (!input.success) {
    return { status: 'validation_error', message: input.error.issues[0]?.message ?? 'Yêu cầu tải tệp không hợp lệ' };
  }
  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'portal_link' }, input.data.token))) {
    return { status: 'not_found' };
  }

  const tokenHash = sha256Hex(input.data.token);
  const verified =
    (sessionHeader !== undefined && sessionHeader.trim().length > 0
      ? verifyPortalSessionToken(sessionHeader, sessionKey, tokenHash)
      : null) ?? verifyPortalSessionCookie(cookieHeader, sessionKey, tokenHash);

  const data = input.data;
  const isDrawingRevision = 'drawingRevisionId' in data;
  const targetId = 'drawingRevisionId' in data ? data.drawingRevisionId : data.attachmentId;
  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlDeliverableDownloadRow }>`
      SELECT ludy_projects.portal_deliverable_download(
        ${tokenHash},
        ${targetId}::uuid,
        ${verified?.emailHash ?? null}
      ) AS result`.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!res) return { status: 'not_found' };
  if (res.status === 'error') {
    const msg = res.message ?? 'Không thể tải tệp bàn giao';
    if (res.code === 'PORTAL_OTP_REQUIRED') return { status: 'otp_required', message: msg };
    return { status: 'validation_error', message: msg };
  }

  if (isDrawingRevision) {
    if (
      res.kind !== 'drawing_revision' ||
      !res.orgId ||
      !res.storageKey.startsWith(`projects/${res.orgId}/`)
    ) {
      return { status: 'not_found' };
    }
  } else if (res.kind === 'drawing_revision') {
    return { status: 'not_found' };
  }

  let bytes: Uint8Array;
  try {
    bytes = await readVerified(
      store,
      { key: res.storageKey, generation: null, sha256: res.sha256 },
      isDrawingRevision ? PROJECT_DRAWING_REVISION_MAX_BYTES : PROJECT_TASK_ATTACHMENT_MAX_BYTES,
    );
  } catch (error) {
    if (error instanceof BlobNotFoundError) {
      return { status: 'not_found' };
    }
    throw error;
  }

  return {
    status: 'ok',
    bytes,
    filename: res.filename,
    contentType: res.contentType,
    sizeBytes: bytes.byteLength,
  };
}

const PORTAL_DOC_REQUEST_ALLOWED_MIME_SET = new Set<string>(PROJECT_PORTAL_DOC_REQUEST_ALLOWED_MIMES);
const PORTAL_DOC_REQUEST_MIME_EXTENSIONS: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'text/csv': 'csv',
  'text/plain': 'txt',
  'application/zip': 'zip',
};
const PORTAL_DOC_REQUEST_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PORTAL_DOC_REQUEST_FORBIDDEN_TEXT_MARKUP_RE =
  /<!(?:doctype|entity)|<(?:[a-z_][a-z0-9_.-]*:)?(?:script|svg|html|iframe|object|embed)(?=[\s/>]|$)/i;
const PORTAL_DOC_REQUEST_FORBIDDEN_TEXT_EXTENSIONS = new Set([
  'svg',
  'html',
  'htm',
  'xhtml',
  'xml',
  'js',
  'mjs',
  'cjs',
  'exe',
  'dll',
  'bat',
  'cmd',
  'sh',
  'ps1',
  'vbs',
  'php',
  'jsp',
  'asp',
  'aspx',
  'msi',
  'scr',
  'com',
  'pif',
  'jar',
]);

function rawLowerExtension(filename: string): string {
  const trimmed = filename.trim();
  const dot = trimmed.lastIndexOf('.');
  if (dot <= 0 || dot === trimmed.length - 1) return '';
  return trimmed.slice(dot + 1).toLowerCase();
}

// Forces the stored and served filename extension to match the magic-byte sniffed MIME type so
// a polyglot payload (e.g., valid PDF bytes named invoice.html or logo.svg) can never retain an
// attacker-controlled active or executable extension on download.
function safePortalDocRequestFilename(rawName: string, contentType: string): string {
  const canonicalExt = PORTAL_DOC_REQUEST_MIME_EXTENSIONS[contentType] ?? 'bin';
  const sanitized = sanitizeAttachmentFilename(rawName, contentType, 255);
  const dot = sanitized.lastIndexOf('.');
  const rawBase = dot > 0 ? sanitized.slice(0, dot) : sanitized;
  const maxBaseLen = Math.max(1, 255 - canonicalExt.length - 1);
  const base = (rawBase.replace(/\.+$/g, '') || 'tai-lieu').slice(0, maxBaseLen);
  return `${base}.${canonicalExt}`;
}

function classifyPortalDocRequestBytes(
  bytes: Uint8Array,
  rawName: string,
  declaredType: string | null,
): string | null {
  const classified = classifyAttachmentBytes(bytes, rawName, declaredType);
  if (!PORTAL_DOC_REQUEST_ALLOWED_MIME_SET.has(classified.contentType)) {
    return null;
  }
  if (classified.contentType === 'text/plain' || classified.contentType === 'text/csv') {
    const ext = rawLowerExtension(rawName);
    if (ext !== '' && PORTAL_DOC_REQUEST_FORBIDDEN_TEXT_EXTENSIONS.has(ext)) {
      return null;
    }
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return null;
    }
    if (PORTAL_DOC_REQUEST_FORBIDDEN_TEXT_MARKUP_RE.test(text)) {
      return null;
    }
  }
  return classified.contentType;
}

type SqlDocRequestPreflightRow =
  | {
      orgId: string;
      projectId: string;
      portalLinkId: string;
      requestId: string;
      status: 'ok';
    }
  | SqlErrorPayload
  | null;

type SqlDocRequestRecordRow =
  | {
      orgId: string;
      status: 'ok';
      documentRequest: unknown;
    }
  | SqlErrorPayload
  | null;

export interface PortalDocumentRequestUploadInput {
  token: unknown;
  requestId: unknown;
  uploaderName?: unknown;
  filename?: unknown;
  declaredType?: string | null;
  bytes: Uint8Array | null;
  oversize?: boolean;
  tooManyFiles?: boolean;
}

export async function portalDocumentRequestUpload(
  runtime: Runtime,
  store: BlobStore,
  input: PortalDocumentRequestUploadInput,
  cookieHeader: string | undefined,
  sessionKey: Buffer,
  sessionHeader?: string | undefined,
  limitToken?: PortalRateLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'otp_required'; message: string }
  | { status: 'conflict'; code: string; message: string }
  | { status: 'validation_error'; message: string }
  | { status: 'ok'; result: ProjectPortalDocumentRequestUploadResult }
> {
  if (typeof input.token !== 'string' || !PROJECT_PORTAL_TOKEN_PATTERN.test(input.token)) {
    return { status: 'not_found' };
  }

  const tokenHash = sha256Hex(input.token);
  const tokenDecision = limitToken?.(tokenHash);
  if (tokenDecision && !tokenDecision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: tokenDecision.retryAfterSeconds };
  }

  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'portal_link' }, input.token))) {
    return { status: 'not_found' };
  }

  if (typeof input.requestId !== 'string' || !PORTAL_DOC_REQUEST_UUID_RE.test(input.requestId.trim())) {
    return { status: 'not_found' };
  }
  const requestId = input.requestId.trim().toLowerCase();

  const verified =
    (sessionHeader !== undefined && sessionHeader.trim().length > 0
      ? verifyPortalSessionToken(sessionHeader, sessionKey, tokenHash)
      : null) ?? verifyPortalSessionCookie(cookieHeader, sessionKey, tokenHash);

  const preflight = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlDocRequestPreflightRow }>`
      SELECT ludy_projects.portal_document_request_preflight(
        ${tokenHash},
        ${requestId}::uuid,
        ${verified?.emailHash ?? null}
      ) AS result`.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!preflight) return { status: 'not_found' };
  if (preflight.status === 'error') {
    const msg = preflight.message ?? 'Không thể tải tài liệu lên';
    if (preflight.code === 'PORTAL_OTP_REQUIRED') return { status: 'otp_required', message: msg };
    if (preflight.code === 'DOC_REQUEST_ALREADY_ACCEPTED' || preflight.code === 'DOC_REQUEST_ALREADY_UPLOADED') {
      return { status: 'conflict', code: preflight.code, message: msg };
    }
    return { status: 'validation_error', message: msg };
  }

  if (input.tooManyFiles) {
    throw new DomainError('TOO_MANY_FILES', 413, 'Mỗi lượt chỉ tải lên 1 tệp tài liệu');
  }
  if (input.oversize) {
    throw new DomainError('TOO_LARGE', 413, 'Tệp tài liệu vượt quá giới hạn 10 MB');
  }
  if (!input.bytes || input.bytes.byteLength === 0) {
    throw new DomainError('NO_FILE', 400, 'Chưa có tệp tài liệu được tải lên');
  }
  if (input.bytes.byteLength > PROJECT_PORTAL_DOC_REQUEST_MAX_BYTES) {
    throw new DomainError('TOO_LARGE', 413, 'Tệp tài liệu vượt quá giới hạn 10 MB');
  }

  let uploaderName: string | null = null;
  if (input.uploaderName !== undefined && input.uploaderName !== null) {
    if (typeof input.uploaderName !== 'string' || input.uploaderName.includes('\u0000')) {
      return { status: 'validation_error', message: 'Tên người gửi không hợp lệ' };
    }
    const trimmedName = input.uploaderName.trim();
    if (trimmedName.length > PROJECT_PORTAL_DOC_REQUEST_UPLOADER_NAME_MAX) {
      return {
        status: 'validation_error',
        message: `Tên người gửi không vượt quá ${PROJECT_PORTAL_DOC_REQUEST_UPLOADER_NAME_MAX} ký tự`,
      };
    }
    uploaderName = trimmedName.length > 0 ? trimmedName : null;
  }

  const rawName = typeof input.filename === 'string' ? input.filename : '';
  const contentType = classifyPortalDocRequestBytes(input.bytes, rawName, input.declaredType ?? null);
  if (!contentType) {
    throw new DomainError(
      'UNSUPPORTED_TYPE',
      415,
      'Loại tệp không được hỗ trợ. Chỉ chấp nhận PDF, PNG, JPEG, WebP, DOCX, XLSX, CSV, TXT hoặc ZIP',
    );
  }

  const filename = safePortalDocRequestFilename(rawName, contentType);
  const sha256 = sha256Hex(input.bytes);
  const blobId = randomUUID();
  const storageKey = projectTaskAttachmentKey(preflight.orgId, blobId);
  const uploaderEmailHash = verified
    ? createHmac('sha256', sessionKey)
        .update(`uploader:${verified.portalLinkId}:${verified.emailHash}`, 'utf8')
        .digest('hex')
    : null;

  await store.put(storageKey, input.bytes, contentType);
  let recorded: SqlDocRequestRecordRow = null;
  try {
    recorded = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ result: SqlDocRequestRecordRow }>`
        SELECT ludy_projects.portal_document_request_record_upload(
          ${tokenHash},
          ${requestId}::uuid,
          ${verified?.emailHash ?? null},
          ${storageKey},
          ${filename},
          ${contentType},
          ${input.bytes!.byteLength}::bigint,
          ${sha256},
          ${uploaderName},
          ${uploaderEmailHash}
        ) AS result`.execute(db);
      return rows[0]?.result ?? null;
    });
  } catch (error) {
    await store.delete(storageKey).catch((cleanupErr: unknown) => {
      console.error(
        '[projects-portal] failed to roll back uploaded document request blob',
        cleanupErr instanceof Error ? cleanupErr.name : 'error',
      );
    });
    throw error;
  }

  if (!recorded || recorded.status !== 'ok') {
    await store.delete(storageKey).catch((cleanupErr: unknown) => {
      console.error(
        '[projects-portal] failed to roll back rejected document request blob',
        cleanupErr instanceof Error ? cleanupErr.name : 'error',
      );
    });
    if (!recorded) return { status: 'not_found' };
    const msg = recorded.message ?? 'Không thể lưu tài liệu tải lên';
    if (recorded.code === 'PORTAL_OTP_REQUIRED') return { status: 'otp_required', message: msg };
    if (recorded.code === 'DOC_REQUEST_ALREADY_ACCEPTED' || recorded.code === 'DOC_REQUEST_ALREADY_UPLOADED') {
      return { status: 'conflict', code: recorded.code, message: msg };
    }
    return { status: 'validation_error', message: msg };
  }

  const parsed = zProjectPortalDocumentRequestUploadResult.parse({
    documentRequest: recorded.documentRequest,
  });
  return { status: 'ok', result: parsed };
}

interface SqlChangeOrderDecideRow {
  orgId?: string;
  status: 'ok' | 'error';
  code?: string;
  httpStatus?: number;
  message?: string;
  changeOrder?: unknown;
}

export async function portalChangeOrderDecide(
  runtime: Runtime,
  token: string,
  body: unknown,
  cookieHeader: string | undefined,
  sessionKey: Buffer,
  sessionHeader?: string | undefined,
): Promise<
  | { status: 'not_found' }
  | { status: 'otp_required'; message: string }
  | { status: 'conflict'; code: string; message: string }
  | { status: 'validation_error'; message: string }
  | { status: 'ok'; result: ProjectPortalChangeOrderDecideResult }
> {
  if (!PROJECT_PORTAL_TOKEN_PATTERN.test(token)) {
    return { status: 'not_found' };
  }
  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'portal_link' }, token))) {
    return { status: 'not_found' };
  }
  const input = zProjectPortalChangeOrderDecideInput.safeParse(body);
  if (!input.success) {
    return {
      status: 'validation_error',
      message: input.error.issues[0]?.message ?? 'Thông tin xác nhận phụ lục không hợp lệ',
    };
  }

  const tokenHash = sha256Hex(token);
  const verified =
    (sessionHeader !== undefined && sessionHeader.trim().length > 0
      ? verifyPortalSessionToken(sessionHeader, sessionKey, tokenHash)
      : null) ?? verifyPortalSessionCookie(cookieHeader, sessionKey, tokenHash);

  const decidedByEmailHash = verified
    ? createHmac('sha256', sessionKey)
        .update(`change_order:${verified.portalLinkId}:${verified.emailHash}`, 'utf8')
        .digest('hex')
    : null;

  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlChangeOrderDecideRow | null }>`
      SELECT ludy_projects.portal_change_order_decide(
        ${tokenHash},
        ${input.data.changeOrderId}::uuid,
        ${input.data.decision},
        ${input.data.decidedByName},
        ${input.data.decisionNote ?? null},
        ${verified?.emailHash ?? null},
        ${decidedByEmailHash}
      ) AS result`.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!res) return { status: 'not_found' };
  if (res.status === 'error') {
    const msg = res.message ?? 'Không thể ghi nhận quyết định phụ lục';
    if (res.code === 'PORTAL_OTP_REQUIRED') return { status: 'otp_required', message: msg };
    if (res.code === 'CHANGE_ORDER_ALREADY_DECIDED') {
      return { status: 'conflict', code: res.code, message: msg };
    }
    return { status: 'validation_error', message: msg };
  }

  const parsed = zProjectPortalChangeOrderDecideResult.parse({
    changeOrder: res.changeOrder,
  });
  return { status: 'ok', result: parsed };
}

interface SqlRfiSubmittalDecideRow {
  orgId?: string;
  status: 'ok' | 'error';
  code?: string;
  httpStatus?: number;
  message?: string;
  rfiSubmittal?: unknown;
  entry?: unknown;
}

export async function portalRfiSubmittalDecide(
  runtime: Runtime,
  token: string,
  body: unknown,
  cookieHeader: string | undefined,
  sessionKey: Buffer,
  sessionHeader?: string | undefined,
): Promise<
  | { status: 'not_found' }
  | { status: 'otp_required'; message: string }
  | { status: 'forbidden'; code: string; message: string }
  | { status: 'conflict'; code: string; message: string }
  | { status: 'validation_error'; code: string; message: string }
  | { status: 'ok'; result: ProjectPortalRfiSubmittalDecideResult }
> {
  if (!PROJECT_PORTAL_TOKEN_PATTERN.test(token)) {
    return { status: 'not_found' };
  }
  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'portal_link' }, token))) {
    return { status: 'not_found' };
  }
  const input = zProjectPortalRfiSubmittalDecideInput.safeParse(body);
  if (!input.success) {
    return {
      status: 'validation_error',
      code: 'VALIDATION',
      message: input.error.issues[0]?.message ?? 'Thông tin phản hồi RFI/trình duyệt không hợp lệ',
    };
  }

  const tokenHash = sha256Hex(token);
  const verified =
    (sessionHeader !== undefined && sessionHeader.trim().length > 0
      ? verifyPortalSessionToken(sessionHeader, sessionKey, tokenHash)
      : null) ?? verifyPortalSessionCookie(cookieHeader, sessionKey, tokenHash);

  const externalActorEmailHash = verified
    ? createHmac('sha256', sessionKey)
        .update(`rfi_submittal:${verified.portalLinkId}:${verified.emailHash}`, 'utf8')
        .digest('hex')
    : null;

  const res = await runtime.orgless(async (db) =>
    db.transaction().execute(async (trx) => {
      await sql`
        SELECT pg_catalog.set_config(
          'ludy.portal_rfi_expected_updated_at',
          ${input.data.expectedUpdatedAt},
          true
        )`.execute(trx);
      const { rows } = await sql<{ result: SqlRfiSubmittalDecideRow | null }>`
        SELECT ludy_projects.portal_rfi_submittal_decide(
          ${tokenHash},
          ${input.data.rfiSubmittalId}::uuid,
          ${input.data.decision},
          ${input.data.externalActorName},
          ${input.data.note ?? null},
          ${verified?.emailHash ?? null},
          ${externalActorEmailHash}
        ) AS result`.execute(trx);
      return rows[0]?.result ?? null;
    }),
  );

  if (!res) return { status: 'not_found' };
  if (res.status === 'error') {
    const msg = res.message ?? 'Không thể ghi nhận quyết định cho mục RFI/trình duyệt này';
    if (res.code === 'PORTAL_OTP_REQUIRED') return { status: 'otp_required', message: msg };
    if (res.code === 'PROJECT_RFI_SUBMITTAL_PORTAL_DECISION_FORBIDDEN') {
      return { status: 'forbidden', code: res.code, message: msg };
    }
    if (
      res.code === 'PROJECT_RFI_SUBMITTAL_ALREADY_DECIDED' ||
      res.code === 'PROJECT_RFI_SUBMITTAL_IMMUTABLE' ||
      res.code === 'PROJECT_RFI_SUBMITTAL_STALE'
    ) {
      return { status: 'conflict', code: res.code, message: msg };
    }
    return { status: 'validation_error', code: res.code ?? 'VALIDATION', message: msg };
  }

  const parsed = zProjectPortalRfiSubmittalDecideResult.parse({
    rfiSubmittal: res.rfiSubmittal,
    entry: res.entry,
  });
  return { status: 'ok', result: parsed };
}

type SqlCsatSubmitRow =
  | { orgId: string; status: 'ok'; rating: unknown }
  | SqlErrorPayload
  | null;

export async function portalCsatSubmit(
  runtime: Runtime,
  token: string,
  body: unknown,
  cookieHeader: string | undefined,
  sessionKey: Buffer,
  sessionHeader?: string | undefined,
): Promise<
  | { status: 'not_found' }
  | { status: 'otp_required'; message: string }
  | { status: 'forbidden'; code: string; message: string }
  | { status: 'conflict'; code: string; message: string }
  | { status: 'limit_reached'; code: string; message: string }
  | { status: 'validation_error'; message: string }
  | { status: 'ok'; result: ProjectPortalCsatSubmitResult }
> {
  if (!PROJECT_PORTAL_TOKEN_PATTERN.test(token)) {
    return { status: 'not_found' };
  }
  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'portal_link' }, token))) {
    return { status: 'not_found' };
  }
  const input = zProjectPortalCsatSubmitInput.safeParse(body);
  if (!input.success) {
    return {
      status: 'validation_error',
      message: input.error.issues[0]?.message ?? 'Thông tin đánh giá không hợp lệ',
    };
  }

  const tokenHash = sha256Hex(token);
  const verified =
    (sessionHeader !== undefined && sessionHeader.trim().length > 0
      ? verifyPortalSessionToken(sessionHeader, sessionKey, tokenHash)
      : null) ?? verifyPortalSessionCookie(cookieHeader, sessionKey, tokenHash);

  const submitterEmailHash = verified
    ? createHmac('sha256', sessionKey)
        .update(`csat:${verified.portalLinkId}:${verified.emailHash}`, 'utf8')
        .digest('hex')
    : null;

  const trimmedNote =
    input.data.note !== undefined && input.data.note !== null && input.data.note.trim().length > 0
      ? input.data.note.trim()
      : null;

  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlCsatSubmitRow }>`
      SELECT ludy_projects.portal_csat_submit(
        ${tokenHash},
        ${input.data.targetKind},
        ${input.data.targetId}::uuid,
        ${input.data.rating}::smallint,
        ${input.data.authorName},
        ${trimmedNote},
        ${input.data.allowTestimonialUse}::boolean,
        ${verified?.emailHash ?? null},
        ${submitterEmailHash}
      ) AS result`.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!res) return { status: 'not_found' };
  if (res.status === 'error') {
    const msg = res.message ?? 'Không thể ghi nhận đánh giá';
    if (res.code === 'PORTAL_OTP_REQUIRED') return { status: 'otp_required', message: msg };
    if (res.code === 'PORTAL_CSAT_DISABLED') return { status: 'forbidden', code: res.code, message: msg };
    if (res.code === 'CSAT_ALREADY_SUBMITTED') return { status: 'conflict', code: res.code, message: msg };
    if (res.code === 'CSAT_LIMIT_REACHED') return { status: 'limit_reached', code: res.code, message: msg };
    return { status: 'validation_error', message: msg };
  }

  const parsed = zProjectPortalCsatSubmitResult.parse({ rating: res.rating });
  return { status: 'ok', result: parsed };
}

type SqlDefectSubmitRow =
  | { orgId: string; status: 'ok'; defectTicket: unknown }
  | SqlErrorPayload
  | null;

export async function portalDefectSubmit(
  runtime: Runtime,
  token: string,
  body: unknown,
  cookieHeader: string | undefined,
  sessionKey: Buffer,
  sessionHeader?: string | undefined,
): Promise<
  | { status: 'not_found' }
  | { status: 'otp_required'; message: string }
  | { status: 'forbidden'; code: string; message: string }
  | { status: 'warranty_not_found'; code: string; message: string }
  | { status: 'limit_reached'; code: string; message: string }
  | { status: 'validation_error'; message: string }
  | { status: 'ok'; result: ProjectPortalDefectSubmitResult }
> {
  if (!PROJECT_PORTAL_TOKEN_PATTERN.test(token)) {
    return { status: 'not_found' };
  }
  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'portal_link' }, token))) {
    return { status: 'not_found' };
  }
  const input = zProjectPortalDefectSubmitInput.safeParse(body);
  if (!input.success) {
    return {
      status: 'validation_error',
      message: input.error.issues[0]?.message ?? 'Thông tin báo lỗi bảo hành không hợp lệ',
    };
  }

  const tokenHash = sha256Hex(token);
  const verified =
    (sessionHeader !== undefined && sessionHeader.trim().length > 0
      ? verifyPortalSessionToken(sessionHeader, sessionKey, tokenHash)
      : null) ?? verifyPortalSessionCookie(cookieHeader, sessionKey, tokenHash);

  const submitterEmailHash = verified
    ? createHmac('sha256', sessionKey)
        .update(`defect:${verified.portalLinkId}:${verified.emailHash}`, 'utf8')
        .digest('hex')
    : null;

  const trimmedDescription =
    input.data.description !== undefined && input.data.description !== null && input.data.description.trim().length > 0
      ? input.data.description.trim()
      : null;
  const trimmedLocation =
    input.data.location !== undefined && input.data.location !== null && input.data.location.trim().length > 0
      ? input.data.location.trim()
      : null;
  const trimmedContact =
    input.data.reporterContact !== undefined &&
    input.data.reporterContact !== null &&
    input.data.reporterContact.trim().length > 0
      ? input.data.reporterContact.trim()
      : null;

  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlDefectSubmitRow }>`
      SELECT ludy_projects.portal_defect_submit(
        ${tokenHash},
        ${input.data.title},
        ${trimmedDescription},
        ${trimmedLocation},
        ${input.data.severity},
        ${input.data.warrantyId ?? null}::uuid,
        ${input.data.reporterName},
        ${trimmedContact},
        ${verified?.emailHash ?? null},
        ${submitterEmailHash}
      ) AS result`.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!res) return { status: 'not_found' };
  if (res.status === 'error') {
    const msg = res.message ?? 'Không thể gửi yêu cầu bảo hành';
    if (res.code === 'PORTAL_OTP_REQUIRED') return { status: 'otp_required', message: msg };
    if (res.code === 'PORTAL_DEFECT_INTAKE_DISABLED') return { status: 'forbidden', code: res.code, message: msg };
    if (res.code === 'PROJECT_WARRANTY_NOT_FOUND') {
      return { status: 'warranty_not_found', code: res.code, message: msg };
    }
    if (res.code === 'PORTAL_DEFECT_LIMIT_REACHED') return { status: 'limit_reached', code: res.code, message: msg };
    return { status: 'validation_error', message: msg };
  }

  const parsed = zProjectPortalDefectSubmitResult.parse({ defectTicket: res.defectTicket });
  return { status: 'ok', result: parsed };
}

const PORTAL_DEFECT_PHOTO_ALLOWED_MIME_SET = new Set<string>(PROJECT_SNAG_PHOTO_ALLOWED_MIMES);
const PORTAL_DEFECT_PHOTO_MIME_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
};

function safePortalDefectPhotoFilename(rawName: string, contentType: string): string {
  const canonicalExt = PORTAL_DEFECT_PHOTO_MIME_EXTENSIONS[contentType] ?? 'bin';
  const sanitized = sanitizeAttachmentFilename(rawName, contentType, 255);
  const dot = sanitized.lastIndexOf('.');
  const rawBase = dot > 0 ? sanitized.slice(0, dot) : sanitized;
  const maxBaseLen = Math.max(1, 255 - canonicalExt.length - 1);
  const base = (rawBase.replace(/\.+$/g, '') || 'anh-su-co').slice(0, maxBaseLen);
  return `${base}.${canonicalExt}`;
}

function classifyPortalDefectPhotoBytes(
  bytes: Uint8Array,
  rawName: string,
  declaredType: string | null,
): string | null {
  const classified = classifyAttachmentBytes(bytes, rawName, declaredType);
  if (!PORTAL_DEFECT_PHOTO_ALLOWED_MIME_SET.has(classified.contentType)) {
    return null;
  }
  return classified.contentType;
}

type SqlDefectPhotoPreflightRow =
  | {
      orgId: string;
      projectId: string;
      portalLinkId: string;
      snagId: string;
      status: 'ok';
    }
  | SqlErrorPayload
  | null;

type SqlDefectPhotoCommitRow =
  | {
      orgId: string;
      status: 'ok';
      defectTicket: unknown;
    }
  | SqlErrorPayload
  | null;

export interface PortalDefectPhotoUploadInput {
  token: unknown;
  snagId: unknown;
  filename?: unknown;
  declaredType?: string | null;
  bytes: Uint8Array | null;
  oversize?: boolean;
  tooManyFiles?: boolean;
}

export async function portalDefectPhotoUpload(
  runtime: Runtime,
  store: BlobStore,
  input: PortalDefectPhotoUploadInput,
  cookieHeader: string | undefined,
  sessionKey: Buffer,
  sessionHeader?: string | undefined,
  limitToken?: PortalRateLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'otp_required'; message: string }
  | { status: 'forbidden'; code: string; message: string }
  | { status: 'conflict'; code: string; message: string }
  | { status: 'validation_error'; message: string }
  | { status: 'ok'; result: ProjectPortalDefectSubmitResult }
> {
  if (typeof input.token !== 'string' || !PROJECT_PORTAL_TOKEN_PATTERN.test(input.token)) {
    return { status: 'not_found' };
  }

  const tokenHash = sha256Hex(input.token);
  const tokenDecision = limitToken?.(tokenHash);
  if (tokenDecision && !tokenDecision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: tokenDecision.retryAfterSeconds };
  }

  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'portal_link' }, input.token))) {
    return { status: 'not_found' };
  }

  if (typeof input.snagId !== 'string' || !PORTAL_DOC_REQUEST_UUID_RE.test(input.snagId.trim())) {
    return { status: 'not_found' };
  }
  const snagId = input.snagId.trim().toLowerCase();

  const verified =
    (sessionHeader !== undefined && sessionHeader.trim().length > 0
      ? verifyPortalSessionToken(sessionHeader, sessionKey, tokenHash)
      : null) ?? verifyPortalSessionCookie(cookieHeader, sessionKey, tokenHash);

  const preflight = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlDefectPhotoPreflightRow }>`
      SELECT ludy_projects.portal_defect_photo_preflight(
        ${tokenHash},
        ${snagId}::uuid,
        ${verified?.emailHash ?? null}
      ) AS result`.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!preflight) return { status: 'not_found' };
  if (preflight.status === 'error') {
    const msg = preflight.message ?? 'Không thể tải ảnh sự cố lên';
    if (preflight.code === 'PORTAL_OTP_REQUIRED') return { status: 'otp_required', message: msg };
    if (preflight.code === 'PORTAL_DEFECT_INTAKE_DISABLED') return { status: 'forbidden', code: preflight.code, message: msg };
    if (preflight.code === 'PORTAL_DEFECT_PHOTO_ALREADY_UPLOADED') {
      return { status: 'conflict', code: preflight.code, message: msg };
    }
    return { status: 'validation_error', message: msg };
  }

  if (input.tooManyFiles) {
    throw new DomainError('TOO_MANY_FILES', 413, 'Mỗi phiếu báo lỗi chỉ tải lên tối đa 1 tệp ảnh');
  }
  if (input.oversize) {
    throw new DomainError('TOO_LARGE', 413, 'Tệp ảnh sự cố vượt quá giới hạn 10 MB');
  }
  if (!input.bytes || input.bytes.byteLength === 0) {
    throw new DomainError('NO_FILE', 400, 'Chưa có tệp ảnh được tải lên');
  }
  if (input.bytes.byteLength > PROJECT_SNAG_PHOTO_MAX_BYTES) {
    throw new DomainError('TOO_LARGE', 413, 'Tệp ảnh sự cố vượt quá giới hạn 10 MB');
  }

  const rawName = typeof input.filename === 'string' ? input.filename : '';
  const contentType = classifyPortalDefectPhotoBytes(input.bytes, rawName, input.declaredType ?? null);
  if (!contentType) {
    throw new DomainError(
      'UNSUPPORTED_TYPE',
      415,
      'Loại tệp không được hỗ trợ. Chỉ chấp nhận ảnh PNG, JPEG, WebP hoặc PDF',
    );
  }

  const filename = safePortalDefectPhotoFilename(rawName, contentType);
  const sha256 = sha256Hex(input.bytes);
  const blobId = randomUUID();
  const storageKey = projectTaskAttachmentKey(preflight.orgId, blobId);

  await store.put(storageKey, input.bytes, contentType);
  let committed: SqlDefectPhotoCommitRow = null;
  try {
    committed = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ result: SqlDefectPhotoCommitRow }>`
        SELECT ludy_projects.portal_defect_photo_commit(
          ${tokenHash},
          ${snagId}::uuid,
          ${verified?.emailHash ?? null},
          ${storageKey},
          ${filename},
          ${contentType},
          ${input.bytes!.byteLength}::bigint,
          ${sha256}
        ) AS result`.execute(db);
      return rows[0]?.result ?? null;
    });
  } catch (error) {
    await store.delete(storageKey).catch((cleanupErr: unknown) => {
      console.error(
        '[projects-portal] failed to roll back uploaded defect photo blob',
        cleanupErr instanceof Error ? cleanupErr.name : 'error',
      );
    });
    throw error;
  }

  if (!committed || committed.status !== 'ok') {
    await store.delete(storageKey).catch((cleanupErr: unknown) => {
      console.error(
        '[projects-portal] failed to roll back rejected defect photo blob',
        cleanupErr instanceof Error ? cleanupErr.name : 'error',
      );
    });
    if (!committed) return { status: 'not_found' };
    const msg = committed.message ?? 'Không thể lưu ảnh sự cố tải lên';
    if (committed.code === 'PORTAL_OTP_REQUIRED') return { status: 'otp_required', message: msg };
    if (committed.code === 'PORTAL_DEFECT_INTAKE_DISABLED') return { status: 'forbidden', code: committed.code, message: msg };
    if (committed.code === 'PORTAL_DEFECT_PHOTO_ALREADY_UPLOADED') {
      return { status: 'conflict', code: committed.code, message: msg };
    }
    return { status: 'validation_error', message: msg };
  }

  const parsed = zProjectPortalDefectSubmitResult.parse({
    defectTicket: committed.defectTicket,
  });
  return { status: 'ok', result: parsed };
}

export async function handleProjectPortalDocumentRequestDownload(deps: {
  runtime: Runtime;
  store: BlobStore;
  user: AuthUser;
  orgId: string;
  requestId: string;
}): Promise<Response> {
  if (deps.user.extension) {
    throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', {
      rule: 'extension_scope',
    });
  }
  if (!PORTAL_DOC_REQUEST_UUID_RE.test(deps.requestId)) {
    throw new DomainError('PORTAL_DOC_REQUEST_NOT_FOUND', 404, 'Không tìm thấy tài liệu này');
  }
  const meta = await deps.runtime.query<ProjectPortalDocRequestDownloadMetaResult>(
    'projects.portal.doc_request.download_meta',
    { requestId: deps.requestId.toLowerCase() },
    { actor: actorOf(deps.user), orgId: deps.orgId },
  );

  let bytes: Uint8Array;
  try {
    bytes = await readVerified(
      deps.store,
      { key: meta.storageKey, generation: null, sha256: meta.sha256 },
      PROJECT_PORTAL_DOC_REQUEST_MAX_BYTES,
    );
  } catch (error) {
    if (error instanceof BlobNotFoundError) {
      throw new DomainError('PORTAL_DOC_REQUEST_NOT_FOUND', 404, 'Không tìm thấy tài liệu này');
    }
    throw error;
  }

  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      'content-type': meta.contentType,
      'content-length': String(bytes.byteLength),
      'content-disposition': formatAttachmentContentDisposition(meta.filename, 'attachment'),
      'content-security-policy': PROJECT_ATTACHMENT_CSP,
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
      'referrer-policy': 'no-referrer',
    },
  });
}

type SqlProofFileRow =
  | {
      orgId: string;
      status: 'ok';
      storageKey: string;
      filename: string;
      contentType: string;
      sizeBytes: number;
      sha256: string;
    }
  | SqlErrorPayload
  | null;

export async function portalProofFile(
  runtime: Runtime,
  store: BlobStore,
  token: string,
  body: unknown,
  cookieHeader: string | undefined,
  sessionKey: Buffer,
  sessionHeader?: string | undefined,
): Promise<
  | { status: 'not_found' }
  | { status: 'otp_required'; message: string }
  | { status: 'validation_error'; message: string }
  | {
      status: 'ok';
      bytes: Uint8Array;
      filename: string;
      contentType: string;
      sizeBytes: number;
    }
> {
  if (!PROJECT_PORTAL_TOKEN_PATTERN.test(token)) {
    return { status: 'not_found' };
  }
  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'portal_link' }, token))) {
    return { status: 'not_found' };
  }
  const input = zProjectPortalProofFileInput.safeParse(body);
  if (!input.success) {
    return {
      status: 'validation_error',
      message: input.error.issues[0]?.message ?? 'Yêu cầu tải tệp bản duyệt không hợp lệ',
    };
  }

  const tokenHash = sha256Hex(token);
  const verified =
    (sessionHeader !== undefined && sessionHeader.trim().length > 0
      ? verifyPortalSessionToken(sessionHeader, sessionKey, tokenHash)
      : null) ?? verifyPortalSessionCookie(cookieHeader, sessionKey, tokenHash);

  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlProofFileRow }>`
      SELECT ludy_projects.portal_proof_file(
        ${tokenHash},
        ${input.data.revisionId}::uuid,
        ${verified?.emailHash ?? null}
      ) AS result`.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!res) return { status: 'not_found' };
  if (res.status === 'error') {
    const msg = res.message ?? 'Không thể tải tệp bản duyệt';
    if (res.code === 'PORTAL_OTP_REQUIRED') return { status: 'otp_required', message: msg };
    return { status: 'validation_error', message: msg };
  }

  let bytes: Uint8Array;
  try {
    bytes = await readVerified(
      store,
      { key: res.storageKey, generation: null, sha256: res.sha256 },
      PROJECT_PROOF_REVISION_MAX_BYTES,
    );
  } catch (error) {
    if (error instanceof BlobNotFoundError) {
      return { status: 'not_found' };
    }
    throw error;
  }

  return {
    status: 'ok',
    bytes,
    filename: res.filename,
    contentType: res.contentType,
    sizeBytes: bytes.byteLength,
  };
}

type SqlProofPinCreateRow =
  | { orgId: string; status: 'ok'; pin: unknown }
  | SqlErrorPayload
  | null;

export async function portalProofPinCreate(
  runtime: Runtime,
  token: string,
  body: unknown,
  cookieHeader: string | undefined,
  sessionKey: Buffer,
  sessionHeader?: string | undefined,
): Promise<
  | { status: 'not_found' }
  | { status: 'otp_required'; message: string }
  | { status: 'forbidden'; code: string; message: string }
  | { status: 'conflict'; code: string; message: string }
  | { status: 'limit_reached'; code: string; message: string }
  | { status: 'validation_error'; message: string }
  | { status: 'ok'; result: ProjectPortalProofPinCreateResult }
> {
  if (!PROJECT_PORTAL_TOKEN_PATTERN.test(token)) {
    return { status: 'not_found' };
  }
  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'portal_link' }, token))) {
    return { status: 'not_found' };
  }
  const input = zProjectPortalProofPinCreateInput.safeParse(body);
  if (!input.success) {
    return {
      status: 'validation_error',
      message: input.error.issues[0]?.message ?? 'Thông tin ghim góp ý không hợp lệ',
    };
  }

  const tokenHash = sha256Hex(token);
  const verified =
    (sessionHeader !== undefined && sessionHeader.trim().length > 0
      ? verifyPortalSessionToken(sessionHeader, sessionKey, tokenHash)
      : null) ?? verifyPortalSessionCookie(cookieHeader, sessionKey, tokenHash);

  const authorEmailHash = verified
    ? createHmac('sha256', sessionKey)
        .update(`proof_pin:${verified.portalLinkId}:${verified.emailHash}`, 'utf8')
        .digest('hex')
    : null;

  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlProofPinCreateRow }>`
      SELECT ludy_projects.portal_proof_pin_create(
        ${tokenHash},
        ${input.data.proofId}::uuid,
        ${input.data.revisionId}::uuid,
        ${input.data.pageNo}::integer,
        ${input.data.xPct}::numeric,
        ${input.data.yPct}::numeric,
        ${input.data.body},
        ${input.data.authorName},
        ${verified?.emailHash ?? null},
        ${authorEmailHash}
      ) AS result`.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!res) return { status: 'not_found' };
  if (res.status === 'error') {
    const msg = res.message ?? 'Không thể tạo ghim góp ý cho bản duyệt';
    if (res.code === 'PORTAL_OTP_REQUIRED') return { status: 'otp_required', message: msg };
    if (res.code === 'PORTAL_FEEDBACK_DISABLED') return { status: 'forbidden', code: res.code, message: msg };
    if (res.code === 'PROJECT_PROOF_ALREADY_APPROVED') {
      return { status: 'conflict', code: res.code, message: msg };
    }
    if (res.code === 'PROJECT_PROOF_PINS_MAX') {
      return { status: 'limit_reached', code: res.code, message: msg };
    }
    return { status: 'validation_error', message: msg };
  }

  const parsed = zProjectPortalProofPinCreateResult.parse({ pin: res.pin });
  return { status: 'ok', result: parsed };
}

type SqlProofDecideRow =
  | { orgId: string; status: 'ok'; proof: unknown }
  | SqlErrorPayload
  | null;

export async function portalProofDecide(
  runtime: Runtime,
  token: string,
  body: unknown,
  cookieHeader: string | undefined,
  sessionKey: Buffer,
  sessionHeader?: string | undefined,
): Promise<
  | { status: 'not_found' }
  | { status: 'otp_required'; message: string }
  | { status: 'forbidden'; code: string; message: string }
  | { status: 'conflict'; code: string; message: string }
  | { status: 'validation_error'; message: string }
  | { status: 'ok'; result: ProjectPortalProofDecideResult }
> {
  if (!PROJECT_PORTAL_TOKEN_PATTERN.test(token)) {
    return { status: 'not_found' };
  }
  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'portal_link' }, token))) {
    return { status: 'not_found' };
  }
  const input = zProjectPortalProofDecideInput.safeParse(body);
  if (!input.success) {
    return {
      status: 'validation_error',
      message: input.error.issues[0]?.message ?? 'Thông tin xác nhận bản duyệt không hợp lệ',
    };
  }

  const tokenHash = sha256Hex(token);
  const verified =
    (sessionHeader !== undefined && sessionHeader.trim().length > 0
      ? verifyPortalSessionToken(sessionHeader, sessionKey, tokenHash)
      : null) ?? verifyPortalSessionCookie(cookieHeader, sessionKey, tokenHash);

  const decidedByEmailHash = verified
    ? createHmac('sha256', sessionKey)
        .update(`proof_decide:${verified.portalLinkId}:${verified.emailHash}`, 'utf8')
        .digest('hex')
    : null;

  const trimmedNote =
    input.data.decisionNote !== undefined &&
    input.data.decisionNote !== null &&
    input.data.decisionNote.trim().length > 0
      ? input.data.decisionNote.trim()
      : null;

  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlProofDecideRow }>`
      SELECT ludy_projects.portal_proof_decide(
        ${tokenHash},
        ${input.data.proofId}::uuid,
        ${input.data.revisionId}::uuid,
        ${input.data.decision},
        ${input.data.decidedByName},
        ${trimmedNote},
        ${verified?.emailHash ?? null},
        ${decidedByEmailHash}
      ) AS result`.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!res) return { status: 'not_found' };
  if (res.status === 'error') {
    const msg = res.message ?? 'Không thể ghi nhận quyết định bản duyệt';
    if (res.code === 'PORTAL_OTP_REQUIRED') return { status: 'otp_required', message: msg };
    if (res.code === 'PORTAL_FEEDBACK_DISABLED') return { status: 'forbidden', code: res.code, message: msg };
    if (res.code === 'PROJECT_PROOF_ALREADY_APPROVED' || res.code === 'PROJECT_PROOF_REVISION_STALE') {
      return { status: 'conflict', code: res.code, message: msg };
    }
    return { status: 'validation_error', message: msg };
  }

  const parsed = zProjectPortalProofDecideResult.parse({ proof: res.proof });
  return { status: 'ok', result: parsed };
}

type SqlSiteLogPhotoMetaRow =
  | {
      orgId: string;
      projectId: string;
      photoId: string;
      status: 'ok';
      storageKey: string;
      filename: string;
      contentType: string;
      sizeBytes: number;
      sha256: string;
    }
  | SqlErrorPayload
  | null;

export async function portalSiteLogPhoto(
  runtime: Runtime,
  store: BlobStore,
  token: string,
  body: unknown,
  cookieHeader: string | undefined,
  sessionKey: Buffer,
  sessionHeader?: string | undefined,
): Promise<
  | { status: 'not_found' }
  | { status: 'otp_required'; message: string }
  | { status: 'validation_error'; message: string }
  | {
      status: 'ok';
      bytes: Uint8Array;
      filename: string;
      contentType: string;
      sizeBytes: number;
    }
> {
  if (!PROJECT_PORTAL_TOKEN_PATTERN.test(token)) {
    return { status: 'not_found' };
  }
  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'portal_link' }, token))) {
    return { status: 'not_found' };
  }
  const input = zProjectPortalSiteLogPhotoInput.safeParse(body);
  if (!input.success) {
    return {
      status: 'validation_error',
      message: input.error.issues[0]?.message ?? 'Yêu cầu tải ảnh nhật ký công trường không hợp lệ',
    };
  }

  const tokenHash = sha256Hex(token);
  const verified =
    (sessionHeader !== undefined && sessionHeader.trim().length > 0
      ? verifyPortalSessionToken(sessionHeader, sessionKey, tokenHash)
      : null) ?? verifyPortalSessionCookie(cookieHeader, sessionKey, tokenHash);

  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlSiteLogPhotoMetaRow }>`
      SELECT ludy_projects.portal_site_log_photo_meta(
        ${tokenHash},
        ${input.data.photoId}::uuid,
        ${verified?.emailHash ?? null}
      ) AS result`.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!res) return { status: 'not_found' };
  if (res.status === 'error') {
    const msg = res.message ?? 'Không thể tải ảnh nhật ký công trường';
    if (res.code === 'PORTAL_OTP_REQUIRED') return { status: 'otp_required', message: msg };
    return { status: 'validation_error', message: msg };
  }

  let bytes: Uint8Array;
  try {
    bytes = await readVerified(
      store,
      { key: res.storageKey, generation: null, sha256: res.sha256 },
      PROJECT_SITE_LOG_PHOTO_MAX_BYTES,
    );
  } catch (error) {
    if (error instanceof BlobNotFoundError) {
      return { status: 'not_found' };
    }
    throw error;
  }

  return {
    status: 'ok',
    bytes,
    filename: res.filename,
    contentType: res.contentType,
    sizeBytes: bytes.byteLength,
  };
}
