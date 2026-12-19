// SPDX-License-Identifier: AGPL-3.0-only
// Client-side helpers for the Social Listening & Review Alerts screen (#9894 Slice 2).
import {
  SOCIAL_LISTENING_ITEM_STATUSES,
  SOCIAL_LISTENING_MAX_KEYWORDS,
  SOCIAL_LISTENING_SENTIMENTS,
  type SocialListeningItemStatus,
  type SocialListeningSentiment,
} from '@ludy/kernel-contract';

export type SocialListeningTab = 'items' | 'sources';

export interface SocialListeningSearch {
  sentiment?: SocialListeningSentiment | undefined;
  status?: SocialListeningItemStatus | 'all' | undefined;
  sourceId?: string | undefined;
  tab?: SocialListeningTab | undefined;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SENTIMENT_SET = new Set<string>(SOCIAL_LISTENING_SENTIMENTS);
const STATUS_SET = new Set<string>(SOCIAL_LISTENING_ITEM_STATUSES);

export function parseSocialListeningSearch(raw: Record<string, unknown>): SocialListeningSearch {
  const sentiment = typeof raw.sentiment === 'string' && SENTIMENT_SET.has(raw.sentiment)
    ? (raw.sentiment as SocialListeningSentiment)
    : undefined;
  const status = raw.status === 'all'
    ? 'all'
    : typeof raw.status === 'string' && STATUS_SET.has(raw.status)
      ? (raw.status as SocialListeningItemStatus)
      : undefined;
  const sourceId = typeof raw.sourceId === 'string' && UUID_RE.test(raw.sourceId) ? raw.sourceId : undefined;
  const tab = raw.tab === 'sources' ? 'sources' : raw.tab === 'items' ? 'items' : undefined;
  return {
    ...(sentiment ? { sentiment } : {}),
    ...(status ? { status } : {}),
    ...(sourceId ? { sourceId } : {}),
    ...(tab ? { tab } : {}),
  };
}

// Defense-in-depth URL guard so javascript: or data: URLs can never render in an external anchor.
export function safeExternalUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url.trim());
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

// Parse comma- or newline-separated keyword strings into validated unique entries (2..80 chars, max 20).
export function parseKeywordList(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(/[\n,]+/)) {
    const trimmed = part.trim();
    if (trimmed.length < 2 || trimmed.length > 80) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= SOCIAL_LISTENING_MAX_KEYWORDS) break;
  }
  return out;
}

// Shell-escape a single-quoted argument safely for the one-time webhook curl snippet.
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

// Vendor-neutral ready-to-use HMAC-SHA256 webhook curl snippet matching apps/kernel/src/social-listening-webhook.ts.
export function buildWebhookCurlSnippet(webhookUrl: string, signingSecret: string): string {
  const payload = JSON.stringify({
    externalId: 'rev-001',
    platform: 'google_reviews',
    itemKind: 'review',
    rating: 2,
    authorName: 'Sample Customer',
    body: 'Order arrived late and packaging was damaged.',
  });
  return [
    'TS=$(date +%s)',
    `BODY=${shellQuote(payload)}`,
    `SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac ${shellQuote(signingSecret)} -hex | awk '{print $NF}')`,
    `curl -X POST ${shellQuote(webhookUrl)} \\`,
    "  -H 'Content-Type: application/json' \\",
    '  -H "x-ludy-timestamp: $TS" \\',
    '  -H "x-ludy-delivery: evt-$TS" \\',
    '  -H "x-ludy-signature: sha256=$SIG" \\',
    '  -d "$BODY"',
  ].join('\n');
}
