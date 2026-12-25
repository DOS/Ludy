// SPDX-License-Identifier: AGPL-3.0-only
// What the Wise and Stripe adapters share: one authenticated GET, its answer read within a size limit, and numbers kept as the digits the provider wrote.
import { BankFeedError } from './error.ts';
import type { BankFeedErrorKind } from './error.ts';
import type { Fetch } from './index.ts';

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isControl = (ch: string): boolean => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f;
export const cleanText = (text: unknown): string => (typeof text === 'string' ? [...text].map((ch) => (isControl(ch) ? ' ' : ch)).join('').trim() : '');
export const isPrintableAscii = (value: unknown, maxLen = 300): value is string =>
  typeof value === 'string' && value.length >= 1 && value.length <= maxLen && /^[\x21-\x7e]+$/.test(value);

// The `apiToken` of a sealed secret {"apiToken": "..."}, or null when it is malformed. It goes into a header, so it is printable ASCII.
export function readApiToken(secret: string): string | null {
  let value: unknown;
  try {
    value = JSON.parse(secret);
  } catch {
    return null;
  }
  const token = isRecord(value) ? value.apiToken : undefined;
  return isPrintableAscii(token) ? token : null;
}

// The text of an answer, or null past `maxBytes` (a declared length too large is refused before reading). The body is released, not left to hold the connection.
async function readText(response: Response, maxBytes: number): Promise<string | null> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

export interface GetOptions {
  name: 'wise' | 'stripe' | 'plaid' | 'gocardless';
  fetch: Fetch;
  url: string;
  headers: Readonly<Record<string, string>>;
  maxBytes: number;
  // The keys whose JSON numbers are kept as the text the provider wrote: money (never a JS number) and ids that may pass 2^53.
  textKeys: ReadonlySet<string>;
  // `status` is the HTTP status, when the answer was refused by one.
  fail: (kind: BankFeedErrorKind, message: string, status?: number) => BankFeedError;
}

export interface PostOptions extends GetOptions {
  body: Readonly<Record<string, unknown>>;
  classifyErrorBody?: (errorBody: unknown) => { kind: BankFeedErrorKind; message: string } | null;
}

// The JSON of one GET, or null when the answer is larger than `maxBytes`. 401 and 403 are `credentials`: the token is refused or may not read this, and only the owner can change that.
export async function getJson(options: GetOptions): Promise<{ value: unknown } | null> {
  const { name, fail } = options;
  let response: Response;
  try {
    response = await options.fetch(options.url, { method: 'GET', headers: { accept: 'application/json', ...options.headers } });
  } catch {
    throw fail('upstream', `${name}: the request did not complete`);
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 401 || response.status === 403) throw fail('credentials', `${name} refused the credential (HTTP ${response.status})`, response.status);
    if (response.status === 429) throw fail('rate_limited', `${name}: too many requests (HTTP 429)`);
    throw fail('upstream', `${name}: HTTP ${response.status}`);
  }
  let text: string | null;
  try {
    text = await readText(response, options.maxBytes);
  } catch {
    throw fail('upstream', `${name}: the answer did not complete`);
  }
  if (text === null) return null;
  const reviver = (key: string, value: unknown, context?: { source?: string }): unknown =>
    options.textKeys.has(key) && typeof value === 'number' ? (context?.source ?? null) : value;
  try {
    return { value: JSON.parse(text, reviver as unknown as Parameters<typeof JSON.parse>[1]) };
  } catch {
    throw fail('upstream', `${name}: the answer is not JSON`);
  }
}

// The JSON of one POST (used by Plaid read-only POST endpoints and GoCardless token/requisition endpoints),
// with the same size cap, exact JSON source reviver, and zero secret/body leakage on errors.
export async function postJson(options: PostOptions): Promise<{ value: unknown } | null> {
  const { name, fail } = options;
  let response: Response;
  try {
    response = await options.fetch(options.url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json', ...options.headers },
      body: JSON.stringify(options.body),
    });
  } catch {
    throw fail('upstream', `${name}: the request did not complete`);
  }
  if (response.status < 200 || response.status >= 300) {
    let classified: { kind: BankFeedErrorKind; message: string } | null = null;
    if (options.classifyErrorBody) {
      try {
        const errText = await readText(response, 32_768);
        if (errText) classified = options.classifyErrorBody(JSON.parse(errText));
      } catch {
        // Ignore unreadable error bodies; never echo them.
      }
    } else {
      await response.body?.cancel().catch(() => undefined);
    }
    if (classified) throw fail(classified.kind, classified.message, response.status);
    if (response.status === 401 || response.status === 403) throw fail('credentials', `${name} refused the credential (HTTP ${response.status})`, response.status);
    if (response.status === 429) throw fail('rate_limited', `${name}: too many requests (HTTP 429)`);
    throw fail('upstream', `${name}: HTTP ${response.status}`);
  }
  let text: string | null;
  try {
    text = await readText(response, options.maxBytes);
  } catch {
    throw fail('upstream', `${name}: the answer did not complete`);
  }
  if (text === null) return null;
  const reviver = (key: string, value: unknown, context?: { source?: string }): unknown =>
    options.textKeys.has(key) && typeof value === 'number' ? (context?.source ?? null) : value;
  try {
    return { value: JSON.parse(text, reviver as unknown as Parameters<typeof JSON.parse>[1]) };
  } catch {
    throw fail('upstream', `${name}: the answer is not JSON`);
  }
}
