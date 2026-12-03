// SPDX-License-Identifier: AGPL-3.0-only
// Shared RFC 2369 / RFC 8058 unsubscribe header formatting and CRLF/whitespace rejection across mail providers (#543).
import type { OutboundMail } from './types.ts';

function isSafeHttpsOrLocalUrl(value: string): boolean {
  return (
    /^https:\/\/[^\s<>]+$/i.test(value) ||
    /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\/[^\s<>]+$/i.test(value)
  );
}

function isSafeMailto(value: string): boolean {
  return /^mailto:[^\s<>@]+@[^\s<>@]+$/i.test(value);
}

export function buildUnsubscribeHeaders(mail: Pick<OutboundMail, 'listUnsubscribe' | 'listUnsubscribePost'>): Record<string, string> {
  if (!mail.listUnsubscribe || mail.listUnsubscribe.length === 0) return {};
  const entries: string[] = [];
  let hasHttpUrl = false;
  for (const raw of mail.listUnsubscribe) {
    // Reject any header control characters, angle brackets, or whitespace instead of stripping and concatenating.
    if (/[\r\n\0\s<>]/.test(raw)) continue;
    if (isSafeHttpsOrLocalUrl(raw)) {
      hasHttpUrl = true;
      entries.push(`<${raw}>`);
    } else if (isSafeMailto(raw)) {
      entries.push(`<${raw}>`);
    }
  }
  if (entries.length === 0) return {};
  return {
    'List-Unsubscribe': entries.join(', '),
    ...(mail.listUnsubscribePost && hasHttpUrl ? { 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } : {}),
  };
}
