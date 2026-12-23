// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for pure deterministic required-field progress and jump-navigation helpers (#12006).
import { describe, expect, it } from 'vitest';
import type { EvaluateSignFieldLogicResult } from '@ludy/kernel-contract';
import {
  findNextIncompleteField,
  getRequiredFieldProgress,
  isAltNShortcut,
  orderSignFieldsByPosition,
  type PublicSignNavField,
} from '../src/features/sign/public-sign-field-nav.ts';
import type { CeremonyFieldAnswer } from '../src/lib/sign-ceremony-validation.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';

const EMPTY_LOGIC_EVAL: EvaluateSignFieldLogicResult = {
  visibleByFieldId: {},
  hiddenFieldIds: [],
  computedFormulas: {},
  formulaErrors: {},
  computedPricingTables: {},
  pricingTableErrors: {},
};

describe('Wave 39A: public-sign-field-nav deterministic ordering and progress (#12006)', () => {
  it('orders required fields deterministically by (docIndex, pageNumber, y, x) across multiple pages', () => {
    const fields: PublicSignNavField[] = [
      { id: 'p2-bottom', fieldType: 'signature', required: true, pageNumber: 2, yNorm: 0.8, xNorm: 0.2 },
      { id: 'p1-right', fieldType: 'date', required: true, pageNumber: 1, yNorm: 0.3, xNorm: 0.6 },
      { id: 'p1-left', fieldType: 'text', required: true, pageNumber: 1, yNorm: 0.3, xNorm: 0.1 },
      { id: 'p1-top', fieldType: 'initial', required: true, pageNumber: 1, yNorm: 0.1, xNorm: 0.5 },
      { id: 'p2-top', fieldType: 'checkbox', required: true, pageNumber: 2, yNorm: 0.15, xNorm: 0.1 },
      { id: 'doc2-p1', fieldType: 'stamp', required: true, pageNumber: 1, yNorm: 0.05, xNorm: 0.05, docIndex: 2 },
    ];

    const ordered = orderSignFieldsByPosition(fields);
    expect(ordered.map((f) => f.id)).toEqual([
      'p1-top',
      'p1-left',
      'p1-right',
      'p2-top',
      'p2-bottom',
      'doc2-p1',
    ]);
  });

  it('tracks live completion deterministically across all 11 supported field types', () => {
    const fields: PublicSignNavField[] = [
      { id: 'f-sig', fieldType: 'signature', required: true, pageNumber: 1, y: 0.1, x: 0.1 },
      { id: 'f-init', fieldType: 'initial', required: true, pageNumber: 1, y: 0.15, x: 0.1 },
      { id: 'f-text', fieldType: 'text', required: true, pageNumber: 1, y: 0.2, x: 0.1 },
      { id: 'f-date', fieldType: 'date', required: true, pageNumber: 1, y: 0.25, x: 0.1 },
      { id: 'f-check', fieldType: 'checkbox', required: true, pageNumber: 1, y: 0.3, x: 0.1 },
      {
        id: 'f-drop',
        fieldType: 'dropdown',
        required: true,
        pageNumber: 1,
        y: 0.35,
        x: 0.1,
        options: ['Basic', 'Pro'],
      },
      {
        id: 'f-radio',
        fieldType: 'radio',
        required: true,
        pageNumber: 1,
        y: 0.4,
        x: 0.1,
        options: ['Yes', 'No'],
      },
      { id: 'f-stamp', fieldType: 'stamp', required: true, pageNumber: 1, y: 0.45, x: 0.1 },
      { id: 'f-img', fieldType: 'image', required: true, pageNumber: 1, y: 0.5, x: 0.1 },
      { id: 'f-att', fieldType: 'attachment', required: true, pageNumber: 2, y: 0.1, x: 0.1 },
      { id: 'f-price', fieldType: 'pricing_table', required: true, pageNumber: 2, y: 0.2, x: 0.1 },
    ];

    const emptyProgress = getRequiredFieldProgress(fields, {});
    expect(emptyProgress.total).toBe(11);
    expect(emptyProgress.completed).toBe(0);
    expect(emptyProgress.remaining).toBe(11);
    expect(emptyProgress.percent).toBe(0);
    expect(emptyProgress.isComplete).toBe(false);
    expect(emptyProgress.firstIncompleteField?.id).toBe('f-sig');

    const answers: Record<string, CeremonyFieldAnswer> = {
      'f-sig': { signaturePngDataUrl: 'data:image/png;base64,AAA' },
      'f-init': { signaturePngDataUrl: 'data:image/png;base64,BBB' },
      'f-text': { valueText: 'Nguyen Van A' },
      'f-date': { valueText: '2026-12-23' },
      'f-check': { valueChecked: true },
      'f-drop': { valueText: 'Pro' },
      'f-radio': { valueText: 'Yes' },
      'f-stamp': { signaturePngDataUrl: 'data:image/png;base64,CCC' },
      'f-img': { signaturePngDataUrl: 'data:image/png;base64,DDD' },
      'f-att': {
        attachment: {
          fileId: 'file-1',
          filename: 'cccd.pdf',
          contentType: 'application/pdf',
          sizeBytes: 12000,
          sha256: 'abc',
          uploadedAt: null,
        },
      },
      'f-price': { valueText: '{"packageId":"standard"}' },
    };

    const fullProgress = getRequiredFieldProgress(fields, answers);
    expect(fullProgress.total).toBe(11);
    expect(fullProgress.completed).toBe(11);
    expect(fullProgress.remaining).toBe(0);
    expect(fullProgress.percent).toBe(100);
    expect(fullProgress.isComplete).toBe(true);
    expect(fullProgress.firstIncompleteField).toBeNull();
  });

  it('excludes optional and conditionally hidden fields from required progress', () => {
    const fields: PublicSignNavField[] = [
      { id: 'req-visible', fieldType: 'text', required: true, pageNumber: 1, yNorm: 0.1, xNorm: 0.1 },
      { id: 'opt-visible', fieldType: 'text', required: false, pageNumber: 1, yNorm: 0.2, xNorm: 0.1 },
      { id: 'req-hidden-prop', fieldType: 'text', required: true, pageNumber: 1, yNorm: 0.3, xNorm: 0.1, visible: false },
      { id: 'req-hidden-logic', fieldType: 'signature', required: true, pageNumber: 1, yNorm: 0.4, xNorm: 0.1 },
    ];

    const logicEval: EvaluateSignFieldLogicResult = {
      ...EMPTY_LOGIC_EVAL,
      visibleByFieldId: {
        'req-visible': true,
        'opt-visible': true,
        'req-hidden-logic': false,
      },
    };

    const progress = getRequiredFieldProgress(fields, {}, { logicEval });
    expect(progress.total).toBe(1);
    expect(progress.completed).toBe(0);
    expect(progress.remaining).toBe(1);
    expect(progress.orderedRequiredFields.map((f) => f.id)).toEqual(['req-visible']);
  });

  it('advances and wraps cleanly in findNextIncompleteField', () => {
    const fields: PublicSignNavField[] = [
      { id: 'f-3', fieldType: 'signature', required: true, pageNumber: 2, yNorm: 0.5, xNorm: 0.1 },
      { id: 'f-1', fieldType: 'text', required: true, pageNumber: 1, yNorm: 0.1, xNorm: 0.1 },
      { id: 'f-2', fieldType: 'date', required: true, pageNumber: 1, yNorm: 0.4, xNorm: 0.1 },
    ];

    // No active field -> first incomplete in (pageNumber, y, x) order
    expect(findNextIncompleteField(fields, {}, null)?.id).toBe('f-1');
    // Active on f-1 -> moves to f-2
    expect(findNextIncompleteField(fields, {}, 'f-1')?.id).toBe('f-2');
    // Active on f-3 (last) -> wraps to f-1
    expect(findNextIncompleteField(fields, {}, 'f-3')?.id).toBe('f-1');

    // When f-2 is just completed and was active, advances to f-3 rather than jumping back to f-1
    const afterFillingF2: Record<string, CeremonyFieldAnswer> = {
      'f-2': { valueText: '2026-12-23' },
    };
    expect(findNextIncompleteField(fields, afterFillingF2, 'f-2')?.id).toBe('f-3');

    // All complete -> returns null
    const allDone: Record<string, CeremonyFieldAnswer> = {
      'f-1': { valueText: 'Done' },
      'f-2': { valueText: '2026-12-23' },
      'f-3': { signaturePngDataUrl: 'data:image/png;base64,ZZZ' },
    };
    expect(findNextIncompleteField(fields, allDone, 'f-1')).toBeNull();
  });

  it('detects Alt+N keyboard shortcut across macOS and Windows/Linux without modifier conflicts', () => {
    expect(isAltNShortcut({ altKey: true, ctrlKey: false, metaKey: false, key: 'n', code: 'KeyN' })).toBe(true);
    expect(isAltNShortcut({ altKey: true, ctrlKey: false, metaKey: false, key: 'Dead', code: 'KeyN' })).toBe(true);
    expect(isAltNShortcut({ altKey: true, ctrlKey: false, metaKey: false, key: 'N' })).toBe(true);
    expect(isAltNShortcut({ altKey: false, ctrlKey: false, metaKey: false, key: 'n', code: 'KeyN' })).toBe(false);
    expect(isAltNShortcut({ altKey: true, ctrlKey: true, metaKey: false, key: 'n', code: 'KeyN' })).toBe(false);
    expect(isAltNShortcut({ altKey: true, ctrlKey: false, metaKey: true, key: 'n', code: 'KeyN' })).toBe(false);
  });

  it('keeps VI/EN i18n keys in parity, <= 140 chars, and free of em/en dashes', () => {
    const keys = [
      'requiredProgressPill',
      'jumpNextRequiredButton',
      'jumpNextRequiredAnnouncement',
      'submitMissingAnnouncement',
    ] as const;

    for (const key of keys) {
      const viVal = viCatalog.sign.ceremony[key];
      const enVal = en.sign.ceremony[key];
      expect(typeof viVal).toBe('string');
      expect(typeof enVal).toBe('string');
      expect(viVal.length).toBeGreaterThan(0);
      expect(enVal.length).toBeGreaterThan(0);
      expect(viVal.length).toBeLessThanOrEqual(140);
      expect(enVal.length).toBeLessThanOrEqual(140);
      expect(viVal).not.toMatch(/[\u2013\u2014]/);
      expect(enVal).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
