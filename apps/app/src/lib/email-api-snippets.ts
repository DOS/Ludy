// SPDX-License-Identifier: AGPL-3.0-only
// Dynamic curl, TypeScript fetch, Python, batch, status/cancel, discovery, suppressions, contacts/automation,
// and HMAC webhook verification snippet helpers for the External Email API v1.3 Playground (#10764, #10874, #11196, #11819).
// Never embeds raw secrets or hardcoded deployment domains.
import {
  EMAIL_API_MAX_TAGS,
  EMAIL_API_TAG_NAME_RE,
  EMAIL_API_TAG_VALUE_RE,
  type EmailApiPlaygroundMode,
  type EmailApiTag,
  type EmailBlock,
  type EmailTemplateLocale,
} from '@ludy/kernel-contract';
import { serverOrigin } from './api-base.ts';

const TEMPLATE_VAR_RE = /\{\{([a-zA-Z0-9_]{1,40})\}\}/g;
const FALLBACK_ORIGIN = 'https://api.example.com';

export type EmailApiSnippetWorkflow = 'send' | 'batch' | 'status' | 'discovery' | 'suppressions' | 'contacts';
export type EmailApiSnippetLanguage = 'curl' | 'typescript' | 'python';
export type WebhookVerifySnippetRuntime = 'node' | 'webcrypto' | 'python';

export type BaseUrlValidationReason =
  | 'empty'
  | 'invalid_url'
  | 'insecure_protocol'
  | 'credentials_forbidden'
  | 'path_not_allowed';

export type BaseUrlValidationResult =
  | { ok: true; origin: string }
  | { ok: false; reason: BaseUrlValidationReason };

export interface PlaygroundSnippetInput {
  mode: EmailApiPlaygroundMode;
  to?: string | undefined;
  templateSlug?: string | undefined;
  templateId?: string | undefined;
  variables?: Record<string, string> | undefined;
  subject?: string | undefined;
  preheader?: string | undefined;
  locale?: EmailTemplateLocale | undefined;
  text?: string | undefined;
  fromLocalPart?: string | undefined;
  fromName?: string | undefined;
  replyTo?: string | undefined;
  sendAt?: string | undefined;
  tags?: readonly EmailApiTag[] | undefined;
}

function isLocalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]';
}

/** Validates an editable Target Base URL: allows https:// or local http://localhost|127.0.0.1|[::1] origin only. */
export function validateEmailApiBaseUrl(raw: string): BaseUrlValidationResult {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return { ok: false, reason: 'empty' };

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }

  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalHostname(parsed.hostname))) {
    return { ok: false, reason: 'insecure_protocol' };
  }
  if (parsed.origin === 'null') {
    return { ok: false, reason: 'invalid_url' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'credentials_forbidden' };
  }
  if (parsed.search || parsed.hash || (parsed.pathname !== '' && parsed.pathname !== '/')) {
    return { ok: false, reason: 'path_not_allowed' };
  }
  return { ok: true, origin: parsed.origin };
}

/** Resolves the active host-aware runtime API origin without hardcoding any deployment host (SSR-safe). */
export function resolveEmailApiOrigin(overrideOrigin?: string | undefined): string {
  const override = overrideOrigin?.trim().replace(/\/+$/, '');
  if (override) {
    const validated = validateEmailApiBaseUrl(override);
    if (validated.ok) return validated.origin;
  }
  if (typeof window !== 'undefined' && typeof window.location?.origin === 'string' && window.location.origin) {
    const resolved = serverOrigin(true).trim().replace(/\/+$/, '');
    if (resolved) {
      const validated = validateEmailApiBaseUrl(resolved);
      if (validated.ok) return validated.origin;
    }
  }
  return FALLBACK_ORIGIN;
}

/** Returns the host-aware authenticated OpenAPI 3.1.0 endpoint URL for the resolved API origin. */
export function buildEmailApiOpenApiUrl(origin?: string | undefined): string {
  return `${resolveEmailApiOrigin(origin)}/api/email/openapi.json`;
}

/** Extracts deduplicated {{variable}} placeholders from a template subject, preheader, and blocks. */
export function extractPlaygroundVariables(template: {
  subject: string;
  preheader?: string | null | undefined;
  blocks: readonly EmailBlock[];
}): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  const scan = (text: string | null | undefined) => {
    if (!text) return;
    TEMPLATE_VAR_RE.lastIndex = 0;
    let match: RegExpExecArray | null = TEMPLATE_VAR_RE.exec(text);
    while (match !== null) {
      const key = match[1];
      if (key && !seen.has(key)) {
        seen.add(key);
        out.push(key);
      }
      match = TEMPLATE_VAR_RE.exec(text);
    }
  };

  scan(template.subject);
  scan(template.preheader);
  for (const block of template.blocks) {
    switch (block.type) {
      case 'heading':
      case 'text':
      case 'footer':
        scan(block.text);
        break;
      case 'button':
        scan(block.label);
        scan(block.url);
        break;
      case 'image':
        scan(block.url);
        scan(block.alt);
        break;
      case 'columns':
        for (const col of block.columns) {
          scan(col.heading);
          scan(col.text);
        }
        break;
      case 'promo':
        scan(block.badge);
        scan(block.title);
        scan(block.body);
        scan(block.buttonLabel);
        scan(block.buttonUrl);
        break;
      case 'divider':
        break;
    }
  }
  return out;
}

