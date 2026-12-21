// SPDX-License-Identifier: AGPL-3.0-only
// Normalized [0..1] PDF field geometry, signer color tokens, and keyboard/drag bounds (#3325).
import {
  SIGN_FIELD_KEY_PATTERN,
  isReservedSignFieldKey,
  zSignPricingTableConfig,
  type SignFieldCondition,
  type SignFieldFormula,
  type SignFieldValidation,
  type SignPricingTableConfig,
} from '@ludy/kernel-contract';

export const SIGN_ENVELOPE_STATUSES = ['draft', 'sent', 'in_progress', 'completed', 'declined', 'voided', 'expired'] as const;
export type SignEnvelopeStatus = (typeof SIGN_ENVELOPE_STATUSES)[number];

export const SIGN_ROUTING_MODES = ['parallel', 'sequential'] as const;
export type SignRoutingMode = (typeof SIGN_ROUTING_MODES)[number];

export const SIGN_INSPECT_STATUSES = ['pending', 'passed', 'failed'] as const;
export type SignInspectStatus = (typeof SIGN_INSPECT_STATUSES)[number];

export const SIGN_SEAL_STATUSES = ['pending', 'sealed', 'failed'] as const;
export type SignSealStatus = (typeof SIGN_SEAL_STATUSES)[number];

export const SIGN_SIGNER_ROLES = ['signer', 'approver', 'cc'] as const;
export type SignSignerRole = (typeof SIGN_SIGNER_ROLES)[number];

export const SIGN_DELIVERY_MODES = ['link', 'email'] as const;
export type SignDeliveryMode = (typeof SIGN_DELIVERY_MODES)[number];

export const SIGN_SIGNER_STATUSES = ['waiting', 'pending', 'viewed', 'signed', 'declined', 'voided', 'expired'] as const;
export type SignSignerStatus = (typeof SIGN_SIGNER_STATUSES)[number];

export const SIGN_FIELD_TYPES = [
  'signature',
  'initials',
  'stamp',
  'date',
  'text',
  'number',
  'formula',
  'checkbox',
  'dropdown',
  'radio',
  'attachment',
  'pricing_table',
  'image',
] as const;
export type SignFieldType = (typeof SIGN_FIELD_TYPES)[number];

export function autoFieldKeyFromLabel(
  label: string | null | undefined,
  fieldType: string,
  existingKeys: ReadonlySet<string>,
): string {
  const ascii = (label ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0111/g, 'd')
    .replace(/\u0110/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  let base = ascii && /^[a-z]/.test(ascii) ? ascii.slice(0, 48) : `${fieldType}_1`;
  if (!SIGN_FIELD_KEY_PATTERN.test(base)) {
    base = `f_${base}`.replace(/[^a-z0-9_]/g, '').slice(0, 48) || 'field_1';
  }
  let candidate = base;
  let counter = 2;
  while (existingKeys.has(candidate) || isReservedSignFieldKey(candidate)) {
    candidate = `${base.slice(0, 56)}_${counter}`;
    counter += 1;
  }
  return candidate;
}

export const SIGN_CHOICE_MAX_OPTIONS = 50;
export const SIGN_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
export const SIGN_FIELD_PREFILL_MAX_CHARS = 500;

export function normalizeFieldPrefillValue(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/\p{Cc}+/gu, ' ').trim().slice(0, SIGN_FIELD_PREFILL_MAX_CHARS);
  return cleaned.length > 0 ? cleaned : null;
}

export const MIN_FIELD_W = 0.02;
export const MIN_FIELD_H = 0.015;

export interface NormalizedBox {
  xNorm: number;
  yNorm: number;
  wNorm: number;
  hNorm: number;
}

export interface DraftFieldPlacement extends NormalizedBox {
  localId: string;
  documentId?: string | null | undefined;
  docIndex?: number | undefined;
  signerId: string;
  fieldKey?: string | null | undefined;
  fieldType: SignFieldType;
  pageNumber: number;
  label: string | null;
  required: boolean;
  proposedByAi: boolean;
  fontSizePt?: number | null | undefined;
  options?: string[] | SignPricingTableConfig | null | undefined;
  condition?: SignFieldCondition | null | undefined;
  formula?: SignFieldFormula | null | undefined;
  validation?: SignFieldValidation | null | undefined;
  prefillValue?: string | null | undefined;
}

