// SPDX-License-Identifier: AGPL-3.0-only
// Pure template adapter helpers for the full-screen 3-pane Template Prepare Studio (Slice 89, #8933).
import type { SignTemplateSuggestedField } from '@ludy/kernel-contract';
import type {
  SignEnvelopeDocumentSummary,
  SignProposedField,
  SignSignerRecord,
  SignTemplateDocumentSummary,
  SignTemplateRoleRecord,
  SignTemplateStatus,
} from './sign-api.ts';
import {
  autoFieldKeyFromLabel,
  clampFieldBox,
  countInitialedPages,
  createDefaultPricingTableConfig,
  createPlacedFieldBox,
  isChoiceFieldType,
  isPricingTableFieldType,
  type DraftFieldPlacement,
  type InitialPageScope,
  type NormalizedBox,
  type SignDeliveryMode,
  type SignFieldType,
  type SignSignerRole,
} from './sign-fields.ts';

export interface CanOpenTemplateStudioInput {
  readonly status: SignTemplateStatus | null | undefined;
  readonly role: string | null | undefined;
  readonly canWriteSign: boolean;
}

/**
 * Writers can open the full-screen Template Prepare Studio on non-archived templates.
 * Viewers are strictly excluded regardless of template status or `?studio=1`.
 */
export function canOpenTemplateStudio(input: CanOpenTemplateStudioInput): boolean {
  if (!input.canWriteSign) return false;
  if (!input.role || input.role === 'viewer') return false;
  if (!input.status || input.status === 'archived') return false;
  return true;
}

/**
 * Maps saved template roles into the `SignSignerRecord` shape consumed by Slice 87 `SignPrepareStudio`
 * and `FieldOverlayLayer` (dot color, tinted pill, per-role field count badge).
 */
export function toStudioSignersFromTemplateRoles(
  roles: readonly SignTemplateRoleRecord[],
): SignSignerRecord[] {
  return roles.map((role) => ({
    id: role.id,
    routingOrder: role.routingOrder,
    signerRole: role.signerRole,
    roleLabel: role.roleLabel,
    name: role.roleLabel || role.roleKey,
    email: null,
    phone: null,
    deliveryMode: role.deliveryMode,
    requireEmailOtp: role.requireEmailOtp,
    status: 'waiting',
    tokenLastRemindedAt: null,
    viewedAt: null,
    signedAt: null,
    declinedAt: null,
    declineReason: null,
    otpVerifiedAt: null,
    signatureKind: null,
    consentAcceptedAt: null,
    createdAt: '',
    updatedAt: '',
  }));
}

/**
 * Maps template bundle documents into `SignEnvelopeDocumentSummary` items with guaranteed unique keys
 * for `PdfPageThumbnailsRail` multi-doc switching.
 */
export function toStudioDocumentsFromTemplateDocs(
  docs: readonly SignTemplateDocumentSummary[],
): SignEnvelopeDocumentSummary[] {
  return docs.map((doc) => ({
    id: doc.id ?? `doc-${String(doc.docIndex)}`,
    docIndex: doc.docIndex,
    title: doc.title,
    fileId: doc.fileId,
    sourceSha256: doc.sourceSha256,
    inspectStatus: doc.inspectStatus,
    inspectError: doc.inspectError,
    pageCount: doc.pageCount,
    pageDimensions: doc.pageDimensions,
    detectedTags: doc.detectedTags,
    sizeBytes: doc.sizeBytes,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  }));
}

export function toStudioDocKey(
  docIndex: number,
  docs: readonly SignTemplateDocumentSummary[],
): string {
  const match = docs.find((d) => d.docIndex === docIndex) ?? docs[0];
  if (!match) return `doc-${String(Math.max(1, docIndex))}`;
  return match.id ?? `doc-${String(match.docIndex)}`;
}

/**
 * Projects Vy `suggestTemplateFields` results onto `SignProposedField` overlays for the Studio PDF canvas.
 */