/** Builds a clean POST /api/v1/email/send JSON request body for snippet generation. */
export function buildPlaygroundSendPayload(input: PlaygroundSnippetInput): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    to: input.to?.trim() || 'recipient@example.com',
  };

  const fromLocalPart = input.fromLocalPart?.trim().toLowerCase();
  if (fromLocalPart) payload['fromLocalPart'] = fromLocalPart;
  const fromName = input.fromName?.trim();
  if (fromName) payload['fromName'] = fromName;
  const replyTo = input.replyTo?.trim();
  if (replyTo) payload['replyTo'] = replyTo;

  const sendAt = input.sendAt?.trim();
  if (sendAt) payload['sendAt'] = sendAt;

  if (input.tags && input.tags.length > 0) {
    const cleanTags: EmailApiTag[] = [];
    const seenNames = new Set<string>();
    for (const tag of input.tags) {
      const name = tag.name.trim();
      const value = tag.value.trim();
      if (
        cleanTags.length < EMAIL_API_MAX_TAGS &&
        EMAIL_API_TAG_NAME_RE.test(name) &&
        EMAIL_API_TAG_VALUE_RE.test(value) &&
        !seenNames.has(name)
      ) {
        seenNames.add(name);
        cleanTags.push({ name, value });
      }
    }
    if (cleanTags.length > 0) {
      payload['tags'] = cleanTags;
    }
  }

  if (input.mode === 'template') {
    const slug = input.templateSlug?.trim();
    const id = input.templateId?.trim();
    if (slug) {
      payload['templateSlug'] = slug;
    } else if (id) {
      payload['templateId'] = id;
    } else {
      payload['templateSlug'] = 'order_receipt';
    }
    const vars: Record<string, string> = {};
    if (input.variables) {
      for (const [key, value] of Object.entries(input.variables)) {
        if (/^[a-zA-Z0-9_]{1,40}$/.test(key)) {
          vars[key] = value;
        }
      }
    }
    if (Object.keys(vars).length > 0) {
      payload['variables'] = vars;
    }
  } else {
    payload['subject'] = input.subject?.trim() || 'Order confirmation';
    const preheader = input.preheader?.trim();
    if (preheader) payload['preheader'] = preheader;
    payload['locale'] = input.locale ?? 'vi';
    payload['text'] = input.text?.trim() || 'Hello from External Email API.';
  }

  return payload;
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function cleanIdempotencyKey(value?: string | undefined): string {
  const cleaned = (value ?? '').replace(/[^a-zA-Z0-9._:-]/g, '').slice(0, 128);
  return cleaned || 'order-12345-receipt';
}

/** Generates a dynamic curl snippet for POST /api/v1/email/send using $LUDY_API_KEY placeholder. */
export function buildEmailApiCurlSnippet(opts: {
  origin: string;
  payload: Record<string, unknown>;
  idempotencyKey?: string | undefined;
}): string {
  const origin = resolveEmailApiOrigin(opts.origin);
  const idemKey = cleanIdempotencyKey(opts.idempotencyKey);
  const body = JSON.stringify(opts.payload, null, 2);
  return [
    `curl -X POST ${shellSingleQuote(`${origin}/api/v1/email/send`)} \\`,
    '  -H "Authorization: Bearer $LUDY_API_KEY" \\',
    '  -H "Content-Type: application/json" \\',
    `  -H ${shellSingleQuote(`Idempotency-Key: ${idemKey}`)} \\`,
    `  --data-raw ${shellSingleQuote(body)}`,
  ].join('\n');
}

/** Generates a dynamic TypeScript fetch snippet for POST /api/v1/email/send using process.env.LUDY_API_KEY. */
export function buildEmailApiTypeScriptSnippet(opts: {
  origin: string;
  payload: Record<string, unknown>;
  idempotencyKey?: string | undefined;
}): string {
  const origin = resolveEmailApiOrigin(opts.origin);
  const idemKey = cleanIdempotencyKey(opts.idempotencyKey);
  const bodyLines = JSON.stringify(opts.payload, null, 2)
    .split('\n')
    .map((line, index) => (index === 0 ? line : `  ${line}`))
    .join('\n');

  return [
    `const response = await fetch(${JSON.stringify(`${origin}/api/v1/email/send`)}, {`,
    "  method: 'POST',",
    '  headers: {',
    "    Authorization: `Bearer ${process.env.LUDY_API_KEY}`,",
    "    'Content-Type': 'application/json',",
    `    'Idempotency-Key': ${JSON.stringify(idemKey)},`,
    '  },',
    `  body: JSON.stringify(${bodyLines}),`,
    '});',
    '',
    'const result = await response.json();',
  ].join('\n');
}

