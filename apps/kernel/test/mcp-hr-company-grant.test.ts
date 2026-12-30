// SPDX-License-Identifier: AGPL-3.0-only
// Company-only HRM MCP tools (Wave 37-3, #13753): member-bound grants must never be offered any HR tool
// in toolsFor / visibleTools, while company grants see all three strictly read-only tools.
import { describe, expect, it } from 'vitest';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { McpWriteBudget } from '../src/mcp-write-limit.ts';
import { toolsFor, visibleTools } from '../src/mcp-endpoint.ts';
import { MCP_MEMBER_READ_SCOPE, MCP_SCOPE } from '../src/oauth-server.ts';

const HR_TOOLS = [
  'ludy_hr_journey_gaps',
  'ludy_hr_lifecycle_alerts',
  'ludy_hr_pending_approvals',
];

const actor = (kind: 'company' | 'member', scopes: readonly string[]): UserActor => ({
  type: 'user',
  userId: 'u-1',
  aal: 'aal1',
  mcp: { grantId: `g-${kind}`, clientId: 'c-1', clientName: 'Test MCP', scopes, kind },
});

describe('company-only HRM MCP tool visibility (#13753)', () => {
  const listHr = (who: UserActor) => {
    const raw = toolsFor({} as unknown as Runtime, who, 'org-1', new DraftBudget(), new McpWriteBudget());
    return {
      raw: raw.filter((t) => t.module === 'hr'),
      visible: visibleTools(raw, who).filter((t) => t.module === 'hr'),
    };
  };

  it('omits all HR tools for member-bound grants', () => {
    for (const scopes of [[MCP_SCOPE], [MCP_SCOPE, MCP_MEMBER_READ_SCOPE]]) {
      const hr = listHr(actor('member', scopes));
      expect(hr.raw).toEqual([]);
      expect(hr.visible).toEqual([]);
    }
  });

  it('exposes exactly the three strictly read-only HR tools for company grants with no write tools', () => {
    const hr = listHr(actor('company', [MCP_SCOPE]));
    expect(hr.raw.map((t) => t.name).sort()).toEqual(HR_TOOLS);
    expect(hr.visible.map((t) => t.name).sort()).toEqual(HR_TOOLS);
    for (const tool of hr.visible) {
      expect(tool.writeScope, tool.name).toBeUndefined();
      expect(tool.annotations, tool.name).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
      expect((tool.inputSchema as { additionalProperties?: unknown }).additionalProperties, tool.name).toBe(false);
    }
  });
});
