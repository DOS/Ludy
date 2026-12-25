// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic post-sign receipt model builder for external signers on /-/sign and /-/sign/d (#12135).
// Uses only public signing completion data; never accepts or exposes signing tokens, OTPs, or PINs.

export type PostSignReceiptLocale = 'vi' | 'en';

export type PostSignReceiptCompletionStage =
  | 'sealed'
  | 'all_signed_sealing'
  | 'waiting_other_parties';

export interface PostSignReceiptSignerEntry {
  readonly name: string;
  readonly roleLabel?: string | null | undefined;
  readonly signerRole?: 'signer' | 'approver' | undefined;
  readonly status: string;
  readonly signedAt?: string | null | undefined;
}

export type PostSignReceiptHashSource = 'server' | 'downloaded';

export interface PostSignReceiptInput {
  readonly title: string;
  readonly orgName?: string | null | undefined;
  readonly status: string;
  readonly signerRole?: 'signer' | 'approver' | 'cc' | undefined;
  readonly signerName?: string | null | undefined;
  readonly roleLabel?: string | null | undefined;
  readonly signedAt?: string | null | undefined;
  readonly completedAt?: string | null | undefined;
  readonly hasSealedPdf?: boolean | undefined;
  readonly hasCertificate?: boolean | undefined;
  readonly signers?: readonly PostSignReceiptSignerEntry[] | undefined;
  readonly hasCountersigner?: boolean | undefined;
  readonly countersignerRoleLabel?: string | null | undefined;
  readonly sealedSha256?: string | null | undefined;
  readonly sealedSha256Source?: PostSignReceiptHashSource | undefined;
}

export type PostSignReceiptTimestampKind = 'signer_signed_at' | 'envelope_completed_at' | null;

export interface PostSignReceiptModel {
  readonly documentTitle: string;
  readonly orgName: string | null;
  readonly signerName: string | null;
  readonly signerRole: 'signer' | 'approver';
  readonly roleLabel: string | null;
  readonly signedAtIso: string | null;
  readonly completedAtIso: string | null;
  readonly timestampIso: string | null;
  readonly timestampKind: PostSignReceiptTimestampKind;
  readonly completionStage: PostSignReceiptCompletionStage;
  readonly isMultiParty: boolean;
  readonly totalParties: number | null;
  readonly signedParties: number | null;
  readonly remainingParties: number | null;
  readonly hasSealedPdf: boolean;
  readonly hasCertificate: boolean;
  readonly countersignerRoleLabel: string | null;
  readonly verificationSha256: string | null;
  readonly verificationSha256Source: PostSignReceiptHashSource;
}

export interface DirectHandoffReceiptMeta {
  readonly hasCountersigner: boolean;
  readonly countersignerRoleLabel: string | null;
}

const DIRECT_HANDOFF_META_KEY = 'ludy_sign_direct_receipt_meta';

/** Store non-secret countersigner metadata across the /-/sign/d -> /-/sign handoff. Never stores tokens, OTPs, or PII. */
export function rememberDirectHandoffReceiptMeta(meta: {
  readonly hasCountersigner?: boolean | undefined;
  readonly countersignerRoleLabel?: string | null | undefined;
}): void {
  if (typeof window === 'undefined') return;
  try {
    if (!meta.hasCountersigner) {
      window.sessionStorage.removeItem(DIRECT_HANDOFF_META_KEY);
      return;
    }
    const payload: DirectHandoffReceiptMeta = {
      hasCountersigner: true,
      countersignerRoleLabel: sanitizeReceiptText(meta.countersignerRoleLabel),
    };
    window.sessionStorage.setItem(DIRECT_HANDOFF_META_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage unavailability in private browsing or restricted iframes.
  }
}

/** Read and clear non-secret direct-link countersigner metadata once on /-/sign post-submit. */
export function consumeDirectHandoffReceiptMeta(): DirectHandoffReceiptMeta | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(DIRECT_HANDOFF_META_KEY);
    window.sessionStorage.removeItem(DIRECT_HANDOFF_META_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const obj = parsed as Record<string, unknown>;
    if (obj.hasCountersigner !== true) return null;
    return {
      hasCountersigner: true,
      countersignerRoleLabel: sanitizeReceiptText(
        typeof obj.countersignerRoleLabel === 'string' ? obj.countersignerRoleLabel : null,
      ),
    };
  } catch {
    return null;
  }
}

