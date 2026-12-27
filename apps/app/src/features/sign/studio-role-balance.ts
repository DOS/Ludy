// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic Role Color Legend & Per-Signer Field Balance helper for eSign Prepare Studio (#12409).
// Computes per-recipient color index, placed field counts, required signature/input counts, first jump target,
// and zero-field warning flags strictly for signer roles (never false-warning on approver or cc roles).
// Zero AI calls: works 100% deterministically with AI off alongside optional Vy field proposals.
import type { SignFieldType, SignSignerRole } from '../../lib/sign-fields.ts';

export interface StudioRoleBalanceSignerInput {
  readonly id: string;
  readonly name: string;
  readonly signerRole: SignSignerRole | string;
  readonly routingOrder?: number | undefined;
  readonly roleLabel?: string | null | undefined;
}

export interface StudioRoleBalanceFieldInput {
  readonly localId: string;
  readonly signerId: string;
  readonly fieldType: SignFieldType | string;
  readonly pageNumber: number;
  readonly required?: boolean | undefined;
  readonly xNorm?: number | undefined;
  readonly yNorm?: number | undefined;
  readonly documentId?: string | null | undefined;
  readonly docIndex?: number | undefined;
}

export interface ComputeStudioRoleBalanceInput {
  readonly signers: readonly StudioRoleBalanceSignerInput[];
  readonly fields: readonly StudioRoleBalanceFieldInput[];
  /** Optional subset of fields on the currently visible document in a multi-doc packet. */
  readonly activeDocFields?: readonly StudioRoleBalanceFieldInput[] | undefined;
}

export interface StudioRoleBalanceEntry {
  readonly signerId: string;
  readonly name: string;
  readonly signerRole: SignSignerRole;
  readonly routingOrder: number;
  readonly roleLabel: string | null;
  readonly colorIndex: number;
  readonly canReceiveFields: boolean;
  readonly totalFields: number;
  readonly requiredFields: number;
  readonly signatureFields: number;
  readonly hasZeroFieldWarning: boolean;
  readonly firstFieldId: string | null;
  readonly firstFieldPage: number | null;
  readonly firstFieldDocumentId: string | null;
  readonly firstFieldDocIndex: number | null;
  readonly firstFieldOnActiveDoc: boolean;
}

export interface StudioRoleBalanceSummary {
  readonly entries: readonly StudioRoleBalanceEntry[];
  readonly assignableEntries: readonly StudioRoleBalanceEntry[];
  readonly ccEntries: readonly StudioRoleBalanceEntry[];
  readonly warningSignerIds: readonly string[];
  readonly warningCount: number;
  readonly totalPlacedFields: number;
  readonly allSignersCovered: boolean;
}

export function normalizeStudioSignerRole(raw: string | null | undefined): SignSignerRole {
  if (raw === 'approver') return 'approver';
  if (raw === 'cc') return 'cc';
  return 'signer';
}

export function isSignatureBoxFieldType(fieldType: string): boolean {
  return fieldType === 'signature' || fieldType === 'stamp';
}

/**
 * Determines whether a placed field counts as a required signature or signer-input field.
 * Computed formula fields are read-only outputs rather than signer input boxes.
 */
export function isRequiredSignerInputField(
  field: Pick<StudioRoleBalanceFieldInput, 'fieldType' | 'required'>,
): boolean {
  if (field.required === false) return false;
  if (field.fieldType === 'formula') return false;
  return true;
}

function normalizeDisplayName(raw: string | null | undefined, index: number): string {
  const trimmed = (raw ?? '').trim();
  return trimmed.length > 0 ? trimmed : `#${index + 1}`;
}

function normalizePageNumber(pageNumber: number): number {
  if (!Number.isFinite(pageNumber) || pageNumber < 1) return 1;
  return Math.floor(pageNumber);
}

function normalizeDocIndex(docIndex: number | undefined): number {
  if (docIndex === undefined || !Number.isFinite(docIndex) || docIndex < 1) return 1;
  return Math.floor(docIndex);
}

function normalizeCoord(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0;
  return value;
}

/**
 * Deterministic reading-order comparator for jumping to a recipient's first placed field:
 * document index ASC, page number ASC, top-to-bottom (yNorm ASC), left-to-right (xNorm ASC), localId ASC.
 */
export function compareStudioFieldsForJump(
  a: StudioRoleBalanceFieldInput,
  b: StudioRoleBalanceFieldInput,
): number {
  const docDiff = normalizeDocIndex(a.docIndex) - normalizeDocIndex(b.docIndex);
  if (docDiff !== 0) return docDiff;

  if (a.documentId && b.documentId && a.documentId !== b.documentId) {
    return a.documentId.localeCompare(b.documentId);
  }

  const pageDiff = normalizePageNumber(a.pageNumber) - normalizePageNumber(b.pageNumber);
  if (pageDiff !== 0) return pageDiff;

  const yDiff = normalizeCoord(a.yNorm) - normalizeCoord(b.yNorm);
  if (yDiff !== 0) return yDiff;

  const xDiff = normalizeCoord(a.xNorm) - normalizeCoord(b.xNorm);
  if (xDiff !== 0) return xDiff;

  return a.localId.localeCompare(b.localId);
}

