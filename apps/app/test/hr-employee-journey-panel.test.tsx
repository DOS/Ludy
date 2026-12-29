// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36-3 (#13685): UI contract, i18n parity, Vy sole-interface rule, and responsive guard tests
// for HrEmployeeJourneyPanel.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { HR_JOURNEY_CLOSED_CATALOG } from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

function flatKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...flatKeys(v as Record<string, unknown>, next));
    } else {
      keys.push(next);
    }
  }
  return keys.sort();
}

describe('HR Wave 36-3 HrEmployeeJourneyPanel (#13685)', () => {
  const panelSource = readFileSync(
    new URL('../src/components/hr/hr-employee-journey-panel.tsx', import.meta.url),
    'utf8',
  );

  it('keeps vi and en journeyPanel message keys in exact parity with zero em dashes', () => {
    const viPanel = (viMessages.hrEmployees as Record<string, unknown>).journeyPanel as Record<
      string,
      unknown
    >;
    const enPanel = (enMessages.hrEmployees as Record<string, unknown>).journeyPanel as Record<
      string,
      unknown
    >;
    expect(flatKeys(viPanel)).toEqual(flatKeys(enPanel));
    expect(JSON.stringify(viPanel)).not.toMatch(/[\u2014\u2013]/);
    expect(JSON.stringify(enPanel)).not.toMatch(/[\u2014\u2013]/);
  });

  it('enforces Vy sole-interface rule (zero Ask Ly buttons or chat drawers) and shared DateInput', () => {
    const codeOnly = panelSource.replace(/^\s*\/\/.*$/gm, '');
    expect(codeOnly).not.toMatch(/Hỏi Ly|Ask Ly/i);
    expect(codeOnly).not.toMatch(/type="date"/);
    expect(codeOnly).toContain('DateInput');
    expect(codeOnly).toContain('min-h-11');
    expect(codeOnly).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(panelSource).not.toMatch(/[\u2014\u2013]/);
  });

  it('ships valid unique closed-catalog entries matching onboarding and exit milestones', () => {
    const seen = new Set<string>();
    for (const entry of HR_JOURNEY_CLOSED_CATALOG) {
      expect(seen.has(entry.templateKey)).toBe(false);
      seen.add(entry.templateKey);
      if (entry.journeyKind === 'onboarding') {
        expect(['day_1', 'day_30', 'day_60', 'day_90']).toContain(entry.milestone);
      } else {
        expect(entry.milestone).toBe('exit');
      }
      expect(entry.titleVi).not.toMatch(/[\u2014\u2013]/);
      expect(entry.titleEn).not.toMatch(/[\u2014\u2013]/);
    }
  });
});