/** Generates a dynamic Python stdlib snippet for POST /api/v1/email/send using os.environ["LUDY_API_KEY"]. */
export function buildEmailApiPythonSnippet(opts: {
  origin: string;
  payload: Record<string, unknown>;
  idempotencyKey?: string | undefined;
}): string {
  const origin = resolveEmailApiOrigin(opts.origin);
  const idemKey = cleanIdempotencyKey(opts.idempotencyKey);
  const payloadJson = JSON.stringify(opts.payload, null, 2);
  return [
    'import json',
    'import os',
    'import urllib.request',
    '',
    `payload = json.loads(${JSON.stringify(payloadJson)})`,
    'req = urllib.request.Request(',
    `    ${JSON.stringify(`${origin}/api/v1/email/send`)},`,
    '    data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),',
    '    method="POST",',
    '    headers={',
    '        "Authorization": f"Bearer {os.environ[\'LUDY_API_KEY\']}",',
    '        "Content-Type": "application/json",',
    `        "Idempotency-Key": ${JSON.stringify(idemKey)},`,
    '    },',
    ')',
    'with urllib.request.urlopen(req, timeout=15) as resp:',
    '    result = json.loads(resp.read().decode("utf-8"))',
  ].join('\n');
}

/** Generates a dynamic curl snippet for POST /api/v1/email/send-batch (1..100 items, scope: email:send). */
export function buildEmailApiBatchCurlSnippet(opts: {
  origin: string;
  payload: Record<string, unknown>;
  idempotencyKey?: string | undefined;
}): string {
  const origin = resolveEmailApiOrigin(opts.origin);
  const idemKey = cleanIdempotencyKey(opts.idempotencyKey ?? 'batch-orders-2026-001');
  const secondItem: Record<string, unknown> = {
    ...opts.payload,
    to: 'second-recipient@example.com',
  };
  const body = JSON.stringify({ items: [opts.payload, secondItem] }, null, 2);
  return [
    '# Send 1 to 100 transactional emails in one idempotent batch (scope: email:send)',
    `curl -X POST ${shellSingleQuote(`${origin}/api/v1/email/send-batch`)} \\`,
    '  -H "Authorization: Bearer $LUDY_API_KEY" \\',
    '  -H "Content-Type: application/json" \\',
    `  -H ${shellSingleQuote(`Idempotency-Key: ${idemKey}`)} \\`,
    `  --data-raw ${shellSingleQuote(body)}`,
  ].join('\n');
}

/** Generates a dynamic TypeScript fetch snippet for POST /api/v1/email/send-batch (scope: email:send). */
export function buildEmailApiBatchTypeScriptSnippet(opts: {
  origin: string;
  payload: Record<string, unknown>;
  idempotencyKey?: string | undefined;
}): string {
  const origin = resolveEmailApiOrigin(opts.origin);
  const idemKey = cleanIdempotencyKey(opts.idempotencyKey ?? 'batch-orders-2026-001');
  const secondItem: Record<string, unknown> = {
    ...opts.payload,
    to: 'second-recipient@example.com',
  };
  const bodyLines = JSON.stringify({ items: [opts.payload, secondItem] }, null, 2)
    .split('\n')
    .map((line, index) => (index === 0 ? line : `  ${line}`))
    .join('\n');
  return [
    `const response = await fetch(${JSON.stringify(`${origin}/api/v1/email/send-batch`)}, {`,
    "  method: 'POST',",
    '  headers: {',
    "    Authorization: `Bearer ${process.env.LUDY_API_KEY}`,",
    "    'Content-Type': 'application/json',",
    `    'Idempotency-Key': ${JSON.stringify(idemKey)},`,
    '  },',
    `  body: JSON.stringify(${bodyLines}),`,
    '});',
    '',
    'const { results, accepted, scheduled, suppressed, failed } = await response.json();',
  ].join('\n');
}

