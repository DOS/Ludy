// SPDX-License-Identifier: AGPL-3.0-only
// Client-side helpers and unauthenticated HTTP edge wrappers for Projects Subcontractor Work Orders (#11107, Wave 36A Slice 2).
// Raw magic-link tokens are read strictly from window.location.hash, never query string or localStorage,
// and travel strictly in the x-work-order-token header with Referrer-Policy: no-referrer.
import { Decimal, money } from '@ludy/l10n-vn';
import {
  PROJECT_WORK_ORDER_ATTACHMENT_MIME_TYPES,
  PROJECT_WORK_ORDER_MAX_ATTACHMENT_BYTES,
  PROJECT_WORK_ORDER_PAGE_PREFIX,
  PROJECT_WORK_ORDER_PIT_THRESHOLD_VND,
  PROJECT_WORK_ORDER_TOKEN_PATTERN,
  WORK_ORDER_TOKEN_HEADER,
  isStrictHttpsDeliverableUrl,
  zProjectWorkOrderAmount,
  zProjectWorkOrderPublicAttachmentResult,
  zProjectWorkOrderPublicDeleteAttachmentResult,
  zProjectWorkOrderPublicSubmitRequest,
  zProjectWorkOrderPublicSubmitResult,
  zProjectWorkOrderPublicViewResult,
  type ProjectWorkOrderCurrency,
  type ProjectWorkOrderPublicAttachmentResult,
  type ProjectWorkOrderPublicSubmitRequest,
  type ProjectWorkOrderPublicSubmitResult,
  type ProjectWorkOrderPublicViewResult,
  type ProjectWorkOrderVatRate,
  type ProjectWorkOrderVendorKind,
} from '@ludy/kernel-contract';
import { apiUrl } from './api-base.ts';
import { apiErrorFromResponse } from './errors.ts';

export const WORK_ORDER_PAGE_PATH = PROJECT_WORK_ORDER_PAGE_PREFIX.replace(/#$/, '');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const VAT_RATE_MULTIPLIERS: Readonly<Record<ProjectWorkOrderVatRate, string>> = {
  KCT: '0',
  '0%': '0',
  '5%': '0.05',
  '8%': '0.08',
  '10%': '0.10',
};

const ALLOWED_ATTACHMENT_MIMES: ReadonlySet<string> = new Set(PROJECT_WORK_ORDER_ATTACHMENT_MIME_TYPES);
const ALLOWED_ATTACHMENT_EXTENSIONS: ReadonlySet<string> = new Set(['pdf', 'jpg', 'jpeg', 'png', 'webp', 'zip']);