export function toStudioProposalsFromVyTemplateFields(input: {
  readonly templateId: string;
  readonly suggested: readonly SignTemplateSuggestedField[];
  readonly dismissedIds: ReadonlySet<string>;
  readonly targetRoleId: string | null;
  readonly pageCount: number;
}): SignProposedField[] {
  if (!input.targetRoleId || input.suggested.length === 0) return [];
  const maxPage = Math.max(1, input.pageCount);
  const proposals: SignProposedField[] = [];
  for (let i = 0; i < input.suggested.length; i += 1) {
    const item = input.suggested[i]!;
    const proposalId = `vy-tpl-${input.templateId}-${item.fieldKey}-${String(i)}`;
    if (input.dismissedIds.has(proposalId)) continue;
    const clamped = clampFieldBox({
      xNorm: item.xNorm,
      yNorm: item.yNorm,
      wNorm: item.wNorm,
      hNorm: item.hNorm,
    });
    proposals.push({
      proposalId,
      signerId: input.targetRoleId,
      fieldType: item.fieldType,
      pageNumber: Math.max(1, Math.min(maxPage, item.pageNumber)),
      ...clamped,
      label: item.label,
      required: item.required,
      proposedByAi: true,
    });
  }
  return proposals;
}

export interface BuildTemplateFieldDraftInput {
  readonly localId: string;
  readonly docIndex: number;
  readonly roleId: string;
  readonly fieldType: SignFieldType;
  readonly pageNumber: number;
  readonly existingOnDoc: readonly DraftFieldPlacement[];
  readonly existingAll: readonly DraftFieldPlacement[];
  readonly coords?: { pageNumber: number; xCenterNorm: number; yCenterNorm: number } | undefined;
  readonly labelOverride?: string | null | undefined;
  readonly defaultAttachmentLabel: string;
  readonly defaultChoiceOptions: readonly string[];
}

export function buildTemplateFieldDraft(input: BuildTemplateFieldDraftInput): DraftFieldPlacement {
  const targetPage = input.coords?.pageNumber ?? input.pageNumber;
  const samePageCount = input.existingOnDoc.filter((f) => f.pageNumber === targetPage).length;
  const baseBox = createPlacedFieldBox({ fieldType: input.fieldType, existingOnPageCount: samePageCount });
  const box: NormalizedBox = input.coords
    ? clampFieldBox({
        xNorm: input.coords.xCenterNorm - baseBox.wNorm / 2,
        yNorm: input.coords.yCenterNorm - baseBox.hNorm / 2,
        wNorm: baseBox.wNorm,
        hNorm: baseBox.hNorm,
      })
    : baseBox;
  const label =
    input.labelOverride !== undefined
      ? input.labelOverride
      : input.fieldType === 'attachment'
        ? input.defaultAttachmentLabel
        : null;
  const existingKeys = new Set(
    input.existingAll.map((f) => f.fieldKey).filter((k): k is string => Boolean(k)),
  );
  const fieldKey = autoFieldKeyFromLabel(label, input.fieldType, existingKeys);
  return {
    localId: input.localId,
    docIndex: input.docIndex,
    signerId: input.roleId,
    fieldType: input.fieldType,
    pageNumber: targetPage,
    ...box,
    label,
    required: input.fieldType === 'formula' ? false : true,
    proposedByAi: false,
    fontSizePt: null,
    options: isChoiceFieldType(input.fieldType)
      ? [...input.defaultChoiceOptions]
      : isPricingTableFieldType(input.fieldType)
        ? createDefaultPricingTableConfig()
        : null,
    fieldKey,
    condition: null,
    formula: input.fieldType === 'formula' ? { expression: '0', decimals: 0, currency: 'VND' } : null,
  };
}

