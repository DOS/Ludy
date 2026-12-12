// SPDX-License-Identifier: AGPL-3.0-only
// The MCP tool catalog as a reviewable snapshot (#7277, plan crove-os-kernel.md section 4.15 "CI snapshots every tool schema"):
// for four kinds of grant, every tool a client is offered with its module, write scope, annotations and the hashes of its
// input and output schemas, plus the names of its input properties. The test compares it with
// fixtures/mcp-tool-catalog.json; after a change to a tool on purpose, regenerate that file with
//   node apps/kernel/test/mcp-tool-catalog-snapshot.ts
// and review its diff in the same PR.
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { McpWriteBudget } from '../src/mcp-write-limit.ts';
import { toolsFor, visibleTools } from '../src/mcp-endpoint.ts';
import { MCP_COMPANY_SCOPES, MCP_MEMBER_READ_SCOPE, MCP_SCOPE } from '../src/oauth-server.ts';

export interface CatalogEntry {
  name: string;
  module: string | null;
  writeScope: string | null;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
  inputProperties: string[];
  required: string[];
  inputSchemaSha256: string;
  outputSchemaSha256: string;
}

export const GRANT_PROFILES = ['company_read', 'company_all_scopes', 'member_bound', 'member_private'] as const;
export type GrantProfile = (typeof GRANT_PROFILES)[number];

function actorOf(profile: GrantProfile): UserActor {
  const mcp =
    profile === 'company_read'
      ? { kind: 'company' as const, scopes: [MCP_SCOPE] as string[] }
      : profile === 'company_all_scopes'
        ? { kind: 'company' as const, scopes: [...MCP_COMPANY_SCOPES] as string[] }
        : profile === 'member_bound'
          ? { kind: 'member' as const, scopes: [MCP_SCOPE] as string[] }
          : // A member grant that also holds the private scope (#7647): the tools of the member's own tasks, notes and meetings are offered to this one alone.
            { kind: 'member' as const, scopes: [MCP_SCOPE, MCP_MEMBER_READ_SCOPE] as string[] };
  return { type: 'user', userId: 'u-catalog', aal: 'aal1', mcp: { grantId: 'g-catalog', clientId: 'c-catalog', clientName: 'Catalog', ...mcp } } as UserActor;
}

// JSON with sorted keys, so the hash does not move with the order a schema was written in.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
const sha256 = (value: unknown): string => createHash('sha256').update(canonical(value)).digest('hex');

export function listedTools(profile: GrantProfile) {
  const actor = actorOf(profile);
  return visibleTools(toolsFor({} as unknown as Runtime, actor, 'org-catalog', new DraftBudget(), new McpWriteBudget()), actor);
}

export function catalogSnapshot(): Record<GrantProfile, CatalogEntry[]> {
  const out = {} as Record<GrantProfile, CatalogEntry[]>;
  for (const profile of GRANT_PROFILES) {
    out[profile] = listedTools(profile)
      .map((tool): CatalogEntry => {
        const schema = tool.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
        return {
          name: tool.name,
          module: tool.module ?? null,
          writeScope: tool.writeScope ?? null,
          annotations: { ...tool.annotations },
          inputProperties: Object.keys(schema.properties ?? {}).sort(),
          required: [...(schema.required ?? [])].sort(),
          inputSchemaSha256: sha256(tool.inputSchema),
          outputSchemaSha256: sha256(tool.outputSchema),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  return out;
}

export const CATALOG_FIXTURE = fileURLToPath(new URL('./fixtures/mcp-tool-catalog.json', import.meta.url));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(CATALOG_FIXTURE, `${JSON.stringify(catalogSnapshot(), null, 2)}\n`);
  console.log(`wrote ${CATALOG_FIXTURE}`);
}
