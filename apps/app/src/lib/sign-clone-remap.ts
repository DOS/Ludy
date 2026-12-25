// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for cloning a contract envelope with counterparty recipient swaps (#8070, Slice 54).
import { isServerRefusal } from '@ludy/client';
import {
  SIGN_MAX_SIGNERS,
  type SignFieldCondition,
  type SignFieldFormula,
  type SignFieldValidation,
  type SignPricingTableConfig,
} from '@ludy/kernel-contract';
import type { SignDeliveryMode, SignFieldType } from './sign-fields.ts';

export interface SignCloneFieldLike {
  documentId?: string | null | undefined;
  signerId: string;
  fieldKey?: string | null | undefined;
  fieldType: SignFieldType;
  pageNumber: number;
  xNorm: number;
  yNorm: number;
  wNorm: number;
  hNorm: number;
  label?: string | null | undefined;
  required: boolean;
  proposedByAi: boolean;
  fontSizePt?: number | null | undefined;
  options?: string[] | SignPricingTableConfig | null | undefined;
  condition?: SignFieldCondition | null | undefined;
  formula?: SignFieldFormula | null | undefined;
  validation?: SignFieldValidation | null | undefined;
}

interface SignCloneFieldInput {
  documentId?: string | null;
  signerId: string;
  fieldKey?: string | null;
  fieldType: SignFieldType;
  pageNumber: number;
  xNorm: number;
  yNorm: number;
  wNorm: number;
  hNorm: number;
  label?: string;
  required: boolean;
  proposedByAi: boolean;
  fontSizePt?: number;
  options?: string[] | SignPricingTableConfig | null;
  condition?: SignFieldCondition | null;
  formula?: SignFieldFormula | null;
  validation?: SignFieldValidation | null;
}

interface CloneSignerLike {
  id: string;
  routingOrder: number;
  signerRole?: string | undefined;
  name?: string | undefined;
  email?: string | null | undefined;
  phone?: string | null | undefined;
  roleLabel?: string | null | undefined;
}

export interface CloneSignerOverride {
  signerId: string;
  replace: boolean;
  name: string;
  email: string;
  phone: string;
  deliveryMode: SignDeliveryMode;
  requireEmailOtp: boolean;
}

type CloneRecipientErrorCode = 'name_required' | 'email_required' | 'email_invalid';

export interface CloneRecipientValidationIssue {
  signerId: string;
  field: 'name' | 'email';
  code: CloneRecipientErrorCode;
}

const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isValidCloneEmail(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 254 && SIMPLE_EMAIL_RE.test(trimmed);
}

/**
 * Remaps all fields owned by `oldSignerId` to `newSignerId` while preserving
 * every layout, document, logic, formula, choice, and pricing property.
 */
export function remapClonedFieldsForSignerSwap(
  fields: readonly SignCloneFieldLike[],
  oldSignerId: string,
  newSignerId: string,
): SignCloneFieldInput[] {
  return fields.map((field) => {
    const label = field.label?.trim();
    const fieldKey = field.fieldKey?.trim();
    const out: SignCloneFieldInput = {
      signerId: field.signerId === oldSignerId ? newSignerId : field.signerId,
      fieldType: field.fieldType,
      pageNumber: field.pageNumber,
      xNorm: field.xNorm,
      yNorm: field.yNorm,
      wNorm: field.wNorm,
      hNorm: field.hNorm,
      required: field.required,
      proposedByAi: field.proposedByAi,
    };
    if (field.documentId !== undefined && field.documentId !== null) {
      out.documentId = field.documentId;
    }
    if (fieldKey) {
      out.fieldKey = fieldKey;
    }
    if (label) {
      out.label = label;
    }
    if (field.fontSizePt !== undefined && field.fontSizePt !== null) {
      out.fontSizePt = field.fontSizePt;
    }
    if (field.options !== undefined && field.options !== null) {
      out.options = Array.isArray(field.options) ? [...field.options] : field.options;
    }
    if (field.condition !== undefined) {
      out.condition = field.condition;
    }
    if (field.formula !== undefined) {
      out.formula = field.formula;
    }
    if (field.validation !== undefined) {
      out.validation = field.validation;
    }
    return out;
  });
}