/** Generates a dynamic Python stdlib snippet for POST /api/v1/email/send-batch (scope: email:send). */
export function buildEmailApiBatchPythonSnippet(opts: {
  origin: string;
  payload: Record<string, unknown>;
  idempotencyKey?: string | undefined;
}): string {
  const origin = resolveEmailApiOrigin(opts.origin);
  const idemKey = cleanIdempotencyKey(opts.idempotencyKey ?? 'batch-orders-2026-001');
  const secondItem: Record<string, unknown> = {
    ...opts.payload,
    to: 'second-recipient@example.com',
  };
  const payloadJson = JSON.stringify({ items: [opts.payload, secondItem] }, null, 2);
  return [
    'import json',
    'import os',
    'import urllib.request',
    '',
    `payload = json.loads(${JSON.stringify(payloadJson)})`,
    'req = urllib.request.Request(',
    `    ${JSON.stringify(`${origin}/api/v1/email/send-batch`)},`,
    '    data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),',
    '    method="POST",',
    '    headers={',
    '        "Authorization": f"Bearer {os.environ[\'LUDY_API_KEY\']}",',
    '        "Content-Type": "application/json",',
    `        "Idempotency-Key": ${JSON.stringify(idemKey)},`,
    '    },',
    ')',
    'with urllib.request.urlopen(req, timeout=15) as resp:',
    '    batch = json.loads(resp.read().decode("utf-8"))',
  ].join('\n');
}

/** Generates a dynamic curl snippet for GET /api/v1/email/messages/:id and POST /cancel. */
export function buildEmailApiMessageStatusCurlSnippet(origin: string): string {
  const base = resolveEmailApiOrigin(origin);
  return [
    '# Check delivery status, tags, scheduledAt, and mail events (scope: email:read)',
    `curl -sS ${shellSingleQuote(`${base}/api/v1/email/messages/<message_id>`)} \\`,
    '  -H "Authorization: Bearer $LUDY_API_KEY"',
    '',
    '# Cancel a still-scheduled message before sendAt (scope: email:send, returns 409 if already sent)',
    `curl -sS -X POST ${shellSingleQuote(`${base}/api/v1/email/messages/<message_id>/cancel`)} \\`,
    '  -H "Authorization: Bearer $LUDY_API_KEY"',
  ].join('\n');
}

/** Generates a dynamic TypeScript fetch snippet for GET /api/v1/email/messages/:id and POST /cancel. */
export function buildEmailApiMessageStatusTypeScriptSnippet(origin: string): string {
  const base = resolveEmailApiOrigin(origin);
  return [
    "const messageId = '<message_id>';",
    'const authHeaders = { Authorization: `Bearer ${process.env.LUDY_API_KEY}` };',
    '',
    `const response = await fetch(\`${base}/api/v1/email/messages/\${encodeURIComponent(messageId)}\`, {`,
    '  headers: authHeaders,',
    '});',
    'const { message } = await response.json();',
    '',
    '// Cancel before sendAt while message.status === "scheduled" (scope: email:send)',
    "if (message.status === 'scheduled') {",
    `  await fetch(\`${base}/api/v1/email/messages/\${encodeURIComponent(messageId)}/cancel\`, {`,
    "    method: 'POST',",
    '    headers: authHeaders,',
    '  });',
    '}',
  ].join('\n');
}

/** Generates a dynamic Python stdlib snippet for GET /api/v1/email/messages/:id and POST /cancel. */
export function buildEmailApiMessageStatusPythonSnippet(origin: string): string {
  const base = resolveEmailApiOrigin(origin);
  return [
    'import json',
    'import os',
    'import urllib.parse',
    'import urllib.request',
    '',
    'message_id = "<message_id>"',
    'headers = {"Authorization": f"Bearer {os.environ[\'LUDY_API_KEY\']}"}',
    `base_url = ${JSON.stringify(`${base}/api/v1/email/messages/`)} + urllib.parse.quote(message_id, safe="")`,
    'req = urllib.request.Request(base_url, headers=headers)',
    'with urllib.request.urlopen(req, timeout=15) as resp:',
    '    message = json.loads(resp.read().decode("utf-8"))["message"]',
    '',
    '# Cancel before sendAt while status == "scheduled" (scope: email:send)',
    'if message.get("status") == "scheduled":',
    '    cancel_req = urllib.request.Request(f"{base_url}/cancel", method="POST", headers=headers)',
    '    with urllib.request.urlopen(cancel_req, timeout=15) as cancel_resp:',
    '        cancelled = json.loads(cancel_resp.read().decode("utf-8"))["message"]',
  ].join('\n');
}

/** Generates a dynamic curl snippet for GET /api/v1/email/suppressions (scope: email:read). */
export function buildEmailApiSuppressionsCurlSnippet(origin: string): string {
  const base = resolveEmailApiOrigin(origin);
  return [
    '# List active org suppressions with masked hash prefixes (scope: email:read, never leaks raw PII)',
    `curl -sS ${shellSingleQuote(`${base}/api/v1/email/suppressions?limit=25&offset=0`)} \\`,
    '  -H "Authorization: Bearer $LUDY_API_KEY"',
  ].join('\n');
}

