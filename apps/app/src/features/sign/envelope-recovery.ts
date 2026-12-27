// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for 1-click recovery of declined, expired, or voided eSign envelopes
// into a new editable draft (Wave 41D, Slice 125, #12293).
// Zero React imports, zero auto-sending, 100% AI-off parity, and strict enforcement of
// hr_contract and meeting_minutes confidentiality boundaries.
import { isConfidentialSignSourceKind } from '../../lib/sign-zalo-handoff.ts';

export const RECOVERABLE_ENVELOPE_STATUSES = ['declined', 'expired', 'voided'] as const;

export type RecoverableEnvelopeStatus = (typeof RECOVERABLE_ENVELOPE_STATUSES)[number];

export type EnvelopeRecoveryLocale = 'vi' | 'en';

export const RECOVERY_DRAFT_TITLE_MAX_LENGTH = 300;
const RECIPIENT_PREVIEW_LIMIT = 4;

const WRITER_ROLES: ReadonlySet<string> = new Set(['owner', 'admin', 'member']);
const RECOVERY_TITLE_SUFFIXES = [
  ' (Bản nháp mới)',
  ' (New draft)',
  ' (Bản sao)',
  ' (Copy)',
] as const;

export interface EnvelopeRecoverySignerLike {
  readonly id: string;
  readonly name: string;
  readonly email?: string | null | undefined;
  readonly roleLabel?: string | null | undefined;
  readonly signerRole: 'signer' | 'approver' | 'cc';
  readonly status: string;
  readonly declinedAt?: string | null | undefined;
  readonly declineReason?: string | null | undefined;
}

export interface EnvelopeRecoveryEligibilityInput {
  readonly status: string;
  readonly sourceKind: string;
  readonly role?: string | null | undefined;
  readonly userId?: string | null | undefined;
  readonly createdBy?: string | null | undefined;
  readonly canDuplicate?: boolean | undefined;
  readonly hasSourceDocument?: boolean | undefined;
  readonly sourceFileId?: string | null | undefined;
  readonly documentCount?: number | null | undefined;
  readonly isEnvelopeExpired?: boolean | undefined;
  readonly expiresAt?: string | null | undefined;
  readonly nowMs?: number | null | undefined;
}

export interface EnvelopeRecoveryContextInput {
  readonly status: string;
  readonly envelopeTitle: string;
  readonly documentCount?: number | null | undefined;
  readonly fieldCount?: number | null | undefined;
  readonly signers?: readonly EnvelopeRecoverySignerLike[] | undefined;
  readonly declinedAt?: string | null | undefined;
  readonly expiredAt?: string | null | undefined;
  readonly expiresAt?: string | null | undefined;
  readonly voidedAt?: string | null | undefined;
  readonly voidReason?: string | null | undefined;
  readonly isEnvelopeExpired?: boolean | undefined;
  readonly nowMs?: number | null | undefined;
}

export interface EnvelopeRecoveryContext {
  readonly stoppedReasonKind: RecoverableEnvelopeStatus;
  readonly stoppedAt: string | null;
  readonly declinedByName: string | null;
  readonly reasonText: string | null;
  readonly documentCount: number;
  readonly fieldCount: number;
  readonly recipientCount: number;
  readonly actionableSignerCount: number;
  readonly recipientPreviewNames: readonly string[];
  readonly extraRecipientCount: number;
}

export interface EnvelopeRecoveryDraftInputParams {
  readonly envelopeId: string;
  readonly title: string;
  readonly locale?: EnvelopeRecoveryLocale | undefined;
  readonly maxTitleLength?: number | undefined;
}

export interface EnvelopeRecoveryDraftInput {
  readonly envelopeId: string;
  readonly title: string;
  readonly autoSend: false;
}

function isPastExpiry(
  expiresAt: string | null | undefined,
  nowMs: number | null | undefined,
): boolean {
  if (!expiresAt) return false;
  const parsed = Date.parse(expiresAt);
  if (!Number.isFinite(parsed)) return false;
  const refNow = nowMs === undefined ? Date.now() : nowMs;
  if (refNow === null || !Number.isFinite(refNow)) return false;
  return parsed <= refNow;
}

export function resolveRecoverableStatus(input: {
  readonly status: string;
  readonly isEnvelopeExpired?: boolean | undefined;
  readonly expiresAt?: string | null | undefined;
  readonly nowMs?: number | null | undefined;
}): RecoverableEnvelopeStatus | null {
  if (input.status === 'declined' || input.status === 'expired' || input.status === 'voided') {
    return input.status;
  }
  if (
    (input.status === 'sent' || input.status === 'in_progress') &&
    (input.isEnvelopeExpired === true || isPastExpiry(input.expiresAt, input.nowMs))
  ) {
    return 'expired';
  }
  return null;
}

function hasUsableSourceDocument(input: EnvelopeRecoveryEligibilityInput): boolean {
  if (input.hasSourceDocument === false) return false;
  if (input.hasSourceDocument === true) return true;
  if (input.documentCount !== undefined && input.documentCount !== null) {
    return input.documentCount > 0 || Boolean(input.sourceFileId);
  }
  if (input.sourceFileId !== undefined) {
    return Boolean(input.sourceFileId);
  }
  return true;
}