/** Clear any pending direct-link countersigner metadata when switching tokens or leaving a ceremony. */
export function clearDirectHandoffReceiptMeta(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(DIRECT_HANDOFF_META_KEY);
  } catch {
    // Ignore storage unavailability.
  }
}

const TERMINAL_NON_WAITING_STATUSES = new Set(['signed', 'declined', 'voided', 'expired']);
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;

/** Trim and normalize an optional display string without altering user-visible content. */
export function sanitizeReceiptText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Validate and normalize a 64-character hex SHA-256 verification digest. Never accepts tokens or arbitrary text. */
export function sanitizeVerificationSha256(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!SHA256_HEX_PATTERN.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

/** Format an ISO completion timestamp in Asia/Ho_Chi_Minh timezone for VI or EN receipt display. */
export function formatPostSignReceiptTimestamp(
  iso: string | null | undefined,
  locale: PostSignReceiptLocale,
): string | null {
  if (typeof iso !== 'string' || !iso.trim()) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  return new Intl.DateTimeFormat(locale === 'vi' ? 'vi-VN' : 'en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(parsed);
}

/**
 * Build a deterministic, secret-free post-sign receipt view model from existing public signing response data.
 * Distinguishes sealed completion, all-signed sealing-in-progress, and multi-party partial completion.
 */
export function buildPostSignReceiptModel(input: PostSignReceiptInput): PostSignReceiptModel {
  const documentTitle = sanitizeReceiptText(input.title) ?? '';
  const orgName = sanitizeReceiptText(input.orgName);
  const signerName = sanitizeReceiptText(input.signerName);
  const roleLabel = sanitizeReceiptText(input.roleLabel);
  const countersignerRoleLabel = sanitizeReceiptText(input.countersignerRoleLabel);
  const signerRole: 'signer' | 'approver' = input.signerRole === 'approver' ? 'approver' : 'signer';
  const hasSealedPdf = input.hasSealedPdf === true;
  const hasCertificate = input.hasCertificate === true;
  const normalizedStatus = typeof input.status === 'string' ? input.status.trim().toLowerCase() : '';

  const signers = Array.isArray(input.signers) ? input.signers : [];
  let totalParties: number | null = null;
  let signedParties: number | null = null;
  let remainingParties: number | null = null;

  if (signers.length > 0) {
    totalParties = signers.length;
    signedParties = signers.filter((entry) => entry.status === 'signed').length;
    remainingParties = signers.filter((entry) => !TERMINAL_NON_WAITING_STATUSES.has(entry.status)).length;
  } else if (normalizedStatus === 'completed' || hasSealedPdf || hasCertificate) {
    totalParties = 1;
    signedParties = 1;
    remainingParties = 0;
  } else if (input.hasCountersigner === true) {
    totalParties = 2;
    signedParties = 1;
    remainingParties = 1;
  }

  let completionStage: PostSignReceiptCompletionStage;
  if (hasSealedPdf || hasCertificate) {
    completionStage = 'sealed';
  } else if (normalizedStatus === 'completed' && (remainingParties === null || remainingParties === 0)) {
    completionStage = 'all_signed_sealing';
  } else {
    completionStage = 'waiting_other_parties';
  }

  const isMultiParty =
    signers.length > 1 ||
    completionStage === 'waiting_other_parties' ||
    input.hasCountersigner === true;

  const signedAtIso =
    typeof input.signedAt === 'string' && !Number.isNaN(new Date(input.signedAt).getTime())
      ? input.signedAt
      : null;

  const completedAtIso =
    typeof input.completedAt === 'string' && !Number.isNaN(new Date(input.completedAt).getTime())
      ? input.completedAt
      : null;

  const timestampIso = signedAtIso ?? completedAtIso;
  const timestampKind: PostSignReceiptTimestampKind = signedAtIso
    ? 'signer_signed_at'
    : completedAtIso
      ? 'envelope_completed_at'
      : null;

  return {
    documentTitle,
    orgName,
    signerName,
    signerRole,
    roleLabel,
    signedAtIso,
    completedAtIso,
    timestampIso,
    timestampKind,
    completionStage,
    isMultiParty,
    totalParties,
    signedParties,
    remainingParties,
    hasSealedPdf,
    hasCertificate,
    countersignerRoleLabel,
    verificationSha256: sanitizeVerificationSha256(input.sealedSha256),
    verificationSha256Source: input.sealedSha256Source === 'downloaded' ? 'downloaded' : 'server',
  };
}