interface SignerFieldAccumulator {
  totalFields: number;
  requiredFields: number;
  signatureFields: number;
  firstField: StudioRoleBalanceFieldInput | null;
}

function pickEarlierField(
  current: StudioRoleBalanceFieldInput | null,
  candidate: StudioRoleBalanceFieldInput,
): StudioRoleBalanceFieldInput {
  if (!current) return candidate;
  return compareStudioFieldsForJump(candidate, current) < 0 ? candidate : current;
}

export function computeStudioRoleBalance(
  input: ComputeStudioRoleBalanceInput,
): StudioRoleBalanceSummary {
  const statsBySigner = new Map<string, SignerFieldAccumulator>();
  for (const field of input.fields) {
    let acc = statsBySigner.get(field.signerId);
    if (!acc) {
      acc = {
        totalFields: 0,
        requiredFields: 0,
        signatureFields: 0,
        firstField: null,
      };
      statsBySigner.set(field.signerId, acc);
    }
    acc.totalFields += 1;
    if (isRequiredSignerInputField(field)) {
      acc.requiredFields += 1;
    }
    if (isSignatureBoxFieldType(field.fieldType)) {
      acc.signatureFields += 1;
    }
    acc.firstField = pickEarlierField(acc.firstField, field);
  }

  let firstActiveDocFieldBySigner: Map<string, StudioRoleBalanceFieldInput> | null = null;
  if (input.activeDocFields !== undefined) {
    firstActiveDocFieldBySigner = new Map<string, StudioRoleBalanceFieldInput>();
    for (const field of input.activeDocFields) {
      const prev = firstActiveDocFieldBySigner.get(field.signerId) ?? null;
      firstActiveDocFieldBySigner.set(field.signerId, pickEarlierField(prev, field));
    }
  }

  const entries: StudioRoleBalanceEntry[] = [];
  const assignableEntries: StudioRoleBalanceEntry[] = [];
  const ccEntries: StudioRoleBalanceEntry[] = [];
  const warningSignerIds: string[] = [];
  let totalPlacedFields = 0;

  for (let idx = 0; idx < input.signers.length; idx += 1) {
    const signer = input.signers[idx];
    if (!signer) continue;

    const signerRole = normalizeStudioSignerRole(signer.signerRole);
    const canReceiveFields = signerRole !== 'cc';
    const stats = statsBySigner.get(signer.id);
    const totalFields = stats?.totalFields ?? 0;
    const requiredFields = stats?.requiredFields ?? 0;
    const signatureFields = stats?.signatureFields ?? 0;
    totalPlacedFields += totalFields;

    // Mirror checkSendReadiness (sign-fields.ts): every signer role needs at least one signature/stamp
    // box before send, regardless of required flag. Approver and cc roles legitimately have 0 signature boxes.
    const hasZeroFieldWarning = signerRole === 'signer' && signatureFields === 0;
    if (hasZeroFieldWarning) {
      warningSignerIds.push(signer.id);
    }

    const activeDocFirst = firstActiveDocFieldBySigner?.get(signer.id) ?? null;
    const chosenFirst = activeDocFirst ?? stats?.firstField ?? null;
    const firstFieldOnActiveDoc =
      chosenFirst !== null &&
      (input.activeDocFields === undefined || activeDocFirst !== null);

    const entry: StudioRoleBalanceEntry = {
      signerId: signer.id,
      name: normalizeDisplayName(signer.name, idx),
      signerRole,
      routingOrder: signer.routingOrder ?? idx + 1,
      roleLabel: signer.roleLabel?.trim() || null,
      colorIndex: idx,
      canReceiveFields,
      totalFields,
      requiredFields,
      signatureFields,
      hasZeroFieldWarning,
      firstFieldId: chosenFirst ? chosenFirst.localId : null,
      firstFieldPage: chosenFirst ? normalizePageNumber(chosenFirst.pageNumber) : null,
      firstFieldDocumentId: chosenFirst ? (chosenFirst.documentId ?? null) : null,
      firstFieldDocIndex:
        chosenFirst && chosenFirst.docIndex !== undefined
          ? normalizeDocIndex(chosenFirst.docIndex)
          : null,
      firstFieldOnActiveDoc,
    };

    entries.push(entry);
    if (canReceiveFields) {
      assignableEntries.push(entry);
    } else {
      ccEntries.push(entry);
    }
  }

  return {
    entries,
    assignableEntries,
    ccEntries,
    warningSignerIds,
    warningCount: warningSignerIds.length,
    totalPlacedFields,
    allSignersCovered: warningSignerIds.length === 0,
  };
}
