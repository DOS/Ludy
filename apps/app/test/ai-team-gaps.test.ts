// SPDX-License-Identifier: AGPL-3.0-only
// The AI team screens against the written rules of DESIGN.md: a failed read shows its error with a retry (5.3) and the save button shows it is busy (4.1). The budget limit stays a plain decimal.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string): string => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');

describe('AI team screens (DESIGN.md 4.1, 5.3)', () => {
  it('shows a failed read with a retry, not a bare message', () => {
    const agents = read('routes/agents.tsx');
    for (const query of ['templates', 'report', 'budgets', 'chart']) expect(agents, query).toContain(`<LoadError error={${query}.error}`);
    expect(read('routes/ai-usage.tsx')).toContain('<LoadError error={chart.error}');
    expect(read('components/coworker-entitlements.tsx')).toContain('<LoadError error={list.error}');
  });

  it('keeps the budget limit a plain decimal: its unit is not on screen, so a group mark is not assumed (1.500 stays 1.5)', () => {
    const agents = read('routes/agents.tsx');
    expect(agents).toContain('isBudgetAmount(limit)');
    expect(agents).toContain('monthlyLimit: limit.trim(),');
    expect(agents).not.toContain('tidyMoneyInput');
  });

  it('shows the agent row save busy with loading', () => {
    expect(read('routes/agents.tsx')).toContain('loading={update.isPending} disabled={!changed || !capValid || locked}');
  });
});