export function buildTemplateFieldsFromVySuggestions(input: {
  readonly suggested: readonly SignTemplateSuggestedField[];
  readonly roleId: string;
  readonly docIndex: number;
  readonly pageCount: number;
  readonly existingAll: readonly DraftFieldPlacement[];
  readonly defaultChoiceOptions: readonly string[];
  readonly nextLocalId: () => string;
}): DraftFieldPlacement[] {
  const maxPage = Math.max(1, input.pageCount);
  const usedKeys = new Set(
    input.existingAll.map((f) => f.fieldKey).filter((k): k is string => Boolean(k)),
  );
  const placed: DraftFieldPlacement[] = [];
  for (const item of input.suggested) {
    const clamped = clampFieldBox({
      xNorm: item.xNorm,
      yNorm: item.yNorm,
      wNorm: item.wNorm,
      hNorm: item.hNorm,
    });
    const rawKey = item.fieldKey?.trim() || null;
    const fieldKey =
      rawKey && !usedKeys.has(rawKey)
        ? rawKey
        : autoFieldKeyFromLabel(item.label, item.fieldType, usedKeys);
    if (fieldKey) usedKeys.add(fieldKey);
    placed.push({
      localId: input.nextLocalId(),
      docIndex: input.docIndex,
      signerId: input.roleId,
      fieldType: item.fieldType,
      pageNumber: Math.max(1, Math.min(maxPage, item.pageNumber)),
      ...clamped,
      label: item.label,
      required: item.fieldType === 'formula' ? false : item.required,
      proposedByAi: true,
      fontSizePt: null,
      options: isChoiceFieldType(item.fieldType)
        ? [...input.defaultChoiceOptions]
        : isPricingTableFieldType(item.fieldType)
          ? createDefaultPricingTableConfig()
          : null,
      fieldKey,
      condition: null,
      formula: item.fieldType === 'formula' ? { expression: '0', decimals: 0, currency: 'VND' } : null,
    });
  }
  return placed;
}

export function clearTemplateDocInitials(
  fields: readonly DraftFieldPlacement[],
  docIndex: number,
): { remaining: DraftFieldPlacement[]; removedCount: number } {
  const remaining: DraftFieldPlacement[] = [];
  let removedCount = 0;
  for (const field of fields) {
    if (field.fieldType === 'initials' && (field.docIndex ?? 1) === docIndex) {
      removedCount += 1;
      continue;
    }
    remaining.push(field);
  }
  return { remaining, removedCount };
}

export function computeTemplateInitialCoverage(input: {
  readonly fieldsOnDoc: readonly DraftFieldPlacement[];
  readonly activeRoleId: string | null;
  readonly pageCount: number;
  readonly scope: InitialPageScope;
}): { coveredPages: number; targetPages: number; initialsFieldCount: number } {
  return countInitialedPages({
    fields: input.fieldsOnDoc,
    pageCount: input.pageCount,
    scope: input.scope,
    signerId: input.activeRoleId,
  });
}

export interface TemplateQuickRoleDraft {
  readonly localId: string;
  readonly id?: string | undefined;
  readonly roleKey: string;
  readonly signerRole: SignSignerRole;
  readonly roleLabel: string;
  readonly routingOrder: number;
  readonly deliveryMode: SignDeliveryMode;
  readonly requireEmailOtp: boolean;
  readonly fixedUserId?: string | null | undefined;
}

export function nextTemplateQuickRoleKey(existing: readonly { roleKey: string }[]): string {
  const used = new Set(existing.map((r) => r.roleKey));
  for (let i = 1; i <= 100; i += 1) {
    const candidate = `r${String(i)}`;
    if (!used.has(candidate)) return candidate;
  }
  return `r${String(Date.now())}`;
}

export function buildQuickRolesSavePayload(roles: readonly TemplateQuickRoleDraft[]) {
  return roles.map((r, idx) => ({
    ...(r.id ? { id: r.id } : {}),
    roleKey: r.roleKey,
    signerRole: r.signerRole,
    roleLabel: r.roleLabel.trim() || r.roleKey,
    routingOrder: r.routingOrder || idx + 1,
    deliveryMode: r.deliveryMode,
    requireEmailOtp: r.signerRole === 'cc' ? false : r.requireEmailOtp,
    fixedUserId: r.signerRole === 'cc' ? null : (r.fixedUserId ?? null),
  }));
}
