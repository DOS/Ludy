// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic send-time scoring, Asia/Ho_Chi_Minh slot computation, and numeric explanations
// for email campaigns (#9835, docs/plan/crm.md section 10.4). Never uses open-pixel data.
import {
  EMAIL_SEND_TIME_MIN_DELIVERED,
  EMAIL_SEND_TIME_MIN_ENGAGEMENT,
  EMAIL_SEND_TIME_TIMEZONE,
  EMAIL_SEND_TIME_WINDOW_DAYS,
  type EmailCampaignSendTimeSlot,
  type EmailCampaignSendTimeSuggestion,
  type EmailSendTimeFallbackReason,
  type EmailTemplateLocale,
} from '@ludy/kernel-contract';

const VIETNAM_OFFSET_HOURS = 7;
const VIETNAM_OFFSET_MS = VIETNAM_OFFSET_HOURS * 3_600_000;
const MS_PER_DAY = 86_400_000;
// Require at least 15 minutes lead time when turning a (weekday, hour) slot into a scheduled timestamp.
const MIN_SCHEDULE_LEAD_MS = 15 * 60_000;
// Laplace smoothing prior to prevent tiny 1-2 email buckets from outranking solid history.
const SCORE_SMOOTHING_PRIOR = 5;
// Replies carry stronger audience intent than opt-in link clicks.
const CLICK_WEIGHT = 1;
const REPLY_WEIGHT = 3;

// Sensible Vietnam SME fallback slots when 90-day history is below the sample threshold.
export const EMAIL_SEND_TIME_DEFAULT_SLOTS: readonly { weekday: number; hour: number }[] = [
  { weekday: 2, hour: 9 }, // Tuesday 09:00 Asia/Ho_Chi_Minh
  { weekday: 4, hour: 9 }, // Thursday 09:00 Asia/Ho_Chi_Minh
];

export interface SendTimeBucket {
  /** ISO weekday in Asia/Ho_Chi_Minh: 1 = Monday .. 7 = Sunday. */
  weekday: number;
  /** Local hour in Asia/Ho_Chi_Minh: 0 .. 23. */
  hour: number;
  deliveredCount: number;
  clickCount: number;
  replyCount: number;
}

const WEEKDAY_VI: Record<number, string> = {
  1: 'thứ Hai',
  2: 'thứ Ba',
  3: 'thứ Tư',
  4: 'thứ Năm',
  5: 'thứ Sáu',
  6: 'thứ Bảy',
  7: 'Chủ nhật',
};

const WEEKDAY_EN: Record<number, string> = {
  1: 'Monday',
  2: 'Tuesday',
  3: 'Wednesday',
  4: 'Thursday',
  5: 'Friday',
  6: 'Saturday',
  7: 'Sunday',
};

function pad2(n: number): string {
  return String(Math.trunc(n)).padStart(2, '0');
}

export function formatSendTimeHour(hour: number): string {
  const safe = Math.max(0, Math.min(23, Math.trunc(hour)));
  return `${pad2(safe)}:00`;
}

export function formatSendTimeWeekday(weekday: number, language: EmailTemplateLocale): string {
  if (language === 'en') {
    return WEEKDAY_EN[weekday] ?? 'Tuesday';
  }
  return WEEKDAY_VI[weekday] ?? 'thứ Ba';
}

/**
 * Returns the next upcoming ISO-8601 timestamp with +07:00 offset for the given
 * ISO weekday (1=Mon..7=Sun) and hour (0..23) in Asia/Ho_Chi_Minh, at least 15 minutes after `now`.
 */
export function nextVietnamSlotIso(weekday: number, hour: number, now: Date = new Date()): string {
  const safeWeekday = Number.isFinite(weekday) ? Math.max(1, Math.min(7, Math.trunc(weekday))) : 2;
  const safeHour = Number.isFinite(hour) ? Math.max(0, Math.min(23, Math.trunc(hour))) : 9;

  const vnNow = new Date(now.getTime() + VIETNAM_OFFSET_MS);
  const vnYear = vnNow.getUTCFullYear();
  const vnMonth = vnNow.getUTCMonth();
  const vnDay = vnNow.getUTCDate();
  const jsDow = vnNow.getUTCDay(); // 0 = Sun .. 6 = Sat
  const vnIsoDow = jsDow === 0 ? 7 : jsDow;

  const daysAhead = (safeWeekday - vnIsoDow + 7) % 7;
  let candidateUtcMs = Date.UTC(vnYear, vnMonth, vnDay + daysAhead, safeHour, 0, 0, 0) - VIETNAM_OFFSET_MS;
  if (candidateUtcMs < now.getTime() + MIN_SCHEDULE_LEAD_MS) {
    candidateUtcMs += 7 * MS_PER_DAY;
  }

  const vnTarget = new Date(candidateUtcMs + VIETNAM_OFFSET_MS);
  const yyyy = vnTarget.getUTCFullYear();
  const mm = pad2(vnTarget.getUTCMonth() + 1);
  const dd = pad2(vnTarget.getUTCDate());
  const hh = pad2(vnTarget.getUTCHours());
  return `${yyyy}-${mm}-${dd}T${hh}:00:00+07:00`;
}

