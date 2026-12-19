// SPDX-License-Identifier: AGPL-3.0-only
// Client-side helpers for the Social Listening & Review Alerts screen (#9894 Slice 2).
import {
  SOCIAL_LISTENING_ITEM_STATUSES,
  SOCIAL_LISTENING_MAX_KEYWORDS,
  SOCIAL_LISTENING_SENTIMENTS,
  type SocialListeningItemStatus,
  type SocialListeningSentiment,
  type SocialListeningWeeklyDigest,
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

export type WeeklyDigestTakeawayKey = 'empty' | 'urgent' | 'negativeUp' | 'ratingDown' | 'positive' | 'steady';

export function getWeeklyDigestTakeawayKey(digest: SocialListeningWeeklyDigest): WeeklyDigestTakeawayKey {
  if (digest.total === 0 && digest.unresolvedUrgentCount === 0) return 'empty';
  if (digest.unresolvedUrgentCount > 0) return 'urgent';
  if (digest.negativeDelta > 0) return 'negativeUp';
  if (digest.ratingDelta !== null && digest.ratingDelta < 0) return 'ratingDown';
  if (digest.total > 0 && digest.negativeAndUrgent === 0) return 'positive';
  return 'steady';
}

function cleanPlainLine(value: string, maxChars = 160): string {
  const flat = value.replace(/\p{Cc}+/gu, ' ').replace(/\s+/g, ' ').trim();
  const chars = [...flat];
  return chars.length > maxChars ? `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…` : flat;
}

function formatDayMonthShort(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso.slice(0, 10);
  const d = new Date(ms);
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${dd}/${mm}`;
}

function formatSignedInt(value: number): string {
  return value > 0 ? `+${value}` : String(value);
}

function formatSignedDecimal(value: number): string {
  const fixed = Math.abs(value).toFixed(1);
  if (value > 0) return `+${fixed}`;
  if (value < 0) return `-${fixed}`;
  return '0.0';
}

// Deterministic plain-text weekly listening summary for 1-click clipboard sharing (#10226).
export function formatWeeklyListeningDigestText(
  digest: SocialListeningWeeklyDigest,
  locale: 'vi' | 'en',
): string {
  const isVi = locale === 'vi';
  const range = `${formatDayMonthShort(digest.windowStart)} - ${formatDayMonthShort(digest.windowEnd)}`;
  const lines: string[] = [
    isVi ? `Tóm tắt Lắng nghe & Đánh giá tuần (${range})` : `Weekly Social Listening & Reviews Digest (${range})`,
  ];

  if (digest.total === 0 && digest.unresolvedUrgentCount === 0) {
    lines.push(
      isVi
        ? 'Chưa ghi nhận đề cập hoặc đánh giá nào trong 7 ngày qua và không có phản hồi khẩn cấp đang mở.'
        : 'No mentions or reviews recorded in the last 7 days, and no unresolved urgent items.',
    );
    return lines.join('\n');
  }

  lines.push(
    isVi
      ? `- Tổng đề cập & đánh giá: ${digest.total} (${formatSignedInt(digest.totalDelta)} so với 7 ngày trước)`
      : `- Total mentions & reviews: ${digest.total} (${formatSignedInt(digest.totalDelta)} vs prior 7d)`,
  );

  const sentimentParts = isVi
    ? [
        `${digest.sentiment.positive} tích cực`,
        `${digest.sentiment.neutral} trung lập`,
        `${digest.sentiment.negative} tiêu cực`,
        `${digest.sentiment.urgent_complaint} khẩn cấp`,
        ...(digest.sentiment.unclassified > 0 ? [`${digest.sentiment.unclassified} chưa phân loại`] : []),
      ]
    : [
        `${digest.sentiment.positive} positive`,
        `${digest.sentiment.neutral} neutral`,
        `${digest.sentiment.negative} negative`,
        `${digest.sentiment.urgent_complaint} urgent`,
        ...(digest.sentiment.unclassified > 0 ? [`${digest.sentiment.unclassified} unclassified`] : []),
      ];
  lines.push(`${isVi ? '- Cảm xúc' : '- Sentiment'}: ${sentimentParts.join(', ')}`);

  lines.push(
    isVi
      ? `- Tiêu cực & khẩn cấp: ${digest.negativeAndUrgent} (${formatSignedInt(digest.negativeDelta)} so với 7 ngày trước)`
      : `- Negative & urgent: ${digest.negativeAndUrgent} (${formatSignedInt(digest.negativeDelta)} vs prior 7d)`,
  );

  if (digest.reviewCount > 0 && digest.avgRating !== null) {
    const ratingDeltaText =
      digest.ratingDelta !== null
        ? isVi
          ? `, ${formatSignedDecimal(digest.ratingDelta)} so với 7 ngày trước`
          : `, ${formatSignedDecimal(digest.ratingDelta)} vs prior 7d`
        : '';
    lines.push(
      isVi
        ? `- Điểm đánh giá TB: ${digest.avgRating.toFixed(1)}/5 (${digest.reviewCount} lượt đánh giá${ratingDeltaText})`
        : `- Avg rating: ${digest.avgRating.toFixed(1)}/5 (${digest.reviewCount} ratings${ratingDeltaText})`,
    );
  }

  lines.push(
    isVi
      ? `- Phản hồi tiêu cực/khẩn cấp chưa xử lý: ${digest.unresolvedUrgentCount}`
      : `- Unresolved urgent/negative items: ${digest.unresolvedUrgentCount}`,
  );

  if (digest.topKeywords.length > 0) {
    const kws = digest.topKeywords
      .map((k) => ({ label: cleanPlainLine(k.keyword, 80), count: k.count }))
      .filter((k) => k.label.length > 0)
      .map((k) => `${k.label} (${k.count})`)
      .join(', ');
    if (kws) lines.push(`${isVi ? '- Từ khóa nổi bật' : '- Top keywords'}: ${kws}`);
  }

  if (digest.topPlatforms.length > 0) {
    const plats = digest.topPlatforms
      .map((p) => ({ label: cleanPlainLine(p.platform, 64), count: p.count }))
      .filter((p) => p.label.length > 0)
      .map((p) => `${p.label} (${p.count})`)
      .join(', ');
    if (plats) lines.push(`${isVi ? '- Nền tảng chính' : '- Top platforms'}: ${plats}`);
  }

  if (digest.topUrgentItems.length > 0) {
    lines.push(isVi ? 'Phản hồi cần ưu tiên xử lý:' : 'Top unresolved urgent/negative items:');
    for (const item of digest.topUrgentItems) {
      const tag =
        item.sentiment === 'urgent_complaint'
          ? isVi
            ? 'Khẩn cấp'
            : 'Urgent'
          : isVi
            ? 'Tiêu cực'
            : 'Negative';
      const platform = cleanPlainLine(item.platform, 64) || 'unknown';
      const author = item.authorName ? cleanPlainLine(item.authorName, 120) : '';
      const rating = item.rating !== null ? ` (${item.rating}/5)` : '';
      const snippet = cleanPlainLine(item.snippet, 140) || '...';
      const header = author ? `${platform} - ${author}${rating}` : `${platform}${rating}`;
      lines.push(`  * [${tag}] ${header}: ${snippet}`);
    }
  }

  return lines.join('\n');
}
