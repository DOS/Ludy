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

export const WEBHOOK_PRESET_IDS = ['n8n', 'zapier_make', 'external_reviews', 'curl'] as const;
export type WebhookPresetId = (typeof WEBHOOK_PRESET_IDS)[number];

export const WEBHOOK_URL_PLACEHOLDER = '<WEBHOOK_URL>';
export const WEBHOOK_SECRET_PLACEHOLDER = '<WEBHOOK_SECRET>';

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

// Build open-standard BYO webhook setup presets matching apps/kernel/src/social-listening-webhook.ts.
export function buildWebhookPresetSnippet(
  preset: WebhookPresetId,
  webhookUrl: string = WEBHOOK_URL_PLACEHOLDER,
  signingSecret: string = WEBHOOK_SECRET_PLACEHOLDER,
): string {
  if (preset === 'curl') {
    return buildWebhookCurlSnippet(webhookUrl, signingSecret);
  }

  if (preset === 'n8n') {
    return [
      '// 1. n8n Code node (JavaScript): sign raw JSON body with HMAC-SHA256',
      "const crypto = require('node:crypto');",
      `const secret = ${JSON.stringify(signingSecret)};`,
      'const timestamp = String(Math.floor(Date.now() / 1000));',
      'const deliveryId = `n8n-${timestamp}-${$json.id ?? "1"}`;',
      'const rawBody = JSON.stringify({',
      '  externalId: String($json.id ?? `evt-${timestamp}`),',
      "  platform: $json.platform ?? 'google_reviews',",
      "  itemKind: $json.itemKind ?? 'review',",
      '  authorName: $json.authorName ?? null,',
      '  authorHandle: $json.authorHandle ?? null,',
      '  title: $json.title ?? null,',
      '  body: String($json.body ?? ""),',
      '  externalUrl: $json.externalUrl ?? null,',
      '  rating: typeof $json.rating === "number" ? $json.rating : null,',
      '  publishedAt: $json.publishedAt ?? new Date().toISOString(),',
      '});',
      "const signature = 'sha256=' + crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`, 'utf8').digest('hex');",
      'return [{ json: { timestamp, deliveryId, signature, rawBody } }];',
      '',
      '// 2. n8n HTTP Request node (Method: POST, Raw Body: {{ $json.rawBody }})',
      `// URL: ${webhookUrl}`,
      '// Headers:',
      '//   Content-Type: application/json',
      '//   x-ludy-timestamp: {{ $json.timestamp }}',
      '//   x-ludy-delivery: {{ $json.deliveryId }}',
      '//   x-ludy-signature: {{ $json.signature }}',
    ].join('\n');
  }

  if (preset === 'zapier_make') {
    const sampleBody = JSON.stringify(
      {
        externalId: 'rev-2026-001',
        platform: 'google_reviews',
        itemKind: 'review',
        authorName: 'Sample Customer',
        authorHandle: '@sample',
        title: 'Delivery feedback',
        body: 'Product quality is good, delivery was slower than expected.',
        externalUrl: 'https://example.com/reviews/rev-2026-001',
        rating: 3,
        publishedAt: '2026-12-19T08:00:00Z',
      },
      null,
      2,
    );
    return [
      `POST ${webhookUrl}`,
      'Headers:',
      '  Content-Type: application/json',
      '  x-ludy-timestamp: {{unix_timestamp_seconds}}',
      '  x-ludy-delivery: {{unique_delivery_id}}',
      '  x-ludy-signature: sha256={{hex_hmac_sha256(secret, timestamp + "." + rawBody)}}',
      '',
      `Signing secret: ${signingSecret}`,
      'Tip (Zapier Code step / Make Crypto module): compute HMAC-SHA256 over',
      '"${timestamp}.${rawBody}" with UTF-8 encoding and send the exact rawBody string.',
      '',
      'JSON body:',
      sampleBody,
    ].join('\n');
  }

  // external_reviews: Google Reviews / Trustpilot / custom review hub batch or single JSON contract.
  const reviewBatch = JSON.stringify(
    {
      items: [
        {
          externalId: 'gmaps-review-101',
          platform: 'google_reviews',
          itemKind: 'review',
          authorName: 'Nguyen Minh',
          title: 'Quick service',
          body: 'Staff answered promptly and packed the order carefully.',
          externalUrl: 'https://example.com/reviews/gmaps-review-101',
          rating: 5,
          publishedAt: '2026-12-19T08:30:00Z',
        },
        {
          externalId: 'gmaps-review-102',
          platform: 'google_reviews',
          itemKind: 'review',
          authorName: 'Tran Lan',
          title: 'Damaged box',
          body: 'Outer box arrived dented, please double check packaging.',
          externalUrl: 'https://example.com/reviews/gmaps-review-102',
          rating: 2,
          publishedAt: '2026-12-19T09:15:00Z',
        },
      ],
    },
    null,
    2,
  );
  return [
    `# Endpoint: POST ${webhookUrl}`,
    '# Required headers:',
    '#   Content-Type: application/json',
    '#   x-ludy-timestamp: <unix-seconds> (within 300s of server time)',
    '#   x-ludy-delivery: <unique-delivery-id>',
    `#   x-ludy-signature: sha256=<hex(HMAC-SHA256(${signingSecret}, "\${timestamp}.\${rawBody}"))>`,
    '# Up to 20 items per batch in { "items": [...] } or a single item object.',
    '',
    reviewBatch,
  ].join('\n');
}