/** Generates a dynamic TypeScript fetch snippet for GET /api/v1/email/suppressions (scope: email:read). */
export function buildEmailApiSuppressionsTypeScriptSnippet(origin: string): string {
  const base = resolveEmailApiOrigin(origin);
  return [
    `const response = await fetch(${JSON.stringify(`${base}/api/v1/email/suppressions?limit=25&offset=0`)}, {`,
    '  headers: {',
    "    Authorization: `Bearer ${process.env.LUDY_API_KEY}`,",
    '  },',
    '});',
    '',
    'const { suppressions, total } = await response.json();',
  ].join('\n');
}

/** Generates a dynamic Python stdlib snippet for GET /api/v1/email/suppressions (scope: email:read). */
export function buildEmailApiSuppressionsPythonSnippet(origin: string): string {
  const base = resolveEmailApiOrigin(origin);
  return [
    'import json',
    'import os',
    'import urllib.request',
    '',
    'req = urllib.request.Request(',
    `    ${JSON.stringify(`${base}/api/v1/email/suppressions?limit=25&offset=0`)},`,
    '    headers={"Authorization": f"Bearer {os.environ[\'LUDY_API_KEY\']}"},',
    ')',
    'with urllib.request.urlopen(req, timeout=15) as resp:',
    '    data = json.loads(resp.read().decode("utf-8"))',
  ].join('\n');
}

/** Generates dynamic curl examples for the v1.2 read-only discovery endpoints (requires email:read scope). */
export function buildEmailApiDiscoveryCurlSnippet(origin: string): string {
  const base = resolveEmailApiOrigin(origin);
  return [
    '# List published transactional API templates (scope: email:read)',
    `curl -sS ${shellSingleQuote(`${base}/api/v1/email/templates?limit=25&offset=0`)} \\`,
    '  -H "Authorization: Bearer $LUDY_API_KEY"',
    '',
    '# Fetch one published template by ID (scope: email:read)',
    `curl -sS ${shellSingleQuote(`${base}/api/v1/email/templates/<template_id>`)} \\`,
    '  -H "Authorization: Bearer $LUDY_API_KEY"',
    '',
    '# List sender domains and default verified sender readiness (scope: email:read)',
    `curl -sS ${shellSingleQuote(`${base}/api/v1/email/domains`)} \\`,
    '  -H "Authorization: Bearer $LUDY_API_KEY"',
  ].join('\n');
}

/** Generates dynamic TypeScript fetch examples for v1.2 read-only discovery endpoints (scope: email:read). */
export function buildEmailApiDiscoveryTypeScriptSnippet(origin: string): string {
  const base = resolveEmailApiOrigin(origin);
  return [
    'const headers = { Authorization: `Bearer ${process.env.LUDY_API_KEY}` };',
    '',
    `const templatesRes = await fetch(${JSON.stringify(`${base}/api/v1/email/templates?limit=25&offset=0`)}, { headers });`,
    'const templates = await templatesRes.json();',
    '',
    "const templateId = '<template_id>';",
    `const detailRes = await fetch(\`${base}/api/v1/email/templates/\${encodeURIComponent(templateId)}\`, { headers });`,
    'const templateDetail = await detailRes.json();',
    '',
    `const domainsRes = await fetch(${JSON.stringify(`${base}/api/v1/email/domains`)}, { headers });`,
    'const domains = await domainsRes.json();',
  ].join('\n');
}

/** Generates dynamic Python stdlib examples for v1.2 read-only discovery endpoints (scope: email:read). */
export function buildEmailApiDiscoveryPythonSnippet(origin: string): string {
  const base = resolveEmailApiOrigin(origin);
  return [
    'import json',
    'import os',
    'import urllib.parse',
    'import urllib.request',
    '',
    'headers = {"Authorization": f"Bearer {os.environ[\'LUDY_API_KEY\']}"}',
    '',
    'def api_get(url: str) -> dict:',
    '    req = urllib.request.Request(url, headers=headers)',
    '    with urllib.request.urlopen(req, timeout=15) as resp:',
    '        return json.loads(resp.read().decode("utf-8"))',
    '',
    `templates = api_get(${JSON.stringify(`${base}/api/v1/email/templates?limit=25&offset=0`)})`,
    'template_id = "<template_id>"',
    `template_detail = api_get(${JSON.stringify(`${base}/api/v1/email/templates/`)} + urllib.parse.quote(template_id, safe=""))`,
    `domains = api_get(${JSON.stringify(`${base}/api/v1/email/domains`)})`,
  ].join('\n');
}

