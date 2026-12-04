// SPDX-License-Identifier: AGPL-3.0-only
// Errors on the public pages (signing ceremony, form hub, direct link, certificate check, public roadmap), issue #6145.
//
// Those endpoints answer `{ code, message }` with an English `message` (the kernel's Vietnamese text is for signed-in
// calls), so showing `error.message` put English on a Vietnamese reader's screen. This words an error from its code
// through the catalog (the same words `describeError` uses after sign-in) and never shows the server's text. A code too
// generic to help (a validation or a lookup miss) gets the page's own fallback, which says what the page was doing.
import { translator, type Translate } from '../i18n/runtime.ts';
import { ClientError } from './errors.ts';
import { kernelErrorMessage } from './kernel-errors.ts';
import { isNetworkFailure } from './network-error.ts';

// Codes that say nothing a page's own sentence does not say better.
const GENERIC_CODES: ReadonlySet<string> = new Set([
  'VALIDATION',
  'INVALID',
  'BAD_REQUEST',
  'INTERNAL',
  'INTERNAL_SERVER_ERROR',
  'NOT_FOUND',
  'CONFLICT',
  'FORBIDDEN',
]);

/**
 * The words for a failure on a public page, in the active language.
 * - a request that got no answer: the catalog's network message;
 * - an error with a code the catalog words (and that is not a generic one): that word;
 * - anything else, a raw message included: `fallback`, the page's own sentence for what it was doing.
 */
export function publicErrorMessage(error: unknown, fallback: string, t: Translate = translator()): string {
  if (error instanceof ClientError) return error.describe(t);
  if (isNetworkFailure(error)) return t('common.networkError');
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && !GENERIC_CODES.has(code)) {
    const word = kernelErrorMessage(code, null, t, { server: null });
    if (word) return word;
  }
  return fallback;
}