export function buildSendTimeExplanation(params: {
  source: 'history' | 'default';
  fallbackReason: EmailSendTimeFallbackReason | null;
  topSlot: EmailCampaignSendTimeSlot;
  deliveredCount: number;
  clickCount: number;
  replyCount: number;
  windowDays: number;
  minDelivered: number;
  minEngagement: number;
  language: EmailTemplateLocale;
}): string {
  const {
    source,
    fallbackReason,
    topSlot,
    deliveredCount,
    clickCount,
    replyCount,
    windowDays,
    minDelivered,
    minEngagement,
    language,
  } = params;

  if (source === 'default') {
    const engagementCount = clickCount + replyCount;
    if (fallbackReason === 'insufficient_engagement') {
      if (language === 'en') {
        return `Not enough clicks or replies in the last ${windowDays} days (${engagementCount}/${minEngagement} engagements across ${deliveredCount} delivered emails), so Uy suggests the default 09:00 Tuesday or Thursday slot (Vietnam time).`;
      }
      return `Chưa đủ lượt bấm hoặc phản hồi trong ${windowDays} ngày qua (mới có ${engagementCount}/${minEngagement} tương tác từ ${deliveredCount} email gửi thành công), nên Uy gợi ý khung giờ mặc định 09:00 thứ Ba hoặc thứ Năm (giờ Việt Nam).`;
    }
    if (language === 'en') {
      return `Not enough delivery history in the last ${windowDays} days (${deliveredCount}/${minDelivered} delivered emails), so Uy suggests the default 09:00 Tuesday or Thursday slot (Vietnam time).`;
    }
    return `Chưa đủ dữ liệu trong ${windowDays} ngày qua (mới có ${deliveredCount}/${minDelivered} email gửi thành công), nên Uy gợi ý khung giờ mặc định 09:00 thứ Ba hoặc thứ Năm (giờ Việt Nam).`;
  }

  const timeLabel = formatSendTimeHour(topSlot.hour);
  const weekdayLabel = formatSendTimeWeekday(topSlot.weekday, language);
  const hasClicks = topSlot.clickCount > 0;
  const hasReplies = topSlot.replyCount > 0;

  if (language === 'en') {
    if (hasClicks && hasReplies) {
      return `Your audience tends to click and reply around ${timeLabel} on ${weekdayLabel} (${topSlot.clickCount} clicks, ${topSlot.replyCount} replies across ${deliveredCount} delivered emails in the last ${windowDays} days).`;
    }
    if (hasReplies) {
      return `Your audience tends to reply around ${timeLabel} on ${weekdayLabel} (${topSlot.replyCount} replies across ${deliveredCount} delivered emails in the last ${windowDays} days).`;
    }
    return `Your audience tends to click around ${timeLabel} on ${weekdayLabel} (${topSlot.clickCount} clicks across ${deliveredCount} delivered emails in the last ${windowDays} days).`;
  }

  if (hasClicks && hasReplies) {
    return `Khách của bạn hay bấm và trả lời vào lúc ${timeLabel} ${weekdayLabel} (${topSlot.clickCount} lượt bấm, ${topSlot.replyCount} phản hồi từ ${deliveredCount} email gửi thành công trong ${windowDays} ngày qua).`;
  }
  if (hasReplies) {
    return `Khách của bạn hay trả lời vào lúc ${timeLabel} ${weekdayLabel} (${topSlot.replyCount} phản hồi từ ${deliveredCount} email gửi thành công trong ${windowDays} ngày qua).`;
  }
  return `Khách của bạn hay bấm vào lúc ${timeLabel} ${weekdayLabel} (${topSlot.clickCount} lượt bấm từ ${deliveredCount} email gửi thành công trong ${windowDays} ngày qua).`;
}