/** Generates dynamic curl examples for Contacts, Subscriptions, Audiences, and Sequences (scope: email:contacts). */
export function buildEmailApiContactsCurlSnippet(origin: string): string {
  const base = resolveEmailApiOrigin(origin);
  return [
    '# 1. Upsert CRM contact and email contact point (scope: email:contacts)',
    `curl -sS -X POST ${shellSingleQuote(`${base}/api/v1/email/contacts/upsert`)} \\`,
    '  -H "Authorization: Bearer $LUDY_API_KEY" \\',
    '  -H "Content-Type: application/json" \\',
    '  -H "Idempotency-Key: upsert-contact-001" \\',
    `  --data-raw ${shellSingleQuote(JSON.stringify({ email: 'subscriber@example.com', name: 'Minh Anh', partyKind: 'person' }, null, 2))}`,
    '',
    '# 2. Record topic subscription (double_opt_in sets status=pending until the recipient confirms)',
    `curl -sS -X POST ${shellSingleQuote(`${base}/api/v1/email/subscriptions`)} \\`,
    '  -H "Authorization: Bearer $LUDY_API_KEY" \\',
    '  -H "Content-Type: application/json" \\',
    '  -H "Idempotency-Key: sub-doi-001" \\',
    `  --data-raw ${shellSingleQuote(JSON.stringify({ email: 'subscriber@example.com', action: 'opt_in', basis: 'double_opt_in' }, null, 2))}`,
    '',
    '# 3. Add or remove members on a static list audience (use -X DELETE to remove)',
    `curl -sS -X POST ${shellSingleQuote(`${base}/api/v1/email/audiences/<audience_id>/members`)} \\`,
    '  -H "Authorization: Bearer $LUDY_API_KEY" \\',
    '  -H "Content-Type: application/json" \\',
    `  --data-raw ${shellSingleQuote(JSON.stringify({ contactPointIds: ['<contact_point_id>'] }, null, 2))}`,
    '',
    '# 4. After subscription status is subscribed (confirmed opt-in), enroll in an approved active sequence',
    `curl -sS -X POST ${shellSingleQuote(`${base}/api/v1/email/sequences/<sequence_id>/enroll`)} \\`,
    '  -H "Authorization: Bearer $LUDY_API_KEY" \\',
    '  -H "Content-Type: application/json" \\',
    '  -H "Idempotency-Key: enroll-seq-001" \\',
    `  --data-raw ${shellSingleQuote(JSON.stringify({ email: 'subscriber@example.com' }, null, 2))}`,
  ].join('\n');
}

/** Generates dynamic TypeScript fetch examples for Contacts, Subscriptions, Audiences, and Sequences (scope: email:contacts). */
export function buildEmailApiContactsTypeScriptSnippet(origin: string): string {
  const base = resolveEmailApiOrigin(origin);
  return [
    'const jsonHeaders = {',
    "  Authorization: `Bearer ${process.env.LUDY_API_KEY}`,",
    "  'Content-Type': 'application/json',",
    '};',
    '',
    '// 1. Upsert contact',
    `const contactRes = await fetch(${JSON.stringify(`${base}/api/v1/email/contacts/upsert`)}, {`,
    "  method: 'POST',",
    "  headers: { ...jsonHeaders, 'Idempotency-Key': 'upsert-contact-001' },",
    "  body: JSON.stringify({ email: 'subscriber@example.com', name: 'Minh Anh', partyKind: 'person' }),",
    '});',
    'if (!contactRes.ok) throw new Error(`Upsert failed: ${contactRes.status}`);',
    'const { contactPointId } = await contactRes.json();',
    '',
    '// 2. Record double opt-in subscription (leaves status=pending until the recipient confirms)',
    `const subRes = await fetch(${JSON.stringify(`${base}/api/v1/email/subscriptions`)}, {`,
    "  method: 'POST',",
    "  headers: { ...jsonHeaders, 'Idempotency-Key': 'sub-doi-001' },",
    "  body: JSON.stringify({ contactPointId, action: 'opt_in', basis: 'double_opt_in' }),",
    '});',
    'if (!subRes.ok) throw new Error(`Subscription failed: ${subRes.status}`);',
    'const sub = await subRes.json();',
    '',
    "// 3. Add members to a static list audience (method: 'DELETE' removes them)",
    "const audienceId = '<audience_id>';",
    `const audienceRes = await fetch(\`${base}/api/v1/email/audiences/\${encodeURIComponent(audienceId)}/members\`, {`,
    "  method: 'POST',",
    '  headers: jsonHeaders,',
    '  body: JSON.stringify({ contactPointIds: [contactPointId] }),',
    '});',
    'if (!audienceRes.ok) throw new Error(`Audience update failed: ${audienceRes.status}`);',
    '',
    '// 4. Enroll only once the contact is subscribed for the topic (e.g. after confirming double opt-in)',
    "if (sub.status === 'subscribed') {",
    "  const sequenceId = '<sequence_id>';",
    `  const enrollRes = await fetch(\`${base}/api/v1/email/sequences/\${encodeURIComponent(sequenceId)}/enroll\`, {`,
    "    method: 'POST',",
    "    headers: { ...jsonHeaders, 'Idempotency-Key': 'enroll-seq-001' },",
    '    body: JSON.stringify({ contactPointId }),',
    '  });',
    '  if (!enrollRes.ok) throw new Error(`Sequence enroll failed: ${enrollRes.status}`);',
    '}',
  ].join('\n');
}

