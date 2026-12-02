// SPDX-License-Identifier: AGPL-3.0-only
// Landing page visual guardrails (DESIGN.md 3.5, 3.7, 10; #4518, #5807): no colored rounded icon tiles above headings
// in AppCards, Hero renders OrgChart (not AppShell), and OrgChart avoids shadow-2xl.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const LANDING = join(import.meta.dirname, '..', 'src', 'components', 'landing');

describe('landing component design rules (DESIGN.md 3.5, 3.7, 10)', () => {
  it('renders inline 20px icons beside headings instead of rounded icon tiles in app-cards', () => {
    for (const file of ['app-cards.tsx']) {
      const source = readFileSync(join(LANDING, file), 'utf8');
      expect(source, file).not.toMatch(/size-(?:11|12)\b[^"]*rounded-xl|rounded-xl[^"]*size-(?:11|12)\b/);
      expect(source, file).not.toContain('size-6');
      expect(source, file).toMatch(/<h3[^>]*>[\s\S]*?<Icon[^>]*className=["{`][^"}]*\bsize-5\b/);
    }
  });

  it('renders OrgChart in hero instead of AppShell and avoids shadow-2xl in org-chart', () => {
    const heroSource = readFileSync(join(LANDING, 'hero.tsx'), 'utf8');
    expect(heroSource).toContain('OrgChart');
    expect(heroSource).not.toContain('AppShell');

    const orgChartSource = readFileSync(join(LANDING, 'org-chart.tsx'), 'utf8');
    expect(orgChartSource).not.toContain('shadow-2xl');
  });
});
