// SPDX-License-Identifier: AGPL-3.0-only
// Trusted-Types-safe mirror-element caret viewport coordinate helper and
// viewport-clamped floating popover positioning for Notes / & [[ triggers.

export interface TextareaCaretViewportCoords {
  top: number;
  left: number;
  bottom: number;
  lineHeight: number;
}

export interface FloatingCaretPopoverPosition {
  placement: 'bottom' | 'top';
  left: number;
  top?: number | undefined;
  bottomOffset?: number | undefined;
  maxWidth: number;
  maxHeight: number;
}

export interface CaretPopoverLayoutOptions {
  caret: TextareaCaretViewportCoords;
  viewportWidth: number;
  viewportHeight: number;
  preferredWidth: number;
  estimatedHeight: number;
  margin?: number | undefined;
  gap?: number | undefined;
}

const MIRROR_STYLE_PROPS = [
  'direction',
  'fontFamily',
  'fontSize',
  'fontStyle',
  'fontVariant',
  'fontWeight',
  'letterSpacing',
  'lineHeight',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'borderTopWidth',
  'borderRightWidth',
  'borderBottomWidth',
  'borderLeftWidth',
  'borderTopStyle',
  'borderRightStyle',
  'borderBottomStyle',
  'borderLeftStyle',
  'tabSize',
  'textAlign',
  'textIndent',
  'textTransform',
  'wordBreak',
  'wordSpacing',
] as const;

type MirrorStyleProp = (typeof MIRROR_STYLE_PROPS)[number];

function readComputedStyleValue(computed: CSSStyleDeclaration | null, prop: MirrorStyleProp): string {
  if (!computed) return '';
  const direct = (computed as unknown as Record<string, unknown>)[prop];
  if (typeof direct === 'string' && direct.length > 0) return direct;
  if (typeof computed.getPropertyValue === 'function') {
    const kebab = prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
    return computed.getPropertyValue(kebab) || '';
  }
  return '';
}