export interface SignDetectedTag extends NormalizedBox {
  pageNumber: number;
  fieldType: SignFieldType;
  roleOrder: number;
  roleKey: string;
  required: boolean;
  label: string | null;
  options?: string[] | null | undefined;
}

export const DEFAULT_FIELD_SIZE: Record<SignFieldType, { readonly wNorm: number; readonly hNorm: number }> = {
  signature: { wNorm: 0.24, hNorm: 0.08 },
  initials: { wNorm: 0.14, hNorm: 0.065 },
  stamp: { wNorm: 0.18, hNorm: 0.11 },
  date: { wNorm: 0.18, hNorm: 0.048 },
  text: { wNorm: 0.24, hNorm: 0.052 },
  number: { wNorm: 0.2, hNorm: 0.048 },
  formula: { wNorm: 0.22, hNorm: 0.048 },
  checkbox: { wNorm: 0.04, hNorm: 0.032 },
  dropdown: { wNorm: 0.24, hNorm: 0.052 },
  radio: { wNorm: 0.04, hNorm: 0.032 },
  attachment: { wNorm: 0.26, hNorm: 0.06 },
  pricing_table: { wNorm: 0.42, hNorm: 0.14 },
  image: { wNorm: 0.22, hNorm: 0.14 },
};

export function isChoiceFieldType(fieldType: SignFieldType): fieldType is 'dropdown' | 'radio' {
  return fieldType === 'dropdown' || fieldType === 'radio';
}

export function isPricingTableFieldType(fieldType: SignFieldType): fieldType is 'pricing_table' {
  return fieldType === 'pricing_table';
}

export function createDefaultPricingTableConfig(): SignPricingTableConfig {
  return {
    currency: 'VND',
    vatRate: '10',
    packages: [
      { id: 'standard', name: 'Standard', unitPrice: '5000000', defaultSelected: true },
      { id: 'pro', name: 'Pro', unitPrice: '10000000' },
    ],
    addons: [],
  };
}

export function parsePricingTableConfigOption(
  options: string[] | SignPricingTableConfig | null | undefined,
): SignPricingTableConfig | null {
  if (!options || Array.isArray(options)) return null;
  const parsed = zSignPricingTableConfig.safeParse(options);
  return parsed.success ? parsed.data : null;
}

export function normalizeChoiceOptions(options: readonly string[] | null | undefined): string[] {
  if (!options) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of options) {
    const cleaned = raw.replace(/\p{Cc}+/gu, ' ').trim().slice(0, 200);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    normalized.push(cleaned);
    if (normalized.length >= SIGN_CHOICE_MAX_OPTIONS) break;
  }
  return normalized;
}

// Strictly semantic OKLCH label tokens from DESIGN.md (zero palette color literals).
export const SIGNER_CHIP_CLASSES = [
  { border: 'border-label-blue', fill: 'bg-label-blue/15', text: 'text-label-blue', dot: 'bg-label-blue' },
  { border: 'border-label-purple', fill: 'bg-label-purple/15', text: 'text-label-purple', dot: 'bg-label-purple' },
  { border: 'border-label-teal', fill: 'bg-label-teal/15', text: 'text-label-teal', dot: 'bg-label-teal' },
  { border: 'border-label-orange', fill: 'bg-label-orange/15', text: 'text-label-orange', dot: 'bg-label-orange' },
  { border: 'border-label-pink', fill: 'bg-label-pink/15', text: 'text-label-pink', dot: 'bg-label-pink' },
  { border: 'border-label-green', fill: 'bg-label-green/15', text: 'text-label-green', dot: 'bg-label-green' },
  { border: 'border-label-yellow', fill: 'bg-label-yellow/15', text: 'text-label-yellow', dot: 'bg-label-yellow' },
  { border: 'border-label-red', fill: 'bg-label-red/15', text: 'text-label-red', dot: 'bg-label-red' },
] as const;

