// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for deterministic away auto-reply gates (#6830, owner decision 2026-12-06)
// and Meta/Zalo bot-flag detection to prevent auto-reply loops.
import { describe, expect, it } from 'vitest';
import { parseFacebookNotices, parseZaloNotice } from '@ludy/channel';
import {
  AWAY_REPLY_ALLOWED_CHANNELS,
  zConversationAwayReplySet,
  type ConversationAwayReply,
} from '@ludy/kernel-contract';
import {
  evaluateAwayReplyGate,
  isWithinWorkingHours,
  vietnamCalendarDay,
  type AwayReplyGateInput,
} from '../src/conversations-away-reply.ts';

function approvedSetting(overrides: Partial<ConversationAwayReply> = {}): ConversationAwayReply {
  return {
    enabled: true,
    text: 'Cảm ơn bạn đã nhắn tin. Hiện đang ngoài giờ làm việc, chúng tôi sẽ phản hồi sớm.',
    approved: true,
    approvedAt: '2026-12-06T00:00:00.000Z',
    approvedBy: '00000000-0000-0000-0000-000000000001',
    timezone: 'Asia/Ho_Chi_Minh',
    workDays: [1, 2, 3, 4, 5],
    startMinute: 510, // 08:30
    endMinute: 1050, // 17:30
    channels: [...AWAY_REPLY_ALLOWED_CHANNELS],
    ...overrides,
  };
}

function gateInput(overrides: Partial<AwayReplyGateInput> = {}): AwayReplyGateInput {
  // 2026-12-07T12:00:00Z = Monday 19:00 Asia/Ho_Chi_Minh (outside 08:30-17:30 working hours).
  const now = new Date('2026-12-07T12:00:00.000Z');
  return {
    setting: approvedSetting(),
    provider: 'facebook_page',
    conversationKind: 'direct',
    direction: 'in',
    fromBot: false,
    isHistorySync: false,
    messageSentAt: now,
    removed: false,
    edited: false,
    hiddenOnly: false,
    predatesResolution: false,
    replyWindowClosed: false,
    replyWindowUntil: new Date(now.getTime() + 24 * 3_600_000),
    lastInboundAt: now,
    awayReplyLastDay: null,
    now,
    ...overrides,
  };
}