/**
 * Validates recipient override inputs before executing the clone-and-swap flow.
 * Checks non-empty name and valid email when deliveryMode is 'email' or requireEmailOtp is set.
 */
export function validateCloneRecipients(
  overrides: Readonly<Record<string, CloneSignerOverride>>,
  signers: readonly Pick<CloneSignerLike, 'id'>[],
): CloneRecipientValidationIssue[] {
  const issues: CloneRecipientValidationIssue[] = [];
  for (const signer of signers) {
    const override = overrides[signer.id];
    if (!override || !override.replace) continue;
    if (!override.name.trim()) {
      issues.push({ signerId: signer.id, field: 'name', code: 'name_required' });
    }
    const email = override.email.trim();
    const needsEmail = override.deliveryMode === 'email' || override.requireEmailOtp;
    if (needsEmail && !email) {
      issues.push({ signerId: signer.id, field: 'email', code: 'email_required' });
    } else if (email && !isValidCloneEmail(email)) {
      issues.push({ signerId: signer.id, field: 'email', code: 'email_invalid' });
    }
  }
  return issues;
}

/**
 * Because 1-by-1 signer swap adds the new signer BEFORE removing the old signer
 * (to avoid Postgres cascade-deleting the signer's fields), the envelope must have
 * strictly fewer than `maxSigners` signers before starting a swap.
 */
export function canSwapWithinSignerLimit(
  currentSignerCount: number,
  maxSigners: number = SIGN_MAX_SIGNERS,
): boolean {
  return (
    Number.isInteger(currentSignerCount) &&
    Number.isInteger(maxSigners) &&
    currentSignerCount >= 0 &&
    maxSigners > 0 &&
    currentSignerCount < maxSigners
  );
}

function signerIdentityKey(signer: CloneSignerLike): string {
  return [
    String(signer.routingOrder),
    signer.signerRole ?? '',
    (signer.name ?? '').trim(),
    (signer.email ?? '').trim().toLowerCase(),
    (signer.phone ?? '').trim(),
  ].join('\u0000');
}

function hasSignerIdentityFields(signer: CloneSignerLike): boolean {
  return (
    signer.signerRole !== undefined ||
    signer.name !== undefined ||
    signer.email !== undefined ||
    signer.phone !== undefined
  );
}

function normalizedRoleLabel(signer: CloneSignerLike): string {
  return (signer.roleLabel ?? '').trim();
}

/**
 * Maps an original signer ID to its cloned counterpart in the duplicated envelope.
 *
 * Fails closed (returns null) whenever the mapping is not provably unique, so
 * signature fields are never moved to the wrong person (#8113):
 * - A signer with identity fields matches only the single cloned signer with the
 *   same identity tuple (routingOrder, role, name, email, phone), and only when no
 *   other source signer shares that tuple. When the tuple is shared on either
 *   side, a role label unique on both sides may break the tie; otherwise null. A missing identity match (for example the signer was
 *   removed concurrently) is null too, never a positional guess.
 * - A signer without identity fields matches by routingOrder only when it is the
 *   sole original signer in that routing step and exactly one cloned signer
 *   (not yet matched) sits in the same step.
 */
export function matchClonedSignerId(
  originalSigners: readonly CloneSignerLike[],
  clonedSigners: readonly CloneSignerLike[],
  originalSignerId: string,
  excludedClonedIds?: ReadonlySet<string>,
): string | null {
  const orig = originalSigners.find((s) => s.id === originalSignerId);
  if (!orig) return null;
  const available = clonedSigners.filter((candidate) => !excludedClonedIds?.has(candidate.id));

  if (hasSignerIdentityFields(orig)) {
    const targetKey = signerIdentityKey(orig);
    const identityMatches = available.filter(
      (candidate) =>
        hasSignerIdentityFields(candidate) && signerIdentityKey(candidate) === targetKey,
    );
    const sameKeyOriginals = originalSigners.filter(
      (s) => hasSignerIdentityFields(s) && signerIdentityKey(s) === targetKey,
    );
    if (sameKeyOriginals.length === 1 && identityMatches.length === 1) {
      return identityMatches[0]?.id ?? null;
    }
    // The identity tuple is shared on either side: only a role label that is
    // unique on BOTH sides may break the tie, even when a single clone is left
    // (the other source signer may have been removed concurrently).
    const targetLabel = normalizedRoleLabel(orig);
    const labelMatches = identityMatches.filter(
      (candidate) => normalizedRoleLabel(candidate) === targetLabel,
    );
    const sameLabelOriginals = sameKeyOriginals.filter(
      (s) => normalizedRoleLabel(s) === targetLabel,
    );
    if (labelMatches.length === 1 && sameLabelOriginals.length === 1) {
      return labelMatches[0]?.id ?? null;
    }
    return null;
  }

  const sameStepOriginals = originalSigners.filter((s) => s.routingOrder === orig.routingOrder);
  if (sameStepOriginals.length !== 1) return null;
  const sameStepClones = available.filter((s) => s.routingOrder === orig.routingOrder);
  if (sameStepClones.length !== 1) return null;
  return sameStepClones[0]?.id ?? null;
}