export function signerChipStyle(index: number) {
  const safeIndex = Math.abs(index) % SIGNER_CHIP_CLASSES.length;
  return SIGNER_CHIP_CLASSES[safeIndex]!;
}

export function roundNorm(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function clampFieldBox(box: NormalizedBox): NormalizedBox {
  const wNorm = roundNorm(Math.min(1, Math.max(MIN_FIELD_W, Number.isFinite(box.wNorm) ? box.wNorm : MIN_FIELD_W)));
  const hNorm = roundNorm(Math.min(1, Math.max(MIN_FIELD_H, Number.isFinite(box.hNorm) ? box.hNorm : MIN_FIELD_H)));
  const maxX = Math.max(0, roundNorm(1 - wNorm));
  const maxY = Math.max(0, roundNorm(1 - hNorm));
  const xNorm = roundNorm(Math.min(maxX, Math.max(0, Number.isFinite(box.xNorm) ? box.xNorm : 0)));
  const yNorm = roundNorm(Math.min(maxY, Math.max(0, Number.isFinite(box.yNorm) ? box.yNorm : 0)));
  return { xNorm, yNorm, wNorm, hNorm };
}

export function nudgeFieldBox(box: NormalizedBox, dx: number, dy: number): NormalizedBox {
  return clampFieldBox({
    xNorm: box.xNorm + dx,
    yNorm: box.yNorm + dy,
    wNorm: box.wNorm,
    hNorm: box.hNorm,
  });
}

export function resizeFieldBox(box: NormalizedBox, dw: number, dh: number): NormalizedBox {
  const nextW = Math.min(roundNorm(1 - box.xNorm), Math.max(MIN_FIELD_W, box.wNorm + dw));
  const nextH = Math.min(roundNorm(1 - box.yNorm), Math.max(MIN_FIELD_H, box.hNorm + dh));
  return clampFieldBox({
    xNorm: box.xNorm,
    yNorm: box.yNorm,
    wNorm: nextW,
    hNorm: nextH,
  });
}

export function createPlacedFieldBox(input: {
  fieldType: SignFieldType;
  xCenterNorm?: number;
  yCenterNorm?: number;
  existingOnPageCount?: number;
}): NormalizedBox {
  const defaults = DEFAULT_FIELD_SIZE[input.fieldType];
  if (input.xCenterNorm !== undefined && input.yCenterNorm !== undefined) {
    return clampFieldBox({
      xNorm: input.xCenterNorm - defaults.wNorm / 2,
      yNorm: input.yCenterNorm - defaults.hNorm / 2,
      wNorm: defaults.wNorm,
      hNorm: defaults.hNorm,
    });
  }
  const step = (input.existingOnPageCount ?? 0) % 6;
  return clampFieldBox({
    xNorm: 0.58 - step * 0.03,
    yNorm: 0.72 - step * 0.07,
    wNorm: defaults.wNorm,
    hNorm: defaults.hNorm,
  });
}

export type SendReadinessIssue =
  | 'NOT_INSPECTED'
  | 'INSPECT_FAILED'
  | 'NO_SIGNERS'
  | 'MISSING_SIGNATURE_FIELD'
  | 'MISSING_CHOICE_OPTIONS';

// Mirrors server-side sign.envelope.send preconditions (#3323, #3818, #4722) so the UI informs before submission.
export function checkSendReadiness(input: {
  inspectStatus: string;
  documents?: readonly { inspectStatus: string; pageCount: number | null }[];
  signers: readonly { id: string; signerRole: string }[];
  fields: readonly {
    signerId: string;
    fieldType: string;
    options?: readonly string[] | SignPricingTableConfig | null | undefined;
  }[];
}): SendReadinessIssue | null {
  if (input.inspectStatus === 'failed' || input.documents?.some((d) => d.inspectStatus === 'failed')) {
    return 'INSPECT_FAILED';
  }
  if (
    input.inspectStatus !== 'passed' ||
    input.documents?.some((d) => d.inspectStatus !== 'passed' || !d.pageCount || d.pageCount < 1)
  ) {
    return 'NOT_INSPECTED';
  }
  const activeSigners = input.signers.filter((s) => s.signerRole !== 'cc');
  if (activeSigners.length === 0) return 'NO_SIGNERS';
  const sigCountBySigner = new Map<string, number>();
  for (const field of input.fields) {
    if (field.fieldType === 'signature' || field.fieldType === 'stamp') {
      sigCountBySigner.set(field.signerId, (sigCountBySigner.get(field.signerId) ?? 0) + 1);
    }
    if (
      (field.fieldType === 'dropdown' || field.fieldType === 'radio') &&
      normalizeChoiceOptions(Array.isArray(field.options) ? field.options : null).length === 0
    ) {
      return 'MISSING_CHOICE_OPTIONS';
    }
  }
  for (const signer of activeSigners) {
    if (signer.signerRole === 'signer' && (sigCountBySigner.get(signer.id) ?? 0) < 1) {
      return 'MISSING_SIGNATURE_FIELD';
    }
  }
  return null;
}

export interface PlannedTagPlacement extends NormalizedBox {
  signerId: string;
  fieldType: SignFieldType;
  pageNumber: number;
  label: string | null;
  required: boolean;
  options: string[] | null;
}

function isDuplicateTagPlacement(
  existing: readonly Pick<DraftFieldPlacement, 'signerId' | 'fieldType' | 'pageNumber' | 'xNorm' | 'yNorm'>[],
  candidate: PlannedTagPlacement,
): boolean {
  return existing.some(
    (f) =>
      f.signerId === candidate.signerId &&
      f.fieldType === candidate.fieldType &&
      f.pageNumber === candidate.pageNumber &&
      Math.abs(f.xNorm - candidate.xNorm) <= 0.002 &&
      Math.abs(f.yNorm - candidate.yNorm) <= 0.002,
  );
}

export function planDetectedTagsForSigners(input: {
  detectedTags: readonly SignDetectedTag[];
  signers: readonly { id: string; routingOrder: number; signerRole: string; roleKey?: string | null | undefined }[];
  existingFields: readonly Pick<DraftFieldPlacement, 'signerId' | 'fieldType' | 'pageNumber' | 'xNorm' | 'yNorm'>[];
  pageCount: number;
}): {
  totalTags: number;
  applicable: PlannedTagPlacement[];
  unmatchedRoleOrders: number[];
  alreadyAppliedCount: number;
} {
  const maxPage = Math.max(1, input.pageCount);
  const applicable: PlannedTagPlacement[] = [];
  const unmatchedSet = new Set<number>();
  let alreadyAppliedCount = 0;

  for (const tag of input.detectedTags) {
    const explicitByKey = input.signers.find((s) => s.roleKey === tag.roleKey);
    const matchedSigner = explicitByKey
      ? explicitByKey.signerRole !== 'cc'
        ? explicitByKey
        : undefined
      : input.signers.find((s) => !s.roleKey && s.signerRole !== 'cc' && s.routingOrder === tag.roleOrder);
    if (!matchedSigner) {
      unmatchedSet.add(tag.roleOrder);
      continue;
    }
    const box = clampFieldBox(tag);
    const normalizedOpts = isChoiceFieldType(tag.fieldType) ? normalizeChoiceOptions(tag.options) : [];
    const candidate: PlannedTagPlacement = {
      signerId: matchedSigner.id,
      fieldType: tag.fieldType,
      pageNumber: Math.min(maxPage, Math.max(1, tag.pageNumber)),
      ...box,
      label: tag.label,
      required: tag.required,
      options: isChoiceFieldType(tag.fieldType) ? normalizedOpts : null,
    };
    if (isDuplicateTagPlacement(input.existingFields, candidate) || isDuplicateTagPlacement(applicable, candidate)) {
      alreadyAppliedCount += 1;
      continue;
    }
    applicable.push(candidate);
  }

  return {
    totalTags: input.detectedTags.length,
    applicable,
    unmatchedRoleOrders: [...unmatchedSet].sort((a, b) => a - b),
    alreadyAppliedCount,
  };
}

export function planDetectedTagsForTemplateRoles(input: {
  detectedTags: readonly SignDetectedTag[];
  roles: readonly { id: string; roleKey: string; routingOrder: number; signerRole: string }[];
  existingFields: readonly Pick<DraftFieldPlacement, 'signerId' | 'fieldType' | 'pageNumber' | 'xNorm' | 'yNorm'>[];
  pageCount: number;
}): {
  totalTags: number;
  applicable: PlannedTagPlacement[];
  unmatchedRoleKeys: string[];
  alreadyAppliedCount: number;
} {
  const maxPage = Math.max(1, input.pageCount);
  const applicable: PlannedTagPlacement[] = [];
  const unmatchedMap = new Map<number, string>();
  let alreadyAppliedCount = 0;

  for (const tag of input.detectedTags) {
    const explicitByKey = input.roles.find((r) => r.roleKey === tag.roleKey);
    const matchedRole = explicitByKey
      ? explicitByKey.signerRole !== 'cc'
        ? explicitByKey
        : undefined
      : input.roles.find(
          (r) => r.signerRole !== 'cc' && !/^r[1-9]\d*$/.test(r.roleKey) && r.routingOrder === tag.roleOrder,
        );
    if (!matchedRole) {
      unmatchedMap.set(tag.roleOrder, tag.roleKey);
      continue;
    }
    const box = clampFieldBox(tag);
    const normalizedOpts = isChoiceFieldType(tag.fieldType) ? normalizeChoiceOptions(tag.options) : [];
    const candidate: PlannedTagPlacement = {
      signerId: matchedRole.id,
      fieldType: tag.fieldType,
      pageNumber: Math.min(maxPage, Math.max(1, tag.pageNumber)),
      ...box,
      label: tag.label,
      required: tag.required,
      options: isChoiceFieldType(tag.fieldType) ? normalizedOpts : null,
    };
    if (isDuplicateTagPlacement(input.existingFields, candidate) || isDuplicateTagPlacement(applicable, candidate)) {
      alreadyAppliedCount += 1;
      continue;
    }
    applicable.push(candidate);
  }

  const unmatchedRoleKeys = [...unmatchedMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, key]) => key);

  return {
    totalTags: input.detectedTags.length,
    applicable,
    unmatchedRoleKeys,
    alreadyAppliedCount,
  };
}

