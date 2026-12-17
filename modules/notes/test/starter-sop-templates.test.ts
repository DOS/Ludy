// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for built-in read-only Vietnamese & English SME SOP starter note templates (#8533, expanded to 9 SOPs in #9587).
import { describe, expect, it } from 'vitest';
import {
  addCalendarDaysIso,
  BUILTIN_NOTE_SOP_TEMPLATE_KEYS,
  normalizeSopTitle,
  NOTE_BODY_MAX,
  NOTE_SOP_TEMPLATE_CATEGORIES,
  NOTE_TAG_MAX,
  NOTE_TAGS_MAX,
  NOTE_TEMPLATE_NAME_MAX,
  NOTE_TITLE_MAX,
  zNoteInstallSopPack,
  zNoteStarterTemplatesResult,
} from '@ludy/kernel-contract';
import { starterSopNoteTemplates } from '../src/starter-templates.ts';

describe('starterSopNoteTemplates (#8533, #9587)', () => {
  it('ships 9 localized read-only SME SOP templates across all 4 categories in Vietnamese and English within contract limits', () => {
    expect([...BUILTIN_NOTE_SOP_TEMPLATE_KEYS]).toEqual([
      'sop-standard',
      'handover-checklist',
      'decision-record',
      'team-policy',
      'employee-onboarding',
      'weekly-team-meeting',
      'contract-signing-handover',
      'incident-complaint-handling',
      'expense-advance-approval',
    ]);

    for (const language of ['vi', 'en'] as const) {
      const templates = starterSopNoteTemplates(language);
      expect(templates).toHaveLength(9);
      expect(templates.map((t) => t.key)).toEqual([...BUILTIN_NOTE_SOP_TEMPLATE_KEYS]);
      expect(zNoteStarterTemplatesResult.safeParse({ templates }).success).toBe(true);

      const categories = new Set(templates.map((t) => t.category));
      for (const cat of NOTE_SOP_TEMPLATE_CATEGORIES) {
        expect(categories.has(cat), `missing category ${cat} in ${language}`).toBe(true);
      }

      const normalizedTitles = new Set<string>();
      for (const tpl of templates) {
        expect(tpl.readOnly).toBe(true);
        expect(tpl.docKind).toBe('sop');
        expect([90, 180]).toContain(tpl.defaultReviewCycleDays);
        expect(tpl.defaultVisibility).toBe('org');
        expect(tpl.editableByOrg).toBe(true);
        expect(tpl.name.trim().length).toBeGreaterThan(0);
        expect(tpl.name.length).toBeLessThanOrEqual(NOTE_TEMPLATE_NAME_MAX);
        expect(tpl.name).not.toMatch(/[\u2013\u2014]/);
        expect(tpl.description.trim().length).toBeGreaterThan(0);
        expect(tpl.description).not.toMatch(/[\u2013\u2014]/);
        expect(tpl.title.trim().length).toBeGreaterThan(0);
        expect(tpl.title.length).toBeLessThanOrEqual(NOTE_TITLE_MAX);
        expect(tpl.title).not.toMatch(/[\u2013\u2014]/);
        const normTitle = normalizeSopTitle(tpl.title);
        expect(normalizedTitles.has(normTitle), `duplicate title ${tpl.title}`).toBe(false);
        normalizedTitles.add(normTitle);
        expect(tpl.body.length).toBeGreaterThan(50);
        expect(tpl.body.length).toBeLessThanOrEqual(NOTE_BODY_MAX);
        expect(tpl.body).not.toMatch(/[\u2013\u2014]/);
        expect(tpl.body).toContain(language === 'vi' ? '## Mục tiêu' : '## Objective');
        expect(tpl.body).toContain(language === 'vi' ? '## Phạm vi' : '## Scope');
        expect(tpl.body).toContain(language === 'vi' ? '## Các bước thực hiện' : '## Execution steps');
        expect(tpl.body).toContain(language === 'vi' ? '## Kiểm soát rủi ro' : '## Risk controls');
        expect(tpl.body).toContain(language === 'vi' ? '## Đầu mối phụ trách' : '## Owners and contacts');
        expect(tpl.tags.length).toBeGreaterThan(0);
        expect(tpl.tags.length).toBeLessThanOrEqual(NOTE_TAGS_MAX);
        expect(tpl.tags).toContain('sop');
        for (const tag of tpl.tags) {
          expect(tag.length).toBeLessThanOrEqual(NOTE_TAG_MAX);
        }
      }
    }
  });

  it('validates zNoteInstallSopPack input, deduplicates keys, and computes review dates & normalized titles', () => {
    expect(zNoteInstallSopPack.safeParse({}).success).toBe(true);
    expect(zNoteInstallSopPack.safeParse({ keys: [] }).success).toBe(false);
    const parsed = zNoteInstallSopPack.parse({
      keys: ['employee-onboarding', 'employee-onboarding', 'expense-advance-approval'],
      language: 'vi',
      notebookName: '  Kho SOP công ty  ',
    });
    expect(parsed.keys).toEqual(['employee-onboarding', 'expense-advance-approval']);
    expect(parsed.notebookName).toBe('Kho SOP công ty');

    expect(addCalendarDaysIso('2026-12-17', 90)).toBe('2027-03-17');
    expect(addCalendarDaysIso('2026-12-17', 180)).toBe('2027-06-15');
    expect(normalizeSopTitle('  Kho   SOP Công Ty  ')).toBe('kho sop công ty');
    // Unicode NFD vs NFC Vietnamese equivalence
    expect(normalizeSopTitle('Quy tri\u0300nh  ho\u0323p')).toBe(normalizeSopTitle('Quy trình họp'));
  });
});