/** Generates dynamic Python stdlib examples for Contacts, Subscriptions, Audiences, and Sequences (scope: email:contacts). */
export function buildEmailApiContactsPythonSnippet(origin: string): string {
  const base = resolveEmailApiOrigin(origin);
  return [
    'import json',
    'import os',
    'import urllib.parse',
    'import urllib.request',
    '',
    'def api_json(url: str, body: dict, method: str = "POST", idem_key: str | None = None) -> dict:',
    '    headers = {',
    '        "Authorization": f"Bearer {os.environ[\'LUDY_API_KEY\']}",',
    '        "Content-Type": "application/json",',
    '    }',
    '    if idem_key:',
    '        headers["Idempotency-Key"] = idem_key',
    '    req = urllib.request.Request(url, data=json.dumps(body, ensure_ascii=False).encode("utf-8"), method=method, headers=headers)',
    '    with urllib.request.urlopen(req, timeout=15) as resp:',
    '        return json.loads(resp.read().decode("utf-8"))',
    '',
    '# 1. Upsert contact',
    `contact = api_json(${JSON.stringify(`${base}/api/v1/email/contacts/upsert`)}, {"email": "subscriber@example.com", "name": "Minh Anh", "partyKind": "person"}, idem_key="upsert-contact-001")`,
    'contact_point_id = contact["contactPointId"]',
    '',
    '# 2. Record double opt-in subscription (leaves status=pending until the recipient confirms)',
    `sub = api_json(${JSON.stringify(`${base}/api/v1/email/subscriptions`)}, {"contactPointId": contact_point_id, "action": "opt_in", "basis": "double_opt_in"}, idem_key="sub-doi-001")`,
    '',
    '# 3. Add members to a static list audience (method="DELETE" removes them)',
    'audience_id = "<audience_id>"',
    `api_json(${JSON.stringify(`${base}/api/v1/email/audiences/`)} + urllib.parse.quote(audience_id, safe="") + "/members", {"contactPointIds": [contact_point_id]})`,
    '',
    '# 4. Enroll only once the contact is subscribed for the topic (e.g. after confirming double opt-in)',
    'if sub.get("status") == "subscribed":',
    '    sequence_id = "<sequence_id>"',
    `    api_json(${JSON.stringify(`${base}/api/v1/email/sequences/`)} + urllib.parse.quote(sequence_id, safe="") + "/enroll", {"contactPointId": contact_point_id}, idem_key="enroll-seq-001")`,
  ].join('\n');
}

/** Generates a Node.js/TypeScript HMAC-SHA256 verification snippet supporting 24h dual-secret rotation. */
export function buildWebhookHmacVerifySnippet(origin?: string | undefined): string {
  const headerLines = origin
    ? [`// Verify Ludy Email API webhooks for ${resolveEmailApiOrigin(origin)} (ludy-timestamp + ludy-signature)`]
    : [];
  return [
    ...headerLines,
    "import { createHmac, timingSafeEqual } from 'node:crypto';",
    '',
    'export function verifyEmailWebhookSignature(opts: {',
    '  rawBody: string;',
    '  headers: Record<string, string | string[] | undefined>;',
    '  secret?: string;',
    '  toleranceSeconds?: number;',
    '}): boolean {',
    '  const secret = opts.secret ?? process.env.LUDY_EMAIL_WEBHOOK_SECRET;',
    '  if (!secret) return false;',
    '',
    "  const tsRaw = opts.headers['ludy-timestamp'];",
    "  const sigRaw = opts.headers['ludy-signature'];",
    '  const timestamp = Array.isArray(tsRaw) ? tsRaw[0] : tsRaw;',
    '  const signatureHeader = Array.isArray(sigRaw) ? sigRaw[0] : sigRaw;',
    '  if (!timestamp || !signatureHeader) return false;',
    '',
    '  const tsSeconds = Number.parseInt(timestamp, 10);',
    '  const nowSeconds = Math.floor(Date.now() / 1000);',
    '  const tolerance = opts.toleranceSeconds ?? 300;',
    '  if (!/^\\d{1,12}$/.test(timestamp) || Math.abs(nowSeconds - tsSeconds) > tolerance) {',
    '    return false;',
    '  }',
    '',
    "  const expected = createHmac('sha256', secret)",
    '    .update(`${timestamp}.${opts.rawBody}`)',
    "    .digest('hex');",
    "  const expectedBuf = Buffer.from(expected, 'utf8');",
    '',
    "  for (const part of signatureHeader.split(',')) {",
    '    const trimmed = part.trim();',
    "    if (!trimmed.startsWith('v1=')) continue;",
    '    const candidate = trimmed.slice(3).toLowerCase();',
    "    const candidateBuf = Buffer.from(candidate, 'utf8');",
    '    if (candidateBuf.length === expectedBuf.length && timingSafeEqual(candidateBuf, expectedBuf)) {',
    '      return true;',
    '    }',
    '  }',
    '  return false;',
    '}',
  ].join('\n');
}

