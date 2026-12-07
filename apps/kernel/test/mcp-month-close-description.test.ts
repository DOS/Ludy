// SPDX-License-Identifier: AGPL-3.0-only
// The description of the finance.mcp.month_close tool explains every key of the month-close checklist (#6864): an MCP client reads it to know what each `key` means and what its `count` counts. `cash`
// (#6769) had no sentence. This fails when a key of MONTH_CLOSE_ITEMS has no "<key>:" entry in the description, so the next key added to the checklist is explained too.
import { describe, expect, it } from 'vitest';
import { MONTH_CLOSE_ITEMS } from '@ludy/kernel-contract';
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

describe('the month-close MCP tool description (#6864)', () => {
  const tool = toolsFor({} as unknown as Runtime, company, 'org-1', new DraftBudget(), new McpWriteBudget()).find((t) => t.name === 'ludy_finance_month_close');

  it('has an entry for every key of the checklist, and says what the cash count counts', () => {
    expect(tool).toBeDefined();
    for (const key of MONTH_CLOSE_ITEMS) expect(tool!.description, key).toContain(`${key}: `);
    expect(tool!.description).toContain('cash is the number of days of the month on which cash on hand was below zero');
    expect(tool!.description).toContain('advances is the number of persons with an open staff advance balance on account 141 through the end of the month');
  });
});
