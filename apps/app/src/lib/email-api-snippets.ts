// SPDX-License-Identifier: AGPL-3.0-only
// Dynamic curl, TypeScript fetch, discovery, and HMAC webhook verification snippet helpers
// plus CSP-hardened iframe srcDoc builder for the External Email API v1.2 Playground (#10764).
// Never embeds raw secrets or hardcoded deployment domains.
import type { EmailApiPlaygroundMode, EmailBlock, EmailTemplateLocale } from '@ludy/kernel-contract';
import { serverOrigin } from './api-base.ts';

const TEMPLATE_VAR_RE = /\{\{([a-zA-Z0-9_]{1,40})\}\}/g;
const FALLBACK_ORIGIN = 'https://api.example.com';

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
}

/** Resolves the runtime API origin without hardcoding any deployment host (SSR-safe). */
export function resolveEmailApiOrigin(overrideOrigin?: string | undefined): string {
  const override = overrideOrigin?.trim().replace(/\/+$/, '');
  if (override) return override;
  if (typeof window !== 'undefined') {
    const resolved = serverOrigin().trim().replace(/\/+$/, '');
    if (resolved) return resolved;
  }
  return FALLBACK_ORIGIN;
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

/** Generates a Node.js/TypeScript HMAC-SHA256 verification snippet supporting 24h dual-secret rotation. */
export function buildWebhookHmacVerifySnippet(): string {
  return [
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
    "  const timestamp = Array.isArray(tsRaw) ? tsRaw[0] : tsRaw;",
    "  const signatureHeader = Array.isArray(sigRaw) ? sigRaw[0] : sigRaw;",
    '  if (!timestamp || !signatureHeader) return false;',
    '',
    '  const tsSeconds = Number.parseInt(timestamp, 10);',
    '  const nowSeconds = Math.floor(Date.now() / 1000);',
    '  const tolerance = opts.toleranceSeconds ?? 300;',
    '  if (!Number.isFinite(tsSeconds) || Math.abs(nowSeconds - tsSeconds) > tolerance) {',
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
    '    const candidate = trimmed.slice(3);',
    "    const candidateBuf = Buffer.from(candidate, 'utf8');",
    '    if (candidateBuf.length === expectedBuf.length && timingSafeEqual(candidateBuf, expectedBuf)) {',
    '      return true;',
    '    }',
    '  }',
    '  return false;',
    '}',
  ].join('\n');
}

/** Injects a strict Content-Security-Policy meta tag into rendered HTML for sandboxed iframe srcDoc preview. */
export function buildSandboxedPreviewSrcDoc(html: string, blockRemoteImages: boolean): string {
  const imgSrc = blockRemoteImages ? "'none'" : 'https: data:';
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src ${imgSrc}; font-src 'none'; script-src 'none'; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none';">`;
  if (/<head\b[^>]*>/i.test(html)) {
    return html.replace(/<head\b[^>]*>/i, (match) => `${match}${cspMeta}`);
  }
  return `<!doctype html><html><head><meta charset="utf-8">${cspMeta}</head><body>${html}</body></html>`;
}