export const INITIAL_ALL_POSITIONS = ['bottom-right', 'bottom-left'] as const;
export type InitialAllPosition = (typeof INITIAL_ALL_POSITIONS)[number];

export const INITIAL_PAGE_SCOPES = ['preceding', 'all', 'middle'] as const;
export type InitialPageScope = (typeof INITIAL_PAGE_SCOPES)[number];

export interface PlannedInitialPlacement extends NormalizedBox {
  signerId: string;
  fieldType: 'initials';
  pageNumber: number;
  label: string | null;
  required: boolean;
}

interface InitialExistingFieldInput {
  signerId: string;
  fieldType: string;
  pageNumber: number;
  xNorm?: number | undefined;
  yNorm?: number | undefined;
  wNorm?: number | undefined;
  hNorm?: number | undefined;
}

function resolveInitialTargetPages(pageCount: number, scope: InitialPageScope): number[] {
  const total = Math.max(0, Math.floor(pageCount));
  if (scope === 'all') {
    return Array.from({ length: total }, (_, idx) => idx + 1);
  }
  if (scope === 'middle') {
    if (total < 3) return [];
    return Array.from({ length: total - 2 }, (_, idx) => idx + 2);
  }
  if (total < 2) return [];
  return Array.from({ length: total - 1 }, (_, idx) => idx + 1);
}

