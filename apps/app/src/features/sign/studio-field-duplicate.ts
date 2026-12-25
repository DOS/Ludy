// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for Prepare Studio same-page field duplication and
// copy-to-next-page placement (Wave 50D, Slice 172, #12862).
import {
  autoFieldKeyFromLabel,
  clampFieldBox,
  type DraftFieldPlacement,
} from '../../lib/sign-fields.ts';
import { cloneFieldPlacement } from '../../lib/sign-prepare-studio.ts';
import {
  STUDIO_DUPLICATE_OFFSET_X,
  STUDIO_DUPLICATE_OFFSET_Y,
  duplicateFieldWithinBounds,
} from './studio-field-geometry.ts';

export const STUDIO_FIELD_DUPLICATE_OFFSET_X = STUDIO_DUPLICATE_OFFSET_X;
export const STUDIO_FIELD_DUPLICATE_OFFSET_Y = STUDIO_DUPLICATE_OFFSET_Y;
export const STUDIO_FIELD_DUPLICATE_ID_PREFIX = 'dup' as const;

export interface StudioFieldDuplicateOptions {
  readonly offsetX?: number | undefined;
  readonly offsetY?: number | undefined;
  readonly existingFieldKeys?: ReadonlySet<string> | readonly string[] | undefined;
}

export interface StudioCopyNextPageOptions {
  readonly existingFieldKeys?: ReadonlySet<string> | readonly string[] | undefined;
}

function toStringSet(items: ReadonlySet<string> | readonly string[] | undefined): Set<string> {
  if (!items) return new Set<string>();
  return items instanceof Set ? new Set(items) : new Set(items);
}

function sanitizeIdStem(baseId: string | undefined): string {
  if (!baseId) return '';
  const stripped = baseId
    .replace(/^dup-/, '')
    .replace(/-\d+$/, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return stripped;
}

/**
 * Deterministically generates a unique local field ID that does not collide with `existingIds`.
 */
export function generateUniqueStudioFieldId(
  existingIds: ReadonlySet<string> | readonly string[],
  baseId?: string,
): string {
  const used = toStringSet(existingIds);
  const stem = sanitizeIdStem(baseId);
  const prefix = stem
    ? `${STUDIO_FIELD_DUPLICATE_ID_PREFIX}-${stem}`
    : STUDIO_FIELD_DUPLICATE_ID_PREFIX;
  let counter = 1;
  let candidate = `${prefix}-${counter}`;
  while (used.has(candidate)) {
    counter += 1;
    candidate = `${prefix}-${counter}`;
  }
  return candidate;
}

/**
 * Returns true when `field` can be copied to `pageNumber + 1` within `totalPages`.
 */
export function canCopyFieldToNextPage(
  field: Pick<DraftFieldPlacement, 'pageNumber'> | null | undefined,
  totalPages: number,
): boolean {
  if (!field) return false;
  if (!Number.isInteger(totalPages) || totalPages < 2) return false;
  if (!Number.isInteger(field.pageNumber) || field.pageNumber < 1) return false;
  return field.pageNumber < totalPages;
}

function resolveCopiedFieldKey(
  source: DraftFieldPlacement,
  existingFieldKeys?: ReadonlySet<string> | readonly string[],
): string | null {
  if (!source.fieldKey && !existingFieldKeys) {
    return null;
  }
  const usedKeys = toStringSet(existingFieldKeys);
  if (source.fieldKey) {
    usedKeys.add(source.fieldKey);
  }
  return autoFieldKeyFromLabel(source.label, source.fieldType, usedKeys);
}

/**
 * Duplicates a selected field on the same page using a smart offset clamped strictly inside
 * normalized `[0, 1]` page bounds, generating a unique local ID while preserving signer, type,
 * dimensions, label, required flag, and nested field configuration.
 */
export function duplicateStudioFieldOnSamePage(
  field: DraftFieldPlacement,
  existingIds: ReadonlySet<string> | readonly string[],
  options?: StudioFieldDuplicateOptions,
): DraftFieldPlacement {
  const usedIds = toStringSet(existingIds);
  usedIds.add(field.localId);
  const clone = cloneFieldPlacement(field);
  const offsetOptions = {
    ...(options?.offsetX !== undefined ? { offsetX: options.offsetX } : {}),
    ...(options?.offsetY !== undefined ? { offsetY: options.offsetY } : {}),
  };
  const shifted = duplicateFieldWithinBounds(clone, offsetOptions);
  const clampedBox = clampFieldBox(shifted);
  const localId = generateUniqueStudioFieldId(usedIds, field.localId);
  const fieldKey = resolveCopiedFieldKey(field, options?.existingFieldKeys);

  return {
    ...clone,
    ...clampedBox,
    localId,
    fieldKey,
    pageNumber: field.pageNumber,
    signerId: field.signerId,
    fieldType: field.fieldType,
    label: field.label,
    required: field.required,
    proposedByAi: false,
  };
}

/**
 * Copies a selected field to `pageNumber + 1` at exact normalized coordinates (clamped inside
 * `[0, 1]` bounds), generating a unique local ID while preserving signer, type, dimensions,
 * label, required flag, and nested field configuration. Returns `null` when already on the
 * last page or when `totalPages` is invalid.
 */
export function copyStudioFieldToNextPage(
  field: DraftFieldPlacement,
  totalPages: number,
  existingIds: ReadonlySet<string> | readonly string[],
  options?: StudioCopyNextPageOptions,
): DraftFieldPlacement | null {
  if (!canCopyFieldToNextPage(field, totalPages)) {
    return null;
  }
  const usedIds = toStringSet(existingIds);
  usedIds.add(field.localId);
  const clone = cloneFieldPlacement(field);
  const clampedBox = clampFieldBox(clone);
  const localId = generateUniqueStudioFieldId(usedIds, field.localId);
  const fieldKey = resolveCopiedFieldKey(field, options?.existingFieldKeys);

  return {
    ...clone,
    ...clampedBox,
    localId,
    fieldKey,
    pageNumber: field.pageNumber + 1,
    signerId: field.signerId,
    fieldType: field.fieldType,
    label: field.label,
    required: field.required,
    proposedByAi: false,
  };
}
