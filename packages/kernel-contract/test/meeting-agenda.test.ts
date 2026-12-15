// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  AGENDA_PREP_LINE_MAX,
  AGENDA_UPCOMING_DAYS,
  MEETING_PLATFORMS,
  joinServiceFromUrl,
  safeJoinUrl,
  scrubContactDetails,
  zAgendaListInput,
  zAgendaNextEvent,
  zAgendaPrep,
  zAgendaPrepInput,
  zMeetingPlatform,
  zMeetingSummary,
} from '../src/index.ts';

describe('meeting-agenda contracts (#4477)', () => {
  it('exposes AGENDA_UPCOMING_DAYS and MEETING_PLATFORMS', () => {
    expect(AGENDA_UPCOMING_DAYS).toBe(7);
    expect(MEETING_PLATFORMS).toEqual(['meet', 'zoom', 'teams']);
    expect(zMeetingPlatform.options).toEqual(['meet', 'zoom', 'teams']);
  });

  it('recognizes only https Meet, Zoom, and Teams join URLs', () => {
    expect(joinServiceFromUrl('https://meet.google.com/abc-defg-hij')).toBe('meet');
    expect(joinServiceFromUrl('  https://zoom.us/j/12345  ')).toBe('zoom');
    expect(joinServiceFromUrl('https://us02web.zoom.us/j/12345?pwd=xyz')).toBe('zoom');
    expect(joinServiceFromUrl('https://teams.microsoft.com/l/meetup-join/1')).toBe('teams');
    expect(joinServiceFromUrl('https://teams.live.com/meet/123')).toBe('teams');

    expect(joinServiceFromUrl('http://meet.google.com/abc-defg-hij')).toBeNull();
    expect(joinServiceFromUrl('javascript:alert(1)')).toBeNull();
    expect(joinServiceFromUrl('https://evil.example/meet.google.com')).toBeNull();
    expect(joinServiceFromUrl('https://user:pass@meet.google.com/abc-defg-hij')).toBeNull();
    expect(joinServiceFromUrl('https://meet.google.com:8443/abc')).toBeNull();
    expect(joinServiceFromUrl('https://.zoom.us/j/1')).toBeNull();
    expect(joinServiceFromUrl('https://a..zoom.us/j/1')).toBeNull();
    expect(joinServiceFromUrl('https://foo..bar.zoom.us/j/1')).toBeNull();
    expect(joinServiceFromUrl('https://notzoom.us/j/1')).toBeNull();
    expect(joinServiceFromUrl('https://fake-teams.microsoft.com/x')).toBeNull();
    expect(joinServiceFromUrl('not-a-url')).toBeNull();
    expect(joinServiceFromUrl('')).toBeNull();
    expect(joinServiceFromUrl(null)).toBeNull();
  });

  it('returns canonical href from safeJoinUrl iff joinServiceFromUrl matches', () => {
    expect(safeJoinUrl('  https://meet.google.com/abc-defg-hij  ')).toBe('https://meet.google.com/abc-defg-hij');
    expect(safeJoinUrl('https://MEET.GOOGLE.COM/abc-defg-hij')).toBe('https://meet.google.com/abc-defg-hij');
    expect(safeJoinUrl('https://us02web.zoom.us/j/999')).toBe('https://us02web.zoom.us/j/999');
    expect(safeJoinUrl('https://meet.google.com:8443/abc')).toBeNull();
    expect(safeJoinUrl('https://a..zoom.us/j/1')).toBeNull();
    expect(safeJoinUrl('https://foo..bar.zoom.us/j/1')).toBeNull();
    expect(safeJoinUrl('http://zoom.us/j/999')).toBeNull();
    expect(safeJoinUrl('javascript:alert(1)')).toBeNull();
    expect(safeJoinUrl('https://evil.example/zoom.us')).toBeNull();
    expect(safeJoinUrl('   ')).toBeNull();
    expect(safeJoinUrl(null)).toBeNull();
  });

  it('accepts optional range on zAgendaListInput and rejects unknown keys', () => {
    expect(zAgendaListInput.safeParse({}).success).toBe(true);
    expect(zAgendaListInput.safeParse({ range: 'today' }).success).toBe(true);
    expect(zAgendaListInput.safeParse({ range: 'upcoming' }).success).toBe(true);
    expect(zAgendaListInput.safeParse({ range: 'month' }).success).toBe(false);
    expect(zAgendaListInput.safeParse({ extra: true }).success).toBe(false);
  });

  it('requires hasTranscript and platform on zMeetingSummary', () => {
    const base = {
      id: '11111111-1111-4111-8111-111111111111',
      title: 'Weekly sync',
      language: 'vi',
      visibility: 'attendees',
      status: 'ready',
      recorderUserId: '22222222-2222-4222-8222-222222222222',
      startedAt: '2026-11-23T02:00:00.000Z',
      endedAt: null,
      lengthSeconds: 1800,
      keepVideo: false,
      liveNotes: false,
      summaryTemplate: 'general',
      place: null,
      audioRetentionDate: '2026-12-23',
      textRetentionDate: null,
      hasAudio: true,
      hasVideo: false,
      hasTranscript: true,
      platform: 'meet',
      readersCount: 2,
      createdAt: '2026-11-23T02:00:00.000Z',
      updatedAt: '2026-11-23T02:00:00.000Z',
    };
    expect(zMeetingSummary.safeParse(base).success).toBe(true);
    expect(zMeetingSummary.safeParse({ ...base, platform: null, hasTranscript: false }).success).toBe(true);
    expect(zMeetingSummary.safeParse({ ...base, platform: 'webex' }).success).toBe(false);
  });

  it('validates zAgendaNextEvent optional id, zAgendaPrepInput strictness, and zAgendaPrep bounds (#8914)', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const prevId = '22222222-2222-4222-8222-222222222222';
    const baseEvent = {
      title: 'Họp tuần',
      startsAt: '2026-12-15T03:00:00.000Z',
      endsAt: '2026-12-15T03:30:00.000Z',
      joinHost: 'meet.google.com',
    };
    expect(zAgendaNextEvent.safeParse(baseEvent).success).toBe(true);
    expect(zAgendaNextEvent.safeParse({ ...baseEvent, id }).success).toBe(true);
    expect(zAgendaNextEvent.safeParse({ ...baseEvent, id: 'not-a-uuid' }).success).toBe(false);

    expect(zAgendaPrepInput.safeParse({}).success).toBe(true);
    expect(zAgendaPrepInput.safeParse({ agendaId: id }).success).toBe(false);

    const validPrep = {
      enabled: true,
      items: [
        {
          agendaId: id,
          previousMeetingId: prevId,
          previousMeetingTitle: 'Họp tuần trước',
          previousMeetingDate: '2026-12-08T03:00:00.000Z',
          decisions: ['Chốt báo giá'],
          openActions: [{ title: 'Gửi hợp đồng', dueDate: '2026-12-20' }],
        },
      ],
    };
    expect(zAgendaPrep.safeParse(validPrep).success).toBe(true);
    expect(zAgendaPrep.safeParse({ ...validPrep, items: [{ ...validPrep.items[0], decisions: ['1', '2', '3', '4'] }] }).success).toBe(false);
    expect(
      zAgendaPrep.safeParse({
        ...validPrep,
        items: [{ ...validPrep.items[0], openActions: [{ title: '1', dueDate: null }, { title: '2', dueDate: null }, { title: '3', dueDate: null }, { title: '4', dueDate: null }] }],
      }).success,
    ).toBe(false);
    expect(zAgendaPrep.safeParse({ ...validPrep, items: [{ ...validPrep.items[0], extra: 'nope' }] }).success).toBe(false);
  });

  it('scrubs emails, phone numbers, URLs, domains, and invisible/bidi/control/tag chars while preserving dates (#8914)', () => {
    expect(
      scrubContactDetails(
        'Gọi khách +84 912-345-678 hoặc (028) 3812.3456 mail an@example.com tại https://corp.vn/a và www.example.com trước 2026-12-20',
        AGENDA_PREP_LINE_MAX,
      ),
    ).toBe('Gọi khách hoặc mail tại và trước 2026-12-20');

    expect(scrubContactDetails('Xem meet.google.com/abc-defg-hij và acme.vn trước 15/12/2026', AGENDA_PREP_LINE_MAX)).toBe(
      'Xem và trước 15/12/2026',
    );
    expect(scrubContactDetails('Số nóng 123-4567 hoặc 0912345678 cần ẩn', AGENDA_PREP_LINE_MAX)).toBe('Số nóng hoặc cần ẩn');
    expect(scrubContactDetails('Chốt \u200B\u202E\u0007\u{E0041}hợp đồng\t\nmới', AGENDA_PREP_LINE_MAX)).toBe('Chốt hợp đồng mới');
    expect(scrubContactDetails('only@example.com', AGENDA_PREP_LINE_MAX)).toBe('');
    expect(scrubContactDetails('+84 912 345 678', AGENDA_PREP_LINE_MAX)).toBe('');

    // Truncates cleanly by Unicode code points without splitting surrogate pairs.
    const longEmoji = '😀'.repeat(160);
    expect(Array.from(scrubContactDetails(longEmoji, AGENDA_PREP_LINE_MAX))).toHaveLength(AGENDA_PREP_LINE_MAX);
  });
});