function fieldDefaultSize(fieldType: string): { readonly wNorm: number; readonly hNorm: number } {
  if (Object.prototype.hasOwnProperty.call(DEFAULT_FIELD_SIZE, fieldType)) {
    return DEFAULT_FIELD_SIZE[fieldType as SignFieldType];
  }
  return DEFAULT_FIELD_SIZE.initials;
}

function findNonOverlappingInitialBox(input: {
  position: InitialAllPosition;
  occupiedBoxes: readonly NormalizedBox[];
  syntheticFooterCount: number;
}): NormalizedBox {
  const { wNorm, hNorm } = DEFAULT_FIELD_SIZE.initials;
  const marginX = 0.05;
  const marginY = 0.035;
  const gapX = 0.015;
  const gapY = 0.015;
  const baseY = roundNorm(1 - marginY - hNorm);
  const stepX = roundNorm(wNorm + gapX);
  const stepY = roundNorm(hNorm + gapY);

  const occupied: NormalizedBox[] = [...input.occupiedBoxes];
  for (let i = 0; i < input.syntheticFooterCount; i += 1) {
    const slot = i % 4;
    const synthX =
      input.position === 'bottom-right'
        ? 1 - marginX - wNorm - slot * stepX
        : marginX + slot * stepX;
    occupied.push(clampFieldBox({ xNorm: synthX, yNorm: baseY, wNorm, hNorm }));
  }

  const colXs: number[] = [];
  if (input.position === 'bottom-right') {
    for (let x = roundNorm(1 - marginX - wNorm); x >= marginX - 1e-6; x = roundNorm(x - stepX)) {
      colXs.push(x);
    }
    if (colXs.length === 0 || colXs[colXs.length - 1]! > marginX + 1e-6) {
      colXs.push(marginX);
    }
  } else {
    const maxX = roundNorm(1 - marginX - wNorm);
    for (let x = marginX; x <= maxX + 1e-6; x = roundNorm(x + stepX)) {
      colXs.push(x);
    }
    if (colXs.length === 0 || colXs[colXs.length - 1]! < maxX - 1e-6) {
      colXs.push(maxX);
    }
  }

  for (let y = baseY; y >= marginY - 1e-6; y = roundNorm(y - stepY)) {
    for (const x of colXs) {
      const candidate = clampFieldBox({ xNorm: x, yNorm: y, wNorm, hNorm });
      if (!occupied.some((box) => boxesOverlap(box, candidate))) {
        return candidate;
      }
    }
  }

  const fallbackX = input.position === 'bottom-right' ? roundNorm(1 - marginX - wNorm) : marginX;
  return clampFieldBox({ xNorm: fallbackX, yNorm: baseY, wNorm, hNorm });
}

