// SPDX-License-Identifier: AGPL-3.0-only
// Company-only Finance MCP tools (#8546): member-bound grants must never be offered any finance tool in toolsFor / visibleTools,
// while company grants keep seeing all seven.
import { describe, expect, it } from 'vitest';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { McpWriteBudget } from '../src/mcp-write-limit.ts';
import { toolsFor, visibleTools } from '../src/mcp-endpoint.ts';
import { MCP_MEMBER_READ_SCOPE, MCP_SCOPE } from '../src/oauth-server.ts';

const FINANCE_TOOLS = [
  'ludy_finance_cash_forecast',
  'ludy_finance_month_close',
  'ludy_finance_open_balances',
  'ludy_finance_overview',
  'ludy_invoices_list',
  'ludy_marketplace_order',
  'ludy_payment_reminder_draft',
];

const actor = (kind: 'company' | 'member', scopes: readonly string[]): UserActor => ({
  type: 'user',
  userId: 'u-1',
  aal: 'aal1',
  mcp: { grantId: `g-${kind}`, clientId: 'c-1', clientName: 'Test MCP', scopes, kind },
});

describe('company-only Finance MCP tool visibility (#8546)', () => {
  const listNames = (who: UserActor) => {
    const raw = toolsFor({} as unknown as Runtime, who, 'org-1', new DraftBudget(), new McpWriteBudget());
    return {
      raw: raw.filter((t) => t.module === 'finance').map((t) => t.name).sort(),
      visible: visibleTools(raw, who).filter((t) => t.module === 'finance').map((t) => t.name).sort(),
    };
  };

  it('omits all finance tools for member-bound grants', () => {
    for (const scopes of [[MCP_SCOPE], [MCP_SCOPE, MCP_MEMBER_READ_SCOPE]]) {
      const names = listNames(actor('member', scopes));
      expect(names.raw).toEqual([]);
      expect(names.visible).toEqual([]);
    }
  });

  it('keeps all seven finance tools for company grants', () => {
    const names = listNames(actor('company', [MCP_SCOPE]));
    expect(names.raw).toEqual(FINANCE_TOOLS);
    expect(names.visible).toEqual(FINANCE_TOOLS);
  });
});
