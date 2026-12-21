// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for CRM activity log Zod contracts (#9550).
import { describe, expect, it } from 'vitest';
import {
  CRM_ACTIVITY_ATTENDEES_MAX,
  CRM_ACTIVITY_CHANNELS,
  CRM_ACTIVITY_KINDS,
  CRM_ACTIVITY_OUTCOMES,
  CRM_TIMELINE_FILTERS,
  zCrmActivityCreate,
  zCrmActivityUpdate,
  zCrmDealTimelineQuery,
  zCrmPartyActivityListQuery,
} from '@ludy/kernel-contract';

const PARTY_ID = '01900000-0000-7000-8000-000000000001';
const DEAL_ID = '01900000-0000-7000-8000-000000000002';
const ACTIVITY_ID = '01900000-0000-7000-8000-000000000003';

describe('CRM activity log contracts (#9550)', () => {
  it('accepts valid meeting, call, and note payloads with optional dealId and attendees', () => {
    for (const kind of CRM_ACTIVITY_KINDS) {
      const parsed = zCrmActivityCreate.parse({
        partyId: PARTY_ID,
        dealId: kind === 'note' ? DEAL_ID : null,
        kind,
        channel: kind === 'call' ? 'zalo' : kind === 'meeting' ? 'in_person' : null,
        title: `Tương tác ${kind}`,
        occurredAt: '2026-12-10T09:30:00+07:00',
        durationMin: 45,
        attendees: [{ name: 'Nguyễn Văn A', role: 'Giám đốc' }],
        outcome: 'completed',
        summary: 'Khách đồng ý xem bản báo giá cập nhật.',
        nextStepText: 'Gửi báo giá chính thức',
        nextStepDueOn: '2026-12-15',
        createNextStepTask: true,
      });
      expect(parsed.kind).toBe(kind);
      expect(parsed.attendees).toHaveLength(1);
    }
    expect(CRM_ACTIVITY_CHANNELS).toEqual(['in_person', 'phone', 'video', 'zalo', 'other']);
    expect(CRM_ACTIVITY_OUTCOMES).toEqual(['completed', 'no_show', 'rescheduled', 'follow_up_needed']);
  });

  it('requires nextStepText when createNextStepTask is true', () => {
    const emptyText = zCrmActivityCreate.safeParse({
      partyId: PARTY_ID,
      kind: 'call',
      title: 'Gọi trao đổi',
      nextStepText: '   ',
      createNextStepTask: true,
    });
    expect(emptyText.success).toBe(false);

    const missingText = zCrmActivityCreate.safeParse({
      partyId: PARTY_ID,
      kind: 'meeting',
      title: 'Họp trực tiếp',
      createNextStepTask: true,
    });
    expect(missingText.success).toBe(false);
  });

  it('rejects NUL bytes, excessive duration, too many attendees, and empty updates', () => {
    expect(
      zCrmActivityCreate.safeParse({
        partyId: PARTY_ID,
        kind: 'note',
        title: 'Bad\u0000Title',
      }).success,
    ).toBe(false);

    expect(
      zCrmActivityCreate.safeParse({
        partyId: PARTY_ID,
        kind: 'call',
        title: 'Too long',
        durationMin: 2000,
      }).success,
    ).toBe(false);

    expect(
      zCrmActivityCreate.safeParse({
        partyId: PARTY_ID,
        kind: 'meeting',
        title: 'Too many attendees',
        attendees: Array.from({ length: CRM_ACTIVITY_ATTENDEES_MAX + 1 }, (_, i) => ({ name: `User ${i}` })),
      }).success,
    ).toBe(false);

    expect(
      zCrmActivityUpdate.safeParse({
        activityId: ACTIVITY_ID,
      }).success,
    ).toBe(false);
  });

  it('validates deal timeline filter values and party activity query bounds', () => {
    expect(CRM_TIMELINE_FILTERS).toEqual([
      'all',
      'emails',
      'calls',
      'conversations',
      'meetings',
      'notes',
      'tasks',
      'events',
      'meetings_calls',
      'bookings',
      'quotes_chats',
    ]);
    for (const filter of CRM_TIMELINE_FILTERS) {
      const parsed = zCrmDealTimelineQuery.parse({ dealId: DEAL_ID, filter, limit: 25 });
      expect(parsed.filter).toBe(filter);
    }

    const pq = zCrmPartyActivityListQuery.parse({ partyId: PARTY_ID, kind: 'call', limit: 10 });
    expect(pq.kind).toBe('call');
  });
});
