// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic geometry, multi-field alignment, duplication, nudging, and keyboard shortcut
// helpers for the eSign 3-pane Prepare Studio (Wave 40B, Slice 118, #12134).
import { clampFieldBox, roundNorm, type NormalizedBox } from '../../lib/sign-fields.ts';
import { isEditableEventTarget } from '../../lib/sign-prepare-studio.ts';

// Normalized [0, 1] step sizes (~1px fine and ~10px coarse on a standard ~600px PDF viewport).
export const STUDIO_NUDGE_FINE_NORM = 0.002;
export const STUDIO_NUDGE_COARSE_NORM = 0.02;
export const STUDIO_DUPLICATE_OFFSET_X = 0.02;
export const STUDIO_DUPLICATE_OFFSET_Y = 0.02;

export type StudioAlignAxis = 'left' | 'top';
export type StudioNudgeDirection = 'left' | 'right' | 'up' | 'down';

export interface StudioFieldGeometryItem extends NormalizedBox {
  readonly localId: string;
  readonly pageNumber: number;
  readonly documentId?: string | null | undefined;
  readonly docIndex?: number | undefined;
}

export type StudioKeyboardAction =
  | { readonly type: 'duplicate' }
  | { readonly type: 'delete' }
  | { readonly type: 'nudge'; readonly direction: StudioNudgeDirection; readonly coarse: boolean };

function toIdSet(ids: ReadonlySet<string> | readonly string[]): ReadonlySet<string> {
  return ids instanceof Set ? ids : new Set(ids);
}

function isSamePageAndDoc(a: StudioFieldGeometryItem, b: StudioFieldGeometryItem): boolean {
  return (
    a.pageNumber === b.pageNumber &&
    (a.documentId ?? null) === (b.documentId ?? null) &&
    (a.docIndex ?? 1) === (b.docIndex ?? 1)
  );
}

function resolveAnchorAndTargets<T extends StudioFieldGeometryItem>(
  fields: readonly T[],
  targetIds: ReadonlySet<string> | readonly string[],
  anchorId?: string | null,
): { readonly anchor: T; readonly targetIdSet: ReadonlySet<string>; readonly targets: readonly T[] } | null {
  const idSet = toIdSet(targetIds);
  if (idSet.size < 2 || fields.length < 2) return null;

  let anchor: T | undefined;
  if (anchorId && idSet.has(anchorId)) {
    anchor = fields.find((f) => f.localId === anchorId);
  }
  if (!anchor) {
    anchor = fields.find((f) => idSet.has(f.localId));
  }
  if (!anchor) return null;

  const samePageTargets = fields.filter((f) => idSet.has(f.localId) && isSamePageAndDoc(f, anchor));
  if (samePageTargets.length < 2) return null;

  return {
    anchor,
    targetIdSet: new Set(samePageTargets.map((f) => f.localId)),
    targets: samePageTargets,
  };
}

/**
 * Nudges a field box by a fine (~1px / 0.002) or coarse (~10px / 0.02) step while clamping
 * strictly inside normalized [0, 1] page bounds and preserving width and height.
 */
export function nudgeFieldWithinBounds(
  box: NormalizedBox,
  direction: StudioNudgeDirection,
  options?: {
    readonly coarse?: boolean;
    readonly fineStep?: number;
    readonly coarseStep?: number;
    readonly pageSize?: { readonly width: number; readonly height: number };
  },
): NormalizedBox {
  const clamped = clampFieldBox(box);
  const coarse = options?.coarse === true;
  let stepX: number;
  let stepY: number;

  if (
    options?.pageSize &&
    Number.isFinite(options.pageSize.width) &&
    Number.isFinite(options.pageSize.height) &&
    options.pageSize.width > 0 &&
    options.pageSize.height > 0
  ) {
    const px = coarse ? 10 : 1;
    stepX = px / options.pageSize.width;
    stepY = px / options.pageSize.height;
  } else {
    const fine =
      options?.fineStep !== undefined && Number.isFinite(options.fineStep) && options.fineStep > 0
        ? options.fineStep
        : STUDIO_NUDGE_FINE_NORM;
    const coarseStep =
      options?.coarseStep !== undefined && Number.isFinite(options.coarseStep) && options.coarseStep > 0
        ? options.coarseStep
        : STUDIO_NUDGE_COARSE_NORM;
    stepX = coarse ? coarseStep : fine;
    stepY = stepX;
  }

  const dx = direction === 'right' ? stepX : direction === 'left' ? -stepX : 0;
  const dy = direction === 'down' ? stepY : direction === 'up' ? -stepY : 0;

  return clampFieldBox({
    xNorm: clamped.xNorm + dx,
    yNorm: clamped.yNorm + dy,
    wNorm: clamped.wNorm,
    hNorm: clamped.hNorm,
  });
}

/**
 * Nudges a group of selected fields by a shared delta capped by the most constrained field on the
 * movement axis so relative spacing between fields never collapses at page edges.
 */
