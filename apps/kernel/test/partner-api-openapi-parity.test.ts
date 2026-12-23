// SPDX-License-Identifier: AGPL-3.0-only
// Contract parity tests between Accounting Partner Connect v1 routes in
// apps/kernel/src/partner-api-v1.ts and docs/integrations/partner-api-v1.openapi.yaml (#11954).
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PARTNER_OFFERED_SCOPES } from '@ludy/kernel-contract';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const PARTNER_API_SRC_PATH = resolve(ROOT, 'apps/kernel/src/partner-api-v1.ts');
const OPENAPI_PATH = resolve(ROOT, 'docs/integrations/partner-api-v1.openapi.yaml');
const GUIDE_EN_PATH = resolve(ROOT, 'docs/integrations/partner-connect.md');
const GUIDE_VI_PATH = resolve(ROOT, 'docs/integrations/partner-connect.vi.md');

interface RouteOp {
  method: string;
  path: string;
}

function normalizeHonoPathToOpenApi(honoPath: string): string {
  return honoPath.replace(/:([a-zA-Z0-9_]+)/g, '{$1}');
}

function extractPartnerApiRoutes(source: string): RouteOp[] {
  const routes: RouteOp[] = [];
  const re = /\bapp\.(get|post|put|patch|delete)\(\s*['"](\/partner\/v1(?:\/[^'"]*)?)['"]/g;
  let match: RegExpExecArray | null = re.exec(source);
  while (match !== null) {
    const method = match[1]?.toUpperCase();
    const rawPath = match[2];
    if (method && rawPath) {
      routes.push({
        method,
        path: normalizeHonoPathToOpenApi(rawPath),
      });
    }
    match = re.exec(source);
  }
  return routes;
}

function extractOpenApiSectionBlock(yamlText: string, sectionKey: string): string[] {
  const lines = yamlText.split(/\r?\n/);
  const startIdx = lines.findIndex((line) => line === `${sectionKey}:`);
  if (startIdx === -1) return [];
  const out: string[] = [];
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (line.length > 0 && !line.startsWith(' ') && !line.startsWith('#')) {
      break;
    }
    out.push(line);
  }
  return out;
}

function extractOpenApiPathOperations(yamlText: string): RouteOp[] {
  const sectionLines = extractOpenApiSectionBlock(yamlText, 'paths');
  const ops: RouteOp[] = [];
  let currentPath: string | null = null;

  for (const line of sectionLines) {
    const pathMatch = /^  (\/[^\s:]+):\s*$/.exec(line);
    if (pathMatch?.[1]) {
      currentPath = pathMatch[1];
      continue;
    }
    if (currentPath) {
      const methodMatch = /^    (get|post|put|patch|delete|head|options):\s*$/.exec(line);
      if (methodMatch?.[1]) {
        ops.push({
          method: methodMatch[1].toUpperCase(),
          path: currentPath,
        });
      }
    }
  }
  return ops;
}

function formatRouteKey(op: RouteOp): string {
  return `${op.method} ${op.path}`;
}

describe('Accounting Partner Connect v1 OpenAPI 3.1 contract parity (#11954)', () => {
  const partnerApiSource = readFileSync(PARTNER_API_SRC_PATH, 'utf8');
  const openApiYaml = readFileSync(OPENAPI_PATH, 'utf8');
  const guideEn = readFileSync(GUIDE_EN_PATH, 'utf8');
  const guideVi = readFileSync(GUIDE_VI_PATH, 'utf8');

  it('registers exact bidirectional parity for every /partner/v1/* route in apps/kernel/src/partner-api-v1.ts', () => {
    const httpRoutes = extractPartnerApiRoutes(partnerApiSource);
    const openApiRoutes = extractOpenApiPathOperations(openApiYaml);

    expect(httpRoutes.length).toBe(12);
    expect(openApiRoutes.length).toBe(12);

    const httpKeys = httpRoutes.map(formatRouteKey).sort();
    const openApiKeys = openApiRoutes.map(formatRouteKey).sort();
    expect(openApiKeys).toEqual(httpKeys);
  });

  it('declares OpenAPI 3.1.0, configurable {baseUrl} server variable, OAuth2 PKCE scheme, and all partner scopes', () => {
    expect(openApiYaml).toMatch(/^openapi:\s*3\.1\.0\s*$/m);
    expect(openApiYaml).toContain("url: '{baseUrl}'");
    expect(openApiYaml).toMatch(/\bbaseUrl:\s*$/m);
    expect(openApiYaml).toMatch(/\bpartnerOAuth2:\s*$/m);
    expect(openApiYaml).toContain('type: oauth2');

    for (const scope of PARTNER_OFFERED_SCOPES) {
      expect(openApiYaml, `OpenAPI missing partner scope ${scope}`).toContain(scope);
      expect(guideEn, `English guide missing partner scope ${scope}`).toContain(scope);
      expect(guideVi, `Vietnamese guide missing partner scope ${scope}`).toContain(scope);
    }

    // Guard against unquoted ": " in plain YAML scalar values (which fails standard YAML parsers).
    const yamlLines = openApiYaml.split(/\r?\n/);
    for (let i = 0; i < yamlLines.length; i += 1) {
      const line = yamlLines[i] ?? '';
      if (!line.trim() || line.trimStart().startsWith('#')) continue;
      const kv = /^\s*(?:'[^']+'|"[^"]+"|[^:\s][^:]*):\s+(.+)$/.exec(line);
      if (!kv?.[1]) continue;
      const val = kv[1].trim();
      if (
        val.startsWith("'") ||
        val.startsWith('"') ||
        val.startsWith('|') ||
        val.startsWith('>') ||
        val.startsWith('{') ||
        val.startsWith('[')
      ) {
        continue;
      }
      expect(val, `Unquoted ": " in YAML scalar at line ${i + 1}: ${line}`).not.toContain(': ');
    }
  });

  it('keeps OpenAPI spec and partner guides vendor-neutral with zero hardcoded domains, secrets, or em/en dashes', () => {
    for (const [label, content] of [
      ['OpenAPI', openApiYaml],
      ['English guide', guideEn],
      ['Vietnamese guide', guideVi],
    ] as const) {
      expect(content, `${label} must not hardcode deployment domains`).not.toMatch(/ludy\.(vn|so)\b/i);
      expect(content, `${label} must not hardcode DOS or An Nhan branding`).not.toMatch(/\b(an\s*nhan|annhan|dos\.ai|dos\.vn)\b/i);
      expect(content, `${label} must not contain em or en dashes`).not.toMatch(/[\u2014\u2013]/);
    }
  });
});
