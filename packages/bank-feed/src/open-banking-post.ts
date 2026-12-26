// SPDX-License-Identifier: AGPL-3.0-only
// JSON POST helper for Open Banking read-only adapters that use POST for read/OAuth endpoints
// (Plaid /link/token/create, /item/public_token/exchange, /accounts/get, /transactions/sync;
// GoCardless /api/v2/token/new/, /api/v2/requisitions/). Kept separate from answer.ts so GET-only
// adapters (Wise, Stripe) never import POST transport code.
import { readText, type GetOptions } from './answer.ts';
import type { BankFeedErrorKind } from './error.ts';

export interface PostOptions extends GetOptions {
  body: Readonly<Record<string, unknown>>;
  classifyErrorBody?: (errorBody: unknown) => { kind: BankFeedErrorKind; message: string } | null;
}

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