/** Build a full shareable fragment URL (`https://host/-/work-order#<token>`) from origin + relative magicUrl. */
export function workOrderShareUrl(origin: string, magicUrl: string): string {
  if (/^https?:\/\//i.test(magicUrl)) return magicUrl;
  const cleanOrigin = origin.replace(/\/+$/, '');
  if (magicUrl.startsWith('/')) return `${cleanOrigin}${magicUrl}`;
  return `${cleanOrigin}/${magicUrl}`;
}

/**
 * Extract the 43-character 256-bit capability token strictly from window.location.hash.
 * Never reads URL query strings or browser storage.
 */
export function workOrderTokenOfHash(
  hash = typeof window !== 'undefined' ? (window.location?.hash ?? '') : '',
): string | null {
  const raw = hash.trim().replace(/^#/, '').trim();
  return PROJECT_WORK_ORDER_TOKEN_PATTERN.test(raw) ? raw : null;
}

export function subscribeToWorkOrderHash(onChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {};
  }
  window.addEventListener('hashchange', onChange);
  return () => {
    window.removeEventListener?.('hashchange', onChange);
  };
}

/** Normalize a DB numeric string (e.g. '3000000.0000') into a clean decimal input ('3000000'). */
export function formatWorkOrderInputAmount(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  try {
    const dec = new Decimal(trimmed);
    if (!dec.isFinite()) return trimmed;
    return dec.toFixed();
  } catch {
    return trimmed;
  }
}

/** Validate positive decimal work-order amount string (at most 4 decimal places). */
export function isValidWorkOrderAmountInput(raw: string): boolean {
  return zProjectWorkOrderAmount.safeParse(raw).success;
}

/**
 * Exact decimal comparison between two money strings (returns false when numerically equal, e.g. '5000000' vs '5000000.0000').
 */
export function workOrderAmountsDiffer(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  if (!a || !b) return false;
  try {
    return !money(a.trim()).eq(money(b.trim()));
  } catch {
    return a.trim() !== b.trim();
  }
}

/**
 * Deterministic Vietnamese Circular 111/2013 10% PIT accounting reminder gate:
 * true iff vendorKind === 'person' && currency === 'VND' && amount >= 2,000,000 VND (exact Decimal comparison).
 */
export function isPitReminderRequired(
  vendorKind: ProjectWorkOrderVendorKind,
  currency: ProjectWorkOrderCurrency,
  rawAmount: string,
): boolean {
  if (vendorKind !== 'person' || currency !== 'VND') return false;
  const trimmed = rawAmount.trim();
  if (!isValidWorkOrderAmountInput(trimmed)) return false;
  try {
    return new Decimal(trimmed).gte(PROJECT_WORK_ORDER_PIT_THRESHOLD_VND);
  } catch {
    return false;
  }
}

export type WorkOrderVatPreview =
  | {
      ok: true;
      net: string;
      vat: string;
      gross: string;
      expenseAmount: string;
    }
  | { ok: false };

/**
 * Compute exact Decimal net, VAT, gross, and recorded project expense amount
 * matching backend rounding (ROUND_HALF_UP; VND scale 0, non-VND net scale 4 / VAT scale 2).
 */
export function computeWorkOrderVatPreview(
  rawNetAmount: string,
  currency: ProjectWorkOrderCurrency,
  vatRate: ProjectWorkOrderVatRate,
  deductibleVat: boolean,
): WorkOrderVatPreview {
  const trimmed = rawNetAmount.trim();
  if (!isValidWorkOrderAmountInput(trimmed)) return { ok: false };
  try {
    const netScale = currency === 'VND' ? 0 : 4;
    const vatScale = currency === 'VND' ? 0 : 2;
    const netDec = new Decimal(trimmed).toDecimalPlaces(netScale, Decimal.ROUND_HALF_UP);
    if (!netDec.isFinite() || netDec.lte(0)) return { ok: false };
    const vatDec = netDec
      .times(new Decimal(VAT_RATE_MULTIPLIERS[vatRate]))
      .toDecimalPlaces(vatScale, Decimal.ROUND_HALF_UP);
    const grossDec = netDec.plus(vatDec);
    const expenseDec = deductibleVat && vatDec.gt(0) ? netDec : grossDec;
    return {
      ok: true,
      net: netDec.toFixed(netScale),
      vat: vatDec.toFixed(vatScale),
      gross: grossDec.toFixed(netScale),
      expenseAmount: expenseDec.toFixed(netScale),
    };
  } catch {
    return { ok: false };
  }
}

export type WorkOrderAttachmentClientError = 'empty' | 'tooLarge' | 'unsupportedType';

export function validateWorkOrderAttachmentFile(
  file: Pick<File, 'name' | 'size' | 'type'>,
): WorkOrderAttachmentClientError | null {
  if (file.size <= 0) return 'empty';
  if (file.size > PROJECT_WORK_ORDER_MAX_ATTACHMENT_BYTES) return 'tooLarge';
  const mime = (file.type || '').trim().toLowerCase();
  const extMatch = /\.([a-z0-9]+)$/i.exec(file.name.trim());
  const ext = extMatch ? extMatch[1]!.toLowerCase() : '';
  const mimeAllowed = mime !== '' && (ALLOWED_ATTACHMENT_MIMES.has(mime) || mime === 'application/x-zip-compressed');
  const extAllowed = ext !== '' && ALLOWED_ATTACHMENT_EXTENSIONS.has(ext);
  if (!mimeAllowed && !extAllowed) return 'unsupportedType';
  return null;
}

export function formatWorkOrderFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function safeWorkOrderDeliverableUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  return isStrictHttpsDeliverableUrl(trimmed) ? trimmed : null;
}

