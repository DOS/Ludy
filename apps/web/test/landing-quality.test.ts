// SPDX-License-Identifier: AGPL-3.0-only
// Shared CI anti-bloat, anti-jargon and visual-chart guard covering ALL 6 ludy.vn landing pages (VI + EN, #7065):
// ensures zero leaked QA caveats or developer jargon, scannable copy budgets, and crisp SVG charts on every page.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { accountingEn } from '../src/content/accounting-en';
import { accountingVi } from '../src/content/accounting-vi';
import type { AppPageCopy } from '../src/content/app-page';
import { crmEn } from '../src/content/crm-en';
import { crmVi } from '../src/content/crm-vi';
import { en } from '../src/content/en';
import { esignEn } from '../src/content/esign-en';
import { esignVi } from '../src/content/esign-vi';
import { hrmEn } from '../src/content/hrm-en';
import { hrmVi } from '../src/content/hrm-vi';
import { marketingEn } from '../src/content/marketing-en';
import { marketingVi } from '../src/content/marketing-vi';
import { teamworkEn } from '../src/content/teamwork-en';
import { teamworkVi } from '../src/content/teamwork-vi';
import { vi } from '../src/content/vi';

const WEB_SRC = join(import.meta.dirname, '..', 'src');

const FORBIDDEN_MARKETING_PATTERNS = [
  'not yet tried',
  'chưa thử với',
  'demo channel',
  'kênh thử',
  'Track Changes',
  'Be Vietnam Pro',
  'decimal.js',
  '375px',
  'aal2',
  '{{var_key}}',
  'items.*',
  '/-/sign',
  'Vault FTS',
  'sign.logic_suggest',
  'OpenAI-compatible',
  'tương thích OpenAI',
  'offline sandbox',
  'môi trường sandbox',
  'chưa xác nhận trên tệp người bán thật',
  'unconfirmed on real seller files',
  'đang được kiểm tra cùng kế toán đối tác',
  'still being checked with a partner accountant',
] as const;

const APP_PAGES_COPY: ReadonlyArray<{
  name: string;
  file: string;
  maxChars: number;
  copy: AppPageCopy;
}> = [
  { name: 'accounting-vi', file: 'accounting-vi.ts', maxChars: 15_000, copy: accountingVi },
  { name: 'accounting-en', file: 'accounting-en.ts', maxChars: 15_000, copy: accountingEn },
  { name: 'crm-vi', file: 'crm-vi.ts', maxChars: 15_000, copy: crmVi },
  { name: 'crm-en', file: 'crm-en.ts', maxChars: 15_000, copy: crmEn },
  { name: 'marketing-vi', file: 'marketing-vi.ts', maxChars: 16_000, copy: marketingVi },
  { name: 'marketing-en', file: 'marketing-en.ts', maxChars: 16_000, copy: marketingEn },
  { name: 'hrm-vi', file: 'hrm-vi.ts', maxChars: 19_000, copy: hrmVi },
  { name: 'hrm-en', file: 'hrm-en.ts', maxChars: 19_000, copy: hrmEn },
  { name: 'teamwork-vi', file: 'teamwork-vi.ts', maxChars: 14_000, copy: teamworkVi },
  { name: 'teamwork-en', file: 'teamwork-en.ts', maxChars: 14_000, copy: teamworkEn },
  { name: 'esign-vi', file: 'esign-vi.ts', maxChars: 23_000, copy: esignVi },
  { name: 'esign-en', file: 'esign-en.ts', maxChars: 23_000, copy: esignEn },
];

