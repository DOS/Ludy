// SPDX-License-Identifier: AGPL-3.0-only
// Regression coverage for the refreshed Ludy Teamwork public landing page (/cong-tac and /en/teamwork, #10801):
// verifies shipped Wave 15-34 feature coverage in VI and EN, pure-RSC boundary, copy budgets, zero banned jargon or
// dashes or coworker-name literals or assistant phrasing, visual wiring parity, and a11y/icon guardrails.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { N, ROSTER } from '../src/content/roster';
import { teamworkEn } from '../src/content/teamwork-en';
import { teamworkVi } from '../src/content/teamwork-vi';
import { vietnameseLeft } from './vietnamese';

const WEB_SRC = join(import.meta.dirname, '..', 'src');

const BANNED_JARGON_AND_UNSHIPPED = [
  '/-/wiki',
  '/-/sign',
  '/api/v1/',
  'Wave 15',
  'Wave 33',
  'Wave 34',
  'Wave 35',
  'decimal.js',
  '375px',
  '360px',
  'aal2',
  '{{var_key}}',
  'items.*',
  'Vault FTS',
  'OpenAI-compatible',
  'tương thích OpenAI',
  ['pg', 'boss'].join('-'),
  'tenant_id',
  'org_id',
] as const;

describe('Ludy Teamwork landing page (#10801)', () => {
  it('enforces copy budgets, structure parity, zero dashes, zero banned jargon, and zero unshipped claims', () => {
    const viSource = readFileSync(join(WEB_SRC, 'content', 'teamwork-vi.ts'), 'utf8');
    const enSource = readFileSync(join(WEB_SRC, 'content', 'teamwork-en.ts'), 'utf8');

    expect(viSource.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(enSource.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(viSource.length, 'teamwork-vi.ts total length budget').toBeLessThanOrEqual(14_000);
    expect(enSource.length, 'teamwork-en.ts total length budget').toBeLessThanOrEqual(14_000);

    expect(teamworkVi.groups.items).toHaveLength(5);
    expect(teamworkEn.groups.items).toHaveLength(5);
    expect(teamworkVi.faq.items).toHaveLength(5);
    expect(teamworkEn.faq.items).toHaveLength(5);

    const literalNames = new RegExp(`\\b(${Object.values(ROSTER).map((c) => c.name).join('|')})\\b(?! work)`);

    for (const [lang, copy, source] of [
      ['vi', teamworkVi, viSource],
      ['en', teamworkEn, enSource],
    ] as const) {
      expect(copy.meta.description.length, `${lang} meta.description min`).toBeGreaterThan(80);
      expect(copy.meta.description.length, `${lang} meta.description max`).toBeLessThanOrEqual(320);
      expect(copy.hero.lead.length, `${lang} hero.lead`).toBeLessThanOrEqual(210);
      expect(copy.how.steps).toHaveLength(4);
      for (const [i, step] of copy.how.steps.entries()) {
        expect(step.body.length, `${lang} how.steps[${i}].body`).toBeLessThanOrEqual(155);
      }
      for (const [i, group] of copy.groups.items.entries()) {
        expect(group.lead.length, `${lang} groups[${i}].lead`).toBeLessThanOrEqual(155);
        expect(group.points, `${lang} groups[${i}].points`).toHaveLength(3);
        for (const [j, point] of group.points.entries()) {
          expect(point.length, `${lang} groups[${i}].points[${j}]`).toBeLessThanOrEqual(145);
        }
      }
      for (const [i, item] of copy.faq.items.entries()) {
        expect(item.a.length, `${lang} faq[${i}].a`).toBeLessThanOrEqual(240);
      }

      const jsonText = JSON.stringify(copy);
      expect(jsonText, `${lang} JSON no en/em dash`).not.toMatch(/[\u2013\u2014]/);
      expect(source, `${lang} source no en/em dash`).not.toMatch(/[\u2013\u2014]/);
      expect(source.normalize('NFC'), `${lang} no banned role label`).not.toMatch(/assistant|trợ lý/i);
      expect(source, `${lang} interpolates roster`).toContain('${N.gm}');
      expect(source, `${lang} no literal coworker names`).not.toMatch(literalNames);

      for (const term of BANNED_JARGON_AND_UNSHIPPED) {
        expect(jsonText, `${lang} JSON must not contain "${term}"`).not.toContain(term);
        expect(source, `${lang} source must not contain "${term}"`).not.toContain(term);
      }
    }

    // English copy keeps zero non-allowed Vietnamese characters.
    const enStrings = (function collect(value: unknown): string[] {
      if (typeof value === 'string') return [value];
      if (Array.isArray(value)) return value.flatMap(collect);
      if (value !== null && typeof value === 'object') return Object.values(value).flatMap(collect);
      return [];
    })(teamworkEn);
    const leakedVi = enStrings.flatMap((text) => vietnameseLeft(text));
    expect(leakedVi, 'teamwork-en.ts non-allowed Vietnamese characters').toEqual([]);
  });

  it('covers all shipped Wave 15-34 capabilities in both Vietnamese and English', () => {
    const viText = JSON.stringify(teamworkVi);
    const enText = JSON.stringify(teamworkEn);

    for (const phrase of [
      'Việc của tôi',
      'Cổng khách hàng',
      'không cần đăng nhập',
      'wiki',
      'SOP',
      '1 chạm',
      'phiếu phát sinh',
      'phụ lục hợp đồng',
      'biên bản nghiệm thu',
      'biên lãi',
      'CSV',
      'công suất',
      'Ludy Tài chính',
      'Ludy Nhân sự',
      'OKR',
      'ngoại tuyến',
      '30 giây',
      'Markdown',
      'Ctrl K',
      'A4',
      N.gm,
    ]) {
      expect(viText.toLowerCase(), `VI missing "${phrase}"`).toContain(phrase.toLowerCase());
    }

    for (const phrase of [
      'My work',
      'Client Portal',
      'zero-login',
      'wiki',
      'SOP',
      '1-tap read receipts',
      'Change Order',
      'Contract Addendum',
      'Handover Acceptance',
      '1-click eSign',
      'Profitability',
      'CSV',
      'Utilization',
      'Ludy Finance',
      'Ludy HR',
      'OKR',
      'Offline Time Queue',
      '30-second catch-up',
      'Markdown',
      'Ctrl K',
      'A4',
      N.gm,
    ]) {
      expect(enText.toLowerCase(), `EN missing "${phrase}"`).toContain(phrase.toLowerCase());
    }
  });

  it('keeps teamwork-page.tsx and teamwork-visuals.tsx pure RSC with all 5 group visuals wired and a11y guardrails intact', () => {
    const pageSource = readFileSync(join(WEB_SRC, 'components', 'apps', 'teamwork-page.tsx'), 'utf8');
    const visualsSource = readFileSync(join(WEB_SRC, 'components', 'apps', 'teamwork-visuals.tsx'), 'utf8');

    for (const [label, src] of [
      ['teamwork-page.tsx', pageSource],
      ['teamwork-visuals.tsx', visualsSource],
    ] as const) {
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), `${label} SPDX`).toBe(true);
      expect(src, `${label} pure RSC`).not.toMatch(/['"]use client['"]/);
      expect(src, `${label} no en/em dashes`).not.toMatch(/[\u2013\u2014]/);
      expect(src.normalize('NFC'), `${label} no banned role label`).not.toMatch(/assistant|trợ lý/i);
      expect(src, `${label} no shadow-2xl`).not.toContain('shadow-2xl');
    }

    // All 5 feature group visuals are exported and wired in teamwork-page.tsx.
    const expectedVisuals = [
      'ProjectsPortalWikiVisual',
      'ChangeOrderEsignVisual',
      'ProfitabilityUtilizationVisual',
      'MobileTeamworkVisual',
      'NotesMeetingsVisual',
    ] as const;

    for (const [index, visualName] of expectedVisuals.entries()) {
      expect(visualsSource, `exports ${visualName}`).toContain(`export function ${visualName}`);
      expect(pageSource, `wires group ${index} to ${visualName}`).toContain(
        `[copy.groups.items[${index}]!.id]: <${visualName} {...props} />`,
      );
    }

    // Preserved hero chart, avatars, and notes fragments so landing-quality.test.ts and knip stay green.
    expect(visualsSource).toContain('BurndownChart');
    expect(visualsSource).toContain('/avatars/lan.webp');
    expect(visualsSource).toContain('/avatars/minh.webp');
    expect(visualsSource).toContain('/avatars/tuan.webp');
    expect(visualsSource).toContain('NotesList');
    expect(visualsSource).toContain('TodoList');
    expect(visualsSource).toContain('<NotesList ');
    expect(visualsSource).toContain('<TodoList ');

    // No heading tags inside teamwork-visuals.tsx, no font-mono, and Check strokeWidth is 2.5 or 3.
    expect(visualsSource).not.toMatch(/<h[1-6]\b/i);
    expect(visualsSource).not.toContain('font-mono');
    expect(visualsSource).not.toMatch(/strokeWidth=(\{2(\.0+)?\}|"2(\.0+)?")/);
    const checkTags = [...visualsSource.matchAll(/<Check\b[^>]*>/g)];
    expect(checkTags.length).toBeGreaterThan(0);
    for (const match of checkTags) {
      expect(match[0]).toMatch(/strokeWidth=\{(2\.5|3)\}/);
    }
  });
});