async function readErrorField(res: Response): Promise<{ code?: string; message?: string }> {
  const json: unknown = await res.json().catch(() => null);
  if (!json || typeof json !== 'object') return {};
  const rec = json as Record<string, unknown>;
  return {
    ...(typeof rec.code === 'string' ? { code: rec.code } : {}),
    ...(typeof rec.message === 'string' ? { message: rec.message } : {}),
  };
}

export type PublicWorkOrderViewResult =
  | { kind: 'ok'; view: ProjectWorkOrderPublicViewResult }
  | { kind: 'invalid' }
  | { kind: 'rateLimited' };

export async function loadPublicWorkOrderView(
  rawToken: string,
  doFetch: typeof fetch = fetch,
): Promise<PublicWorkOrderViewResult> {
  const token = rawToken.trim();
  if (!PROJECT_WORK_ORDER_TOKEN_PATTERN.test(token)) {
    return { kind: 'invalid' };
  }
  const res = await doFetch(apiUrl('/api/projects/work-order/view'), {
    method: 'POST',
    credentials: 'omit',
    headers: {
      'content-type': 'application/json',
      [WORK_ORDER_TOKEN_HEADER]: token,
    },
    body: JSON.stringify({}),
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) return { kind: 'invalid' };
  if (res.status === 429) return { kind: 'rateLimited' };
  if (!res.ok) throw await apiErrorFromResponse(res);
  const json: unknown = await res.json().catch(() => null);
  const parsed = zProjectWorkOrderPublicViewResult.safeParse(json);
  if (!parsed.success) return { kind: 'invalid' };
  return { kind: 'ok', view: parsed.data };
}

export type PublicWorkOrderAttachmentUploadResult =
  | { kind: 'ok'; attachment: ProjectWorkOrderPublicAttachmentResult['attachment'] }
  | { kind: 'invalidLink' }
  | { kind: 'rateLimited' }
  | { kind: 'conflict'; code?: string; message: string }
  | { kind: 'validationError'; code?: string; message: string };

export async function uploadPublicWorkOrderAttachment(
  rawToken: string,
  file: File,
  doFetch: typeof fetch = fetch,
): Promise<PublicWorkOrderAttachmentUploadResult> {
  const token = rawToken.trim();
  if (!PROJECT_WORK_ORDER_TOKEN_PATTERN.test(token)) {
    return { kind: 'invalidLink' };
  }
  const form = new FormData();
  form.append('file', file, file.name);
  const res = await doFetch(apiUrl('/api/projects/work-order/attachment'), {
    method: 'POST',
    credentials: 'omit',
    headers: {
      [WORK_ORDER_TOKEN_HEADER]: token,
    },
    body: form,
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) return { kind: 'invalidLink' };
  if (res.status === 429) return { kind: 'rateLimited' };
  if (res.status === 409) {
    const err = await readErrorField(res);
    return {
      kind: 'conflict',
      ...(err.code ? { code: err.code } : {}),
      message: err.message ?? 'Work order is not accepting uploads',
    };
  }
  if (res.status === 400 || res.status === 413 || res.status === 415 || res.status === 422) {
    const err = await readErrorField(res);
    return {
      kind: 'validationError',
      ...(err.code ? { code: err.code } : {}),
      message: err.message ?? 'Invalid attachment',
    };
  }
  if (!res.ok) throw await apiErrorFromResponse(res);
  const json: unknown = await res.json().catch(() => null);
  const parsed = zProjectWorkOrderPublicAttachmentResult.safeParse(json);
  if (!parsed.success) {
    return { kind: 'validationError', message: 'Invalid attachment response' };
  }
  return { kind: 'ok', attachment: parsed.data.attachment };
}

export type PublicWorkOrderAttachmentDeleteResult =
  | { kind: 'ok'; id: string }
  | { kind: 'notFound' }
  | { kind: 'invalidLink' }
  | { kind: 'rateLimited' }
  | { kind: 'conflict'; code?: string; message: string };

export async function deletePublicWorkOrderAttachment(
  rawToken: string,
  attachmentId: string,
  doFetch: typeof fetch = fetch,
): Promise<PublicWorkOrderAttachmentDeleteResult> {
  const token = rawToken.trim();
  if (!PROJECT_WORK_ORDER_TOKEN_PATTERN.test(token)) {
    return { kind: 'invalidLink' };
  }
  const id = attachmentId.trim();
  if (!UUID_RE.test(id)) {
    return { kind: 'notFound' };
  }
  const res = await doFetch(apiUrl(`/api/projects/work-order/attachments/${encodeURIComponent(id)}`), {
    method: 'DELETE',
    credentials: 'omit',
    headers: {
      [WORK_ORDER_TOKEN_HEADER]: token,
    },
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) {
    const err = await readErrorField(res);
    if (err.code === 'PROJECT_WORK_ORDER_ATTACHMENT_NOT_FOUND') {
      return { kind: 'notFound' };
    }
    return { kind: 'invalidLink' };
  }
  if (res.status === 429) return { kind: 'rateLimited' };
  if (res.status === 409) {
    const err = await readErrorField(res);
    return {
      kind: 'conflict',
      ...(err.code ? { code: err.code } : {}),
      message: err.message ?? 'Cannot remove attachment',
    };
  }
  if (!res.ok) throw await apiErrorFromResponse(res);
  const json: unknown = await res.json().catch(() => null);
  const parsed = zProjectWorkOrderPublicDeleteAttachmentResult.safeParse(json);
  if (!parsed.success) {
    return { kind: 'conflict', message: 'Invalid delete attachment response' };
  }
  return { kind: 'ok', id: parsed.data.id };
}

export type PublicWorkOrderSubmitResult =
  | { kind: 'ok'; result: ProjectWorkOrderPublicSubmitResult }
  | { kind: 'invalidLink' }
  | { kind: 'rateLimited' }
  | { kind: 'conflict'; code?: string; message: string }
  | { kind: 'validationError'; code?: string; message: string };

export async function submitPublicWorkOrder(
  rawToken: string,
  payload: Omit<ProjectWorkOrderPublicSubmitRequest, 'token'>,
  doFetch: typeof fetch = fetch,
): Promise<PublicWorkOrderSubmitResult> {
  const token = rawToken.trim();
  if (!PROJECT_WORK_ORDER_TOKEN_PATTERN.test(token)) {
    return { kind: 'invalidLink' };
  }
  const parsedInput = zProjectWorkOrderPublicSubmitRequest.safeParse(payload);
  if (!parsedInput.success) {
    return {
      kind: 'validationError',
      code: 'VALIDATION',
      message: parsedInput.error.issues[0]?.message ?? 'Invalid submission input',
    };
  }
  const res = await doFetch(apiUrl('/api/projects/work-order/submit'), {
    method: 'POST',
    credentials: 'omit',
    headers: {
      'content-type': 'application/json',
      [WORK_ORDER_TOKEN_HEADER]: token,
    },
    body: JSON.stringify(parsedInput.data),
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) return { kind: 'invalidLink' };
  if (res.status === 429) return { kind: 'rateLimited' };
  if (res.status === 409) {
    const err = await readErrorField(res);
    return {
      kind: 'conflict',
      ...(err.code ? { code: err.code } : {}),
      message: err.message ?? 'Work order is not accepting submissions',
    };
  }
  if (res.status === 400 || res.status === 422) {
    const err = await readErrorField(res);
    return {
      kind: 'validationError',
      ...(err.code ? { code: err.code } : {}),
      message: err.message ?? 'Invalid submission input',
    };
  }
  if (!res.ok) throw await apiErrorFromResponse(res);
  const json: unknown = await res.json().catch(() => null);
  const parsed = zProjectWorkOrderPublicSubmitResult.safeParse(json);
  if (!parsed.success) {
    return { kind: 'validationError', message: 'Invalid submission response' };
  }
  return { kind: 'ok', result: parsed.data };
}
