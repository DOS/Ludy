// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Mobile Meetings D-041 fixes (#9485, Refs #9464, #9459):
// SpeakerRenameModal close on revocation, AskVyMeetingCard reset on transcript change,
// deferred citation jump / reload guidance on audio-less meetings, VoiceOver Pressable separation,
// and transcript-search cache update/invalidation on speaker rename.
import { QueryClient, type InfiniteData } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import {
  buildTranscriptContentSignature,
  resolveCitationJumpAction,
  shouldResetAskVyForTranscriptChange,
  updateTranscriptSearchSpeakerCache,
  type MeetingSearchResult,
  type MeetingTranscript,
} from '../src/screens/meetings/model.ts';
import { SERVER } from './helpers.ts';

const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = 'user-1';
const USER_2 = 'user-2';
const MEETING_1 = '00000000-0000-4000-8000-000000000101';
const MEETING_2 = '00000000-0000-4000-8000-000000000102';
const SEG_1 = '00000000-0000-4000-8000-000000000a01';
const SEG_2 = '00000000-0000-4000-8000-000000000a02';

function makeTranscript(over: Partial<MeetingTranscript> = {}): MeetingTranscript {
  return {
    meetingId: MEETING_1,
    isRecorder: true,
    stage: 'draft',
    segments: [
      {
        id: SEG_1,
        startSeconds: 12,
        endSeconds: 20,
        speakerLabel: 'Người nói 1',
        text: 'Số điện thoại liên hệ 0901234567.',
        stage: 'draft',
        corrected: false,
        source: 'ludy',
      },
      {
        id: SEG_2,
        startSeconds: 30,
        endSeconds: 42,
        speakerLabel: 'Người nói 2',
        text: 'Chốt giá 15 triệu đồng.',
        stage: 'draft',
        corrected: false,
        source: 'ludy',
      },
    ],
    ...over,
  };
}

