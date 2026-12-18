// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  EMAIL_SEND_TIME_MIN_DELIVERED,
  EMAIL_SEND_TIME_MIN_ENGAGEMENT,
  EMAIL_SEND_TIME_TIMEZONE,
  EMAIL_SEND_TIME_WINDOW_DAYS,
} from '@ludy/kernel-contract';
import {
  EMAIL_SEND_TIME_DEFAULT_SLOTS,
  buildSendTimeExplanation,
  computeBestSendTimeSuggestion,
  formatSendTimeHour,
  formatSendTimeWeekday,
  nextVietnamSlotIso,
} from '../src/domain/send-time.ts';

const AUDIENCE_ID = '11111111-1111-4111-8111-111111111111';

describe('email campaign send-time suggestion domain (#9835)', () => {
  it('computes the next upcoming Asia/Ho_Chi_Minh slot with +07:00 offset and 15-minute lead guard', () => {
    // 2026-12-21T02:00:00Z is Monday 2026-12-21 09:00 Asia/Ho_Chi_Minh (ISO weekday 1).
    const mon0900Vn = new Date('2026-12-21T02:00:00.000Z');
    // Same-day Thursday (4) 20:00 -> 2026-12-24T20:00:00+07:00.
    expect(nextVietnamSlotIso(4, 20, mon0900Vn)).toBe('2026-12-24T20:00:00+07:00');
    // Same-day Monday (1) 10:00 -> still today at 10:00 +07:00.
    expect(nextVietnamSlotIso(1, 10, mon0900Vn)).toBe('2026-12-21T10:00:00+07:00');
    // Same-day Monday (1) 09:00 (0 minutes ahead, below 15-min lead) -> rolls to next Monday 2026-12-28.
    expect(nextVietnamSlotIso(1, 9, mon0900Vn)).toBe('2026-12-28T09:00:00+07:00');
    // 14 minutes before 09:00 -> rolls to next Monday.
    const mon0846Vn = new Date('2026-12-21T01:46:00.000Z');
    expect(nextVietnamSlotIso(1, 9, mon0846Vn)).toBe('2026-12-28T09:00:00+07:00');
    // 15 minutes before 09:00 -> stays today.
    const mon0845Vn = new Date('2026-12-21T01:45:00.000Z');
    expect(nextVietnamSlotIso(1, 9, mon0845Vn)).toBe('2026-12-21T09:00:00+07:00');
    // Sunday (7) at midnight hour 0 -> 2026-12-27T00:00:00+07:00.
    expect(nextVietnamSlotIso(7, 0, mon0900Vn)).toBe('2026-12-27T00:00:00+07:00');
  });

  it('returns default Tuesday/Thursday 09:00 slots with explicit reason when deliveries are below threshold', () => {
    const now = new Date('2026-12-21T02:00:00.000Z'); // Mon 09:00 VN
    const suggestion = computeBestSendTimeSuggestion({
      audienceId: AUDIENCE_ID,
      buckets: [
        { weekday: 4, hour: 20, deliveredCount: 12, clickCount: 5, replyCount: 2 },
      ],
      language: 'vi',
      now,
    });

    expect(suggestion.source).toBe('default');
    expect(suggestion.fallbackReason).toBe('insufficient_deliveries');
    expect(suggestion.timezone).toBe(EMAIL_SEND_TIME_TIMEZONE);
    expect(suggestion.explanationSource).toBe('deterministic');
    expect(suggestion.sample).toEqual({
      windowDays: EMAIL_SEND_TIME_WINDOW_DAYS,
      deliveredCount: 12,
      clickCount: 5,
      replyCount: 2,
      minDelivered: EMAIL_SEND_TIME_MIN_DELIVERED,
      minEngagement: EMAIL_SEND_TIME_MIN_ENGAGEMENT,
    });
    expect(suggestion.slots.map((s) => ({ weekday: s.weekday, hour: s.hour }))).toEqual(EMAIL_SEND_TIME_DEFAULT_SLOTS);
    expect(suggestion.slots[0]!.suggestedSendAt).toBe('2026-12-22T09:00:00+07:00');
    expect(suggestion.slots[1]!.suggestedSendAt).toBe('2026-12-24T09:00:00+07:00');
    expect(suggestion.explanation).toContain('12/20');
    expect(suggestion.explanation).toContain('09:00');
    expect(suggestion.explanation).not.toContain('\u2014');
  });

  it('returns default fallback when delivered count passes threshold but clicks+replies are below minimum', () => {
    const now = new Date('2026-12-21T02:00:00.000Z');
    const suggestion = computeBestSendTimeSuggestion({
      audienceId: AUDIENCE_ID,
      buckets: [
        { weekday: 3, hour: 10, deliveredCount: 35, clickCount: 1, replyCount: 1 },
      ],
      language: 'en',
      now,
    });

    expect(suggestion.source).toBe('default');
    expect(suggestion.fallbackReason).toBe('insufficient_engagement');
    expect(suggestion.explanation).toContain('2/3');
    expect(suggestion.explanation).toContain('35');
    expect(suggestion.explanation).toContain('09:00');
  });

  it('ranks top 1-2 slots deterministically from delivered, click, and reply buckets without 1-email fluke distortion', () => {
    const now = new Date('2026-12-21T02:00:00.000Z');
    const suggestion = computeBestSendTimeSuggestion({
      audienceId: AUDIENCE_ID,
      buckets: [
        // 1-email fluke with 1 reply should NOT beat strong Thursday 20:00 engagement.
        { weekday: 1, hour: 14, deliveredCount: 1, clickCount: 0, replyCount: 1 },
        // High-volume low-rate bucket: 100 delivered, 2 clicks.
        { weekday: 2, hour: 10, deliveredCount: 100, clickCount: 2, replyCount: 0 },
        // Strong winner: Thursday 20:00 with 25 delivered, 12 clicks, 4 replies.
        { weekday: 4, hour: 20, deliveredCount: 25, clickCount: 12, replyCount: 4 },
        // Second best: Saturday 10:00 with 20 delivered, 7 clicks, 1 reply.
        { weekday: 6, hour: 10, deliveredCount: 20, clickCount: 7, replyCount: 1 },
      ],
      language: 'vi',
      now,
    });

    expect(suggestion.source).toBe('history');
    expect(suggestion.fallbackReason).toBeNull();
    expect(suggestion.slots).toHaveLength(2);
    expect(suggestion.slots[0]!.weekday).toBe(4);
    expect(suggestion.slots[0]!.hour).toBe(20);
    expect(suggestion.slots[0]!.clickCount).toBe(12);
    expect(suggestion.slots[0]!.replyCount).toBe(4);
    expect(suggestion.slots[0]!.suggestedSendAt).toBe('2026-12-24T20:00:00+07:00');
    expect(suggestion.slots[1]!.weekday).toBe(6);
    expect(suggestion.slots[1]!.hour).toBe(10);
    expect(suggestion.explanation).toBe(
      'Khách của bạn hay bấm và trả lời vào lúc 20:00 thứ Năm (12 lượt bấm, 4 phản hồi từ 146 email gửi thành công trong 90 ngày qua).',
    );
  });

  it('supports reply-only history (when opt-in click tracking is off) and returns 1 slot when only one slot has engagement', () => {
    const now = new Date('2026-12-21T02:00:00.000Z');
    const suggestion = computeBestSendTimeSuggestion({
      audienceId: AUDIENCE_ID,
      buckets: [
        { weekday: 4, hour: 19, deliveredCount: 30, clickCount: 0, replyCount: 0 },
        { weekday: 4, hour: 20, deliveredCount: 0, clickCount: 0, replyCount: 5 },
      ],
      language: 'en',
      now,
    });

    expect(suggestion.source).toBe('history');
    expect(suggestion.slots).toHaveLength(1);
    expect(suggestion.slots[0]!.weekday).toBe(4);
    expect(suggestion.slots[0]!.hour).toBe(20);
    expect(suggestion.slots[0]!.replyCount).toBe(5);
    expect(suggestion.explanation).toBe(
      'Your audience tends to reply around 20:00 on Thursday (5 replies across 30 delivered emails in the last 90 days).',
    );
  });

  it('merges duplicate buckets, ignores out-of-range coordinates, and formats labels cleanly', () => {
    expect(formatSendTimeHour(9)).toBe('09:00');
    expect(formatSendTimeHour(20)).toBe('20:00');
    expect(formatSendTimeWeekday(4, 'vi')).toBe('thứ Năm');
    expect(formatSendTimeWeekday(7, 'vi')).toBe('Chủ nhật');
    expect(formatSendTimeWeekday(4, 'en')).toBe('Thursday');

    const suggestion = computeBestSendTimeSuggestion({
      audienceId: AUDIENCE_ID,
      buckets: [
        { weekday: 0, hour: 10, deliveredCount: 100, clickCount: 50, replyCount: 10 }, // invalid weekday
        { weekday: 3, hour: 24, deliveredCount: 100, clickCount: 50, replyCount: 10 }, // invalid hour
        { weekday: 5, hour: 15, deliveredCount: 15, clickCount: 2, replyCount: 0 },
        { weekday: 5, hour: 15, deliveredCount: 10, clickCount: 4, replyCount: 0 },
      ],
      language: 'vi',
      now: new Date('2026-12-21T02:00:00.000Z'),
    });

    expect(suggestion.source).toBe('history');
    expect(suggestion.sample.deliveredCount).toBe(25);
    expect(suggestion.sample.clickCount).toBe(6);
    expect(suggestion.slots).toHaveLength(1);
    expect(suggestion.slots[0]!.weekday).toBe(5);
    expect(suggestion.slots[0]!.hour).toBe(15);

    const clickOnlyExplanation = buildSendTimeExplanation({
      source: 'history',
      fallbackReason: null,
      topSlot: suggestion.slots[0]!,
      deliveredCount: 25,
      clickCount: 6,
      replyCount: 0,
      windowDays: 90,
      minDelivered: 20,
      minEngagement: 3,
      language: 'vi',
    });
    expect(clickOnlyExplanation).toContain('hay bấm vào lúc 15:00 thứ Sáu');
  });
});
