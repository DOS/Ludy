// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for eSign Wave 40B (Slice 118, #12134): Prepare Studio geometry helpers,
// multi-field alignment, width matching, bounds-safe duplication/nudging, and keyboard shortcuts.
import { describe, expect, it } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import {
  STUDIO_DUPLICATE_OFFSET_X,
  STUDIO_DUPLICATE_OFFSET_Y,
  STUDIO_NUDGE_COARSE_NORM,
  STUDIO_NUDGE_FINE_NORM,
  alignFields,
  duplicateFieldWithinBounds,
  matchFieldDimensions,
  matchFieldWidth,
  matchStudioFieldShortcut,
  nudgeFieldGroupWithinBounds,
  nudgeFieldWithinBounds,
  type StudioFieldGeometryItem,
} from '../src/features/sign/studio-field-geometry.ts';

interface TestField extends StudioFieldGeometryItem {
  readonly label?: string | null;
}

function makeField(overrides: Partial<TestField> = {}): TestField {
  return {
    localId: 'f-1',
    documentId: 'doc-1',
    docIndex: 1,
    pageNumber: 1,
    xNorm: 0.2,
    yNorm: 0.3,
    wNorm: 0.2,
    hNorm: 0.08,
    label: 'Signature',
    ...overrides,
  };
}

