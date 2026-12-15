// SPDX-License-Identifier: AGPL-3.0-only
// Pure state, validation, readiness, and routing helpers for the calm 2-step eSign setup wizard (Slice 88, #8764).
import { SIGN_MAX_PACKET_DOCS, SIGN_MAX_SIGNERS } from '@ludy/kernel-contract';
import type { SignDocxConvertCompletedResult } from './sign-api.ts';
import type { SignDeliveryMode, SignRoutingMode, SignSignerRole } from './sign-fields.ts';

export const SETUP_MAX_EXTRA_DOCS = SIGN_MAX_PACKET_DOCS - 1;
export const SETUP_MAX_RECIPIENTS = SIGN_MAX_SIGNERS;

export function canAddSetupExtraDoc(additionalDocCount: number): boolean {
  return additionalDocCount < SETUP_MAX_EXTRA_DOCS;
}

export function canAddSetupRecipient(recipientCount: number): boolean {
  return recipientCount < SETUP_MAX_RECIPIENTS;
}

export function isSetupRecipientsDirty(
  recipients: readonly SetupRecipientDraft[],
  initialSelfDraft: SetupRecipientDraft | null,
): boolean {
  if (
    initialSelfDraft &&
    recipients.length === 1 &&
    recipients[0]?.isSelf &&
    recipients[0].name === initialSelfDraft.name &&
    recipients[0].email === initialSelfDraft.email &&
    recipients[0].phone === initialSelfDraft.phone
  ) {
    return false;
  }
  return recipients.some(isRecipientDraftPopulated);
}

export const SETUP_ACCORDION_SECTIONS = ['documents', 'recipients', 'message'] as const;
export type SetupAccordionSection = (typeof SETUP_ACCORDION_SECTIONS)[number];

export const SETUP_REMINDER_PRESETS = ['smart', 'off'] as const;
export type SetupReminderPreset = (typeof SETUP_REMINDER_PRESETS)[number];

export interface SetupCurrentUser {
  userId?: string | null | undefined;
  displayName?: string | null | undefined;
  email?: string | null | undefined;
}

export interface SetupRecipientDraft {
  localId: string;
  name: string;
  email: string;
  phone: string;
  signerRole: SignSignerRole;
  deliveryMode: SignDeliveryMode;
  routingOrder: number;
  requireEmailOtp: boolean;
  isSelf: boolean;
}

export interface SetupAdditionalDocument {
  localId: string;
  file: File;
  kind: 'pdf' | 'docx';
  status: 'idle' | 'converting' | 'ready' | 'error';
  converted: SignDocxConvertCompletedResult | null;
  error: string | null;
}

export type SetupRecipientValidationError = 'name_required' | 'email_required' | 'invalid_email';

export type SetupReadinessHintKind =
  | 'docx_converting'
  | 'add_document'
  | 'add_signer_or_self'
  | 'self_sign_ready'
  | 'multi_signer_ready';

export interface SetupReadinessSuggestion {
  kind: SetupReadinessHintKind;
  documentCount: number;
  recipientCount: number;
  selfSignMode: boolean;
  readyForStudio: boolean;
}

export function buildEnvelopePrepareStudioHref(slug: string, envelopeId: string): string {
  return `/${encodeURIComponent(slug)}/sign/envelopes/${encodeURIComponent(envelopeId)}?studio=1`;
}

export function stripSignFileExtension(filename: string): string {
  const cleaned = filename.replace(/\.(pdf|docx)$/i, '').trim();
  return cleaned || filename;
}

export function formatSetupFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function isBasicEmail(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 320) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
}

export function deriveCurrentUserDisplayName(
  user: SetupCurrentUser | null | undefined,
  fallbackName: string,
): string {
  const explicit = user?.displayName?.trim();
  if (explicit) return explicit;
  const email = user?.email?.trim();
  if (email) {
    const localPart = email.split('@')[0]?.trim();
    if (localPart) return localPart;
  }
  return fallbackName;
}