function hasAuthorizedWriterAccess(input: EnvelopeRecoveryEligibilityInput): boolean {
  if (input.canDuplicate === false) return false;
  if (input.role !== undefined) {
    if (!input.role || !WRITER_ROLES.has(input.role)) {
      return false;
    }
  }
  return true;
}

/**
 * Determines whether a declined, expired, or voided envelope can be recovered as a new draft.
 * Strictly blocks confidential hr_contract and meeting_minutes envelopes (matching
 * sign.envelope.duplicate authorization boundaries), external_archived envelopes, viewer roles,
 * and envelopes without an unsealed source document.
 */
export function isEnvelopeRecoverable(input: EnvelopeRecoveryEligibilityInput): boolean {
  const recoverableStatus = resolveRecoverableStatus({
    status: input.status,
    isEnvelopeExpired: input.isEnvelopeExpired,
    expiresAt: input.expiresAt,
    nowMs: input.nowMs,
  });
  if (!recoverableStatus) return false;

  // Confidential HR contracts and meeting minutes cannot be duplicated into standalone drafts.
  if (isConfidentialSignSourceKind(input.sourceKind)) return false;
  if (input.sourceKind === 'external_archived') return false;

  if (!hasAuthorizedWriterAccess(input)) return false;
  if (!hasUsableSourceDocument(input)) return false;

  return true;
}

/**
 * Builds a deterministic recovery context summarizing why the previous envelope stopped
 * and what unsealed documents, fields, and recipients will carry forward into the new draft.
 */
export function buildRecoveryContext(
  input: EnvelopeRecoveryContextInput,
): EnvelopeRecoveryContext | null {
  const stoppedReasonKind = resolveRecoverableStatus({
    status: input.status,
    isEnvelopeExpired: input.isEnvelopeExpired,
    expiresAt: input.expiresAt,
    nowMs: input.nowMs,
  });
  if (!stoppedReasonKind) return null;

  const signers = input.signers ?? [];
  const declinedSigner = signers.find((signer) => signer.status === 'declined') ?? null;

  let stoppedAt: string | null = null;
  let declinedByName: string | null = null;
  let reasonText: string | null = null;

  if (stoppedReasonKind === 'declined') {
    stoppedAt = declinedSigner?.declinedAt ?? input.declinedAt ?? null;
    declinedByName = declinedSigner?.name.trim() || null;
    reasonText = declinedSigner?.declineReason?.trim() || null;
  } else if (stoppedReasonKind === 'expired') {
    stoppedAt = input.expiredAt ?? input.expiresAt ?? null;
  } else {
    stoppedAt = input.voidedAt ?? null;
    reasonText = input.voidReason?.trim() || null;
  }

  const recipientNames = signers
    .map((signer) => signer.name.trim())
    .filter((name) => name.length > 0);
  const recipientPreviewNames = recipientNames.slice(0, RECIPIENT_PREVIEW_LIMIT);
  const extraRecipientCount = Math.max(0, recipientNames.length - recipientPreviewNames.length);
  const actionableSignerCount = signers.filter((signer) => signer.signerRole !== 'cc').length;

  return {
    stoppedReasonKind,
    stoppedAt,
    declinedByName,
    reasonText,
    documentCount: Math.max(1, input.documentCount ?? 1),
    fieldCount: Math.max(0, input.fieldCount ?? 0),
    recipientCount: signers.length,
    actionableSignerCount,
    recipientPreviewNames,
    extraRecipientCount,
  };
}

function stripRepeatedRecoverySuffix(rawTitle: string): string {
  let current = rawTitle.trim();
  let changed = true;
  while (changed) {
    changed = false;
    for (const suffix of RECOVERY_TITLE_SUFFIXES) {
      if (current.length > suffix.length && current.endsWith(suffix)) {
        current = current.slice(0, -suffix.length).trim();
        changed = true;
      }
    }
  }
  return current;
}

/**
 * Builds the authorized sign.envelope.duplicate payload for 1-click recovery.
 * Always creates an editable draft (autoSend is strictly false).
 */
export function buildRecoveryDraftInput(
  params: EnvelopeRecoveryDraftInputParams,
): EnvelopeRecoveryDraftInput {
  const locale: EnvelopeRecoveryLocale = params.locale === 'en' ? 'en' : 'vi';
  const maxLen = Math.max(20, params.maxTitleLength ?? RECOVERY_DRAFT_TITLE_MAX_LENGTH);
  const suffix = locale === 'en' ? ' (New draft)' : ' (Bản nháp mới)';
  const fallbackBase = locale === 'en' ? 'Recovered envelope' : 'Hồ sơ khôi phục';

  const stripped = stripRepeatedRecoverySuffix(params.title);
  const baseTitle = stripped || fallbackBase;
  const maxBaseLen = Math.max(1, maxLen - suffix.length);
  const boundedBase = baseTitle.length > maxBaseLen ? baseTitle.slice(0, maxBaseLen).trimEnd() : baseTitle;

  return {
    envelopeId: params.envelopeId,
    title: `${boundedBase}${suffix}`,
    autoSend: false,
  };
}