/** Generates a Web Crypto (crypto.subtle) HMAC-SHA256 verifier for Edge runtimes, Deno, Bun, and browsers. */
export function buildWebhookHmacWebCryptoSnippet(origin?: string | undefined): string {
  const headerLines = origin
    ? [`// Verify Ludy Email API webhooks for ${resolveEmailApiOrigin(origin)} (ludy-timestamp + ludy-signature)`]
    : [];
  return [
    ...headerLines,
    'export async function verifyEmailWebhookWebCrypto(opts: {',
    '  rawBody: string;',
    '  timestamp: string;',
    '  signatureHeader: string;',
    '  secret: string;',
    '  toleranceSeconds?: number;',
    '}): Promise<boolean> {',
    '  const tsSeconds = Number.parseInt(opts.timestamp, 10);',
    '  const nowSeconds = Math.floor(Date.now() / 1000);',
    '  const tolerance = opts.toleranceSeconds ?? 300;',
    '  if (!/^\\d{1,12}$/.test(opts.timestamp) || Math.abs(nowSeconds - tsSeconds) > tolerance) {',
    '    return false;',
    '  }',
    '',
    '  const enc = new TextEncoder();',
    '  const key = await crypto.subtle.importKey(',
    "    'raw',",
    '    enc.encode(opts.secret),',
    "    { name: 'HMAC', hash: 'SHA-256' },",
    '    false,',
    "    ['sign'],",
    '  );',
    "  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(`${opts.timestamp}.${opts.rawBody}`));",
    "  const expected = Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, '0')).join('');",
    '',
    "  for (const part of opts.signatureHeader.split(',')) {",
    '    const trimmed = part.trim();',
    "    if (!trimmed.startsWith('v1=')) continue;",
    '    const candidate = trimmed.slice(3).trim().toLowerCase();',
    '    if (candidate.length !== expected.length) continue;',
    '    let diff = 0;',
    '    for (let i = 0; i < expected.length; i += 1) {',
    '      diff |= candidate.charCodeAt(i) ^ expected.charCodeAt(i);',
    '    }',
    '    if (diff === 0) return true;',
    '  }',
    '  return false;',
    '}',
  ].join('\n');
}

/** Generates a Python stdlib HMAC-SHA256 webhook signature verifier supporting 24h dual-secret rotation. */
export function buildWebhookHmacPythonSnippet(origin?: string | undefined): string {
  const headerLines = origin
    ? [`# Verify Ludy Email API webhooks for ${resolveEmailApiOrigin(origin)} (ludy-timestamp + ludy-signature)`]
    : [];
  return [
    ...headerLines,
    'import hashlib',
    'import hmac',
    'import os',
    'import time',
    '',
    'def verify_email_webhook_signature(',
    '    raw_body: bytes,',
    '    timestamp: str,',
    '    signature_header: str,',
    '    secret: str | None = None,',
    '    tolerance_seconds: int = 300,',
    ') -> bool:',
    '    signing_secret = secret or os.environ.get("LUDY_EMAIL_WEBHOOK_SECRET", "")',
    '    if not signing_secret or not timestamp.isascii() or not timestamp.isdigit() or len(timestamp) > 12:',
    '        return False',
    '    if abs(int(time.time()) - int(timestamp)) > tolerance_seconds:',
    '        return False',
    '',
    '    signed_payload = timestamp.encode("utf-8") + b"." + raw_body',
    '    expected = hmac.new(signing_secret.encode("utf-8"), signed_payload, hashlib.sha256).hexdigest()',
    '',
    '    for part in signature_header.split(","):',
    '        trimmed = part.strip()',
    '        if not trimmed.startswith("v1="):',
    '            continue',
    '        candidate = trimmed[3:].strip().lower()',
    '        if len(candidate) != 64 or not candidate.isascii() or any(ch not in "0123456789abcdef" for ch in candidate):',
    '            continue',
    '        if hmac.compare_digest(candidate, expected):',
    '            return True',
    '    return False',
  ].join('\n');
}