describe('all 6 ludy.vn landing pages: copy diet, zero jargon and SVG charts (#7065)', () => {
  it('blocks leaked QA caveats and dev jargon across all 6 pages in both VI and EN', () => {
    const allSources = [
      ['vi', JSON.stringify(vi), readFileSync(join(WEB_SRC, 'content', 'vi.ts'), 'utf8')],
      ['en', JSON.stringify(en), readFileSync(join(WEB_SRC, 'content', 'en.ts'), 'utf8')],
      ...APP_PAGES_COPY.map((entry) => [
        entry.name,
        JSON.stringify(entry.copy),
        readFileSync(join(WEB_SRC, 'content', entry.file), 'utf8'),
      ]),
    ] as const;

    for (const [label, jsonText, rawSource] of allSources) {
      for (const pattern of FORBIDDEN_MARKETING_PATTERNS) {
        expect(jsonText, `${label} JSON must not contain "${pattern}"`).not.toContain(pattern);
        expect(rawSource, `${label} source must not contain "${pattern}"`).not.toContain(pattern);
      }
    }
  });

  it('enforces concise copy budgets across all 5 app pages and the home page (VI + EN)', () => {
    const viSource = readFileSync(join(WEB_SRC, 'content', 'vi.ts'), 'utf8');
    const enSource = readFileSync(join(WEB_SRC, 'content', 'en.ts'), 'utf8');
    expect(viSource.length, 'vi.ts total length budget').toBeLessThanOrEqual(40_000);
    expect(enSource.length, 'en.ts total length budget').toBeLessThanOrEqual(40_000);

    for (const { name, file, maxChars, copy } of APP_PAGES_COPY) {
      const source = readFileSync(join(WEB_SRC, 'content', file), 'utf8');
      expect(source.length, `${name} total length budget`).toBeLessThanOrEqual(maxChars);
      expect(copy.hero.lead.length, `${name} hero.lead`).toBeLessThanOrEqual(210);
      expect(copy.how.steps.length, `${name} how.steps`).toBe(4);
      for (const [i, step] of copy.how.steps.entries()) {
        expect(step.body.length, `${name} how.steps[${i}].body`).toBeLessThanOrEqual(155);
      }
      for (const [i, group] of copy.groups.items.entries()) {
        expect(group.lead.length, `${name} groups[${i}].lead`).toBeLessThanOrEqual(155);
        for (const [j, point] of group.points.entries()) {
          expect(point.length, `${name} groups[${i}].points[${j}]`).toBeLessThanOrEqual(145);
        }
      }
      for (const [i, item] of copy.faq.items.entries()) {
        expect(item.a.length, `${name} faq[${i}].a`).toBeLessThanOrEqual(240);
      }
    }
  });

  it('renders crisp reusable SVG charts across all 6 landing pages without client JS', () => {
    const chartsSource = readFileSync(join(WEB_SRC, 'components', 'apps', 'product-charts.tsx'), 'utf8');
    expect(chartsSource.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(chartsSource).toContain('<svg');
    expect(chartsSource).toContain('role="img"');
    expect(chartsSource).toContain('aria-label={ariaLabel}');
    expect(chartsSource).not.toContain("'use client'");
    expect(chartsSource).not.toContain('"use client"');

    const homeCards = readFileSync(join(WEB_SRC, 'components', 'landing', 'app-cards.tsx'), 'utf8');
    expect(homeCards).toContain('DualBarTrendChart');
    expect(homeCards).toContain('MiniSparkline');
    expect(homeCards).toContain('MiniBarStrip');

    const accounting = readFileSync(join(WEB_SRC, 'components', 'apps', 'accounting-visuals.tsx'), 'utf8');
    expect(accounting).toContain('DualBarTrendChart');
    expect(accounting).toContain('DonutChart');

    const crm = readFileSync(join(WEB_SRC, 'components', 'apps', 'crm-visuals.tsx'), 'utf8');
    expect(crm).toContain('MiniSparkline');
    expect(crm).toContain('/avatars/');

    const marketing = readFileSync(join(WEB_SRC, 'components', 'apps', 'marketing-visuals.tsx'), 'utf8');
    expect(marketing).toContain('FunnelChart');
    expect(marketing).toContain('DualBarTrendChart');
    expect(marketing).toContain('DonutChart');
    expect(marketing).toContain('EmailVisual');
    expect(marketing).toContain('/avatars/');

    const esign = readFileSync(join(WEB_SRC, 'components', 'apps', 'esign-visuals.tsx'), 'utf8');
    expect(esign).toContain('<svg');

    const hrm = readFileSync(join(WEB_SRC, 'components', 'apps', 'hrm-visuals.tsx'), 'utf8');
    expect(hrm).toContain('DonutChart');
    expect(hrm).toContain('VerticalBarChart');

    const teamwork = readFileSync(join(WEB_SRC, 'components', 'apps', 'teamwork-visuals.tsx'), 'utf8');
    expect(teamwork).toContain('BurndownChart');
    expect(teamwork).toContain('/avatars/');
  });
});
