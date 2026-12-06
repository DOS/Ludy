// SPDX-License-Identifier: AGPL-3.0-only
// The output schema of the finance.mcp.month_close tool lists every key of the month-close checklist (#6856). It was a hand list that had fallen behind the checklist ('cash', #6769, was missing), so a
// strict MCP client would have rejected a result that holds it. The enum is now the checklist's own list, MONTH_CLOSE_ITEMS: this test fails when the schema and that list differ, and names `cash`
// so the key that was missing stays covered.
import { describe, expect, it } from 'vitest';
import { MONTH_CLOSE_ITEMS, zMonthCloseKey } from '@ludy/kernel-contract';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { McpWriteBudget } from '../src/mcp-write-limit.ts';
import { toolsFor } from '../src/mcp-endpoint.ts';

const company: UserActor = {
  type: 'user',
  userId: 'u-owner',
  aal: 'aal1',
  mcp: { grantId: 'g-company', clientId: 'c1', clientName: 'Test MCP', scopes: ['ludy.read'], kind: 'company' },
};

type ItemsSchema = { properties: { items: { items: { properties: { key: { enum: string[] } } } } } };

describe('the month-close MCP tool output schema (#6856)', () => {
  const tool = toolsFor({} as unknown as Runtime, company, 'org-1', new DraftBudget(), new McpWriteBudget()).find((t) => t.name === 'ludy_finance_month_close');

  it('lists every key of the checklist, in its order, and no other', () => {
    expect(tool).toBeDefined();
    const keys = (tool!.outputSchema as unknown as ItemsSchema).properties.items.items.properties.key.enum;
    expect(keys).toEqual([...MONTH_CLOSE_ITEMS]);
    expect(keys).toEqual([...zMonthCloseKey.options]);
    // The key a hand list had left out (#6769): the days of the month with cash on hand below zero.
    expect(keys).toContain('cash');
    expect(keys).toContain('advances');
  });
});