export function createSelfSignDraft(
  user: SetupCurrentUser | null | undefined,
  fallbackName: string,
  localId = 'self-signer',
): SetupRecipientDraft {
  const email = user?.email?.trim() ?? '';
  return {
    localId,
    name: deriveCurrentUserDisplayName(user, fallbackName),
    email: isBasicEmail(email) ? email : '',
    phone: '',
    signerRole: 'signer',
    deliveryMode: 'link',
    routingOrder: 1,
    requireEmailOtp: false,
    isSelf: true,
  };
}

export function createEmptyRecipientDraft(routingOrder: number, localId: string): SetupRecipientDraft {
  return {
    localId,
    name: '',
    email: '',
    phone: '',
    signerRole: 'signer',
    deliveryMode: 'link',
    routingOrder: Math.max(1, Math.trunc(routingOrder)),
    requireEmailOtp: false,
    isSelf: false,
  };
}

export function normalizeSetupRecipients(
  recipients: readonly SetupRecipientDraft[],
  routingMode: SignRoutingMode,
): SetupRecipientDraft[] {
  return recipients.map((recipient, index) => ({
    ...recipient,
    routingOrder: routingMode === 'sequential' ? index + 1 : 1,
  }));
}

export function reorderSetupRecipient(
  recipients: readonly SetupRecipientDraft[],
  localId: string,
  direction: 'up' | 'down',
  routingMode: SignRoutingMode,
): SetupRecipientDraft[] {
  const index = recipients.findIndex((item) => item.localId === localId);
  if (index < 0) return [...recipients];
  const targetIndex = direction === 'up' ? index - 1 : index + 1;
  if (targetIndex < 0 || targetIndex >= recipients.length) return [...recipients];
  const next = [...recipients];
  const current = next[index];
  const swap = next[targetIndex];
  if (!current || !swap) return [...recipients];
  next[index] = swap;
  next[targetIndex] = current;
  return normalizeSetupRecipients(next, routingMode);
}

export function isRecipientDraftPopulated(recipient: SetupRecipientDraft): boolean {
  return Boolean(recipient.name.trim() || recipient.email.trim() || recipient.phone.trim());
}

export function validateSetupRecipient(recipient: SetupRecipientDraft): SetupRecipientValidationError | null {
  if (!recipient.name.trim()) return 'name_required';
  const email = recipient.email.trim();
  if (recipient.deliveryMode === 'email') {
    if (!email) return 'email_required';
    if (!isBasicEmail(email)) return 'invalid_email';
  } else if (email && !isBasicEmail(email)) {
    return 'invalid_email';
  }
  return null;
}

export function computeSetupReadinessSuggestion(input: {
  hasPrimaryFile: boolean;
  additionalFileCount: number;
  anyDocxConverting: boolean;
  selfSignMode: boolean;
  recipients: readonly SetupRecipientDraft[];
}): SetupReadinessSuggestion {
  const documentCount = (input.hasPrimaryFile ? 1 : 0) + Math.max(0, input.additionalFileCount);
  const populatedRecipients = input.recipients.filter(isRecipientDraftPopulated);
  const recipientCount = populatedRecipients.length;

  if (input.anyDocxConverting) {
    return {
      kind: 'docx_converting',
      documentCount,
      recipientCount,
      selfSignMode: input.selfSignMode,
      readyForStudio: false,
    };
  }
  if (!input.hasPrimaryFile) {
    return {
      kind: 'add_document',
      documentCount,
      recipientCount,
      selfSignMode: input.selfSignMode,
      readyForStudio: false,
    };
  }
  if (input.selfSignMode) {
    return {
      kind: 'self_sign_ready',
      documentCount,
      recipientCount: Math.max(1, recipientCount),
      selfSignMode: true,
      readyForStudio: true,
    };
  }
  if (recipientCount === 0) {
    return {
      kind: 'add_signer_or_self',
      documentCount,
      recipientCount: 0,
      selfSignMode: false,
      readyForStudio: true,
    };
  }
  return {
    kind: 'multi_signer_ready',
    documentCount,
    recipientCount,
    selfSignMode: false,
    readyForStudio: true,
  };
}

export function shouldOpenPrepareStudio(input: {
  studioRequested: boolean;
  selfSignMode: boolean;
  populatedRecipientCount: number;
}): boolean {
  return input.studioRequested || input.selfSignMode || input.populatedRecipientCount > 0;
}
