// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic geometry, same-page field alignment, 1px/10px bounds-clamped arrow-key
// micro-nudging, and editable-target guard helpers for Prepare Studio (Wave 49D, Slice 167, #12813).
import { clampFieldBox, roundNorm, type NormalizedBox } from '../../lib/sign-fields.ts';
import { isEditableEventTarget } from '../../lib/sign-prepare-studio.ts';
import {
  STUDIO_NUDGE_COARSE_NORM,
  STUDIO_NUDGE_FINE_NORM,
  alignFields,
  matchFieldWidth,
  nudgeFieldGroupWithinBounds,
  nudgeFieldWithinBounds,
  type StudioFieldGeometryItem,
  type StudioNudgeDirection,
} from './studio-field-geometry.ts';

export const STUDIO_ALIGNMENT_FINE_PX = 1 as const;
export const STUDIO_ALIGNMENT_COARSE_PX = 10 as const;

export type StudioAlignmentAction = 'align-left' | 'align-top' | 'match-width';
export type { StudioNudgeDirection };

export interface StudioCanvasDimensions {
  readonly width: number;
  readonly height: number;
}

export interface StudioAlignableField extends StudioFieldGeometryItem {
  readonly localId: string;
  readonly pageNumber: number;
}

export interface StudioFieldBoxUpdate {
  readonly fieldId: string;
  readonly originBox: NormalizedBox;
  readonly box: NormalizedBox;
}

export interface StudioNudgeOptions {
  readonly shiftKey?: boolean | undefined;
  readonly canvasSize?: StudioCanvasDimensions | undefined;
  readonly fineStepNorm?: number | undefined;
  readonly coarseStepNorm?: number | undefined;
}

export interface StudioNudgeKeyMatch {
  readonly direction: StudioNudgeDirection;
  readonly shiftKey: boolean;
  readonly px: 1 | 10;
}

export type StudioShortcutHintId =
  | 'nudge-fine'
  | 'nudge-coarse'
  | 'duplicate'
  | 'delete'
  | 'multi-select'
  | 'undo-redo';

export interface StudioKeyboardShortcutHint {
  readonly id: StudioShortcutHintId;
  readonly keys: readonly string[];
  readonly messageKey:
    | 'shortcutNudgeFine'
    | 'shortcutNudgeCoarse'
    | 'shortcutDuplicate'
    | 'shortcutDelete'
    | 'shortcutMultiSelect'
    | 'shortcutUndoRedo';
}

export const STUDIO_ALIGNMENT_SHORTCUT_HINTS: readonly StudioKeyboardShortcutHint[] = [
  { id: 'nudge-fine', keys: ['Arrows'], messageKey: 'shortcutNudgeFine' },
  { id: 'nudge-coarse', keys: ['Shift', 'Arrows'], messageKey: 'shortcutNudgeCoarse' },
  { id: 'multi-select', keys: ['Shift', 'Click'], messageKey: 'shortcutMultiSelect' },
  { id: 'duplicate', keys: ['Ctrl/Cmd', 'D'], messageKey: 'shortcutDuplicate' },
  { id: 'delete', keys: ['Del'], messageKey: 'shortcutDelete' },
  { id: 'undo-redo', keys: ['Ctrl/Cmd', 'Z'], messageKey: 'shortcutUndoRedo' },
] as const;

const ARROW_CONTROL_ROLES: ReadonlySet<string> = new Set([
  'tab',
  'combobox',
  'menuitem',
  'slider',
]);

function isArrowInteractiveElement(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as {
    tagName?: unknown;
    getAttribute?: ((name: string) => string | null) | undefined;
  };
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'BUTTON') return true;
  if (typeof el.getAttribute === 'function') {
    const role = el.getAttribute('role');
    if (role && ARROW_CONTROL_ROLES.has(role)) return true;
  }
  return false;
}

/**
 * Returns true when focus/event target is inside a text-entry control (`<input>`, `<textarea>`,
 * `<select>`, or `contenteditable`), so arrow-key nudging never hijacks text cursor navigation.
 */
export function isTextInputEventTarget(target: unknown): boolean {
  return isEditableEventTarget(target);
}

/**
 * Matches arrow-key micro-nudge shortcuts (1px normal, 10px with Shift) while strictly ignoring
 * events inside `<input>`, `<textarea>`, `<select>`, `contenteditable`, modifier combos, or
 * interactive toolbar controls.
 */
export function matchStudioNudgeKeyEvent(event: {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly target?: unknown;
}): StudioNudgeKeyMatch | null {
  if (event.ctrlKey || event.metaKey || event.altKey) return null;
  if (isTextInputEventTarget(event.target)) return null;
  if (isArrowInteractiveElement(event.target)) return null;

  const px: 1 | 10 = event.shiftKey ? STUDIO_ALIGNMENT_COARSE_PX : STUDIO_ALIGNMENT_FINE_PX;
  switch (event.key) {
    case 'ArrowLeft':
      return { direction: 'left', shiftKey: event.shiftKey, px };
    case 'ArrowRight':
      return { direction: 'right', shiftKey: event.shiftKey, px };
    case 'ArrowUp':
      return { direction: 'up', shiftKey: event.shiftKey, px };
    case 'ArrowDown':
      return { direction: 'down', shiftKey: event.shiftKey, px };
    default:
      return null;
  }
}

/**
 * Aligns 2 or more selected fields on the same page and document to their leftmost edge,
 * clamped strictly within normalized `[0, 1]` page bounds.
 */
export function alignSamePageFieldsLeft<T extends StudioAlignableField>(
  fields: readonly T[],
  targetIds: ReadonlySet<string> | readonly string[],
  anchorId?: string | null,
): T[] {
  return alignFields(fields, targetIds, 'left', anchorId);
}

