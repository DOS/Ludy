// SPDX-License-Identifier: AGPL-3.0-only
// BYO social listening & review webhook/MCP connector contracts (#9894).
import { oc } from '@orpc/contract';
import { z } from 'zod';
import { zId } from './schemas.ts';

export const SOCIAL_LISTENING_BINDING_PROVIDER = 'social_listening_webhook';

export const SOCIAL_LISTENING_SOURCE_KINDS = ['webhook', 'mcp', 'rss', 'owned_mentions'] as const;
export type SocialListeningSourceKind = (typeof SOCIAL_LISTENING_SOURCE_KINDS)[number];

export const SOCIAL_LISTENING_INGEST_CHANNELS = ['webhook', 'mcp_external', 'rss', 'owned_scan', 'manual'] as const;
export type SocialListeningIngestChannel = (typeof SOCIAL_LISTENING_INGEST_CHANNELS)[number];

export const SOCIAL_LISTENING_ITEM_KINDS = ['mention', 'review', 'news', 'owned_comment'] as const;
export type SocialListeningItemKind = (typeof SOCIAL_LISTENING_ITEM_KINDS)[number];

export const SOCIAL_LISTENING_SENTIMENTS = ['unclassified', 'positive', 'neutral', 'negative', 'urgent_complaint'] as const;
export type SocialListeningSentiment = (typeof SOCIAL_LISTENING_SENTIMENTS)[number];

export const SOCIAL_LISTENING_TRIAGE_SOURCES = ['rules', 'uy_ai', 'human'] as const;
export type SocialListeningTriageSource = (typeof SOCIAL_LISTENING_TRIAGE_SOURCES)[number];

export const SOCIAL_LISTENING_ITEM_STATUSES = ['open', 'acknowledged', 'resolved', 'dismissed'] as const;
export type SocialListeningItemStatus = (typeof SOCIAL_LISTENING_ITEM_STATUSES)[number];

export const SOCIAL_LISTENING_ACTOR_ORIGINS = ['user', 'mcp', 'webhook', 'system'] as const;
export type SocialListeningActorOrigin = (typeof SOCIAL_LISTENING_ACTOR_ORIGINS)[number];

export const SOCIAL_LISTENING_AI_STATES = ['ok', 'off', 'paused', 'budget', 'busy', 'refused', 'failed'] as const;
export type SocialListeningAiState = (typeof SOCIAL_LISTENING_AI_STATES)[number];

export const SOCIAL_LISTENING_TREND_RANGES = ['7d', '30d', '90d'] as const;
export type SocialListeningTrendRange = (typeof SOCIAL_LISTENING_TREND_RANGES)[number];

export const SOCIAL_LISTENING_TREND_GRANULARITIES = ['day', 'week'] as const;
export type SocialListeningTrendGranularity = (typeof SOCIAL_LISTENING_TREND_GRANULARITIES)[number];

export const SOCIAL_LISTENING_MAX_SOURCES_PER_ORG = 20;
export const SOCIAL_LISTENING_MAX_KEYWORDS = 20;
export const SOCIAL_LISTENING_WEBHOOK_MAX_BATCH = 20;

const noNul = (s: string) => !s.includes('\0');
const zSafeText = (min: number, max: number) => z.string().trim().min(min).max(max).refine(noNul, 'NUL byte is not allowed');
const zKeyword = zSafeText(2, 80);
const zHttpUrl = z.url({ protocol: /^https?$/ }).max(2000).refine(noNul, 'NUL byte is not allowed');