// Deterministically places aligned initials boxes on target pages (#3817, #8001),
// skipping any page that already has an initials field for this signer/role and avoiding
// bounding-box collisions against all existing field types in the target margin.
export function planInitialAllPrecedingPages(input: {
  signerId: string;
  pageCount: number;
  existingFields: readonly InitialExistingFieldInput[];
  position?: InitialAllPosition | undefined;
  scope?: InitialPageScope | undefined;
  label?: string | null | undefined;
}): {
  targetPages: number;
  added: PlannedInitialPlacement[];
  skippedPages: number[];
} {
  const scope: InitialPageScope = input.scope ?? 'preceding';
  const pages = resolveInitialTargetPages(input.pageCount, scope);
  if (!input.signerId || pages.length === 0) {
    return { targetPages: 0, added: [], skippedPages: [] };
  }

  const position: InitialAllPosition = input.position ?? 'bottom-right';
  const added: PlannedInitialPlacement[] = [];
  const skippedPages: number[] = [];

  for (const page of pages) {
    const alreadyHasSignerInitials = input.existingFields.some(
      (f) => f.pageNumber === page && f.signerId === input.signerId && f.fieldType === 'initials',
    );
    if (alreadyHasSignerInitials) {
      skippedPages.push(page);
      continue;
    }

    const occupiedBoxes: NormalizedBox[] = [];
    let syntheticFooterCount = 0;
    for (const f of input.existingFields) {
      if (f.pageNumber !== page) continue;
      if (f.xNorm !== undefined && f.yNorm !== undefined) {
        const defaults = fieldDefaultSize(f.fieldType);
        occupiedBoxes.push(
          clampFieldBox({
            xNorm: f.xNorm,
            yNorm: f.yNorm,
            wNorm: f.wNorm ?? defaults.wNorm,
            hNorm: f.hNorm ?? defaults.hNorm,
          }),
        );
      } else if (f.fieldType === 'initials' && f.signerId !== input.signerId) {
        syntheticFooterCount += 1;
      }
    }

    const box = findNonOverlappingInitialBox({
      position,
      occupiedBoxes,
      syntheticFooterCount,
    });

    added.push({
      signerId: input.signerId,
      fieldType: 'initials',
      pageNumber: page,
      ...box,
      label: input.label ?? null,
      required: true,
    });
  }

  return {
    targetPages: pages.length,
    added,
    skippedPages,
  };
}