describe('studio-field-geometry (#12134)', () => {
  describe('nudgeFieldWithinBounds', () => {
    it('nudges fine (default) and coarse (Shift) steps in all four directions', () => {
      const box = { xNorm: 0.3, yNorm: 0.4, wNorm: 0.2, hNorm: 0.1 };

      expect(nudgeFieldWithinBounds(box, 'right')).toEqual({
        ...box,
        xNorm: 0.3 + STUDIO_NUDGE_FINE_NORM,
      });
      expect(nudgeFieldWithinBounds(box, 'left')).toEqual({
        ...box,
        xNorm: 0.3 - STUDIO_NUDGE_FINE_NORM,
      });
      expect(nudgeFieldWithinBounds(box, 'down')).toEqual({
        ...box,
        yNorm: 0.4 + STUDIO_NUDGE_FINE_NORM,
      });
      expect(nudgeFieldWithinBounds(box, 'up')).toEqual({
        ...box,
        yNorm: 0.4 - STUDIO_NUDGE_FINE_NORM,
      });

      expect(nudgeFieldWithinBounds(box, 'right', { coarse: true })).toEqual({
        ...box,
        xNorm: 0.3 + STUDIO_NUDGE_COARSE_NORM,
      });
      expect(nudgeFieldWithinBounds(box, 'up', { coarse: true })).toEqual({
        ...box,
        yNorm: 0.4 - STUDIO_NUDGE_COARSE_NORM,
      });
    });

    it('supports pixel-exact 1px and 10px steps when pageSize is provided', () => {
      const box = { xNorm: 0.5, yNorm: 0.5, wNorm: 0.2, hNorm: 0.1 };
      const fineRight = nudgeFieldWithinBounds(box, 'right', {
        coarse: false,
        pageSize: { width: 500, height: 1000 },
      });
      expect(fineRight.xNorm).toBeCloseTo(0.502, 6);
      expect(fineRight.yNorm).toBeCloseTo(0.5, 6);

      const coarseDown = nudgeFieldWithinBounds(box, 'down', {
        coarse: true,
        pageSize: { width: 500, height: 1000 },
      });
      expect(coarseDown.yNorm).toBeCloseTo(0.51, 6);
      expect(coarseDown.xNorm).toBeCloseTo(0.5, 6);
    });

    it('clamps strictly within [0, 1] page bounds without shrinking width or height', () => {
      const topLeft = { xNorm: 0.001, yNorm: 0.001, wNorm: 0.25, hNorm: 0.08 };
      const nudgedLeft = nudgeFieldWithinBounds(topLeft, 'left', { coarse: true });
      expect(nudgedLeft.xNorm).toBe(0);
      expect(nudgedLeft.wNorm).toBe(0.25);

      const nudgedUp = nudgeFieldWithinBounds(topLeft, 'up', { coarse: true });
      expect(nudgedUp.yNorm).toBe(0);
      expect(nudgedUp.hNorm).toBe(0.08);

      const bottomRight = { xNorm: 0.745, yNorm: 0.915, wNorm: 0.25, hNorm: 0.08 };
      const nudgedRight = nudgeFieldWithinBounds(bottomRight, 'right', { coarse: true });
      expect(nudgedRight.xNorm).toBeCloseTo(0.75, 6);
      expect(nudgedRight.xNorm + nudgedRight.wNorm).toBeLessThanOrEqual(1);

      const nudgedDown = nudgeFieldWithinBounds(bottomRight, 'down', { coarse: true });
      expect(nudgedDown.yNorm).toBeCloseTo(0.92, 6);
      expect(nudgedDown.yNorm + nudgedDown.hNorm).toBeLessThanOrEqual(1);
    });

    it('preserves relative spacing across a nudged field group when one field hits a page edge', () => {
      const nearLeft = makeField({ localId: 'f1', xNorm: 0.005, yNorm: 0.2, wNorm: 0.2, hNorm: 0.08 });
      const furtherRight = makeField({ localId: 'f2', xNorm: 0.305, yNorm: 0.2, wNorm: 0.2, hNorm: 0.08 });

      const nudgedLeft = nudgeFieldGroupWithinBounds([nearLeft, furtherRight], 'left', { coarse: true });
      // Delta is capped by nearLeft (0.005), so both move left by 0.005 and keep 0.30 spacing
      expect(nudgedLeft[0]?.xNorm).toBeCloseTo(0, 6);
      expect(nudgedLeft[1]?.xNorm).toBeCloseTo(0.3, 6);
      expect((nudgedLeft[1]?.xNorm ?? 0) - (nudgedLeft[0]?.xNorm ?? 0)).toBeCloseTo(0.3, 6);
    });
  });

  describe('duplicateFieldWithinBounds', () => {
    it('offsets duplicated field by default delta without mutating the source field', () => {
      const source = makeField({ xNorm: 0.2, yNorm: 0.3, wNorm: 0.24, hNorm: 0.08, label: 'Buyer' });
      const duplicate = duplicateFieldWithinBounds(source);

      expect(source.xNorm).toBe(0.2);
      expect(source.yNorm).toBe(0.3);
      expect(duplicate.xNorm).toBeCloseTo(0.2 + STUDIO_DUPLICATE_OFFSET_X, 6);
      expect(duplicate.yNorm).toBeCloseTo(0.3 + STUDIO_DUPLICATE_OFFSET_Y, 6);
      expect(duplicate.wNorm).toBe(0.24);
      expect(duplicate.hNorm).toBe(0.08);
      expect(duplicate.label).toBe('Buyer');
    });

    it('flips offset inward when duplicating a field near the right or bottom page edge', () => {
      const corner = makeField({ xNorm: 0.75, yNorm: 0.91, wNorm: 0.24, hNorm: 0.08 });
      const duplicate = duplicateFieldWithinBounds(corner);

      expect(duplicate.xNorm).toBeCloseTo(0.75 - STUDIO_DUPLICATE_OFFSET_X, 6);
      expect(duplicate.yNorm).toBeCloseTo(0.91 - STUDIO_DUPLICATE_OFFSET_Y, 6);
      expect(duplicate.xNorm).toBeGreaterThanOrEqual(0);
      expect(duplicate.yNorm).toBeGreaterThanOrEqual(0);
      expect(duplicate.xNorm + duplicate.wNorm).toBeLessThanOrEqual(1);
      expect(duplicate.yNorm + duplicate.hNorm).toBeLessThanOrEqual(1);
    });

    it('stays within [0, 1] bounds even for a full-page field', () => {
      const full = makeField({ xNorm: 0, yNorm: 0, wNorm: 1, hNorm: 1 });
      const duplicate = duplicateFieldWithinBounds(full);
      expect(duplicate.xNorm).toBe(0);
      expect(duplicate.yNorm).toBe(0);
      expect(duplicate.wNorm).toBe(1);
      expect(duplicate.hNorm).toBe(1);
    });
  });

  describe('alignFields', () => {
    it('aligns selected same-page fields to the leftmost edge and leaves others untouched', () => {
      const f1 = makeField({ localId: 'f1', pageNumber: 1, xNorm: 0.4, yNorm: 0.2 });
      const f2 = makeField({ localId: 'f2', pageNumber: 1, xNorm: 0.15, yNorm: 0.45 });
      const f3 = makeField({ localId: 'f3', pageNumber: 1, xNorm: 0.6, yNorm: 0.6 });
      const otherPage = makeField({ localId: 'f4', pageNumber: 2, xNorm: 0.05, yNorm: 0.1 });

      const result = alignFields([f1, f2, f3, otherPage], ['f1', 'f2', 'f4'], 'left', 'f1');
      expect(result[0]?.xNorm).toBeCloseTo(0.15, 6);
      expect(result[0]?.yNorm).toBe(0.2);
      expect(result[1]?.xNorm).toBeCloseTo(0.15, 6);
      expect(result[1]?.yNorm).toBe(0.45);
      // Unselected field on page 1 stays untouched
      expect(result[2]).toBe(f3);
      // Selected field on page 2 is ignored because anchor is on page 1
      expect(result[3]).toBe(otherPage);
    });

    it('aligns selected same-page fields to the topmost edge', () => {
      const f1 = makeField({ localId: 'f1', pageNumber: 1, xNorm: 0.1, yNorm: 0.5 });
      const f2 = makeField({ localId: 'f2', pageNumber: 1, xNorm: 0.45, yNorm: 0.22 });
      const result = alignFields([f1, f2], new Set(['f1', 'f2']), 'top');

      expect(result[0]?.yNorm).toBeCloseTo(0.22, 6);
      expect(result[0]?.xNorm).toBe(0.1);
      expect(result[1]?.yNorm).toBeCloseTo(0.22, 6);
      expect(result[1]?.xNorm).toBe(0.45);
    });

    it('is a no-op when fewer than 2 selected fields share the same page', () => {
      const f1 = makeField({ localId: 'f1', pageNumber: 1, xNorm: 0.4, yNorm: 0.2 });
      const f2 = makeField({ localId: 'f2', pageNumber: 2, xNorm: 0.1, yNorm: 0.1 });
      const result = alignFields([f1, f2], ['f1', 'f2'], 'left', 'f1');
      expect(result[0]).toBe(f1);
      expect(result[1]).toBe(f2);
    });
  });

  describe('matchFieldWidth and matchFieldDimensions', () => {
    it('matches width to the anchor field and shifts xNorm inward to prevent right-edge overflow', () => {
      const anchor = makeField({ localId: 'anchor', pageNumber: 1, xNorm: 0.1, yNorm: 0.2, wNorm: 0.35, hNorm: 0.08 });
      const nearRight = makeField({ localId: 'right', pageNumber: 1, xNorm: 0.8, yNorm: 0.4, wNorm: 0.15, hNorm: 0.06 });
      const untouched = makeField({ localId: 'other', pageNumber: 1, xNorm: 0.2, yNorm: 0.7, wNorm: 0.12, hNorm: 0.05 });

      const result = matchFieldWidth([anchor, nearRight, untouched], ['anchor', 'right'], 'anchor');
      expect(result[0]?.wNorm).toBe(0.35);
      expect(result[1]?.wNorm).toBe(0.35);
      expect(result[1]?.xNorm).toBeCloseTo(0.65, 6);
      expect((result[1]?.xNorm ?? 0) + (result[1]?.wNorm ?? 0)).toBeLessThanOrEqual(1);
      expect(result[1]?.hNorm).toBe(0.06);
      expect(result[2]).toBe(untouched);
    });

    it('matches both width and height when requested and clamps near bottom-right edge', () => {
      const anchor = makeField({ localId: 'a', pageNumber: 1, xNorm: 0.1, yNorm: 0.1, wNorm: 0.3, hNorm: 0.2 });
      const target = makeField({ localId: 'b', pageNumber: 1, xNorm: 0.85, yNorm: 0.9, wNorm: 0.1, hNorm: 0.05 });

      const result = matchFieldDimensions([anchor, target], ['a', 'b'], {
        width: true,
        height: true,
        anchorId: 'a',
      });
      expect(result[1]?.wNorm).toBe(0.3);
      expect(result[1]?.hNorm).toBe(0.2);
      expect(result[1]?.xNorm).toBeCloseTo(0.7, 6);
      expect(result[1]?.yNorm).toBeCloseTo(0.8, 6);
      expect((result[1]?.xNorm ?? 0) + (result[1]?.wNorm ?? 0)).toBeLessThanOrEqual(1);
      expect((result[1]?.yNorm ?? 0) + (result[1]?.hNorm ?? 0)).toBeLessThanOrEqual(1);
    });
  });

  describe('matchStudioFieldShortcut', () => {
    it('matches Ctrl/Cmd+D duplicate, Arrow fine/coarse nudge, and Delete/Backspace', () => {
      expect(
        matchStudioFieldShortcut({ key: 'd', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false }),
      ).toEqual({ type: 'duplicate' });
      expect(
        matchStudioFieldShortcut({ key: 'D', ctrlKey: false, metaKey: true, shiftKey: false, altKey: false }),
      ).toEqual({ type: 'duplicate' });

      expect(
        matchStudioFieldShortcut({ key: 'ArrowLeft', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false }),
      ).toEqual({ type: 'nudge', direction: 'left', coarse: false });
      expect(
        matchStudioFieldShortcut({ key: 'ArrowRight', ctrlKey: false, metaKey: false, shiftKey: true, altKey: false }),
      ).toEqual({ type: 'nudge', direction: 'right', coarse: true });
      expect(
        matchStudioFieldShortcut({ key: 'ArrowUp', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false }),
      ).toEqual({ type: 'nudge', direction: 'up', coarse: false });
      expect(
        matchStudioFieldShortcut({ key: 'ArrowDown', ctrlKey: false, metaKey: false, shiftKey: true, altKey: false }),
      ).toEqual({ type: 'nudge', direction: 'down', coarse: true });

      expect(
        matchStudioFieldShortcut({ key: 'Delete', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false }),
      ).toEqual({ type: 'delete' });
      expect(
        matchStudioFieldShortcut({ key: 'Backspace', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false }),
      ).toEqual({ type: 'delete' });
    });

    it('ignores unsupported modifier combos and Alt+Arrow resize', () => {
      expect(
        matchStudioFieldShortcut({ key: 'ArrowRight', ctrlKey: false, metaKey: false, shiftKey: false, altKey: true }),
      ).toBeNull();
      expect(
        matchStudioFieldShortcut({ key: 'd', ctrlKey: true, metaKey: false, shiftKey: true, altKey: false }),
      ).toBeNull();
      expect(
        matchStudioFieldShortcut({ key: 'ArrowLeft', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false }),
      ).toBeNull();
      expect(
        matchStudioFieldShortcut({ key: 'Backspace', ctrlKey: false, metaKey: true, shiftKey: false, altKey: false }),
      ).toBeNull();
    });

    it('never hijacks typing when focus is inside input, textarea, select, or contenteditable', () => {
      const editableTargets = [
        { tagName: 'INPUT' },
        { tagName: 'TEXTAREA' },
        { tagName: 'SELECT' },
        { tagName: 'DIV', isContentEditable: true },
        { tagName: 'DIV', contentEditable: 'true' },
        { tagName: 'SPAN', closest: () => ({ tagName: 'INPUT' }) },
      ];

      for (const target of editableTargets) {
        expect(
          matchStudioFieldShortcut({ key: 'd', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, target }),
        ).toBeNull();
        expect(
          matchStudioFieldShortcut({
            key: 'ArrowRight',
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            altKey: false,
            target,
          }),
        ).toBeNull();
        expect(
          matchStudioFieldShortcut({
            key: 'Backspace',
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            altKey: false,
            target,
          }),
        ).toBeNull();
      }
    });

    it('ignores Arrow keys when focus is on interactive controls like buttons, tabs, or sliders', () => {
      const interactiveTargets = [
        { tagName: 'BUTTON' },
        { tagName: 'DIV', getAttribute: (name: string) => (name === 'role' ? 'tab' : null) },
        { tagName: 'DIV', getAttribute: (name: string) => (name === 'role' ? 'slider' : null) },
      ];
      for (const target of interactiveTargets) {
        expect(
          matchStudioFieldShortcut({
            key: 'ArrowRight',
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            altKey: false,
            target,
          }),
        ).toBeNull();
      }
    });
  });

  describe('i18n parity for selectionBar', () => {
    it('keeps vi.ts and en.ts selectionBar keys in 100% parity with zero em/en dashes', () => {
      const enKeys = Object.keys(en.sign.prepareStudio.selectionBar).sort();
      const viKeys = Object.keys(viCatalog.sign.prepareStudio.selectionBar).sort();
      expect(enKeys).toEqual(viKeys);
      const serialized = JSON.stringify({
        en: en.sign.prepareStudio.selectionBar,
        vi: viCatalog.sign.prepareStudio.selectionBar,
      });
      expect(serialized).not.toMatch(/[\u2013\u2014]/);
    });
  });
});
