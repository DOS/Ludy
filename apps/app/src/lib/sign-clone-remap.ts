// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for cloning a contract envelope with counterparty recipient swaps (#8070, Slice 54).
import {
  SIGN_MAX_SIGNERS,
  type SignFieldCondition,
  type SignFieldFormula,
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
}

interface CloneSignerLike {
  id: string;
  routingOrder: number;
  signerRole?: string | undefined;
  name?: string | undefined;
  email?: string | null | undefined;
  phone?: string | null | undefined;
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

/**
 * Maps an original signer ID to its cloned counterpart in the duplicated envelope.
 * Matches first by copied identity tuple (routingOrder, role, name, email, phone)
 * so parallel signers sharing a routingOrder are matched accurately even when
 * Postgres returns them in arbitrary UUID order, then falls back to sorted
 * (routingOrder, index) order.
 */
export function matchClonedSignerId(
  originalSigners: readonly CloneSignerLike[],
  clonedSigners: readonly CloneSignerLike[],
  originalSignerId: string,
  excludedClonedIds?: ReadonlySet<string>,
): string | null {
  const orig = originalSigners.find((s) => s.id === originalSignerId);
  if (!orig) return null;

  if (hasSignerIdentityFields(orig)) {
    const targetKey = signerIdentityKey(orig);
    const exactMatch = clonedSigners.find(
      (candidate) =>
        !excludedClonedIds?.has(candidate.id) &&
        hasSignerIdentityFields(candidate) &&
        signerIdentityKey(candidate) === targetKey,
    );
    if (exactMatch) return exactMatch.id;
  }

  const sortStable = (list: readonly CloneSignerLike[]) =>
    list
      .map((item, idx) => ({ item, idx }))
      .sort((a, b) => a.item.routingOrder - b.item.routingOrder || a.idx - b.idx)
      .map((entry) => entry.item);

  const sortedOrig = sortStable(originalSigners);
  const sortedCloned = sortStable(clonedSigners);
  const origIndex = sortedOrig.findIndex((s) => s.id === originalSignerId);
  if (origIndex < 0 || origIndex >= sortedCloned.length) return null;
  const fallback = sortedCloned[origIndex];
  if (!fallback || excludedClonedIds?.has(fallback.id)) return null;
  return fallback.id;
}