/**
 * Aligns 2 or more selected fields on the same page and document to their topmost edge,
 * clamped strictly within normalized `[0, 1]` page bounds.
 */
export function alignSamePageFieldsTop<T extends StudioAlignableField>(
  fields: readonly T[],
  targetIds: ReadonlySet<string> | readonly string[],
  anchorId?: string | null,
): T[] {
  return alignFields(fields, targetIds, 'top', anchorId);
}

/**
 * Matches width of 2 or more selected fields on the same page and document to the anchor field,
 * shifting coordinates inward via `clampFieldBox` so no field overflows `[0, 1]` page bounds.
 */
export function matchSamePageFieldsWidth<T extends StudioAlignableField>(
  fields: readonly T[],
  targetIds: ReadonlySet<string> | readonly string[],
  anchorId?: string | null,
): T[] {
  return matchFieldWidth(fields, targetIds, anchorId);
}

/**
 * Applies a single alignment action (`align-left`, `align-top`, or `match-width`) across
 * selected same-page fields deterministically.
 */
export function applyStudioAlignmentAction<T extends StudioAlignableField>(
  fields: readonly T[],
  targetIds: ReadonlySet<string> | readonly string[],
  action: StudioAlignmentAction,
  anchorId?: string | null,
): T[] {
  switch (action) {
    case 'align-left':
      return alignSamePageFieldsLeft(fields, targetIds, anchorId);
    case 'align-top':
      return alignSamePageFieldsTop(fields, targetIds, anchorId);
    case 'match-width':
      return matchSamePageFieldsWidth(fields, targetIds, anchorId);
  }
}

/**
 * Computes only the changed `{ fieldId, originBox, box }` updates between two field arrays so
 * undo/redo history is never polluted with no-op updates.
 */
export function computeStudioFieldBoxUpdates<T extends StudioAlignableField>(
  before: readonly T[],
  after: readonly T[],
  targetIds?: ReadonlySet<string> | readonly string[],
): StudioFieldBoxUpdate[] {
  const filterSet =
    targetIds === undefined ? null : targetIds instanceof Set ? targetIds : new Set(targetIds);
  const beforeById = new Map<string, T>();
  for (const field of before) {
    beforeById.set(field.localId, field);
  }

  const updates: StudioFieldBoxUpdate[] = [];
  for (const nextField of after) {
    if (filterSet && !filterSet.has(nextField.localId)) continue;
    const prevField = beforeById.get(nextField.localId);
    if (!prevField) continue;
    const originBox = clampFieldBox(prevField);
    const box = clampFieldBox(nextField);
    if (
      originBox.xNorm !== box.xNorm ||
      originBox.yNorm !== box.yNorm ||
      originBox.wNorm !== box.wNorm ||
      originBox.hNorm !== box.hNorm
    ) {
      updates.push({ fieldId: nextField.localId, originBox, box });
    }
  }
  return updates;
}

/**
 * Nudges a single field box by 1px (or 10px with Shift) relative to `canvasSize` when provided,
 * or by normalized step defaults (`0.002` / `0.02`), strictly clamped within `[0, 1]` bounds.
 */
export function nudgeFieldByPixels(
  box: NormalizedBox,
  direction: StudioNudgeDirection,
  options?: StudioNudgeOptions,
): NormalizedBox {
  const resolvedOptions = {
    coarse: options?.shiftKey === true,
    ...(options?.canvasSize ? { pageSize: options.canvasSize } : {}),
    fineStep: options?.fineStepNorm ?? STUDIO_NUDGE_FINE_NORM,
    coarseStep: options?.coarseStepNorm ?? STUDIO_NUDGE_COARSE_NORM,
  };
  return nudgeFieldWithinBounds(box, direction, resolvedOptions);
}

/**
 * Nudges a multi-field selection group by 1px (or 10px with Shift), capping the shared delta by
 * the most edge-constrained field so relative spacing never collapses at page boundaries.
 */
export function nudgeFieldGroupByPixels<T extends NormalizedBox>(
  boxes: readonly T[],
  direction: StudioNudgeDirection,
  options?: StudioNudgeOptions,
): T[] {
  const resolvedOptions = {
    coarse: options?.shiftKey === true,
    ...(options?.canvasSize ? { pageSize: options.canvasSize } : {}),
    fineStep: options?.fineStepNorm ?? STUDIO_NUDGE_FINE_NORM,
    coarseStep: options?.coarseStepNorm ?? STUDIO_NUDGE_COARSE_NORM,
  };
  return nudgeFieldGroupWithinBounds(boxes, direction, resolvedOptions);
}

/**
 * Computes the normalized delta per pixel along X and Y for a given canvas dimension.
 * Returns normalized defaults when canvas dimensions are missing or non-positive.
 */
export function resolvePixelNudgeStep(
  shiftKey: boolean,
  canvasSize?: StudioCanvasDimensions,
): { readonly stepX: number; readonly stepY: number } {
  if (
    canvasSize &&
    Number.isFinite(canvasSize.width) &&
    Number.isFinite(canvasSize.height) &&
    canvasSize.width > 0 &&
    canvasSize.height > 0
  ) {
    const px = shiftKey ? STUDIO_ALIGNMENT_COARSE_PX : STUDIO_ALIGNMENT_FINE_PX;
    return {
      stepX: roundNorm(px / canvasSize.width),
      stepY: roundNorm(px / canvasSize.height),
    };
  }
  const fallback = shiftKey ? STUDIO_NUDGE_COARSE_NORM : STUDIO_NUDGE_FINE_NORM;
  return { stepX: fallback, stepY: fallback };
}