interface CloneSwapFieldOwner {
  signerId: string;
}

export interface CloneSignerSwapApi {
  setFields: (envelopeId: string, fields: SignCloneFieldInput[]) => Promise<unknown>;
  removeSigner: (
    envelopeId: string,
    signerId: string,
    options?: { onlyIfNoFields?: boolean },
  ) => Promise<unknown>;
  getEnvelope: (
    envelopeId: string,
  ) => Promise<{ fields: readonly CloneSwapFieldOwner[] }>;
}

export interface CloneSignerSwapInput {
  api: CloneSignerSwapApi;
  envelopeId: string;
  oldClonedSignerId: string;
  currentFields: readonly SignCloneFieldLike[];
  addNewSigner: () => Promise<{ signerId: string }>;
}

/**
 * Swaps one cloned signer for a new recipient: add the new signer, move the old
 * signer's fields to it, then remove the old signer. Fields are persisted before
 * the removal because Postgres cascades field deletion when a signer is removed.
 *
 * When `setFields` is refused by the server (HTTP 4xx) after the new signer was
 * added, the new signer is rolled back best effort so the draft does not keep a
 * duplicate signer with no fields (#8113). The rollback first re-reads the draft
 * and skips the removal when the new signer owns fields or the re-read fails. A
 * network error or 5xx leaves the outcome unknown, so the new signer is kept
 * rather than risk deleting moved fields. The original error is always rethrown
 * so the caller reports the partial clone.
 *
 * Returns the field list as it stands after the swap.
 */
export async function swapClonedSigner({
  api,
  envelopeId,
  oldClonedSignerId,
  currentFields,
  addNewSigner,
}: CloneSignerSwapInput): Promise<readonly SignCloneFieldLike[]> {
  const added = await addNewSigner();
  let nextFields: readonly SignCloneFieldLike[] = currentFields;

  if (currentFields.some((field) => field.signerId === oldClonedSignerId)) {
    const remapped = remapClonedFieldsForSignerSwap(
      currentFields,
      oldClonedSignerId,
      added.signerId,
    );
    try {
      await api.setFields(envelopeId, remapped);
    } catch (err) {
      // Roll back only on a definite refusal (HTTP 4xx): the command's
      // transaction rolled back, so the new signer owns no fields. On a network
      // error or 5xx the write may still land after we look, and removing the
      // new signer would cascade-delete the moved fields, so it is kept.
      if (isServerRefusal(err)) {
        await rollbackAddedSigner(api, envelopeId, added.signerId);
      }
      throw err;
    }
    nextFields = remapped;
  }

  // If this removal fails the draft keeps the old signer with no fields next to
  // the new one; the error is rethrown and the caller reports the partial clone.
  await api.removeSigner(envelopeId, oldClonedSignerId);
  return nextFields;
}

async function rollbackAddedSigner(
  api: CloneSignerSwapApi,
  envelopeId: string,
  addedSignerId: string,
): Promise<void> {
  try {
    const fresh = await api.getEnvelope(envelopeId);
    if (fresh.fields.some((field) => field.signerId === addedSignerId)) return;
    await api.removeSigner(envelopeId, addedSignerId, { onlyIfNoFields: true });
  } catch {
    // Best effort: the caller still reports the partial clone warning.
  }
}