describe('Mobile Meetings D-041 regressions (#9485)', () => {
  it('detects transcript content changes (redaction, speaker rename, stage) while preserving initial load ask requests', () => {
    const sigNone = buildTranscriptContentSignature(null);
    expect(sigNone).toBe('none');

    const baseTranscript = makeTranscript();
    const sigBase = buildTranscriptContentSignature(baseTranscript);
    expect(sigBase).not.toBe('none');

    // Initial transcript load ('none' -> loaded) does not cancel an in-flight Ask submitted early.
    expect(shouldResetAskVyForTranscriptChange(sigNone, sigBase)).toBe(false);
    expect(shouldResetAskVyForTranscriptChange(undefined, sigBase)).toBe(false);
    expect(shouldResetAskVyForTranscriptChange(sigBase, sigBase)).toBe(false);

    // Speaker rename changes signature and triggers AskVy reset.
    const renamedTranscript = makeTranscript({
      segments: baseTranscript.segments.map((seg) =>
        seg.speakerLabel === 'Người nói 1' ? { ...seg, speakerLabel: 'Chị Lan', corrected: true } : seg,
      ),
    });
    const sigRenamed = buildTranscriptContentSignature(renamedTranscript);
    expect(sigRenamed).not.toBe(sigBase);
    expect(shouldResetAskVyForTranscriptChange(sigBase, sigRenamed)).toBe(true);

    // Redaction on refresh changes signature and triggers AskVy reset.
    const redactedTranscript = makeTranscript({
      segments: baseTranscript.segments.map((seg) =>
        seg.id === SEG_1 ? { ...seg, text: 'Số điện thoại liên hệ [đã ẩn].' } : seg,
      ),
    });
    const sigRedacted = buildTranscriptContentSignature(redactedTranscript);
    expect(sigRedacted).not.toBe(sigBase);
    expect(shouldResetAskVyForTranscriptChange(sigBase, sigRedacted)).toBe(true);

    // Stage transition or cleared transcript also triggers AskVy reset.
    const publishedSig = buildTranscriptContentSignature(makeTranscript({ stage: 'published' }));
    expect(shouldResetAskVyForTranscriptChange(sigBase, publishedSig)).toBe(true);
    expect(shouldResetAskVyForTranscriptChange(sigBase, 'none')).toBe(true);
  });

  it('defers citation jump while transcript loads on audio-less meetings and returns reload guidance on unavailable states', () => {
    const segments = makeTranscript().segments;

    expect(
      resolveCitationJumpAction({
        segments,
        citation: { segmentId: SEG_2, startSeconds: 30 },
        isTranscriptLoading: false,
        isTranscriptError: false,
        isOffline: false,
      }),
    ).toEqual({
      kind: 'jump',
      target: { segmentId: SEG_2, isExactSegment: true, seekSeconds: 30 },
    });

    // Transcript still loading: defer jump instead of dropping tap.
    expect(
      resolveCitationJumpAction({
        segments: [],
        citation: { segmentId: SEG_1, startSeconds: 12 },
        isTranscriptLoading: true,
        isTranscriptError: false,
        isOffline: false,
      }),
    ).toEqual({
      kind: 'defer',
      seekSeconds: 12,
    });

    // Transcript error / offline / empty: return unavailable reason for reload guidance.
    expect(
      resolveCitationJumpAction({
        segments: [],
        citation: { segmentId: SEG_1, startSeconds: 12 },
        isTranscriptLoading: false,
        isTranscriptError: true,
        isOffline: false,
      }),
    ).toEqual({
      kind: 'unavailable',
      reason: 'error',
      seekSeconds: 12,
    });

    expect(
      resolveCitationJumpAction({
        segments: [],
        citation: { segmentId: SEG_1, startSeconds: -3 },
        isTranscriptLoading: true,
        isTranscriptError: false,
        isOffline: true,
      }),
    ).toEqual({
      kind: 'unavailable',
      reason: 'offline',
      seekSeconds: 0,
    });

    expect(
      resolveCitationJumpAction({
        segments: [],
        citation: { segmentId: SEG_1, startSeconds: 12 },
        isTranscriptLoading: false,
        isTranscriptError: false,
        isOffline: false,
      }),
    ).toEqual({
      kind: 'unavailable',
      reason: 'empty',
      seekSeconds: 12,
    });
  });

  it('updates cached transcript-search hits for the active session/org only after speaker rename', () => {
    const qc = new QueryClient();
    const user1SearchKey = ['meetings', 'transcript-search', SERVER, ORG_A, USER_1, 'báo giá'] as const;
    const user2SearchKey = ['meetings', 'transcript-search', SERVER, ORG_A, USER_2, 'báo giá'] as const;
    const otherOrgSearchKey = ['meetings', 'transcript-search', SERVER, ORG_B, USER_1, 'báo giá'] as const;

    const makePages = (): InfiniteData<MeetingSearchResult> => ({
      pageParams: [0, 20],
      pages: [
        {
          hasMore: true,
          capped: false,
          hits: [
            {
              meetingId: MEETING_1,
              meetingTitle: 'Họp tuần',
              heldAt: '2026-12-16T02:00:00.000Z',
              segmentId: SEG_1,
              startSeconds: 12,
              speakerLabel: 'Người nói 1',
              text: 'Gửi báo giá.',
              stage: 'draft',
            },
            {
              meetingId: MEETING_1,
              meetingTitle: 'Họp tuần',
              heldAt: '2026-12-16T02:00:00.000Z',
              segmentId: SEG_2,
              startSeconds: 30,
              speakerLabel: 'Người nói 1',
              text: 'Bản đã chia sẻ.',
              stage: 'published',
            },
          ],
        },
        {
          hasMore: false,
          capped: false,
          hits: [
            {
              meetingId: MEETING_2,
              meetingTitle: 'Họp khác',
              heldAt: '2026-12-16T03:00:00.000Z',
              segmentId: '00000000-0000-4000-8000-000000000a09',
              startSeconds: 5,
              speakerLabel: 'Người nói 1',
              text: 'Báo giá tháng 12.',
              stage: 'draft',
            },
          ],
        },
      ],
    });

    qc.setQueryData(user1SearchKey, makePages());
    qc.setQueryData(user2SearchKey, makePages());
    qc.setQueryData(otherOrgSearchKey, makePages());

    updateTranscriptSearchSpeakerCache(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      meetingId: MEETING_1,
      oldLabel: 'Người nói 1',
      newName: 'Chị Lan',
    });

    const updatedUser1 = qc.getQueryData<InfiniteData<MeetingSearchResult>>(user1SearchKey)!;
    // Draft hit in MEETING_1 updated; published hit in MEETING_1 and draft hit in MEETING_2 unchanged.
    expect(updatedUser1.pages[0]?.hits[0]?.speakerLabel).toBe('Chị Lan');
    expect(updatedUser1.pages[0]?.hits[1]?.speakerLabel).toBe('Người nói 1');
    expect(updatedUser1.pages[1]?.hits[0]?.speakerLabel).toBe('Người nói 1');

    // Other user session and other org caches remain untouched.
    expect(qc.getQueryData<InfiniteData<MeetingSearchResult>>(user2SearchKey)?.pages[0]?.hits[0]?.speakerLabel).toBe(
      'Người nói 1',
    );
    expect(qc.getQueryData<InfiniteData<MeetingSearchResult>>(otherOrgSearchKey)?.pages[0]?.hits[0]?.speakerLabel).toBe(
      'Người nói 1',
    );
  });

  it('wires revocation modal close, AskVy invalidation, deferred jump, VoiceOver separation, and search cache refresh in components', () => {
    const mobileRoot = join(import.meta.dirname, '..');
    const meetingsDir = join(mobileRoot, 'src', 'screens', 'meetings');
    const detailSource = readFileSync(join(meetingsDir, 'MeetingDetailScreen.tsx'), 'utf8');
    const askCardSource = readFileSync(join(meetingsDir, 'AskVyMeetingCard.tsx'), 'utf8');
    const renameModalSource = readFileSync(join(meetingsDir, 'SpeakerRenameModal.tsx'), 'utf8');

    // 1. SpeakerRenameModal closes and clears renameTargetLabel on access revocation.
    expect(detailSource).toContain('const accessRevoked = isModuleDisabled || isNotFound || isAuthError;');
    expect(detailSource).toContain('if (effectiveReadOnly || accessRevoked || !canRenameDraftSpeakers)');
    expect(detailSource).toContain('visible={renameTargetLabel !== null && canRenameDraftSpeakers && !accessRevoked}');
    expect(renameModalSource).toContain('onCloseRef.current()');

    // 2. AskVyMeetingCard clears cached answers and cancels in-flight asks when transcript content changes.
    expect(detailSource).toContain('transcriptSignature={transcriptSignature}');
    expect(askCardSource).toContain('shouldResetAskVyForTranscriptChange');
    expect(askCardSource).toContain('clearAnswersAndInFlight');

    // 3. Deferred citation jump & reload guidance wired on MeetingDetailScreen + AskVyMeetingCard.
    expect(detailSource).toContain('resolveCitationJumpAction');
    expect(detailSource).toContain('pendingCitation');
    expect(detailSource).toContain('citationNotice={citationNotice}');
    expect(detailSource).toContain('onRetryTranscript');
    expect(askCardSource).toContain('meetings.detail.ask.citationLoadingTranscript');
    expect(askCardSource).toContain('meetings.detail.ask.reloadTranscript');

    // 4. VoiceOver separation: segment card View must NOT have accessible={isFocused} wrapping speaker Pressable.
    const rowStart = detailSource.indexOf('<View\n                      key={segment.id}');
    const speakerPressableStart = detailSource.indexOf('t(\'meetings.detail.speaker.tapToRenameA11y\'');
    expect(rowStart).toBeGreaterThan(-1);
    expect(speakerPressableStart).toBeGreaterThan(rowStart);
    const beforeSpeakerPressable = detailSource.slice(rowStart, speakerPressableStart);
    expect(beforeSpeakerPressable).not.toContain('accessible={isFocused}');
    expect(beforeSpeakerPressable).not.toContain('accessible={true}');
    // Focused search match accessibilityLabel still exists on the text-only View after speaker Pressable.
    const rowEnd = detailSource.indexOf('</View>\n                  );', speakerPressableStart);
    const afterSpeakerPressable = detailSource.slice(speakerPressableStart, rowEnd);
    expect(afterSpeakerPressable).toContain('accessible={isFocused}');

    // 5. Transcript search cache updated + invalidated after speaker rename for active session/org.
    expect(detailSource).toContain('updateTranscriptSearchSpeakerCache');
    expect(detailSource).toContain("['meetings', 'transcript-search', serverUrl, orgSlug, userId ?? '']");

    // 6. New mobile i18n strings obey <= 140 chars and no em/en dashes.
    const newKeys = [
      'meetings.detail.ask.citationLoadingTranscript',
      'meetings.detail.ask.citationTranscriptOffline',
      'meetings.detail.ask.citationTranscriptError',
      'meetings.detail.ask.citationTranscriptEmpty',
      'meetings.detail.ask.reloadTranscript',
    ] as const;
    for (const locale of ['vi', 'en'] as const) {
      for (const key of newKeys) {
        const text = MESSAGES[locale][key];
        expect(text.trim().length, `${locale}.${key}`).toBeGreaterThan(0);
        expect(text.length, `${locale}.${key}`).toBeLessThanOrEqual(140);
        expect(text, `${locale}.${key}`).not.toMatch(/[—–]/);
      }
    }
  });
});