export function nudgeFieldGroupWithinBounds<T extends NormalizedBox>(
  boxes: readonly T[],
  direction: StudioNudgeDirection,
  options?: {
    readonly coarse?: boolean;
    readonly fineStep?: number;
    readonly coarseStep?: number;
    readonly pageSize?: { readonly width: number; readonly height: number };
  },
): T[] {
  if (boxes.length === 0) return [];
  const clampedBoxes = boxes.map((item) => clampFieldBox(item));
  const coarse = options?.coarse === true;
  let stepX: number;
  let stepY: number;

  if (
    options?.pageSize &&
    Number.isFinite(options.pageSize.width) &&
    Number.isFinite(options.pageSize.height) &&
    options.pageSize.width > 0 &&
    options.pageSize.height > 0
  ) {
    const px = coarse ? 10 : 1;
    stepX = px / options.pageSize.width;
    stepY = px / options.pageSize.height;
  } else {
    const fine =
      options?.fineStep !== undefined && Number.isFinite(options.fineStep) && options.fineStep > 0
        ? options.fineStep
        : STUDIO_NUDGE_FINE_NORM;
    const coarseStep =
      options?.coarseStep !== undefined && Number.isFinite(options.coarseStep) && options.coarseStep > 0
        ? options.coarseStep
        : STUDIO_NUDGE_COARSE_NORM;
    stepX = coarse ? coarseStep : fine;
    stepY = stepX;
  }

  let appliedDx = 0;
  let appliedDy = 0;
  if (direction === 'left') {
    const maxMove = Math.min(...clampedBoxes.map((b) => b.xNorm));
    appliedDx = -Math.min(stepX, Math.max(0, maxMove));
  } else if (direction === 'right') {
    const maxMove = Math.min(...clampedBoxes.map((b) => Math.max(0, roundNorm(1 - (b.xNorm + b.wNorm)))));
    appliedDx = Math.min(stepX, Math.max(0, maxMove));
  } else if (direction === 'up') {
    const maxMove = Math.min(...clampedBoxes.map((b) => b.yNorm));
    appliedDy = -Math.min(stepY, Math.max(0, maxMove));
  } else {
    const maxMove = Math.min(...clampedBoxes.map((b) => Math.max(0, roundNorm(1 - (b.yNorm + b.hNorm)))));
    appliedDy = Math.min(stepY, Math.max(0, maxMove));
  }

  return boxes.map((item, idx) => {
    const clamped = clampedBoxes[idx]!;
    const nextBox = clampFieldBox({
      xNorm: clamped.xNorm + appliedDx,
      yNorm: clamped.yNorm + appliedDy,
      wNorm: clamped.wNorm,
      hNorm: clamped.hNorm,
    });
    return { ...item, ...nextBox };
  });
}

/**
 * Duplicates a field's geometry with a small offset, flipping the offset inward when the source
 * field sits near the right or bottom page edge so the duplicate stays strictly within [0, 1] bounds.
 */
export function duplicateFieldWithinBounds<T extends NormalizedBox>(
  field: T,
  options?: { readonly offsetX?: number; readonly offsetY?: number },
): T {
  const clamped = clampFieldBox(field);
  const offsetX =
    options?.offsetX !== undefined && Number.isFinite(options.offsetX)
      ? Math.max(0, options.offsetX)
      : STUDIO_DUPLICATE_OFFSET_X;
  const offsetY =
    options?.offsetY !== undefined && Number.isFinite(options.offsetY)
      ? Math.max(0, options.offsetY)
      : STUDIO_DUPLICATE_OFFSET_Y;

  const maxX = Math.max(0, roundNorm(1 - clamped.wNorm));
  const maxY = Math.max(0, roundNorm(1 - clamped.hNorm));

  let nextX: number;
  if (clamped.xNorm + offsetX <= maxX + 1e-9) {
    nextX = clamped.xNorm + offsetX;
  } else if (clamped.xNorm - offsetX >= -1e-9) {
    nextX = clamped.xNorm - offsetX;
  } else {
    nextX = maxX;
  }

  let nextY: number;
  if (clamped.yNorm + offsetY <= maxY + 1e-9) {
    nextY = clamped.yNorm + offsetY;
  } else if (clamped.yNorm - offsetY >= -1e-9) {
    nextY = clamped.yNorm - offsetY;
  } else {
    nextY = maxY;
  }

  const nextBox = clampFieldBox({
    xNorm: nextX,
    yNorm: nextY,
    wNorm: clamped.wNorm,
    hNorm: clamped.hNorm,
  });

  return {
    ...field,
    ...nextBox,
  };
}

/**
 * Aligns 2 or more selected fields on the same page to the leftmost (`left`) or topmost (`top`)
 * edge while clamping strictly within normalized [0, 1] page bounds.
 */
