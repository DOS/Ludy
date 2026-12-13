// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for built-in read-only Vietnamese & English SME SOP starter note templates (#8533).
import { describe, expect, it } from 'vitest';
import {
  BUILTIN_NOTE_SOP_TEMPLATE_KEYS,
  NOTE_BODY_MAX,
  NOTE_TAG_MAX,
  NOTE_TAGS_MAX,
  NOTE_TEMPLATE_NAME_MAX,
  NOTE_TITLE_MAX,
  zNoteStarterTemplatesResult,
} from '@ludy/kernel-contract';
import { starterSopNoteTemplates } from '../src/starter-templates.ts';

describe('starterSopNoteTemplates (#8533)', () => {
  it('ships 4 localized read-only SME SOP templates in Vietnamese and English within contract limits', () => {
    expect([...BUILTIN_NOTE_SOP_TEMPLATE_KEYS]).toEqual([
      'sop-standard',
      'handover-checklist',
      'decision-record',
      'team-policy',
    ]);

    for (const language of ['vi', 'en'] as const) {
      const templates = starterSopNoteTemplates(language);
      expect(templates).toHaveLength(4);
      expect(templates.map((t) => t.key)).toEqual([...BUILTIN_NOTE_SOP_TEMPLATE_KEYS]);
      expect(zNoteStarterTemplatesResult.safeParse({ templates }).success).toBe(true);

      for (const tpl of templates) {
        expect(tpl.readOnly).toBe(true);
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
});
