// SPDX-License-Identifier: AGPL-3.0-only
// Contract parity tests between External Email API v1.3 routes in apps/kernel/src/http.ts
// and docs/integrations/email-api-v1.openapi.yaml (#10874, #11819).
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { EMAIL_LINT_CODES, EMAIL_WEBHOOK_DELIVERY_EVENT_TYPES } from '@ludy/kernel-contract';
import { buildEmailApiV1OpenApiSpec } from '../src/email-api-v1-openapi.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const HTTP_SRC_PATH = resolve(ROOT, 'apps/kernel/src/http.ts');
const OPENAPI_PATH = resolve(ROOT, 'docs/integrations/email-api-v1.openapi.yaml');

interface RouteOp {
  method: string;
  path: string;
}

function normalizeHonoPathToOpenApi(honoPath: string): string {
  return honoPath.replace(/:([a-zA-Z0-9_]+)/g, '{$1}');
}

function extractHttpEmailApiRoutes(httpSource: string): RouteOp[] {
  const routes: RouteOp[] = [];
  const re = /\bapp\.(get|post|put|patch|delete)\(\s*['"](\/api\/v1\/email(?:\/[^'"]*)?)['"]/g;
  let match: RegExpExecArray | null = re.exec(httpSource);
  while (match !== null) {
    const method = match[1]?.toUpperCase();
    const rawPath = match[2];
    if (method && rawPath) {
      routes.push({
        method,
        path: normalizeHonoPathToOpenApi(rawPath),
      });
    }
    match = re.exec(httpSource);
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

function extractOpenApiWebhookNames(yamlText: string): string[] {
  const sectionLines = extractOpenApiSectionBlock(yamlText, 'webhooks');
  const names: string[] = [];
  for (const line of sectionLines) {
    const match = /^  ([a-z0-9._-]+):\s*$/.exec(line);
    if (match?.[1]) {
      names.push(match[1]);
    }
  }
  return names;
}

function formatRouteKey(op: RouteOp): string {
  return `${op.method} ${op.path}`;
}

describe('External Email API v1.3 OpenAPI 3.1 contract parity (#10874, #11819)', () => {
  const httpSource = readFileSync(HTTP_SRC_PATH, 'utf8');
  const openApiYaml = readFileSync(OPENAPI_PATH, 'utf8');

  it('registers exact bidirectional parity for every /api/v1/email/* route in apps/kernel/src/http.ts', () => {
    const httpRoutes = extractHttpEmailApiRoutes(httpSource);
    const openApiRoutes = extractOpenApiPathOperations(openApiYaml);

    const uniqueHttpPaths = new Set(httpRoutes.map((r) => r.path));
    const uniqueOpenApiPaths = new Set(openApiRoutes.map((r) => r.path));

    expect(uniqueHttpPaths.size).toBe(12);
    expect(uniqueOpenApiPaths.size).toBe(12);
    expect(httpRoutes.length).toBe(13);

    const httpKeys = httpRoutes.map(formatRouteKey).sort();
    const openApiKeys = openApiRoutes.map(formatRouteKey).sort();
    expect(openApiKeys).toEqual(httpKeys);
  });

  it('declares OpenAPI 3.1.0, configurable {baseUrl} server variable, bearerAuth, and all webhook event schemas', () => {
    expect(openApiYaml).toMatch(/^openapi:\s*3\.1\.0\s*$/m);
    expect(openApiYaml).toContain("url: '{baseUrl}'");
    expect(openApiYaml).toMatch(/\bbaseUrl:\s*$/m);
    expect(openApiYaml).toMatch(/\bbearerAuth:\s*$/m);
    expect(openApiYaml).toContain('scheme: bearer');

    const documentedWebhooks = extractOpenApiWebhookNames(openApiYaml).sort();
    const contractWebhooks = [...EMAIL_WEBHOOK_DELIVERY_EVENT_TYPES].sort();
    expect(documentedWebhooks).toEqual(contractWebhooks);

    // Every outbound webhook must explicitly clear root bearerAuth security (signed via HMAC headers only).
    const webhookSection = extractOpenApiSectionBlock(openApiYaml, 'webhooks').join('\n');
    const securityOverrides = webhookSection.match(/^      security:\s*\[\]\s*$/gm) ?? [];
    expect(securityOverrides.length).toBe(contractWebhooks.length);

    for (const lintCode of EMAIL_LINT_CODES) {
      expect(openApiYaml, `OpenAPI missing lint code ${lintCode}`).toContain(lintCode);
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

  it('keeps OpenAPI spec vendor-neutral with zero hardcoded deployment domains, secrets, or em dashes', () => {
    expect(openApiYaml, 'OpenAPI must not hardcode deployment domains').not.toMatch(/ludy\.(vn|so)\b/i);
    expect(openApiYaml, 'OpenAPI must not embed real API keys').not.toMatch(/ludy_ak_[A-Za-z0-9_-]{20,}/);
    expect(openApiYaml, 'OpenAPI must not embed real webhook secrets').not.toMatch(/whsec_[A-Za-z0-9_-]{20,}/);
    expect(openApiYaml, 'OpenAPI must not contain em or en dashes').not.toMatch(/[\u2014\u2013]/);
  });

  it('keeps runtime buildEmailApiV1OpenApiSpec in exact parity with http.ts, webhooks, and lint codes (#11196)', () => {
    const httpRoutes = extractHttpEmailApiRoutes(httpSource);
    const runtimeSpec = buildEmailApiV1OpenApiSpec({ activeOrigin: 'https://mail.acme.example' });

    const runtimeOps: RouteOp[] = [];
    for (const [path, methods] of Object.entries(runtimeSpec.paths)) {
      for (const method of Object.keys(methods)) {
        runtimeOps.push({ method: method.toUpperCase(), path });
      }
    }
    expect(runtimeOps.map(formatRouteKey).sort()).toEqual(httpRoutes.map(formatRouteKey).sort());
    expect(Object.keys(runtimeSpec.webhooks).sort()).toEqual([...EMAIL_WEBHOOK_DELIVERY_EVENT_TYPES].sort());

    for (const eventType of EMAIL_WEBHOOK_DELIVERY_EVENT_TYPES) {
      const postOp = runtimeSpec.webhooks[eventType]?.['post'] as { security?: unknown } | undefined;
      expect(postOp?.security, `webhook ${eventType} must clear bearerAuth`).toEqual([]);
    }

    const serialized = JSON.stringify(runtimeSpec);
    for (const lintCode of EMAIL_LINT_CODES) {
      expect(serialized, `runtime OpenAPI missing lint code ${lintCode}`).toContain(lintCode);
    }

    // Schema contract parity with docs/integrations/email-api-v1.openapi.yaml:
    const schemas = (runtimeSpec.components['schemas'] ?? {}) as Record<string, Record<string, unknown>>;
    expect(schemas['EmailSendRequest']?.['oneOf']).toEqual([
      { $ref: '#/components/schemas/EmailSendTemplateRequest' },
      { $ref: '#/components/schemas/EmailSendInlineRequest' },
    ]);
    expect(Array.isArray(schemas['EmailSubscriptionRequest']?.['oneOf'])).toBe(true);
    expect(Array.isArray(schemas['EmailSequenceEnrollRequest']?.['oneOf'])).toBe(true);
    const contactProps = (schemas['EmailContactUpsertResponse']?.['properties'] ?? {}) as Record<
      string,
      Record<string, unknown>
    >;
    expect(contactProps['email']?.['type']).toEqual(['string', 'null']);
    expect(contactProps['partyKind']?.['type']).toEqual(['string', 'null']);
    expect(schemas['EmailTag']).toBeDefined();
    expect(schemas['EmailTagList']).toBeDefined();
    expect(schemas['EmailSendBatchRequest']).toBeDefined();
    expect(schemas['EmailSendBatchResponse']).toBeDefined();
    expect(schemas['EmailMessageCancelResponse']).toBeDefined();
    expect(schemas['EmailSuppressionsListResponse']).toBeDefined();
    expect(runtimeSpec.info.version).toBe('1.3.0');

    expect(runtimeSpec.servers).toEqual([
      { url: 'https://mail.acme.example', description: 'Active validated Ludy API server origin' },
    ]);
    expect(serialized).not.toMatch(/ludy\.(vn|so)\b/i);
    expect(serialized).not.toMatch(/ludy_ak_[A-Za-z0-9_-]{20,}/);
    expect(serialized).not.toMatch(/whsec_[A-Za-z0-9_-]{20,}/);
    expect(serialized).not.toMatch(/[\u2014\u2013]/);
  });
});