describe('away auto-reply deterministic gates (#6830)', () => {
  it('computes Vietnam calendar day across UTC midnight correctly', () => {
    // 2026-12-06T16:59:59Z = 2026-12-06 23:59:59 ICT
    expect(vietnamCalendarDay(new Date('2026-12-06T16:59:59.000Z'))).toBe('2026-12-06');
    // 2026-12-06T17:00:00Z = 2026-12-07 00:00:00 ICT
    expect(vietnamCalendarDay(new Date('2026-12-06T17:00:00.000Z'))).toBe('2026-12-07');
  });

  it('gate 1: sends outside working hours and skips inside working hours (Asia/Ho_Chi_Minh)', () => {
    const schedule = { timezone: 'Asia/Ho_Chi_Minh', workDays: [1, 2, 3, 4, 5], startMinute: 510, endMinute: 1050 };
    // Monday 08:29 ICT (01:29 UTC) -> outside working hours
    const beforeStart = new Date('2026-12-07T01:29:00.000Z');
    expect(isWithinWorkingHours(beforeStart, schedule)).toBe(false);
    expect(evaluateAwayReplyGate(gateInput({ now: beforeStart, messageSentAt: beforeStart, lastInboundAt: beforeStart, replyWindowUntil: new Date(beforeStart.getTime() + 3_600_000) }))).toEqual({
      send: true,
      vnDay: '2026-12-07',
      text: approvedSetting().text,
    });

    // Monday 08:30 ICT (01:30 UTC) -> inside working hours
    const atStart = new Date('2026-12-07T01:30:00.000Z');
    expect(isWithinWorkingHours(atStart, schedule)).toBe(true);
    expect(evaluateAwayReplyGate(gateInput({ now: atStart, messageSentAt: atStart, lastInboundAt: atStart, replyWindowUntil: new Date(atStart.getTime() + 3_600_000) }))).toEqual({
      send: false,
      reason: 'within_working_hours',
    });

    // Monday 17:29 ICT (10:29 UTC) -> inside working hours
    const beforeEnd = new Date('2026-12-07T10:29:00.000Z');
    expect(isWithinWorkingHours(beforeEnd, schedule)).toBe(true);

    // Monday 17:30 ICT (10:30 UTC) -> outside working hours
    const atEnd = new Date('2026-12-07T10:30:00.000Z');
    expect(isWithinWorkingHours(atEnd, schedule)).toBe(false);
    expect(evaluateAwayReplyGate(gateInput({ now: atEnd, messageSentAt: atEnd, lastInboundAt: atEnd, replyWindowUntil: new Date(atEnd.getTime() + 3_600_000) }))).toMatchObject({ send: true });

    // Sunday 10:00 ICT (03:00 UTC) -> weekend, outside working hours
    const sunday = new Date('2026-12-06T03:00:00.000Z');
    expect(isWithinWorkingHours(sunday, schedule)).toBe(false);
    expect(evaluateAwayReplyGate(gateInput({ now: sunday, messageSentAt: sunday, lastInboundAt: sunday, replyWindowUntil: new Date(sunday.getTime() + 3_600_000) }))).toMatchObject({
      send: true,
      vnDay: '2026-12-06',
    });
  });

  it('gate 2: requires open platform reply window (strict 24h standard window for Messenger, never HUMAN_AGENT) and rejects history backfill / stale messages', () => {
    const now = new Date('2026-12-07T12:00:00.000Z');
    expect(evaluateAwayReplyGate(gateInput({ now, replyWindowClosed: true }))).toEqual({ send: false, reason: 'window_closed' });
    expect(evaluateAwayReplyGate(gateInput({ now, replyWindowUntil: null }))).toEqual({ send: false, reason: 'window_closed' });
    expect(evaluateAwayReplyGate(gateInput({ now, replyWindowUntil: new Date(now.getTime() - 1000) }))).toEqual({ send: false, reason: 'window_closed' });
    // Messenger 25h-old inbound: even though 7d HUMAN_AGENT replyWindowUntil is still in the future, away reply MUST be refused.
    expect(
      evaluateAwayReplyGate(
        gateInput({
          now,
          provider: 'facebook_page',
          lastInboundAt: new Date(now.getTime() - 25 * 3_600_000),
          replyWindowUntil: new Date(now.getTime() + 5 * 24 * 3_600_000),
        }),
      ),
    ).toEqual({ send: false, reason: 'window_closed' });
    // History backfill (observedAt present) is always skipped.
    expect(evaluateAwayReplyGate(gateInput({ now, isHistorySync: true }))).toEqual({ send: false, reason: 'history_sync' });
    // Stale inbound message (> 15 min old) is skipped.
    expect(evaluateAwayReplyGate(gateInput({ now, messageSentAt: new Date(now.getTime() - 20 * 60_000) }))).toEqual({ send: false, reason: 'stale_message' });
    expect(evaluateAwayReplyGate(gateInput({ now, replyWindowUntil: new Date(now.getTime() + 60_000) }))).toMatchObject({ send: true });
  });

  it('gate 3: sends at most once per conversation per Vietnam day', () => {
    const now = new Date('2026-12-07T12:00:00.000Z'); // 2026-12-07 19:00 ICT
    expect(evaluateAwayReplyGate(gateInput({ now, awayReplyLastDay: '2026-12-07' }))).toEqual({ send: false, reason: 'already_sent_today' });
    expect(evaluateAwayReplyGate(gateInput({ now, awayReplyLastDay: '2026-12-06' }))).toMatchObject({ send: true, vnDay: '2026-12-07' });
  });

  it('gate 4: allows Messenger (facebook_page) and Zalo OA (zalo_oa) only; explicitly excludes WhatsApp', () => {
    expect(evaluateAwayReplyGate(gateInput({ provider: 'facebook_page' }))).toMatchObject({ send: true });
    expect(evaluateAwayReplyGate(gateInput({ provider: 'zalo_oa' }))).toMatchObject({ send: true });
    expect(evaluateAwayReplyGate(gateInput({ provider: 'whatsapp' }))).toEqual({ send: false, reason: 'channel_not_allowed' });
    expect(evaluateAwayReplyGate(gateInput({ provider: 'instagram' }))).toEqual({ send: false, reason: 'channel_not_allowed' });
    expect(evaluateAwayReplyGate(gateInput({ provider: 'telegram' }))).toEqual({ send: false, reason: 'channel_not_allowed' });
    // Channel deselected in org settings is also skipped.
    expect(evaluateAwayReplyGate(gateInput({ provider: 'zalo_oa', setting: approvedSetting({ channels: ['facebook_page'] }) }))).toEqual({
      send: false,
      reason: 'channel_not_allowed',
    });
    // Contract schema refuses WhatsApp in channels list.
    const parsed = zConversationAwayReplySet.safeParse({
      enabled: true,
      text: 'Ngoài giờ',
      channels: ['whatsapp'],
    });
    expect(parsed.success).toBe(false);
  });

  it('requires explicit owner/admin approval before sending', () => {
    expect(evaluateAwayReplyGate(gateInput({ setting: approvedSetting({ approved: false, approvedAt: null, approvedBy: null }) }))).toEqual({
      send: false,
      reason: 'unapproved',
    });
    expect(evaluateAwayReplyGate(gateInput({ setting: approvedSetting({ enabled: false }) }))).toEqual({
      send: false,
      reason: 'disabled',
    });
    expect(evaluateAwayReplyGate(gateInput({ setting: approvedSetting({ text: null, approved: false, approvedAt: null, approvedBy: null }) }))).toEqual({
      send: false,
      reason: 'no_text',
    });
  });

  it('no loops: skips outbound echoes, bot messages, comments, edits, and deletions', () => {
    expect(evaluateAwayReplyGate(gateInput({ direction: 'out' }))).toEqual({ send: false, reason: 'not_inbound' });
    expect(evaluateAwayReplyGate(gateInput({ fromBot: true }))).toEqual({ send: false, reason: 'from_bot' });
    expect(evaluateAwayReplyGate(gateInput({ conversationKind: 'comment_thread' }))).toEqual({ send: false, reason: 'not_direct' });
    expect(evaluateAwayReplyGate(gateInput({ removed: true }))).toEqual({ send: false, reason: 'not_new_message' });
    expect(evaluateAwayReplyGate(gateInput({ edited: true }))).toEqual({ send: false, reason: 'not_new_message' });
    expect(evaluateAwayReplyGate(gateInput({ predatesResolution: true }))).toEqual({ send: false, reason: 'not_new_message' });
  });

  it('channel parsers mark Meta app/bot messages and Zalo bot messages with fromBot=true', () => {
    const metaPayload = Buffer.from(
      JSON.stringify({
        object: 'page',
        entry: [
          {
            id: '1001',
            time: Math.floor(Date.now() / 1000),
            messaging: [
              {
                sender: { id: '2002', is_bot: true },
                recipient: { id: '1001' },
                timestamp: Date.now(),
                message: { mid: 'm_bot_1', text: 'Auto ping' },
              },
              {
                sender: { id: '2003' },
                recipient: { id: '1001' },
                timestamp: Date.now(),
                message: { mid: 'm_app_1', text: 'App ping', app_id: 99999 },
              },
              {
                sender: { id: '2004' },
                recipient: { id: '1001' },
                timestamp: Date.now(),
                message: { mid: 'm_human_1', text: 'Xin chào' },
              },
            ],
          },
        ],
      }),
    );
    const metaNotices = parseFacebookNotices(metaPayload);
    const metaEvents = metaNotices.flatMap((n) => n.events);
    expect(metaEvents.find((e) => e.messageId === 'm_bot_1')?.fromBot).toBe(true);
    expect(metaEvents.find((e) => e.messageId === 'm_app_1')?.fromBot).toBe(true);
    expect(metaEvents.find((e) => e.messageId === 'm_human_1')?.fromBot).toBeUndefined();

    const zaloBotPayload = Buffer.from(
      JSON.stringify({
        event_name: 'user_send_text',
        timestamp: String(Date.now()),
        sender: { id: 'z_bot_1', is_bot: true },
        recipient: { id: 'oa_1' },
        message: { msg_id: 'zm_bot_1', text: 'Bot ping' },
      }),
    );
    const zaloBotNotice = parseZaloNotice(zaloBotPayload);
    expect(zaloBotNotice.events[0]?.fromBot).toBe(true);
  });
});
