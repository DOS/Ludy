// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Highlight Reel URL/search parsing, internal-only link generation, sequential clip navigation,
// synced caption lookup, and VI/EN copy map invariants (#12393).
import { describe, expect, it } from 'vitest';
import {
  HIGHLIGHT_REEL_CAPTIONS_MAX,
  HIGHLIGHT_REEL_DEFAULT_LIMIT,
  HIGHLIGHT_REEL_LIMIT_MAX,
  HIGHLIGHT_REEL_MEETING_IDS_MAX,
  type HighlightReelItem,
} from '@ludy/kernel-contract';
import {
  MEETING_REEL_COPY,
  REEL_FORBIDDEN_PARAMS,
  buildInternalReelUrl,
  findReelCaptionLine,
  formatReelTimeRange,
  getMeetingReelCopy,
  parseMeetingReelSearch,
  parseReelMeetingIds,
  reelSearchToRpcInput,
  resolveInitialReelIndex,
  resolveNextReelIndex,
  resolveReelLocale,
  resolveReelMediaKind,
} from '../src/lib/meeting-reel.ts';

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';

describe('meeting-reel pure helpers (#12393)', () => {
  it('strictly parses search params, enforces mutual exclusion, and strips forbidden params', () => {
    expect(parseMeetingReelSearch(undefined)).toEqual({});
    expect(parseMeetingReelSearch(null)).toEqual({});

    expect(
      parseMeetingReelSearch({
        targetKind: 'party',
        targetId: UUID_1.toUpperCase(),
        meetingIds: UUID_2,
        mine: '1',
        clip: UUID_3.toUpperCase(),
        ticket: 'secret-ticket',
        token: 'secret-token',
        sig: 'bad-sig',
        auth: 'bearer-xyz',
      }),
    ).toEqual({
      targetKind: 'party',
      targetId: UUID_1,
      mine: true,
      clip: UUID_3,
    });

    // Incomplete target pair falls back to meetingIds when valid.
    expect(
      parseMeetingReelSearch({
        targetKind: 'deal',
        targetId: 'not-a-uuid',
        meetingIds: `${UUID_1}, bad-id, ${UUID_2}, ${UUID_1}`,
        mine: 'true',
      }),
    ).toEqual({
      meetingIds: `${UUID_1},${UUID_2}`,
      mine: true,
    });

    // Invalid targetKind is rejected.
    expect(
      parseMeetingReelSearch({
        targetKind: 'calendar_event',
        targetId: UUID_1,
        clip: 'not-a-uuid',
      }),
    ).toEqual({});
  });

  it('caps and deduplicates meetingIds to HIGHLIGHT_REEL_MEETING_IDS_MAX', () => {
    const many = Array.from({ length: HIGHLIGHT_REEL_MEETING_IDS_MAX + 15 }, (_, idx) => {
      const hex = idx.toString(16).padStart(12, '0');
      return `00000000-0000-4000-8000-${hex}`;
    });
    const parsed = parseReelMeetingIds([...many, many[0]!, 'invalid']);
    expect(parsed).toHaveLength(HIGHLIGHT_REEL_MEETING_IDS_MAX);
    expect(parsed[0]).toBe(many[0]);
  });

  it('maps search params to bounded RPC input', () => {
    expect(reelSearchToRpcInput({})).toEqual({
      mineOnly: false,
      limit: HIGHLIGHT_REEL_DEFAULT_LIMIT,
    });

    expect(
      reelSearchToRpcInput({ targetKind: 'project', targetId: UUID_1, mine: true }, HIGHLIGHT_REEL_LIMIT_MAX),
    ).toEqual({
      targetKind: 'project',
      targetId: UUID_1,
      mineOnly: true,
      limit: HIGHLIGHT_REEL_LIMIT_MAX,
    });

    expect(reelSearchToRpcInput({ meetingIds: `${UUID_1},${UUID_2}` }, 999)).toEqual({
      meetingIds: [UUID_1, UUID_2],
      mineOnly: false,
      limit: HIGHLIGHT_REEL_DEFAULT_LIMIT,
    });
  });

  it('builds strictly internal in-org reel URLs with zero forbidden auth/ticket params', () => {
    const url = buildInternalReelUrl({
      origin: 'https://app.ludy.vn',
      orgSlug: 'acme-vn',
      search: {
        targetKind: 'deal',
        targetId: UUID_1,
        mine: true,
        clip: UUID_2,
        ...({ ticket: 'leak', token: 'leak', sig: 'leak', auth: 'leak' } as Record<string, unknown>),
      },
    });
    expect(url).toBe(`https://app.ludy.vn/acme-vn/meetings/reel?targetKind=deal&targetId=${UUID_1}&mine=1&clip=${UUID_2}`);
    const parsed = new URL(url);
    for (const forbidden of REEL_FORBIDDEN_PARAMS) {
      expect(parsed.searchParams.has(forbidden)).toBe(false);
    }

    // Relative URL works when origin omitted.
    expect(
      buildInternalReelUrl({
        orgSlug: 'acme',
        search: { meetingIds: UUID_1 },
      }),
    ).toBe(`/acme/meetings/reel?meetingIds=${UUID_1}`);

    // Unsafe org slug or non-http(s) origin returns empty string.
    expect(buildInternalReelUrl({ origin: 'javascript:alert(1)', orgSlug: 'acme' })).toBe('');
    expect(buildInternalReelUrl({ origin: 'https://app.ludy.vn', orgSlug: '../evil' })).toBe('');
  });

  it('resolves initial index, prev/next transitions, media kind, time range, and synced captions', () => {
    const items: Pick<HighlightReelItem, 'highlightId'>[] = [
      { highlightId: UUID_1 },
      { highlightId: UUID_2 },
      { highlightId: UUID_3 },
    ];
    expect(resolveInitialReelIndex([], UUID_1)).toBe(-1);
    expect(resolveInitialReelIndex(items, UUID_2.toUpperCase())).toBe(1);
    expect(resolveInitialReelIndex(items, 'not-present')).toBe(0);

    expect(resolveNextReelIndex(0, 3, 'prev')).toBeNull();
    expect(resolveNextReelIndex(0, 3, 'next')).toBe(1);
    expect(resolveNextReelIndex(2, 3, 'next')).toBeNull();
    expect(resolveNextReelIndex(2, 3, 'prev')).toBe(1);

    expect(resolveReelMediaKind({ hasVideo: true, hasAudio: true })).toBe('video');
    expect(resolveReelMediaKind({ hasVideo: false, hasAudio: true })).toBe('audio');
    expect(resolveReelMediaKind({ hasVideo: false, hasAudio: false })).toBe('text');

    expect(formatReelTimeRange(65, 130)).toBe('1:05 - 2:10');

    const captionItem = {
      startSeconds: 10,
      clipEndSeconds: 40,
      speakerLabel: 'Chi Lan',
      quote: 'Fallback quote',
      captionSegments: [
        { startSeconds: 10, endSeconds: 15, speakerLabel: 'Chi Lan', text: 'Dong 1' },
        { startSeconds: 18, endSeconds: 25, speakerLabel: 'Anh Minh', text: 'Dong 2' },
      ],
    };
    expect(findReelCaptionLine(captionItem, 19)).toEqual({
      speakerLabel: 'Anh Minh',
      text: 'Dong 2',
    });
    // Short pause gap between captions holds the most recently started segment instead of jumping to line 1.
    expect(findReelCaptionLine(captionItem, 16.5)).toEqual({
      speakerLabel: 'Chi Lan',
      text: 'Dong 1',
    });
    // Uncapped clip (< 20 lines) holds its last supplied caption through clipEndSeconds (including zero-duration imports).
    expect(findReelCaptionLine(captionItem, 30)).toEqual({
      speakerLabel: 'Anh Minh',
      text: 'Dong 2',
    });
    expect(
      findReelCaptionLine(
        {
          startSeconds: 20,
          clipEndSeconds: 35,
          speakerLabel: 'Chi Lan',
          quote: 'Zero duration line',
          captionSegments: [{ startSeconds: 20, endSeconds: 20, speakerLabel: 'Chi Lan', text: 'Zero duration line' }],
        },
        27,
      ),
    ).toEqual({
      speakerLabel: 'Chi Lan',
      text: 'Zero duration line',
    });

    // Server-capped highlight (>= 20 captions) clears past maxEnd instead of holding stale text or jumping back to line 1.
    const cappedCaptions = Array.from({ length: HIGHLIGHT_REEL_CAPTIONS_MAX }, (_, idx) => ({
      startSeconds: idx * 5,
      endSeconds: idx * 5 + 4,
      speakerLabel: 'Chi Lan',
      text: `Dong ${idx + 1}`,
    }));
    expect(
      findReelCaptionLine(
        {
          startSeconds: 0,
          clipEndSeconds: 150,
          speakerLabel: 'Chi Lan',
          quote: 'Capped quote',
          captionSegments: cappedCaptions,
        },
        120,
      ),
    ).toBeNull();

    // Falls back to quote when captionSegments is empty.
    const fallback = findReelCaptionLine(
      {
        startSeconds: 10,
        clipEndSeconds: 25,
        speakerLabel: 'Chi Lan',
        quote: 'Quote only',
        captionSegments: [],
      },
      12,
    );
    expect(fallback).toEqual({
      speakerLabel: 'Chi Lan',
      text: 'Quote only',
    });
  });

  it('provides complete VI/EN copy without em dashes', () => {
    expect(resolveReelLocale('en-US')).toBe('en');
    expect(resolveReelLocale('en')).toBe('en');
    expect(resolveReelLocale('vi-VN')).toBe('vi');
    expect(resolveReelLocale(undefined)).toBe('vi');

    for (const locale of ['vi', 'en'] as const) {
      const copy = getMeetingReelCopy(locale);
      expect(copy).toBe(MEETING_REEL_COPY[locale]);
      for (const value of Object.values(copy)) {
        const rendered = typeof value === 'function' ? value(1, 3) : value;
        expect(rendered).not.toContain('\u2014');
      }
    }
  });
});