// Places non-overlapping initials across all active non-CC/non-approver signers in one click (#8001).
export function planInitialsForAllSigners(input: {
  signers: readonly { id: string; signerRole: string }[];
  pageCount: number;
  existingFields: readonly InitialExistingFieldInput[];
  position?: InitialAllPosition | undefined;
  scope?: InitialPageScope | undefined;
  label?: string | null | undefined;
}): {
  signerCount: number;
  targetPages: number;
  added: PlannedInitialPlacement[];
  skippedCount: number;
} {
  const scope: InitialPageScope = input.scope ?? 'preceding';
  const targetPages = resolveInitialTargetPages(input.pageCount, scope).length;
  const eligibleSigners = input.signers.filter((s) => s.signerRole === 'signer' && Boolean(s.id));
  if (eligibleSigners.length === 0 || targetPages === 0) {
    return { signerCount: eligibleSigners.length, targetPages, added: [], skippedCount: 0 };
  }

  const workingFields: InitialExistingFieldInput[] = [...input.existingFields];
  const added: PlannedInitialPlacement[] = [];
  let skippedCount = 0;

  for (const signer of eligibleSigners) {
    const plan = planInitialAllPrecedingPages({
      signerId: signer.id,
      pageCount: input.pageCount,
      existingFields: workingFields,
      position: input.position,
      scope,
      label: input.label,
    });
    skippedCount += plan.skippedPages.length;
    for (const item of plan.added) {
      added.push(item);
      workingFields.push(item);
    }
  }

  return {
    signerCount: eligibleSigners.length,
    targetPages,
    added,
    skippedCount,
  };
}

export function clearPlacedInitials<
  T extends { fieldType: string; signerId: string; documentId?: string | null | undefined },
>(
  fields: readonly T[],
  options?: {
    signerId?: string | null | undefined;
    documentId?: string | null | undefined;
    fallbackDocumentId?: string | null | undefined;
  },
): { remaining: T[]; removedCount: number } {
  const remaining: T[] = [];
  let removedCount = 0;
  const filterByDoc = options !== undefined && options.documentId !== undefined;
  const filterSignerId = options?.signerId ?? null;

  for (const field of fields) {
    const docMatches =
      !filterByDoc || (field.documentId ?? options.fallbackDocumentId ?? null) === options.documentId;
    const signerMatches = !filterSignerId || field.signerId === filterSignerId;
    if (field.fieldType === 'initials' && docMatches && signerMatches) {
      removedCount += 1;
      continue;
    }
    remaining.push(field);
  }

  return { remaining, removedCount };
}

export function countInitialedPages(input: {
  fields: readonly { fieldType: string; signerId?: string | undefined; pageNumber: number }[];
  pageCount: number;
  scope?: InitialPageScope | undefined;
  signerId?: string | null | undefined;
}): { coveredPages: number; targetPages: number; initialsFieldCount: number } {
  const pages = resolveInitialTargetPages(input.pageCount, input.scope ?? 'preceding');
  const targetPageSet = new Set<number>(pages);
  const coveredSet = new Set<number>();
  let initialsFieldCount = 0;

  for (const field of input.fields) {
    if (field.fieldType !== 'initials') continue;
    if (input.signerId && field.signerId !== input.signerId) continue;
    initialsFieldCount += 1;
    if (targetPageSet.has(field.pageNumber)) {
      coveredSet.add(field.pageNumber);
    }
  }

  return {
    coveredPages: coveredSet.size,
    targetPages: pages.length,
    initialsFieldCount,
  };
}

