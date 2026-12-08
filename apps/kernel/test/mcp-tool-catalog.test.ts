// SPDX-License-Identifier: AGPL-3.0-only
// The MCP tool catalog is pinned (#7277, plan crove-os-kernel.md section 4.15 "CI snapshots every tool schema"): a change to a
// tool's name, input or output schema, module, write scope or annotations fails here until the fixture is regenerated and
// reviewed in the same PR (see mcp-tool-catalog-snapshot.ts), and the annotations must mirror the tool's write scope and
// risk tier for every kind of grant.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CATALOG_FIXTURE, GRANT_PROFILES, catalogSnapshot, listedTools } from './mcp-tool-catalog-snapshot.ts';

describe('the MCP tool catalog (#7277)', () => {
  it('matches the committed snapshot for a read-only company grant, a company grant with every scope and a member-bound grant', () => {
    const fixture = JSON.parse(readFileSync(CATALOG_FIXTURE, 'utf8')) as unknown;
    expect(catalogSnapshot(), 'the MCP tool catalog changed: if it is on purpose, run `node apps/kernel/test/mcp-tool-catalog-snapshot.ts` and review the fixture diff in this PR').toEqual(fixture);
  });

  it('offers no write tool to a grant without its write scope, and none to a member-bound grant', () => {
    for (const profile of ['company_read', 'member_bound'] as const) {
      for (const tool of listedTools(profile)) {
        expect(tool.writeScope, `${profile} ${tool.name}`).toBeUndefined();
        expect(tool.annotations.readOnlyHint, `${profile} ${tool.name}`).toBe(true);
      }
    }
  });

  it('keeps the annotations in step with the write scope: a tool that is not read only names a write scope and is never idempotent, a read only tool says so exactly and never claims to destroy', () => {
    for (const profile of GRANT_PROFILES) {
      for (const tool of listedTools(profile)) {
        if (tool.annotations.readOnlyHint) {
          // (A read may still name a write scope: it is then offered only to a grant that holds that scope.)
          expect(tool.annotations, `${profile} ${tool.name}`).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
        } else {
          expect(tool.writeScope, `${profile} ${tool.name}`).toBeDefined();
          expect(tool.annotations.idempotentHint, `${profile} ${tool.name}`).toBe(false);
        }
        expect(tool.annotations.openWorldHint, `${profile} ${tool.name}`).toBe(false);
      }
    }
  });

  it('lists each tool once, with a strict input schema, and the all-scopes grant sees every tool the other grants see', () => {
    const all = listedTools('company_all_scopes').map((tool) => tool.name);
    expect(new Set(all).size).toBe(all.length);
    for (const profile of ['company_read', 'member_bound'] as const) {
      for (const tool of listedTools(profile)) expect(all, `${profile} ${tool.name}`).toContain(tool.name);
    }
    for (const tool of listedTools('company_all_scopes')) {
      expect((tool.inputSchema as { additionalProperties?: unknown }).additionalProperties, tool.name).toBe(false);
    }
  });
});