export const zSocialListeningSource = z.strictObject({
  id: zId,
  kind: z.enum(SOCIAL_LISTENING_SOURCE_KINDS),
  name: z.string(),
  secretHint: z.string().nullable(),
  feedUrl: z.string().nullable(),
  connectionIds: z.array(zId),
  keywords: z.array(z.string()),
  negativeKeywords: z.array(z.string()),
  spikeThreshold: z.number().int().min(1).max(100),
  enabled: z.boolean(),
  paused: z.boolean(),
  failures: z.number().int().min(0),
  lastEventAt: z.string().nullable(),
  lastCheckedAt: z.string().nullable(),
  lastError: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SocialListeningSource = z.infer<typeof zSocialListeningSource>;

export const zSocialListeningSourceCreateInput = z
  .strictObject({
    kind: z.enum(SOCIAL_LISTENING_SOURCE_KINDS),
    name: z.string().trim().min(1).max(120),
    feedUrl: zHttpUrl.nullable().optional(),
    connectionIds: z.array(zId).max(20).optional(),
    keywords: z.array(zKeyword).max(SOCIAL_LISTENING_MAX_KEYWORDS).optional(),
    negativeKeywords: z.array(zKeyword).max(SOCIAL_LISTENING_MAX_KEYWORDS).optional(),
    spikeThreshold: z.number().int().min(1).max(100).optional(),
    enabled: z.boolean().optional(),
  })
  .refine((v) => v.kind !== 'rss' || Boolean(v.feedUrl), {
    message: 'feedUrl is required for rss sources',
    path: ['feedUrl'],
  });
export type SocialListeningSourceCreateInput = z.infer<typeof zSocialListeningSourceCreateInput>;

export const zSocialListeningSourceUpdateInput = z.strictObject({
  id: zId,
  name: z.string().trim().min(1).max(120).optional(),
  feedUrl: zHttpUrl.nullable().optional(),
  connectionIds: z.array(zId).max(20).optional(),
  keywords: z.array(zKeyword).max(SOCIAL_LISTENING_MAX_KEYWORDS).optional(),
  negativeKeywords: z.array(zKeyword).max(SOCIAL_LISTENING_MAX_KEYWORDS).optional(),
  spikeThreshold: z.number().int().min(1).max(100).optional(),
  enabled: z.boolean().optional(),
  paused: z.boolean().optional(),
});
export type SocialListeningSourceUpdateInput = z.infer<typeof zSocialListeningSourceUpdateInput>;

export const zSocialListeningItem = z.strictObject({
  id: zId,
  sourceId: zId.nullable(),
  ingestChannel: z.enum(SOCIAL_LISTENING_INGEST_CHANNELS),
  sourceLabel: z.string(),
  externalId: z.string(),
  platform: z.string(),
  itemKind: z.enum(SOCIAL_LISTENING_ITEM_KINDS),
  authorName: z.string().nullable(),
  authorHandle: z.string().nullable(),
  title: z.string().nullable(),
  body: z.string(),
  externalUrl: z.string().nullable(),
  rating: z.number().int().min(1).max(5).nullable(),
  publishedAt: z.string(),
  sentiment: z.enum(SOCIAL_LISTENING_SENTIMENTS),
  triageSource: z.enum(SOCIAL_LISTENING_TRIAGE_SOURCES),
  matchedKeywords: z.array(z.string()),
  aiReason: z.string().nullable(),
  aiReplyDraft: z.string().nullable(),
  aiSuggestCrmFollowup: z.boolean(),
  aiTriagedAt: z.string().nullable(),
  status: z.enum(SOCIAL_LISTENING_ITEM_STATUSES),
  triageNote: z.string().nullable(),
  decidedBy: zId.nullable(),
  decidedAt: z.string().nullable(),
  conversationId: zId.nullable(),
  partyId: zId.nullable(),
  taskId: zId.nullable(),
  tainted: z.literal(true),
  actorOrigin: z.enum(SOCIAL_LISTENING_ACTOR_ORIGINS),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SocialListeningItem = z.infer<typeof zSocialListeningItem>;

export const zSocialListeningItemsListInput = z.strictObject({
  status: z.enum(SOCIAL_LISTENING_ITEM_STATUSES).optional(),
  sentiment: z.enum(SOCIAL_LISTENING_SENTIMENTS).optional(),
  sourceId: zId.optional(),
  platform: z.string().trim().min(1).max(64).optional(),
  itemKind: z.enum(SOCIAL_LISTENING_ITEM_KINDS).optional(),
  query: z.string().trim().min(1).max(120).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z.string().min(1).max(120).optional(),
});
export type SocialListeningItemsListInput = z.infer<typeof zSocialListeningItemsListInput>;

export const zSocialListeningItemsSummary = z.strictObject({
  openCount: z.number().int().min(0),
  urgentCount: z.number().int().min(0),
  negative24h: z.number().int().min(0),
  total7d: z.number().int().min(0),
  bySentiment: z.strictObject({
    unclassified: z.number().int().min(0),
    positive: z.number().int().min(0),
    neutral: z.number().int().min(0),
    negative: z.number().int().min(0),
    urgent_complaint: z.number().int().min(0),
  }),
});
export type SocialListeningItemsSummary = z.infer<typeof zSocialListeningItemsSummary>;

export const zSocialListeningItemsTrendsInput = z.strictObject({
  range: z.enum(SOCIAL_LISTENING_TREND_RANGES).default('30d'),
  sourceId: zId.optional(),
});
export type SocialListeningItemsTrendsInput = z.infer<typeof zSocialListeningItemsTrendsInput>;

export const zSocialListeningTrendCounts = z.strictObject({
  total: z.number().int().min(0),
  positive: z.number().int().min(0),
  neutral: z.number().int().min(0),
  negative: z.number().int().min(0),
  urgentComplaint: z.number().int().min(0),
  unclassified: z.number().int().min(0),
});
export type SocialListeningTrendCounts = z.infer<typeof zSocialListeningTrendCounts>;

export const zSocialListeningTrendBucket = z.strictObject({
  bucketStart: z.string(),
  total: z.number().int().min(0),
  positive: z.number().int().min(0),
  neutral: z.number().int().min(0),
  negative: z.number().int().min(0),
  urgentComplaint: z.number().int().min(0),
  unclassified: z.number().int().min(0),
});
export type SocialListeningTrendBucket = z.infer<typeof zSocialListeningTrendBucket>;

export const zSocialListeningItemsTrends = z.strictObject({
  range: z.enum(SOCIAL_LISTENING_TREND_RANGES),
  granularity: z.enum(SOCIAL_LISTENING_TREND_GRANULARITIES),
  buckets: z.array(zSocialListeningTrendBucket),
  totals: zSocialListeningTrendCounts,
  ratings: z.strictObject({
    average: z.number().min(1).max(5).nullable(),
    count: z.number().int().min(0),
  }),
  topKeywords: z.array(
    z.strictObject({
      keyword: z.string(),
      count: z.number().int().min(1),
    }),
  ),
  topPlatforms: z.array(
    z.strictObject({
      platform: z.string(),
      count: z.number().int().min(1),
      negativeCount: z.number().int().min(0),
    }),
  ),
});
export type SocialListeningItemsTrends = z.infer<typeof zSocialListeningItemsTrends>;

export const zSocialListeningWeeklyDigestInput = z.strictObject({
  sourceId: zId.optional(),
});
export type SocialListeningWeeklyDigestInput = z.infer<typeof zSocialListeningWeeklyDigestInput>;

export const zSocialListeningDigestSentimentCounts = z.strictObject({
  positive: z.number().int().min(0),
  neutral: z.number().int().min(0),
  negative: z.number().int().min(0),
  urgent_complaint: z.number().int().min(0),
  unclassified: z.number().int().min(0),
});
export type SocialListeningDigestSentimentCounts = z.infer<typeof zSocialListeningDigestSentimentCounts>;

export const zSocialListeningDigestUrgentItem = z.strictObject({
  id: zId,
  platform: z.string(),
  itemKind: z.enum(SOCIAL_LISTENING_ITEM_KINDS),
  authorName: z.string().nullable(),
  snippet: z.string(),
  rating: z.number().int().min(1).max(5).nullable(),
  sentiment: z.enum(SOCIAL_LISTENING_SENTIMENTS),
  publishedAt: z.string(),
});
export type SocialListeningDigestUrgentItem = z.infer<typeof zSocialListeningDigestUrgentItem>;

export const zSocialListeningWeeklyDigest = z.strictObject({
  windowStart: z.string(),
  windowEnd: z.string(),
  total: z.number().int().min(0),
  prevTotal: z.number().int().min(0),
  totalDelta: z.number().int(),
  sentiment: zSocialListeningDigestSentimentCounts,
  negativeAndUrgent: z.number().int().min(0),
  prevNegativeAndUrgent: z.number().int().min(0),
  negativeDelta: z.number().int(),
  reviewCount: z.number().int().min(0),
  avgRating: z.number().min(1).max(5).nullable(),
  prevAvgRating: z.number().min(1).max(5).nullable(),
  ratingDelta: z.number().nullable(),
  unresolvedUrgentCount: z.number().int().min(0),
  topUrgentItems: z.array(zSocialListeningDigestUrgentItem).max(3),
  topKeywords: z
    .array(
      z.strictObject({
        keyword: z.string(),
        count: z.number().int().min(1),
      }),
    )
    .max(5),
  topPlatforms: z
    .array(
      z.strictObject({
        platform: z.string(),
        count: z.number().int().min(1),
        negativeCount: z.number().int().min(0),
      }),
    )
    .max(5),
});
export type SocialListeningWeeklyDigest = z.infer<typeof zSocialListeningWeeklyDigest>;

export const zSocialListeningItemGetOutput = z.strictObject({
  item: zSocialListeningItem,
  aiStopped: z.boolean(),
  aiBudgetSpent: z.boolean(),
});
export type SocialListeningItemGetOutput = z.infer<typeof zSocialListeningItemGetOutput>;

export const zSocialListeningItemTriageInput = z.strictObject({
  id: zId,
  status: z.enum(SOCIAL_LISTENING_ITEM_STATUSES).optional(),
  sentiment: z.enum(SOCIAL_LISTENING_SENTIMENTS).optional(),
  triageNote: z.string().trim().max(2000).nullable().optional(),
});
export type SocialListeningItemTriageInput = z.infer<typeof zSocialListeningItemTriageInput>;

export const zSocialListeningItemTriageAiOutput = z.strictObject({
  state: z.enum(SOCIAL_LISTENING_AI_STATES),
  item: zSocialListeningItem,
  reason: z.string().nullable(),
  suggestedReply: z.string().nullable(),
  suggestCrmFollowup: z.boolean(),
});
export type SocialListeningItemTriageAiOutput = z.infer<typeof zSocialListeningItemTriageAiOutput>;

export const zSocialListeningWebhookItemPayload = z.strictObject({
  externalId: zSafeText(1, 255),
  platform: zSafeText(1, 64),
  itemKind: z.enum(SOCIAL_LISTENING_ITEM_KINDS).default('mention'),
  authorName: zSafeText(0, 160).nullable().optional(),
  authorHandle: zSafeText(0, 160).nullable().optional(),
  title: zSafeText(0, 300).nullable().optional(),
  body: zSafeText(1, 4000),
  externalUrl: zHttpUrl.nullable().optional(),
  rating: z.number().int().min(1).max(5).nullable().optional(),
  publishedAt: z.iso.datetime({ offset: true }).optional(),
});
export type SocialListeningWebhookItemPayload = z.infer<typeof zSocialListeningWebhookItemPayload>;

export const zSocialListeningWebhookPayload = z.union([
  zSocialListeningWebhookItemPayload,
  z.strictObject({
    items: z.array(zSocialListeningWebhookItemPayload).min(1).max(SOCIAL_LISTENING_WEBHOOK_MAX_BATCH),
  }),
]);
export type SocialListeningWebhookPayload = z.infer<typeof zSocialListeningWebhookPayload>;

export const zSocialMcpListeningIngestInput = z.strictObject({
  sourceLabel: zSafeText(1, 160),
  externalId: zSafeText(1, 255),
  platform: zSafeText(1, 64),
  itemKind: z.enum(SOCIAL_LISTENING_ITEM_KINDS).default('mention'),
  authorName: zSafeText(0, 160).nullable().optional(),
  authorHandle: zSafeText(0, 160).nullable().optional(),
  title: zSafeText(0, 300).nullable().optional(),
  body: zSafeText(1, 4000),
  externalUrl: zHttpUrl.nullable().optional(),
  rating: z.number().int().min(1).max(5).nullable().optional(),
  publishedAt: z.iso.datetime({ offset: true }).optional(),
});
export type SocialMcpListeningIngestInput = z.infer<typeof zSocialMcpListeningIngestInput>;

export const zSocialMcpListeningIngestOutput = z.strictObject({
  itemId: zId.nullable(),
  inserted: z.boolean(),
  status: z.literal('open'),
  sentiment: z.literal('unclassified'),
  tainted: z.literal(true),
});
export type SocialMcpListeningIngestOutput = z.infer<typeof zSocialMcpListeningIngestOutput>;

export const socialListeningContract = {
  sources: {
    list: oc.input(z.strictObject({})).output(z.strictObject({ sources: z.array(zSocialListeningSource) })),
    create: oc.input(zSocialListeningSourceCreateInput).output(
      z.strictObject({
        source: zSocialListeningSource,
        webhookPath: z.string().nullable(),
        signingSecret: z.string().nullable(),
      }),
    ),
    update: oc.input(zSocialListeningSourceUpdateInput).output(z.strictObject({ source: zSocialListeningSource })),
    rotateSecret: oc.input(z.strictObject({ id: zId })).output(
      z.strictObject({
        source: zSocialListeningSource,
        webhookPath: z.string(),
        signingSecret: z.string(),
      }),
    ),
    remove: oc.input(z.strictObject({ id: zId })).output(z.strictObject({ id: zId, removed: z.literal(true) })),
    testEvent: oc.input(z.strictObject({ id: zId })).output(
      z.strictObject({
        itemId: zId,
        sentiment: z.enum(SOCIAL_LISTENING_SENTIMENTS),
        matchedKeywords: z.array(z.string()),
        urgent: z.boolean(),
        spiked: z.boolean(),
      }),
    ),
    scanNow: oc.input(z.strictObject({ id: zId })).output(
      z.strictObject({
        queued: z.literal(true),
        paused: z.boolean(),
      }),
    ),
  },
  items: {
    list: oc.input(zSocialListeningItemsListInput).output(
      z.strictObject({
        items: z.array(zSocialListeningItem),
        nextCursor: z.string().nullable(),
      }),
    ),
    get: oc.input(z.strictObject({ id: zId })).output(zSocialListeningItemGetOutput),
    summary: oc.input(z.strictObject({})).output(zSocialListeningItemsSummary),
    trends: oc.input(zSocialListeningItemsTrendsInput).output(zSocialListeningItemsTrends),
    triage: oc.input(zSocialListeningItemTriageInput).output(z.strictObject({ item: zSocialListeningItem })),
    triageAi: oc.input(z.strictObject({ id: zId })).output(zSocialListeningItemTriageAiOutput),
    linkParty: oc
      .input(z.strictObject({ id: zId, partyId: zId.nullable() }))
      .output(z.strictObject({ item: zSocialListeningItem })),
    createFollowupTask: oc
      .input(
        z.strictObject({
          id: zId,
          title: z.string().trim().min(1).max(240).optional(),
          dueAt: z.iso.datetime({ offset: true }).nullable().optional(),
          assigneeUserId: zId.nullable().optional(),
        }),
      )
      .output(z.strictObject({ item: zSocialListeningItem, taskId: zId })),
  },
  digest: {
    weekly: oc.input(zSocialListeningWeeklyDigestInput).output(zSocialListeningWeeklyDigest),
  },
};