export function alignFields<T extends StudioFieldGeometryItem>(
  fields: readonly T[],
  targetIds: ReadonlySet<string> | readonly string[],
  axis: StudioAlignAxis,
  anchorId?: string | null,
): T[] {
  const resolved = resolveAnchorAndTargets(fields, targetIds, anchorId);
  if (!resolved) return [...fields];

  if (axis === 'left') {
    const minX = Math.min(...resolved.targets.map((f) => clampFieldBox(f).xNorm));
    return fields.map((field) => {
      if (!resolved.targetIdSet.has(field.localId)) return field;
      const clamped = clampFieldBox(field);
      const nextBox = clampFieldBox({
        xNorm: minX,
        yNorm: clamped.yNorm,
        wNorm: clamped.wNorm,
        hNorm: clamped.hNorm,
      });
      return { ...field, ...nextBox };
    });
  }

  const minY = Math.min(...resolved.targets.map((f) => clampFieldBox(f).yNorm));
  return fields.map((field) => {
    if (!resolved.targetIdSet.has(field.localId)) return field;
    const clamped = clampFieldBox(field);
    const nextBox = clampFieldBox({
      xNorm: clamped.xNorm,
      yNorm: minY,
      wNorm: clamped.wNorm,
      hNorm: clamped.hNorm,
    });
    return { ...field, ...nextBox };
  });
}

/**
 * Matches width and/or height of 2 or more selected fields on the same page to the anchor field,
 * shifting coordinates inward via `clampFieldBox` if the resized field would overflow [0, 1] bounds.
 */
export function matchFieldDimensions<T extends StudioFieldGeometryItem>(
  fields: readonly T[],
  targetIds: ReadonlySet<string> | readonly string[],
  options?: {
    readonly width?: boolean;
    readonly height?: boolean;
    readonly anchorId?: string | null;
  },
): T[] {
  const matchW = options?.width ?? true;
  const matchH = options?.height ?? false;
  if (!matchW && !matchH) return [...fields];

  const resolved = resolveAnchorAndTargets(fields, targetIds, options?.anchorId);
  if (!resolved) return [...fields];

  const anchorBox = clampFieldBox(resolved.anchor);
  return fields.map((field) => {
    if (!resolved.targetIdSet.has(field.localId)) return field;
    const clamped = clampFieldBox(field);
    const nextBox = clampFieldBox({
      xNorm: clamped.xNorm,
      yNorm: clamped.yNorm,
      wNorm: matchW ? anchorBox.wNorm : clamped.wNorm,
      hNorm: matchH ? anchorBox.hNorm : clamped.hNorm,
    });
    return { ...field, ...nextBox };
  });
}

/**
 * Matches width of 2 or more selected fields on the same page to the anchor field's width,
 * keeping every field strictly inside [0, 1] page bounds.
 */
export function matchFieldWidth<T extends StudioFieldGeometryItem>(
  fields: readonly T[],
  targetIds: ReadonlySet<string> | readonly string[],
  anchorId?: string | null,
): T[] {
  return matchFieldDimensions(fields, targetIds, {
    width: true,
    height: false,
    ...(anchorId !== undefined ? { anchorId } : {}),
  });
}

const ARROW_INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  'tab',
  'combobox',
  'menuitem',
  'slider',
]);

function isArrowInteractiveControl(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as {
    tagName?: unknown;
    getAttribute?: ((name: string) => string | null) | undefined;
  };
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'BUTTON') return true;
  if (typeof el.getAttribute === 'function') {
    const role = el.getAttribute('role');
    if (role && ARROW_INTERACTIVE_ROLES.has(role)) return true;
  }
  return false;
}

/**
 * Matches Prepare Studio field keyboard shortcuts (`Ctrl/Cmd+D` duplicate, `Arrow` fine nudge,
 * `Shift+Arrow` coarse nudge, `Delete`/`Backspace` remove) while strictly ignoring events whose
 * target is an `<input>`, `<textarea>`, `<select>`, or `contenteditable` element, and ignoring
 * Arrow keys on interactive toolbar/sidebar controls (`button`, `tab`, `combobox`, `menuitem`, `slider`).
 */
export function matchStudioFieldShortcut(event: {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly target?: unknown;
}): StudioKeyboardAction | null {
  if (event.altKey) return null;
  if (isEditableEventTarget(event.target)) return null;

  const hasModifier = event.ctrlKey || event.metaKey;
  if (hasModifier) {
    if (!event.shiftKey && event.key.toLowerCase() === 'd') {
      return { type: 'duplicate' };
    }
    return null;
  }

  if (event.key === 'Delete' || event.key === 'Backspace') {
    return { type: 'delete' };
  }

  if (event.key.startsWith('Arrow') && isArrowInteractiveControl(event.target)) {
    return null;
  }

  switch (event.key) {
    case 'ArrowLeft':
      return { type: 'nudge', direction: 'left', coarse: event.shiftKey };
    case 'ArrowRight':
      return { type: 'nudge', direction: 'right', coarse: event.shiftKey };
    case 'ArrowUp':
      return { type: 'nudge', direction: 'up', coarse: event.shiftKey };
    case 'ArrowDown':
      return { type: 'nudge', direction: 'down', coarse: event.shiftKey };
    default:
      return null;
  }
}