function sanitizeCount(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

/**
 * Pure deterministic send-time recommendation engine over aggregated (weekday, hour) buckets
 * in Asia/Ho_Chi_Minh.
 */
export function computeBestSendTimeSuggestion(params: {
  audienceId: string;
  buckets: readonly SendTimeBucket[];
  language?: EmailTemplateLocale | undefined;
  now?: Date | undefined;
  minDelivered?: number | undefined;
  minEngagement?: number | undefined;
}): EmailCampaignSendTimeSuggestion {
  const language: EmailTemplateLocale = params.language ?? 'vi';
  const now = params.now ?? new Date();
  const minDelivered = params.minDelivered ?? EMAIL_SEND_TIME_MIN_DELIVERED;
  const minEngagement = params.minEngagement ?? EMAIL_SEND_TIME_MIN_ENGAGEMENT;

  // Merge duplicate (weekday, hour) entries defensively and drop invalid coordinates.
  const merged = new Map<string, SendTimeBucket>();
  for (const raw of params.buckets) {
    if (!Number.isFinite(raw.weekday) || !Number.isFinite(raw.hour)) continue;
    const weekday = Math.trunc(raw.weekday);
    const hour = Math.trunc(raw.hour);
    if (weekday < 1 || weekday > 7 || hour < 0 || hour > 23) continue;
    const key = `${weekday}:${hour}`;
    const prev = merged.get(key);
    const deliveredCount = sanitizeCount(raw.deliveredCount);
    const clickCount = sanitizeCount(raw.clickCount);
    const replyCount = sanitizeCount(raw.replyCount);
    if (prev) {
      prev.deliveredCount += deliveredCount;
      prev.clickCount += clickCount;
      prev.replyCount += replyCount;
    } else {
      merged.set(key, { weekday, hour, deliveredCount, clickCount, replyCount });
    }
  }

  let totalDelivered = 0;
  let totalClicks = 0;
  let totalReplies = 0;
  let deliveryBucketCount = 0;

  for (const bucket of merged.values()) {
    totalDelivered += bucket.deliveredCount;
    totalClicks += bucket.clickCount;
    totalReplies += bucket.replyCount;
    if (bucket.deliveredCount > 0) {
      deliveryBucketCount += 1;
    }
  }

  const totalEngagement = totalClicks + totalReplies;
  const sample = {
    windowDays: EMAIL_SEND_TIME_WINDOW_DAYS,
    deliveredCount: totalDelivered,
    clickCount: totalClicks,
    replyCount: totalReplies,
    minDelivered,
    minEngagement,
  };

  if (totalDelivered < minDelivered || totalEngagement < minEngagement) {
    const fallbackReason: EmailSendTimeFallbackReason =
      totalDelivered < minDelivered ? 'insufficient_deliveries' : 'insufficient_engagement';
    const slots: EmailCampaignSendTimeSlot[] = EMAIL_SEND_TIME_DEFAULT_SLOTS.map((slot) => ({
      weekday: slot.weekday,
      hour: slot.hour,
      suggestedSendAt: nextVietnamSlotIso(slot.weekday, slot.hour, now),
      deliveredCount: 0,
      clickCount: 0,
      replyCount: 0,
      score: 0,
    }));
    const topSlot = slots[0]!;
    return {
      audienceId: params.audienceId,
      timezone: EMAIL_SEND_TIME_TIMEZONE,
      source: 'default',
      fallbackReason,
      slots,
      sample,
      explanation: buildSendTimeExplanation({
        source: 'default',
        fallbackReason,
        topSlot,
        deliveredCount: totalDelivered,
        clickCount: totalClicks,
        replyCount: totalReplies,
        windowDays: EMAIL_SEND_TIME_WINDOW_DAYS,
        minDelivered,
        minEngagement,
        language,
      }),
      explanationSource: 'deterministic',
    };
  }

  const avgBucketDelivered = deliveryBucketCount > 0 ? totalDelivered / deliveryBucketCount : totalDelivered;

  const ranked = [...merged.values()]
    .map((bucket) => {
      const weightedEngagement = bucket.clickCount * CLICK_WEIGHT + bucket.replyCount * REPLY_WEIGHT;
      const effectiveDenom = Math.max(bucket.deliveredCount, avgBucketDelivered) + SCORE_SMOOTHING_PRIOR;
      const score = weightedEngagement > 0 ? Math.round((weightedEngagement / effectiveDenom) * 100_000) / 1000 : 0;
      return {
        bucket,
        weightedEngagement,
        totalEvents: bucket.clickCount + bucket.replyCount,
        score,
      };
    })
    .filter((entry) => entry.weightedEngagement > 0)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.weightedEngagement !== a.weightedEngagement) return b.weightedEngagement - a.weightedEngagement;
      if (b.totalEvents !== a.totalEvents) return b.totalEvents - a.totalEvents;
      if (b.bucket.deliveredCount !== a.bucket.deliveredCount) return b.bucket.deliveredCount - a.bucket.deliveredCount;
      if (a.bucket.weekday !== b.bucket.weekday) return a.bucket.weekday - b.bucket.weekday;
      return a.bucket.hour - b.bucket.hour;
    });

  const topEntries = ranked.slice(0, 2);
  const slots: EmailCampaignSendTimeSlot[] = topEntries.map(({ bucket, score }) => ({
    weekday: bucket.weekday,
    hour: bucket.hour,
    suggestedSendAt: nextVietnamSlotIso(bucket.weekday, bucket.hour, now),
    deliveredCount: bucket.deliveredCount,
    clickCount: bucket.clickCount,
    replyCount: bucket.replyCount,
    score,
  }));

  const topSlot = slots[0]!;
  return {
    audienceId: params.audienceId,
    timezone: EMAIL_SEND_TIME_TIMEZONE,
    source: 'history',
    fallbackReason: null,
    slots,
    sample,
    explanation: buildSendTimeExplanation({
      source: 'history',
      fallbackReason: null,
      topSlot,
      deliveredCount: totalDelivered,
      clickCount: totalClicks,
      replyCount: totalReplies,
      windowDays: EMAIL_SEND_TIME_WINDOW_DAYS,
      minDelivered,
      minEngagement,
      language,
    }),
    explanationSource: 'deterministic',
  };
}