export const SIGN_ATTACHMENT_PRESET_KEYS = [
  'idCardFront',
  'idCardBack',
  'businessLicense',
  'powerOfAttorney',
  'handoverPhoto',
  'depositSlip',
  'idCard',
  'supportingDoc',
] as const;
export type SignAttachmentPresetKey = (typeof SIGN_ATTACHMENT_PRESET_KEYS)[number];

export const SIGN_ATTACHMENT_CHECKLIST_PACKS = {
  b2b: ['idCardFront', 'idCardBack', 'businessLicense', 'powerOfAttorney'],
  cccdHandover: ['idCardFront', 'idCardBack', 'handoverPhoto'],
  paymentProof: ['depositSlip', 'idCardFront'],
} as const satisfies Record<string, readonly SignAttachmentPresetKey[]>;
export type SignAttachmentChecklistPackKey = keyof typeof SIGN_ATTACHMENT_CHECKLIST_PACKS;

export interface PlannedAttachmentChecklistPlacement extends NormalizedBox {
  signerId: string;
  fieldType: 'attachment';
  pageNumber: number;
  label: string;
  required: true;
  fieldKey: string;
}

function boxesOverlap(a: NormalizedBox, b: NormalizedBox): boolean {
  return (
    a.xNorm < b.xNorm + b.wNorm &&
    a.xNorm + a.wNorm > b.xNorm &&
    a.yNorm < b.yNorm + b.hNorm &&
    a.yNorm + a.hNorm > b.yNorm
  );
}

/**
 * Plans a neatly stacked, non-overlapping set of required attachment fields for one signer on a page
 * (Slice 23, #7785). Skips labels already present for the same signer on any page (case-insensitive)
 * only when skipDuplicateLabels is true (default false so users can intentionally add packs freely,
 * while never overlapping boxes on the target page).
 */
export function planAttachmentChecklistPack(input: {
  signerId: string;
  pageNumber: number;
  labels: readonly string[];
  existingFields: readonly Pick<
    DraftFieldPlacement,
    'pageNumber' | 'xNorm' | 'yNorm' | 'wNorm' | 'hNorm' | 'fieldKey'
  >[];
}): PlannedAttachmentChecklistPlacement[] {
  const { wNorm, hNorm } = DEFAULT_FIELD_SIZE.attachment;
  const gapY = 0.015;
  const gapX = 0.02;
  const startY = 0.08;
  const maxY = 0.94 - hNorm;
  const candidateCols = [0.68, 0.38, 0.08];

  const occupied: NormalizedBox[] = input.existingFields
    .filter((f) => f.pageNumber === input.pageNumber)
    .map((f) => ({ xNorm: f.xNorm, yNorm: f.yNorm, wNorm: f.wNorm, hNorm: f.hNorm }));

  const existingKeys = new Set<string>(
    input.existingFields.map((f) => f.fieldKey).filter((k): k is string => Boolean(k)),
  );

  const planned: PlannedAttachmentChecklistPlacement[] = [];

  for (const rawLabel of input.labels) {
    const label = rawLabel.trim();
    if (!label) continue;

    let chosen: NormalizedBox | null = null;
    outer: for (const colX of candidateCols) {
      for (let y = startY; y <= maxY + 1e-6; y = roundNorm(y + hNorm + gapY)) {
        const candidate = clampFieldBox({ xNorm: colX, yNorm: y, wNorm, hNorm });
        if (!occupied.some((box) => boxesOverlap(box, candidate))) {
          chosen = candidate;
          break outer;
        }
      }
    }

    if (!chosen) {
      // Fallback cascade if page is densely populated: offset inside the right column.
      const idx = planned.length;
      chosen = clampFieldBox({
        xNorm: 0.68 - (idx % 3) * (wNorm / 2 + gapX),
        yNorm: Math.min(maxY, startY + idx * (hNorm + gapY)),
        wNorm,
        hNorm,
      });
    }

    occupied.push(chosen);
    const fieldKey = autoFieldKeyFromLabel(label, 'attachment', existingKeys);
    existingKeys.add(fieldKey);

    planned.push({
      signerId: input.signerId,
      fieldType: 'attachment',
      pageNumber: input.pageNumber,
      ...chosen,
      label,
      required: true,
      fieldKey,
    });
  }

  return planned;
}
