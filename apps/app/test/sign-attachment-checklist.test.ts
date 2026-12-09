// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Slice 23 (#7785): attachment checklist packs, non-overlapping coordinate planning,
// and VI/EN i18n parity with zero em/en dashes.
import { describe, expect, it } from 'vitest';
import { catalog } from '../src/i18n/catalog.ts';
import {
  SIGN_ATTACHMENT_CHECKLIST_PACKS,
  SIGN_ATTACHMENT_PRESET_KEYS,
  planAttachmentChecklistPack,
} from '../src/lib/sign-fields.ts';

function boxesOverlap(
  a: { xNorm: number; yNorm: number; wNorm: number; hNorm: number },
  b: { xNorm: number; yNorm: number; wNorm: number; hNorm: number },
): boolean {
  return (
    a.xNorm < b.xNorm + b.wNorm &&
    a.xNorm + a.wNorm > b.xNorm &&
    a.yNorm < b.yNorm + b.hNorm &&
    a.yNorm + a.hNorm > b.yNorm
  );
}

describe('planAttachmentChecklistPack (#7785)', () => {
  it('plans non-overlapping required attachment fields with unique fieldKeys for every pack', () => {
    const signerId = '00000000-0000-4000-8000-000000000001';
    for (const [packKey, presetKeys] of Object.entries(SIGN_ATTACHMENT_CHECKLIST_PACKS)) {
      const labels = presetKeys.map((k) => `${packKey}-${k}`);
      const planned = planAttachmentChecklistPack({
        signerId,
        pageNumber: 1,
        labels,
        existingFields: [
          {
            pageNumber: 1,
            xNorm: 0.68,
            yNorm: 0.08,
            wNorm: 0.26,
            hNorm: 0.06,
            fieldKey: 'existing_field',
          },
        ],
      });

      expect(planned).toHaveLength(labels.length);
      const keys = new Set(planned.map((p) => p.fieldKey));
      expect(keys.size).toBe(labels.length);

      for (let i = 0; i < planned.length; i += 1) {
        const cur = planned[i]!;
        expect(cur.fieldType).toBe('attachment');
        expect(cur.required).toBe(true);
        expect(cur.signerId).toBe(signerId);
        expect(cur.xNorm).toBeGreaterThanOrEqual(0);
        expect(cur.yNorm).toBeGreaterThanOrEqual(0);
        expect(cur.xNorm + cur.wNorm).toBeLessThanOrEqual(1);
        expect(cur.yNorm + cur.hNorm).toBeLessThanOrEqual(1);
        // Must not overlap existing right-column top field.
        expect(
          boxesOverlap(cur, { xNorm: 0.68, yNorm: 0.08, wNorm: 0.26, hNorm: 0.06 }),
        ).toBe(false);
        for (let j = i + 1; j < planned.length; j += 1) {
          expect(boxesOverlap(cur, planned[j]!)).toBe(false);
        }
      }
    }
  });
});

describe('Slice 23 VI/EN i18n catalog parity (#7785)', () => {
  it('defines all attachment presets, packs, ceremony checklist, and Vy checklist keys in vi and en without em dashes', () => {
    const vi = catalog('vi');
    const en = catalog('en');

    for (const localeObj of [vi, en]) {
      const agentsFeatures = (localeObj as { agents: { features: Record<string, string> } }).agents.features;
      expect(agentsFeatures.sign_attachment_checklist_check).toBeTruthy();
      expect(agentsFeatures.sign_attachment_checklist_check).not.toMatch(/[\u2013\u2014]/);

      const sign = (
        localeObj as {
          sign: {
            detailSections: Record<string, string>;
            fields: {
              attachmentPresets: Record<string, string>;
              attachmentPacks: Record<string, string>;
              attachmentPackHeading: string;
              attachmentPackAddedToast: string;
            };
            ceremony: Record<string, string>;
            attachmentChecklist: Record<string, string>;
          };
        }
      ).sign;

      expect(sign.detailSections.attachmentChecklist).toBeTruthy();
      for (const presetKey of SIGN_ATTACHMENT_PRESET_KEYS) {
        const val = sign.fields.attachmentPresets[presetKey];
        expect(val).toBeTruthy();
        expect(val).not.toMatch(/[\u2013\u2014]/);
      }
      for (const packKey of Object.keys(SIGN_ATTACHMENT_CHECKLIST_PACKS)) {
        const val = sign.fields.attachmentPacks[packKey];
        expect(val).toBeTruthy();
        expect(val).not.toMatch(/[\u2013\u2014]/);
      }
      expect(sign.ceremony.attachmentChecklistTitle).toBeTruthy();
      expect(sign.ceremony.attachmentChecklistProgress).toBeTruthy();
      expect(sign.ceremony.attachmentChecklistJumpMissing).toBeTruthy();
      expect(sign.attachmentChecklist.cardTitle).toBeTruthy();
      expect(sign.attachmentChecklist.deterministicCheckButton).toBeTruthy();
      expect(sign.attachmentChecklist.vyCheckButton).toBeTruthy();
      for (const val of Object.values(sign.attachmentChecklist)) {
        expect(val).not.toMatch(/[\u2013\u2014]/);
      }
    }
  });
});