function parsePx(raw: string): number {
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Measures the viewport coordinates of `selectionIndex` inside `textarea` using a hidden,
 * Trusted-Types-safe mirror div (`createElement` + `createTextNode` + `textContent` only).
 */
export function getTextareaCaretViewportCoords(
  textarea: HTMLTextAreaElement,
  selectionIndex: number,
): TextareaCaretViewportCoords | null {
  if (typeof document === 'undefined' || typeof window === 'undefined' || !document.body) {
    return null;
  }

  const rect = textarea.getBoundingClientRect();
  const computed = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(textarea) : null;

  const mirror = document.createElement('div');
  mirror.setAttribute('aria-hidden', 'true');
  mirror.style.position = 'fixed';
  mirror.style.top = '0px';
  mirror.style.left = '-9999px';
  mirror.style.visibility = 'hidden';
  mirror.style.pointerEvents = 'none';
  mirror.style.whiteSpace = 'pre-wrap';
  mirror.style.overflowWrap = 'break-word';
  mirror.style.boxSizing = 'border-box';
  mirror.style.margin = '0';

  for (const prop of MIRROR_STYLE_PROPS) {
    const val = readComputedStyleValue(computed, prop);
    if (val) {
      mirror.style[prop] = val;
    }
  }

  const borderL = parsePx(readComputedStyleValue(computed, 'borderLeftWidth'));
  const borderR = parsePx(readComputedStyleValue(computed, 'borderRightWidth'));
  const rawScrollbarW =
    textarea.offsetWidth > 0 && textarea.clientWidth > 0
      ? Math.max(0, textarea.offsetWidth - textarea.clientWidth - borderL - borderR)
      : 0;
  const totalWidth = rect.width > 0 ? rect.width : textarea.offsetWidth;
  if (totalWidth > 0) {
    mirror.style.width = `${Math.max(1, totalWidth - rawScrollbarW)}px`;
  }

  const rawValue = typeof textarea.value === 'string' ? textarea.value : '';
  const safeIndex = Math.max(0, Math.min(selectionIndex, rawValue.length));
  const before = rawValue.slice(0, safeIndex);
  const afterChar = rawValue.slice(safeIndex, safeIndex + 1);

  mirror.appendChild(document.createTextNode(before));
  const marker = document.createElement('span');
  // Use a single character from the remaining text (replacing newline with zero-width space)
  // so inline layout metrics keep the marker on the active caret line cleanly.
  marker.textContent = afterChar && afterChar !== '\n' && afterChar !== '\r' ? afterChar : '\u200b';
  mirror.appendChild(marker);

  document.body.appendChild(mirror);
  try {
    const mirrorRect = mirror.getBoundingClientRect();
    const markerRect = marker.getBoundingClientRect();
    const hasRectDelta =
      Math.abs(markerRect.left - mirrorRect.left) > 0.01 ||
      Math.abs(markerRect.top - mirrorRect.top) > 0.01;

    const relLeft = hasRectDelta ? markerRect.left - mirrorRect.left : marker.offsetLeft;
    const relTop = hasRectDelta ? markerRect.top - mirrorRect.top : marker.offsetTop;

    const computedLineHeight = parsePx(readComputedStyleValue(computed, 'lineHeight'));
    const computedFontSize = parsePx(readComputedStyleValue(computed, 'fontSize'));
    const lineHeight =
      computedLineHeight > 0
        ? computedLineHeight
        : computedFontSize > 0
          ? Math.round(computedFontSize * 1.4)
          : hasRectDelta && markerRect.height > 0
            ? markerRect.height
            : 20;

    const scrollLeft = Number.isFinite(textarea.scrollLeft) ? textarea.scrollLeft : 0;
    const scrollTop = Number.isFinite(textarea.scrollTop) ? textarea.scrollTop : 0;

    const left = rect.left + relLeft - scrollLeft;
    const top = rect.top + relTop - scrollTop;

    return {
      top,
      left,
      bottom: top + lineHeight,
      lineHeight,
    };
  } finally {
    mirror.parentNode?.removeChild(mirror);
  }
}

/**
 * Clamps a caret-anchored popover inside the current viewport horizontally, and flips
 * above the caret when available space below is tighter than `estimatedHeight`.
 */
export function computeCaretPopoverPosition({
  caret,
  viewportWidth,
  viewportHeight,
  preferredWidth,
  estimatedHeight,
  margin = 12,
  gap = 6,
}: CaretPopoverLayoutOptions): FloatingCaretPopoverPosition {
  const safeVw = Math.max(200, Number.isFinite(viewportWidth) ? viewportWidth : 1024);
  const safeVh = Math.max(200, Number.isFinite(viewportHeight) ? viewportHeight : 768);
  const maxWidth = Math.max(160, Math.min(preferredWidth, safeVw - margin * 2));
  const maxLeft = Math.max(margin, safeVw - maxWidth - margin);
  const left = Math.round(Math.max(margin, Math.min(caret.left, maxLeft)));

  const spaceBelow = safeVh - caret.bottom - gap - margin;
  const spaceAbove = caret.top - gap - margin;

  if (spaceBelow < estimatedHeight && spaceAbove > spaceBelow) {
    const bottomOffset = Math.round(Math.max(margin, safeVh - (caret.top - gap)));
    const availableAbove = Math.max(0, safeVh - bottomOffset - margin);
    const maxHeight = Math.round(Math.min(340, availableAbove));
    return {
      placement: 'top',
      left,
      bottomOffset,
      maxWidth,
      maxHeight,
    };
  }

  const maxTop = Math.max(margin, safeVh - margin - 48);
  const top = Math.round(Math.max(margin, Math.min(caret.bottom + gap, maxTop)));
  const availableBelow = Math.max(0, safeVh - top - margin);
  const maxHeight = Math.round(Math.min(340, availableBelow));
  return {
    placement: 'bottom',
    left,
    top,
    maxWidth,
    maxHeight,
  };
}
