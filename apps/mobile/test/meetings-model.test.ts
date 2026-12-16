// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CLOUD_API_ORIGIN, CLOUD_APP_ORIGIN, serverPolicy } from '../src/config.ts';
import { createSharePort } from '../src/platform/share.ts';
import {
  agendaJoinHostLabel,
  areMeetingTemplatesEqual,
  ASK_QUESTION_MAX,
  ASK_QUESTION_MIN,
  audioErrorMessageKey,
  buildMeetingListInput,
  buildMeetingsListWebPath,
  buildMeetingWebPath,
  buildMinutesShareUrl,
  buildOpenActionsInput,
  buildSaveSummaryPayload,
  buildSectionDraftValues,
  buildSpeakerSuggestionOptions,
  buildTranscriptSearchInput,
  buildTranscriptWindow,
  buildUpcomingPrepCards,
  canDismissOpenAction,
  canEditMeetingDraft,
  canManageMeetingMinutesLinks,
  canPublishMeetingDraft,
  canRenameMeetingSpeaker,
  canRunTranscriptSearch,
  canShowMeetingAskVy,
  canShowMeetingAudioPlayer,
  cleanSpeakerDisplayName,
  collectDistinctSpeakerLabels,
  collectUnreadDraftReviewTargets,
  computeAudioProgressRatio,
  countSpeakerLines,
  createMeetingSearchDebouncer,
  findActiveSegmentIndex,
  findNearestTranscriptSegmentIndex,
  foldSearchWord,
  foldSpeakerName,
  formatActionItemDue,
  formatAskEstimateCost,
  formatMeetingDuration,
  formatPlaybackClock,
  formatPublishedMinutesForShare,
  formatTranscriptClock,
  isMeetingForbiddenError,
  isMeetingNotFoundError,
  isMeetingsModuleUnavailableError,
  mapAskBlockedReasonKey,
  mapAskErrorCodeKey,
  mapVySummaryErrorCode,
  mapVySummaryStatusReasonKey,
  MEETING_SEARCH_HITS_MAX,
  MEETING_SEARCH_MAX,
  MEETING_SEARCH_MIN,
  MEETING_SEARCH_PAGE_MAX,
  mergeMeetingPages,
  mergeOpenActionPages,
  mergeSearchHitPages,
  MINUTES_LINK_DAYS,
  MINUTES_LINK_STATES,
  MINUTES_LINKS_MAX,
  MINUTES_PAGE_PATH,
  MINUTES_TOKEN_PATTERN,
  minutesLinkStateLabelKey,
  nextMeetingCursor,
  nextOpenActionsOffset,
  nextTranscriptSearchOffset,
  normalizeDraftDecisions,
  normalizeMeetingAskQuestion,
  normalizeMeetingSearchQuery,
  normalizeSpeakerDisplayText,
  openActionTaskStatusLabelKey,
  parseSummaryTextToSections,
  resolveActionItemAcceptState,
  resolveAskVyAvailability,
  resolveCitedSegmentTarget,
  resolveFocusedSegmentId,
  resolveMeetingMinutesView,
  resolveMeetingTemplateSections,
  resolveMinutesLinkPermissions,
  resolveOpenActionAcceptState,
  RESULT_DECISION_MAX,
  RESULT_DECISIONS_MAX,
  RESULT_SUMMARY_MAX,
  safeMeetingErrorKey,
  sanitizeAgendaNext,
  sanitizeAgendaPrep,
  SECTION_TEXT_MAX,
  seekSecondsFromAccessibilityAction,
  seekSecondsFromTrackTap,
  selectCleanActionItems,
  shouldAutoCopyVySummary,
  splitMatchedSnippetParts,
  TRANSCRIPT_SPEAKER_MAX,
  validateMeetingAskQuestion,
  validateSpeakerRenameInput,
  type ChartPosition,
  type MeetingActionItem,
  type MeetingListItem,
  type MeetingResults,
  type MeetingSearchHit,
  type MeetingTranscriptSegment,
  type MinutesLinkItem,
  type MinutesTemplateCopy,
  type OpenActionItemRow,
} from '../src/screens/meetings/model.ts';

const MEETING_1 = '00000000-0000-4000-8000-000000000101';
const MEETING_2 = '00000000-0000-4000-8000-000000000102';
const RESULT_1 = '00000000-0000-4000-8000-000000000201';
const RESULT_2 = '00000000-0000-4000-8000-000000000202';
const ITEM_1 = '00000000-0000-4000-8000-000000000301';
const ITEM_2 = '00000000-0000-4000-8000-000000000302';
const POS_1 = '00000000-0000-4000-8000-000000000401';
const POS_2 = '00000000-0000-4000-8000-000000000402';
const USER_1 = '00000000-0000-4000-8000-000000000501';

function makeMeeting(id: string, startedAt: string | null = '2026-12-01T08:00:00.000Z'): MeetingListItem {
  return {
    id,
    title: 'Họp giao ban đầu tuần',
    language: 'vi',
    visibility: 'attendees',
    status: 'completed',
    recorderUserId: USER_1,
    startedAt,
    endedAt: '2026-12-01T09:00:00.000Z',
    lengthSeconds: 3600,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: 'Phòng họp A',
    audioRetentionDate: '2026-12-31',
    textRetentionDate: null,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: true,
    platform: null,
    readersCount: 3,
    createdAt: '2026-12-01T07:55:00.000Z',
    updatedAt: '2026-12-01T09:05:00.000Z',
    labels: ['Giao ban'],
  };
}

function makeActionItem(overrides: Partial<MeetingActionItem> = {}): MeetingActionItem {
  return {
    id: ITEM_1,
    stage: 'published',
    status: 'suggested',
    title: 'Gửi báo giá cho khách hàng',
    who: 'Minh',
    whoUserId: USER_1,
    when: 'Thứ Sáu',
    whenDate: '2026-12-04',
    transcriptSeconds: 125,
    flags: [],
    tainted: false,
    taskId: null,
    positions: [{ id: POS_1, title: 'Trưởng nhóm kinh doanh' }],
    clean: true,
    suggestion: null,
    ...overrides,
  };
}

describe('meetings list helpers and URLs', () => {
  it('normalizes search queries and builds keyset cursor inputs safely', () => {
    expect(normalizeMeetingSearchQuery('  \u0000Họp   tuần\u0000 ')).toBe('Họp   tuần');
    expect(buildMeetingListInput()).toEqual({ limit: 20 });
    expect(buildMeetingListInput({ search: '  bán hàng  ', limit: 15 })).toEqual({
      limit: 15,
      search: 'bán hàng',
    });
    expect(
      buildMeetingListInput({
        afterStartedAt: '2026-12-01T08:00:00.000Z',
        afterId: MEETING_1,
      }),
    ).toEqual({
      limit: 20,
      afterStartedAt: '2026-12-01T08:00:00.000Z',
      afterId: MEETING_1,
    });
  });

  it('computes keyset cursor from last item and deduplicates pages', () => {
    const m1 = makeMeeting(MEETING_1, null);
    const m2 = makeMeeting(MEETING_2, '2026-12-01T10:00:00.000Z');
    expect(nextMeetingCursor([])).toBeNull();
    expect(nextMeetingCursor([m1])).toEqual({
      afterStartedAt: '2026-12-01T07:55:00.000Z',
      afterId: MEETING_1,
    });
    expect(nextMeetingCursor([m1, m2])).toEqual({
      afterStartedAt: '2026-12-01T10:00:00.000Z',
      afterId: MEETING_2,
    });
    expect(mergeMeetingPages([[m1], [m1, m2]]).map((m) => m.id)).toEqual([MEETING_1, MEETING_2]);
  });

  it('builds safe relative web paths only for valid meeting UUIDs', () => {
    expect(buildMeetingsListWebPath()).toBe('/meetings');
    expect(buildMeetingWebPath(MEETING_1)).toBe(`/meetings/${MEETING_1}`);
    expect(buildMeetingWebPath('../other')).toBeNull();
    expect(buildMeetingWebPath(null)).toBeNull();
  });
});

describe('meeting formatting helpers', () => {
  it('formats durations, transcript clocks, and action-item due dates', () => {
    expect(formatMeetingDuration(null, 'vi')).toBeNull();
    expect(formatMeetingDuration(0, 'vi')).toBeNull();
    expect(formatMeetingDuration(45, 'vi')).toBe('45 giây');
    expect(formatMeetingDuration(45, 'en')).toBe('45s');
    expect(formatMeetingDuration(1500, 'vi')).toBe('25 phút');
    expect(formatMeetingDuration(5400, 'vi')).toBe('1 giờ 30 phút');
    expect(formatMeetingDuration(5400, 'en')).toBe('1h 30m');

    expect(formatTranscriptClock(null)).toBeNull();
    expect(formatTranscriptClock(125)).toBe('02:05');
    expect(formatTranscriptClock(3665)).toBe('1:01:05');

    expect(formatActionItemDue(makeActionItem({ whenDate: '2026-12-04', when: 'Thứ 6' }), 'vi')).toBe('04/12/2026');
    expect(formatActionItemDue(makeActionItem({ whenDate: null, when: 'Cuối tuần' }), 'vi')).toBe('Cuối tuần');
    expect(formatActionItemDue(makeActionItem({ whenDate: null, when: '   ' }), 'vi')).toBeNull();
  });
});

describe('resolveMeetingMinutesView', () => {
  it('renders published minutes with AI off and flags unpublished state gracefully', () => {
    const emptyView = resolveMeetingMinutesView(null, { aiEnabled: false });
    expect(emptyView.hasPublished).toBe(false);
    expect(emptyView.unpublishedNotice).toBe(true);
    expect(emptyView.aiOffNotice).toBe(true);

    const results: MeetingResults = {
      meetingId: MEETING_1,
      isRecorder: false,
      draft: null,
      published: {
        id: RESULT_1,
        feature: 'manual',
        stage: 'published',
        summary: '  Đã chốt kế hoạch tháng 12.  ',
        decisions: ['Chốt ngân sách quý 4', '  '],
        tainted: false,
      },
      items: [makeActionItem()],
      transcriptDraft: 0,
      transcriptUnread: 0,
      transcriptUnreadKey: '',
    };

    const view = resolveMeetingMinutesView(results, { aiEnabled: false });
    expect(view.hasPublished).toBe(true);
    expect(view.publishedSummary).toBe('Đã chốt kế hoạch tháng 12.');
    expect(view.publishedDecisions).toEqual(['Chốt ngân sách quý 4']);
    expect(view.publishedTainted).toBe(false);
    expect(view.unpublishedNotice).toBe(false);
    expect(view.aiOffNotice).toBe(true);
    expect(view.publishedItems).toHaveLength(1);
    expect(view.draftItems).toHaveLength(0);
  });

  it('exposes recorder tainted draft notice while hiding drafts from non-recorders', () => {
    const results: MeetingResults = {
      meetingId: MEETING_1,
      isRecorder: true,
      draft: {
        id: RESULT_2,
        feature: 'meetings.summary',
        stage: 'draft',
        summary: 'Tóm tắt do Vy gợi ý',
        decisions: ['Chốt tiến độ'],
        tainted: true,
      },
      published: null,
      items: [makeActionItem({ id: ITEM_2, stage: 'draft', tainted: true })],
      transcriptDraft: 2,
      transcriptUnread: 1,
      transcriptUnreadKey: 'key-1',
    };

    const recorderView = resolveMeetingMinutesView(results, { aiEnabled: true });
    expect(recorderView.hasPublished).toBe(false);
    expect(recorderView.unpublishedNotice).toBe(true);
    expect(recorderView.hasDraft).toBe(true);
    expect(recorderView.draftTainted).toBe(true);
    expect(recorderView.draftItems).toHaveLength(1);
    expect(recorderView.aiOffNotice).toBe(false);

    const readerView = resolveMeetingMinutesView({ ...results, isRecorder: false }, { aiEnabled: true });
    expect(readerView.hasDraft).toBe(false);
    expect(readerView.draftTainted).toBe(false);
    expect(readerView.draftItems).toHaveLength(0);
  });
});

describe('resolveActionItemAcceptState', () => {
  const chartPositions: ChartPosition[] = [
    { id: POS_1, title: 'Trưởng nhóm kinh doanh', module: 'crm', roleKey: 'sales', status: 'active', reportsTo: null, holder: null, jobDescription: {}, leScope: ['*'] },
    { id: POS_2, title: 'Kế toán viên', module: 'finance', roleKey: 'accountant', status: 'active', reportsTo: null, holder: null, jobDescription: {}, leScope: ['*'] },
  ];

  it('preselects a seat ONLY when the matched person holds exactly one seat', () => {
    const oneSeat = resolveActionItemAcceptState(makeActionItem(), { role: 'member', chartPositions });
    expect(oneSeat.preselectedSeatId).toBe(POS_1);
    expect(oneSeat.requiresSeatChoice).toBe(false);
    expect(oneSeat.canAcceptRole).toBe(true);

    const twoSeats = resolveActionItemAcceptState(
      makeActionItem({
        positions: [
          { id: POS_1, title: 'Trưởng nhóm kinh doanh' },
          { id: POS_2, title: 'Kế toán viên' },
        ],
      }),
      { role: 'member', chartPositions },
    );
    expect(twoSeats.preselectedSeatId).toBeNull();
    expect(twoSeats.requiresSeatChoice).toBe(true);
    expect(twoSeats.selectableSeats.map((s) => s.id)).toEqual([POS_1, POS_2]);

    const zeroSeats = resolveActionItemAcceptState(
      makeActionItem({ whoUserId: null, positions: [], suggestion: null }),
      { role: 'member', chartPositions },
    );
    expect(zeroSeats.preselectedSeatId).toBeNull();
    expect(zeroSeats.requiresSeatChoice).toBe(true);
    expect(zeroSeats.selectableSeats.map((s) => s.id)).toEqual([POS_1, POS_2]);
  });

  it('blocks viewer acceptance and marks tainted/flagged items for review', () => {
    const viewerState = resolveActionItemAcceptState(
      makeActionItem({ tainted: true, flags: ['contact_in_title'] }),
      { role: 'viewer', chartPositions },
    );
    expect(viewerState.canAcceptRole).toBe(false);
    expect(viewerState.needsTaintReview).toBe(true);
  });
});

describe('error classification and safe error keys', () => {
  it('distinguishes module-disabled, not-found, forbidden, and safe mapped keys', () => {
    expect(
      isMeetingsModuleUnavailableError(Object.assign(new Error('Mô-đun Cuộc họp chưa được bật'), { status: 404 })),
    ).toBe(true);
    expect(isMeetingNotFoundError(Object.assign(new Error('Meeting not found'), { code: 'MEETING_NOT_FOUND', status: 404 }))).toBe(
      true,
    );
    expect(isMeetingForbiddenError(Object.assign(new Error('Forbidden'), { code: 'FORBIDDEN', status: 403 }))).toBe(true);
    expect(safeMeetingErrorKey('offline')).toBe('meetings.detail.offlineReadOnly');
    expect(safeMeetingErrorKey('viewer')).toBe('meetings.detail.viewerReadOnly');
    expect(safeMeetingErrorKey('module-disabled')).toBe('meetings.moduleDisabled');
    expect(safeMeetingErrorKey('not-found')).toBe('meetings.detail.error.notFound');
    expect(safeMeetingErrorKey('already-accepted')).toBe('meetings.detail.alreadyAccepted');
    expect(safeMeetingErrorKey('already-dismissed')).toBe('meetings.openActions.alreadyDismissed');
    expect(safeMeetingErrorKey('stale')).toBe('meetings.detail.error.stale');
    expect(safeMeetingErrorKey('invalid-input')).toBe('meetings.detail.error.invalidInput');
    expect(safeMeetingErrorKey('rate-limited')).toBe('meetings.detail.error.rateLimited');
    expect(safeMeetingErrorKey('kernel-step-up')).toBe('stepUp.kernel');
    expect(safeMeetingErrorKey('auth')).toBe('meetings.detail.error.forbidden');
    expect(safeMeetingErrorKey('refused')).toBe('meetings.detail.error.refused');
  });
});

describe('meetings screens wiring and regression guards', () => {
  const mobileRoot = join(import.meta.dirname, '..');
  const listSource = readFileSync(join(mobileRoot, 'src', 'screens', 'meetings', 'MeetingsListScreen.tsx'), 'utf8');
  const detailSource = readFileSync(join(mobileRoot, 'src', 'screens', 'meetings', 'MeetingDetailScreen.tsx'), 'utf8');
  const prepSource = readFileSync(join(mobileRoot, 'src', 'screens', 'meetings', 'PreMeetingPrepCard.tsx'), 'utf8');
  const openActionsSource = readFileSync(join(mobileRoot, 'src', 'screens', 'meetings', 'OpenActionsView.tsx'), 'utf8');
  const screensSource = readFileSync(join(mobileRoot, 'src', 'ui', 'screens.tsx'), 'utf8');

  it('uses undefined (never null) for FlatList ListEmptyComponent/ListFooterComponent and preserves deep-link selection', () => {
    const emptyBlock = listSource.slice(listSource.indexOf('ListEmptyComponent={'), listSource.indexOf('ListFooterComponent={'));
    const footerBlock = listSource.slice(listSource.indexOf('ListFooterComponent={'), listSource.indexOf('renderItem={'));
    expect(emptyBlock).toContain(': undefined');
    expect(emptyBlock).not.toMatch(/:\s*null\s*\}/);
    expect(footerBlock).toContain(': undefined');
    expect(footerBlock).not.toMatch(/:\s*null\s*\}/);
    expect(listSource).toContain('}, [serverUrl, orgSlug, userId]);');
    expect(listSource).not.toContain('}, [serverUrl, orgSlug, userId, initialMeetingId]);');
    expect(listSource).toContain("t('meetings.error.forbidden')");
    expect(screensSource).toContain('handleInitialMeetingConsumed = useCallback');
  });

  it('guards action-item acceptance with a synchronous ref lock and handles auth/results/error states safely', () => {
    expect(detailSource).toContain('acceptingItemRef = useRef<string | null>(null)');
    expect(detailSource).toContain('if (acceptingItemRef.current !== null) return;');
    expect(detailSource).toContain('liveData ? liveData.results : (cachedDetail?.results ?? null)');
    expect(detailSource).toContain('!detailQuery.isPending && !detailQuery.isError && !isOffline');
    expect(detailSource).toContain('isAuthError');
    expect(detailSource).toContain('formatPublishedMinutesForShare');
    expect(detailSource).toContain('meetings.detail.shareExternalNotice');
    expect(detailSource).toContain('Alert.alert(');
    expect(detailSource).toContain('acceptCleanMeetingActionItems');
  });

  it('formats ONLY published minutes for copy/share (never drafts, transcripts, audio, or attendee contacts) and selects clean action items', () => {
    const unpublished: MeetingResults = {
      meetingId: MEETING_1,
      isRecorder: true,
      draft: {
        id: RESULT_2,
        feature: 'meetings.summary',
        stage: 'draft',
        summary: 'SECRET DRAFT SUMMARY',
        decisions: ['SECRET DRAFT DECISION'],
        tainted: true,
      },
      published: null,
      items: [makeActionItem({ id: ITEM_2, stage: 'draft', title: 'SECRET DRAFT ITEM' })],
      transcriptDraft: 5,
      transcriptUnread: 5,
      transcriptUnreadKey: 'key-1',
    };
    expect(
      formatPublishedMinutesForShare({
        title: 'Họp tuần',
        heldAtLabel: '01/12/2026',
        results: unpublished,
        locale: 'vi',
      }),
    ).toBeNull();

    const mixed: MeetingResults = {
      ...unpublished,
      published: {
        id: RESULT_1,
        feature: 'manual',
        stage: 'published',
        summary: 'Đã thống nhất kế hoạch tháng 12.',
        decisions: ['Chốt lịch giao hàng'],
        tainted: false,
      },
      items: [
        makeActionItem({
          id: ITEM_1,
          stage: 'published',
          title: 'Gửi hợp đồng',
          who: 'minh@example.com',
          whenDate: '2026-12-04',
        }),
        makeActionItem({
          id: ITEM_2,
          stage: 'draft',
          title: 'SECRET DRAFT ITEM',
          who: '0901234567',
        }),
      ],
    };

    const shared = formatPublishedMinutesForShare({
      title: 'Họp kế hoạch',
      heldAtLabel: '01/12/2026 08:00',
      results: mixed,
      locale: 'vi',
    });
    expect(shared).not.toBeNull();
    expect(shared).toContain('Họp kế hoạch');
    expect(shared).toContain('Đã thống nhất kế hoạch tháng 12.');
    expect(shared).toContain('- Chốt lịch giao hàng');
    expect(shared).toContain('- Gửi hợp đồng (04/12/2026)');
    expect(shared).not.toContain('SECRET DRAFT');
    expect(shared).not.toContain('minh@example.com');
    expect(shared).not.toContain('0901234567');

    expect(
      selectCleanActionItems([
        makeActionItem({ id: ITEM_1, status: 'suggested', clean: true }),
        makeActionItem({ id: ITEM_2, status: 'accepted', clean: true }),
        makeActionItem({ id: '00000000-0000-4000-8000-000000000303', status: 'suggested', clean: false }),
      ]).map((i) => i.id),
    ).toEqual([ITEM_1]);
  });

  it('handles copy and native share ports safely including dismissal and unavailable states', async () => {
    const copied: string[] = [];
    const shared: Array<{ title?: string; message: string }> = [];
    const port = createSharePort({
      setClipboardString: (txt) => {
        copied.push(txt);
      },
      openShareSheet: async (content) => {
        shared.push(content);
        return { action: 'sharedAction' };
      },
    });
    expect(await port.copyText('Biên bản')).toBe(true);
    expect(copied).toEqual(['Biên bản']);
    expect(await port.shareText({ title: 'Họp', message: 'Biên bản' })).toBe('shared');
    expect(shared).toEqual([{ title: 'Họp', message: 'Biên bản' }]);

    const dismissedPort = createSharePort({
      openShareSheet: async () => ({ action: 'dismissedAction' }),
    });
    expect(await dismissedPort.shareText({ message: 'Biên bản' })).toBe('dismissed');
    expect(await dismissedPort.copyText('Biên bản')).toBe(false);
  });

  it('wires PreMeetingPrepCard and OpenActionsView safely with expandable cards, confirmation dismiss, and AI-off parity', () => {
    expect(listSource).toContain('loadAgendaPrep');
    expect(listSource).toContain('PreMeetingPrepCard');
    expect(listSource).toContain('OpenActionsView');
    expect(listSource).toContain("t('meetings.tabs.list')");
    expect(listSource).toContain("t('meetings.tabs.openActions')");

    expect(prepSource).not.toContain('aiEnabled');
    expect(prepSource).toContain('accessibilityState={{ expanded: isExpanded }}');
    expect(prepSource).toContain('minHeight: 48');
    expect(prepSource).toContain("t('meetings.prep.calendarDisabled')");
    expect(prepSource).toContain("t('meetings.prep.emptyTitle')");
    expect(prepSource).toContain("t('meetings.prep.error')");

    const openEmpty = openActionsSource.slice(
      openActionsSource.indexOf('ListEmptyComponent={'),
      openActionsSource.indexOf('ListFooterComponent={'),
    );
    const openFooter = openActionsSource.slice(
      openActionsSource.indexOf('ListFooterComponent={'),
      openActionsSource.indexOf('renderItem={'),
    );
    expect(openEmpty).toContain(': undefined');
    expect(openEmpty).not.toMatch(/:\s*null\s*\}/);
    expect(openFooter).toContain(': undefined');
    expect(openFooter).not.toMatch(/:\s*null\s*\}/);
    expect(openActionsSource).toContain('actingItemRef = useRef<string | null>(null)');
    expect(openActionsSource).toContain('isSameTenantEpoch');
    expect(openActionsSource).toContain('invalidateRowQueries');
    expect(openActionsSource).toContain('minWidth: 48');
    expect(openActionsSource).toContain('Alert.alert(');
    expect(openActionsSource).toContain('canDismissOpenAction');
    expect(openActionsSource).toContain('acceptOpenActionItem');
    expect(openActionsSource).toContain('dismissMeetingActionItem');
    expect(openActionsSource).toContain("t('meetings.openActions.viewerReadOnly')");
  });
});

describe('Pre-Meeting Prep and Open Actions pure helpers (Slice 3d)', () => {
  const AGENDA_1 = '00000000-0000-4000-8000-000000000601';
  const AGENDA_2 = '00000000-0000-4000-8000-000000000602';

  function makeOpenRow(overrides: Partial<OpenActionItemRow> = {}): OpenActionItemRow {
    return {
      id: ITEM_1,
      meetingId: MEETING_1,
      meetingTitle: 'Họp giao ban tuần',
      heldAt: '2026-12-01T08:00:00.000Z',
      title: 'Gửi hợp đồng cho khách',
      who: 'An',
      whoUserId: USER_1,
      assigneeSeat: null,
      when: '05/12/2026',
      whenDate: '2026-12-05',
      overdue: false,
      assigned: false,
      taskStatus: null,
      flags: [],
      clean: true,
      links: [{ kind: 'party', id: RESULT_1, name: 'Khách hàng A' }],
      positions: [{ id: POS_1, title: 'Chuyên viên kinh doanh' }],
      isRecorder: true,
      ...overrides,
    };
  }

  it('recognizes video call hosts and sanitizes prep and next payloads safely', () => {
    expect(agendaJoinHostLabel('meet.google.com')).toBe('Google Meet');
    expect(agendaJoinHostLabel('us06web.zoom.us')).toBe('Zoom');
    expect(agendaJoinHostLabel('teams.microsoft.com')).toBe('Microsoft Teams');
    expect(agendaJoinHostLabel('teams.live.com')).toBe('Microsoft Teams');
    expect(agendaJoinHostLabel('evil.example.com')).toBeNull();
    expect(agendaJoinHostLabel(null)).toBeNull();

    expect(sanitizeAgendaPrep(null)).toBeNull();
    expect(sanitizeAgendaPrep({ enabled: true })).toBeNull();

    const parsedPrep = sanitizeAgendaPrep({
      enabled: true,
      items: [
        {
          agendaId: AGENDA_1.toUpperCase(),
          previousMeetingId: MEETING_1,
          previousMeetingTitle: 'Họp\u0007 tuần\n trước',
          previousMeetingDate: '2026-12-01T08:00:00.000Z',
          decisions: ['  Quyết\u0000 định 1 ', 'Quyết định 2', 'Quyết định 3', 'Quyết định 4'],
          openActions: [
            { title: '  Việc\n\u0008 mở 1  ', dueDate: '2026-12-10' },
            { title: '', dueDate: null },
            { title: 'Việc mở 2', dueDate: null },
            { title: 'Việc mở 3', dueDate: null },
            { title: 'Việc mở 4 bị cắt', dueDate: null },
          ],
        },
        // Duplicate agendaId is skipped, invalid item is skipped.
        {
          agendaId: AGENDA_1,
          previousMeetingId: MEETING_2,
          previousMeetingTitle: 'Duplicate',
          previousMeetingDate: '2026-12-02T08:00:00.000Z',
          decisions: ['Skip'],
          openActions: [],
        },
        {
          agendaId: 'not-a-uuid',
          previousMeetingId: MEETING_2,
          previousMeetingTitle: 'Invalid',
          previousMeetingDate: '2026-12-02T08:00:00.000Z',
          decisions: ['Skip'],
          openActions: [],
        },
      ],
    });
    expect(parsedPrep).toEqual({
      enabled: true,
      items: [
        {
          agendaId: AGENDA_1,
          previousMeetingId: MEETING_1,
          previousMeetingTitle: 'Họp tuần trước',
          previousMeetingDate: '2026-12-01T08:00:00.000Z',
          decisions: ['Quyết định 1', 'Quyết định 2', 'Quyết định 3'],
          openActions: [
            { title: 'Việc mở 1', dueDate: '2026-12-10' },
            { title: 'Việc mở 2', dueDate: null },
            { title: 'Việc mở 3', dueDate: null },
          ],
        },
      ],
    });

    const parsedNext = sanitizeAgendaNext({
      enabled: true,
      events: [
        {
          id: AGENDA_1,
          title: 'Họp\u0007 tuần sắp tới',
          startsAt: '2026-12-08T08:00:00.000Z',
          endsAt: '2026-12-08T09:00:00.000Z',
          joinHost: 'meet.google.com',
        },
        {
          id: AGENDA_2,
          title: 'Bad timestamp',
          startsAt: 'not-a-date',
          endsAt: '2026-12-08T09:00:00.000Z',
          joinHost: null,
        },
      ],
    });
    expect(parsedNext?.events).toHaveLength(1);

    const cards = buildUpcomingPrepCards(parsedPrep!, parsedNext);
    expect(cards).toEqual([
      {
        agendaId: AGENDA_1,
        upcomingTitle: 'Họp tuần sắp tới',
        upcomingStartsAt: '2026-12-08T08:00:00.000Z',
        upcomingEndsAt: '2026-12-08T09:00:00.000Z',
        upcomingPlatform: 'Google Meet',
        previousMeetingId: MEETING_1,
        previousMeetingTitle: 'Họp tuần trước',
        previousMeetingDate: '2026-12-01T08:00:00.000Z',
        decisions: ['Quyết định 1', 'Quyết định 2', 'Quyết định 3'],
        openActions: [
          { title: 'Việc mở 1', dueDate: '2026-12-10' },
          { title: 'Việc mở 2', dueDate: null },
          { title: 'Việc mở 3', dueDate: null },
        ],
      },
    ]);
    expect(buildUpcomingPrepCards({ enabled: false, items: parsedPrep!.items }, parsedNext)).toEqual([]);
  });

  it('builds Open Actions queries, deduplicates paginated rows, resolves seats safely, and enforces recorder-only dismiss rules', () => {
    expect(buildOpenActionsInput()).toEqual({ limit: 30 });
    expect(buildOpenActionsInput({ ownerScope: 'mine', limit: 25, offset: 30 })).toEqual({
      ownerScope: 'mine',
      limit: 25,
      offset: 30,
    });
    expect(buildOpenActionsInput({ limit: 999, offset: 5000 })).toEqual({ limit: 100, offset: 1000 });

    const r1 = makeOpenRow({ id: ITEM_1 });
    const r2 = makeOpenRow({ id: ITEM_2 });
    expect(mergeOpenActionPages([[r1, r2], [r2]]).map((r) => r.id)).toEqual([ITEM_1, ITEM_2]);

    expect(nextOpenActionsOffset(0, { rows: [r1, r2], hasMore: true })).toBe(2);
    expect(nextOpenActionsOffset(0, { rows: [r1, r2], hasMore: false })).toBeUndefined();
    expect(nextOpenActionsOffset(0, { rows: [], hasMore: true })).toBeUndefined();
    expect(nextOpenActionsOffset(1000, { rows: [r1], hasMore: true })).toBeUndefined();

    const chartPositions: ChartPosition[] = [
      { id: POS_1, title: 'Chuyên viên kinh doanh', module: 'crm', roleKey: 'sales', status: 'active', reportsTo: null, holder: null, jobDescription: {}, leScope: ['*'] },
      { id: POS_2, title: 'Kế toán trưởng', module: 'finance', roleKey: 'accountant', status: 'active', reportsTo: null, holder: null, jobDescription: {}, leScope: ['*'] },
    ];
    const oneSeat = resolveOpenActionAcceptState(makeOpenRow(), { role: 'member', chartPositions });
    expect(oneSeat.preselectedSeatId).toBe(POS_1);
    expect(oneSeat.requiresSeatChoice).toBe(false);

    const multiSeat = resolveOpenActionAcceptState(
      makeOpenRow({
        positions: [
          { id: POS_1, title: 'A' },
          { id: POS_2, title: 'B' },
        ],
        flags: ['asked_aloud'],
      }),
      { role: 'member', chartPositions },
    );
    expect(multiSeat.preselectedSeatId).toBeNull();
    expect(multiSeat.requiresSeatChoice).toBe(true);
    expect(multiSeat.needsTaintReview).toBe(true);

    const noOfferedSeat = resolveOpenActionAcceptState(
      makeOpenRow({ positions: [], assigneeSeat: null }),
      { role: 'member', chartPositions },
    );
    expect(noOfferedSeat.preselectedSeatId).toBeNull();
    expect(noOfferedSeat.selectableSeats.map((s) => s.id)).toEqual([POS_1, POS_2]);

    expect(canDismissOpenAction({ assigned: false, isRecorder: true }, 'member')).toBe(true);
    expect(canDismissOpenAction({ assigned: false, isRecorder: true }, 'viewer')).toBe(false);
    expect(canDismissOpenAction({ assigned: false, isRecorder: false }, 'admin')).toBe(false);
    expect(canDismissOpenAction({ assigned: true, isRecorder: true }, 'owner')).toBe(false);

    expect(openActionTaskStatusLabelKey('todo')).toBe('meetings.openActions.taskStatus.todo');
    expect(openActionTaskStatusLabelKey('in_progress')).toBe('meetings.openActions.taskStatus.in_progress');
    expect(openActionTaskStatusLabelKey('waiting')).toBe('meetings.openActions.taskStatus.waiting');
    expect(openActionTaskStatusLabelKey('in_review')).toBe('meetings.openActions.taskStatus.in_review');
  });
});

describe('Slice 3e transcript search, segment jump, and shareable minutes link helpers', () => {
  const SEG_1 = '00000000-0000-4000-8000-000000000701';
  const SEG_2 = '00000000-0000-4000-8000-000000000702';
  const LINK_1 = '00000000-0000-4000-8000-000000000801';
  const VALID_TOKEN = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_';

  function makeSegment(id: string, index: number): MeetingTranscriptSegment {
    return {
      id,
      startSeconds: index * 15,
      endSeconds: index * 15 + 12,
      speakerLabel: `Speaker ${index + 1}`,
      text: `Nội dung đoạn ${index + 1}`,
      stage: 'published',
      corrected: false,
      source: 'ludy',
    };
  }

  function makeSearchHit(overrides: Partial<MeetingSearchHit> = {}): MeetingSearchHit {
    return {
      meetingId: MEETING_1,
      meetingTitle: 'Họp khách hàng A',
      heldAt: '2026-12-10T09:00:00.000Z',
      segmentId: SEG_1,
      startSeconds: 125,
      speakerLabel: 'Lan',
      text: 'Thống nhất chiết khấu 5% cho đơn quý 1.',
      stage: 'published',
      ...overrides,
    };
  }

  function makeMinutesLink(overrides: Partial<MinutesLinkItem> = {}): MinutesLinkItem {
    return {
      id: LINK_1,
      state: 'live',
      createdAt: '2026-12-10T09:00:00.000Z',
      expiresAt: '2027-01-09T09:00:00.000Z',
      revokedAt: null,
      views: 2,
      firstViewedAt: '2026-12-10T10:00:00.000Z',
      ...overrides,
    };
  }

  it('normalizes transcript search queries without splitting surrogate pairs and clamps pagination safely', () => {
    expect(MEETING_SEARCH_MIN).toBe(2);
    expect(canRunTranscriptSearch('')).toBe(false);
    expect(canRunTranscriptSearch(' a \u0000 ')).toBe(false);
    expect(canRunTranscriptSearch('  ab ')).toBe(true);

    expect(buildTranscriptSearchInput({ q: '  a  ' })).toBeNull();
    expect(buildTranscriptSearchInput({ q: '  \u0000chiết khấu\u0000  ', limit: 99, offset: -5 })).toEqual({
      q: 'chiết khấu',
      limit: MEETING_SEARCH_PAGE_MAX,
      offset: 0,
    });

    const overMaxWithEmoji = `${'a'.repeat(MEETING_SEARCH_MAX - 1)}😀tail`;
    const normalizedEmoji = normalizeMeetingSearchQuery(overMaxWithEmoji);
    expect(normalizedEmoji.length).toBe(MEETING_SEARCH_MAX - 1);
    expect(normalizedEmoji).not.toMatch(/[\uD800-\uDFFF]/);

    // Debouncer preserves full 200 chars (unlike 100-char contact search), cancels superseded timers, and supports flush().
    let nextTimerId = 0;
    const timers = new Map<number, () => void>();
    const cleared: number[] = [];
    const debouncer = createMeetingSearchDebouncer(300, {
      setTimeout: (fn) => {
        nextTimerId += 1;
        timers.set(nextTimerId, fn);
        return nextTimerId as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (id) => {
        const key = id as unknown as number;
        cleared.push(key);
        timers.delete(key);
      },
    });
    const fired: string[] = [];
    const long200 = 'x'.repeat(200);
    debouncer.schedule('abc', (q) => fired.push(q));
    expect(debouncer.pending()).toBe(true);
    debouncer.schedule(`  ${long200}ignored  `, (q) => fired.push(q));
    expect(cleared).toEqual([1]);
    debouncer.flush();
    expect(debouncer.pending()).toBe(false);
    expect(fired).toEqual([long200]);
    debouncer.schedule('cancel me', (q) => fired.push(q));
    debouncer.cancel();
    expect(debouncer.pending()).toBe(false);
    expect(fired).toEqual([long200]);

    const hit1 = makeSearchHit({ segmentId: SEG_1 });
    const hit2 = makeSearchHit({ segmentId: SEG_2, meetingId: MEETING_2 });
    expect(mergeSearchHitPages([[hit1], [hit1, hit2]]).map((h) => h.segmentId)).toEqual([SEG_1, SEG_2]);

    expect(nextTranscriptSearchOffset(0, { hits: [hit1], hasMore: true, capped: false })).toBe(1);
    expect(nextTranscriptSearchOffset(0, { hits: [hit1], hasMore: false, capped: false })).toBeUndefined();
    expect(nextTranscriptSearchOffset(0, { hits: [hit1], hasMore: true, capped: true })).toBeUndefined();
    expect(nextTranscriptSearchOffset(0, { hits: [], hasMore: true, capped: false })).toBeUndefined();
    expect(
      nextTranscriptSearchOffset(MEETING_SEARCH_HITS_MAX - 1, { hits: [hit1], hasMore: true, capped: false }),
    ).toBeUndefined();
  });

  it('highlights Vietnamese accent-insensitive matched words in snippets', () => {
    expect(foldSearchWord('Chiết')).toBe('chiet');
    expect(foldSearchWord('Đơn')).toBe('don');

    const parts = splitMatchedSnippetParts('Chốt chiết khấu đơn hàng mới', 'chiet don');
    expect(parts.filter((p) => p.mark).map((p) => p.text)).toEqual(['chiết', 'đơn']);
    expect(parts.map((p) => p.text).join('')).toBe('Chốt chiết khấu đơn hàng mới');
    expect(splitMatchedSnippetParts('Không có từ khóa', '   ')).toEqual([
      { text: 'Không có từ khóa', mark: false },
    ]);
  });

  it('resolves jumped transcript segment IDs and centers large transcript windows on the match', () => {
    const segments: MeetingTranscriptSegment[] = Array.from({ length: 150 }, (_, idx) =>
      makeSegment(
        idx === 120 ? SEG_1 : `00000000-0000-4000-8000-${String(idx + 1000).padStart(12, '0')}`,
        idx,
      ),
    );

    expect(resolveFocusedSegmentId(segments, SEG_1.toUpperCase())).toBe(SEG_1);
    expect(resolveFocusedSegmentId(segments, 'not-a-uuid')).toBeNull();
    expect(resolveFocusedSegmentId(segments, SEG_2)).toBeNull();

    const small = buildTranscriptWindow(segments.slice(0, 25), { focusedSegmentId: SEG_1 });
    expect(small.items).toHaveLength(25);
    expect(small.hiddenBefore).toBe(0);
    expect(small.hiddenAfter).toBe(0);

    const centered = buildTranscriptWindow(segments, { focusedSegmentId: SEG_1, windowSize: 40 });
    expect(centered.focusedIndex).toBe(120);
    expect(centered.items.some((s) => s.id === SEG_1)).toBe(true);
    expect(centered.hiddenBefore).toBeGreaterThan(0);
    expect(centered.hiddenAfter).toBeGreaterThan(0);

    const expanded = buildTranscriptWindow(segments, {
      focusedSegmentId: SEG_1,
      windowSize: 40,
      extraBefore: 20,
      extraAfter: 20,
    });
    expect(expanded.startIndex).toBe(Math.max(0, centered.startIndex - 20));
    expect(expanded.endIndex).toBe(Math.min(150, centered.endIndex + 20));
  });

  it('builds validated public minutes share URLs against web SPA origin and rejects unsafe tokens/origins', () => {
    expect(MINUTES_PAGE_PATH).toBe('/-/minutes');
    expect(MINUTES_LINK_DAYS).toBe(30);
    expect(MINUTES_LINKS_MAX).toBe(10);
    expect(MINUTES_LINK_STATES).toEqual(['live', 'expired', 'revoked']);
    expect(MINUTES_TOKEN_PATTERN.test(VALID_TOKEN)).toBe(true);

    expect(
      buildMinutesShareUrl(
        CLOUD_API_ORIGIN,
        { path: `${MINUTES_PAGE_PATH}#${VALID_TOKEN}`, token: VALID_TOKEN },
        { policy: serverPolicy(CLOUD_API_ORIGIN, undefined), explicitAppUrl: null },
      ),
    ).toBe(`${CLOUD_APP_ORIGIN}${MINUTES_PAGE_PATH}#${VALID_TOKEN}`);

    expect(
      buildMinutesShareUrl(
        'https://ludy.congty.vn/',
        { path: `${MINUTES_PAGE_PATH}#${VALID_TOKEN}` },
        { policy: serverPolicy(undefined, '1'), explicitAppUrl: null },
      ),
    ).toBe(`https://ludy.congty.vn${MINUTES_PAGE_PATH}#${VALID_TOKEN}`);

    expect(
      buildMinutesShareUrl(
        'http://localhost:8080',
        { token: VALID_TOKEN },
        { policy: serverPolicy(undefined, '1'), explicitAppUrl: null },
      ),
    ).toBe(`http://localhost:8080${MINUTES_PAGE_PATH}#${VALID_TOKEN}`);

    // Rejects mismatched token/path, short token, wrong path, disallowed origin, and query injection.
    expect(
      buildMinutesShareUrl(CLOUD_API_ORIGIN, {
        path: `${MINUTES_PAGE_PATH}#${VALID_TOKEN}`,
        token: `${VALID_TOKEN.slice(0, -1)}Z`,
      }),
    ).toBeNull();
    expect(buildMinutesShareUrl(CLOUD_API_ORIGIN, { token: 'too-short' })).toBeNull();
    expect(buildMinutesShareUrl(CLOUD_API_ORIGIN, { path: `/other#${VALID_TOKEN}` })).toBeNull();
    expect(buildMinutesShareUrl(CLOUD_API_ORIGIN, { path: `${MINUTES_PAGE_PATH}?x=1#${VALID_TOKEN}` })).toBeNull();
    expect(
      buildMinutesShareUrl(
        'https://evil.example',
        { path: `${MINUTES_PAGE_PATH}#${VALID_TOKEN}` },
        { policy: serverPolicy(CLOUD_API_ORIGIN, undefined) },
      ),
    ).toBeNull();
  });

  it('computes minutes-link permissions, state keys, and error keys safely', () => {
    expect(canManageMeetingMinutesLinks({ isRecorder: true, role: 'member' })).toBe(true);
    expect(canManageMeetingMinutesLinks({ isRecorder: false, role: 'member' })).toBe(false);
    expect(canManageMeetingMinutesLinks({ isRecorder: false, role: 'admin' })).toBe(true);
    expect(canManageMeetingMinutesLinks({ isRecorder: true, role: 'viewer' })).toBe(false);

    const disabledOrg = resolveMinutesLinkPermissions({
      isRecorder: true,
      role: 'member',
      hasPublishedMinutes: true,
      orgSwitchEnabled: false,
      items: [makeMinutesLink()],
    });
    expect(disabledOrg.canViewCard).toBe(true);
    expect(disabledOrg.disabledByOrg).toBe(true);
    expect(disabledOrg.canCreate).toBe(false);
    expect(disabledOrg.canRevoke).toBe(true);

    const maxLive = Array.from({ length: MINUTES_LINKS_MAX }, (_, idx) =>
      makeMinutesLink({ id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}` }),
    );
    const limitReached = resolveMinutesLinkPermissions({
      isRecorder: true,
      role: 'owner',
      hasPublishedMinutes: true,
      orgSwitchEnabled: true,
      items: maxLive,
    });
    expect(limitReached.limitReached).toBe(true);
    expect(limitReached.canCreate).toBe(false);

    const managerEmpty = resolveMinutesLinkPermissions({
      isRecorder: false,
      role: 'admin',
      hasPublishedMinutes: true,
      orgSwitchEnabled: true,
      items: [],
    });
    expect(managerEmpty.canViewCard).toBe(false);
    expect(managerEmpty.canCreate).toBe(false);

    expect(minutesLinkStateLabelKey('live')).toBe('meetings.minutesLink.state.live');
    expect(minutesLinkStateLabelKey('expired')).toBe('meetings.minutesLink.state.expired');
    expect(minutesLinkStateLabelKey('revoked')).toBe('meetings.minutesLink.state.revoked');

    expect(safeMeetingErrorKey('minutes-link-off')).toBe('meetings.minutesLink.error.disabledByOrg');
    expect(safeMeetingErrorKey('minutes-not-published')).toBe('meetings.minutesLink.error.notPublished');
    expect(safeMeetingErrorKey('minutes-link-limit')).toBe('meetings.minutesLink.error.limitReached');
    expect(safeMeetingErrorKey('minutes-link-not-found')).toBe('meetings.minutesLink.error.notFound');
  });

  it('wires stale-epoch guards, initialSegmentId jump, Share.share, Alert.alert revoke, and no token persistence in UI sources', () => {
    const meetingsDir = join(import.meta.dirname, '..', 'src', 'screens', 'meetings');
    const listSource = readFileSync(join(meetingsDir, 'MeetingsListScreen.tsx'), 'utf8');
    const detailSource = readFileSync(join(meetingsDir, 'MeetingDetailScreen.tsx'), 'utf8');
    const cardSource = readFileSync(join(meetingsDir, 'MinutesLinkCard.tsx'), 'utf8');
    const cacheSource = readFileSync(join(meetingsDir, 'cache.ts'), 'utf8');

    expect(listSource).toContain('searchMeetingTranscripts');
    expect(listSource).toContain('isSameTenantEpoch');
    expect(listSource).toContain('createMeetingSearchDebouncer');
    expect(listSource).toContain('allPages');
    expect(listSource).toContain('.slice(0, -1)');
    expect(listSource).toContain('onSubmitEditing');
    expect(listSource).toContain('initialSegmentId={selectedSegmentId}');

    expect(detailSource).toContain('initialSegmentId');
    expect(detailSource).toContain('loadMeetingTranscript');
    expect(detailSource).toContain('cachedOrInitialMeeting?.hasTranscript');
    expect(detailSource).toContain('ScrollViewInstance');
    expect(detailSource).toContain('resolveFocusedSegmentId');
    expect(detailSource).toContain('accessible={isFocused}');
    expect(detailSource).toContain('scrollTo(');
    expect(detailSource).toContain('MinutesLinkCard');
    expect(detailSource).toContain('Share.share');

    expect(cardSource).toContain('loadMeetingMinutesLinks');
    expect(cardSource).toContain('createMeetingMinutesLink');
    expect(cardSource).toContain('revokeMeetingMinutesLink');
    expect(cardSource).toContain('Alert.alert');
    expect(cardSource).toContain('isSameTenantEpoch');
    expect(cardSource).toContain('sharePort.shareText');
    expect(cardSource).not.toContain('meetingsCache.upsert');
    expect(cacheSource).not.toContain('minutesLink');
  });

  it('builds draft save payloads, parses template sections, checks review/publish gates, and wires DraftMinutesCard', () => {
    const templateText = [
      'Kết quả công việc kỳ trước',
      'Đã giao lô hàng đầu tiên',
      '',
      'Kế hoạch kỳ tới',
      '· Kế hoạch kỳ tới',
      'Hoàn tất nghiệm thu',
    ].join('\n');

    const parsed = parseSummaryTextToSections('briefing', templateText);
    expect(parsed).toEqual([
      { key: 'progress', text: 'Đã giao lô hàng đầu tiên' },
      { key: 'issues', text: '' },
      { key: 'plan', text: 'Kế hoạch kỳ tới\nHoàn tất nghiệm thu' },
      { key: 'requests', text: '' },
    ]);

    const defs = resolveMeetingTemplateSections('briefing');
    expect(buildSectionDraftValues(defs, templateText, 'briefing')).toEqual({
      values: {
        progress: 'Đã giao lô hàng đầu tiên',
        issues: '',
        plan: 'Kế hoạch kỳ tới\nHoàn tất nghiệm thu',
        requests: '',
      },
      reflowed: false,
    });

    expect(buildSectionDraftValues(defs, 'Đoạn văn cũ chưa theo mẫu', 'briefing')).toEqual({
      values: {
        progress: 'Đoạn văn cũ chưa theo mẫu',
        issues: '',
        plan: '',
        requests: '',
      },
      reflowed: true,
    });

    const customCopy: MinutesTemplateCopy = {
      name: 'Họp tuần nội bộ',
      hash: '0123456789abcdef0123456789abcdef',
      sections: [{ key: 's1', title: 'Tổng kết', hint: '' }],
    };
    expect(resolveMeetingTemplateSections('custom', customCopy)).toEqual(customCopy.sections);
    expect(resolveMeetingTemplateSections('custom', null)).toEqual([]);

    expect(normalizeDraftDecisions(['  Chốt giá  ', '', '  Giao hàng  '])).toEqual({
      ok: true,
      decisions: ['Chốt giá', 'Giao hàng'],
    });
    expect(normalizeDraftDecisions(['a'.repeat(RESULT_DECISION_MAX + 1)])).toEqual({
      ok: false,
      reason: 'decision-too-long',
    });
    expect(normalizeDraftDecisions(Array.from({ length: RESULT_DECISIONS_MAX + 1 }, (_, i) => `QĐ ${i}`))).toEqual({
      ok: false,
      reason: 'decisions-too-many',
    });

    expect(
      buildSaveSummaryPayload({
        meetingId: MEETING_1,
        template: 'general',
        summaryText: '   ',
        sectionValues: {},
        decisions: ['QĐ 1'],
      }),
    ).toEqual({ ok: false, reason: 'summary-required' });

    expect(
      buildSaveSummaryPayload({
        meetingId: MEETING_1,
        template: 'general',
        summaryText: 'a'.repeat(RESULT_SUMMARY_MAX + 1),
        sectionValues: {},
        decisions: [],
      }),
    ).toEqual({ ok: false, reason: 'summary-too-long' });

    expect(
      buildSaveSummaryPayload({
        meetingId: MEETING_1,
        template: 'briefing',
        summaryText: '',
        sectionValues: { progress: 'b'.repeat(SECTION_TEXT_MAX + 1) },
        decisions: [],
      }),
    ).toEqual({ ok: false, reason: 'section-too-long' });

    expect(
      buildSaveSummaryPayload({
        meetingId: MEETING_1,
        template: 'general',
        summaryText: '  Chốt tiến độ quý  ',
        sectionValues: {},
        decisions: ['  Duyệt ngân sách  ', ''],
        basedOn: '2026-12-10T08:00:00.000Z',
      }),
    ).toEqual({
      ok: true,
      payload: {
        meetingId: MEETING_1,
        summary: 'Chốt tiến độ quý',
        decisions: ['Duyệt ngân sách'],
        basedOn: '2026-12-10T08:00:00.000Z',
      },
    });

    const taintedDraftResults: MeetingResults = {
      meetingId: MEETING_1,
      isRecorder: true,
      draft: {
        id: RESULT_2,
        updatedAt: '2026-12-10T08:00:00.000Z',
        feature: 'meetings.summary',
        stage: 'draft',
        summary: 'Tóm tắt Vy gợi ý',
        decisions: ['Chốt giá'],
        tainted: true,
      },
      published: null,
      items: [makeActionItem({ id: ITEM_2, stage: 'draft', tainted: true })],
      transcriptDraft: 3,
      transcriptUnread: 2,
      transcriptUnreadKey: 'key-123',
    };

    expect(collectUnreadDraftReviewTargets(taintedDraftResults)).toEqual({
      unreadIds: [RESULT_2, ITEM_2],
      unreadTranscriptCount: 2,
      transcriptUnreadKey: 'key-123',
      needsReview: true,
    });
    expect(canPublishMeetingDraft(taintedDraftResults, { isRecorder: true, role: 'member' })).toBe(true);
    expect(canPublishMeetingDraft(taintedDraftResults, { isRecorder: false, role: 'owner' })).toBe(false);
    expect(canPublishMeetingDraft(taintedDraftResults, { isRecorder: true, role: 'viewer' })).toBe(false);
    expect(
      canPublishMeetingDraft(
        {
          ...taintedDraftResults,
          draft: null,
          items: [],
          transcriptDraft: 0,
        },
        { isRecorder: true, role: 'member' },
      ),
    ).toBe(false);

    expect(
      canEditMeetingDraft({
        isRecorder: true,
        role: 'member',
        isReadOnly: false,
        resultsRestricted: false,
        results: taintedDraftResults,
      }),
    ).toBe(true);
    expect(
      canEditMeetingDraft({
        isRecorder: true,
        role: 'viewer',
        isReadOnly: false,
        resultsRestricted: false,
        results: taintedDraftResults,
      }),
    ).toBe(false);

    expect(shouldAutoCopyVySummary(taintedDraftResults, { isEditingDraft: false })).toBe(true);
    expect(shouldAutoCopyVySummary(taintedDraftResults, { isEditingDraft: true })).toBe(false);
    expect(
      shouldAutoCopyVySummary(
        {
          ...taintedDraftResults,
          draft: { ...taintedDraftResults.draft!, tainted: false },
        },
        { isEditingDraft: false },
      ),
    ).toBe(false);

    expect(mapVySummaryErrorCode('AI_BUDGET_EXHAUSTED')).toBe('meetings.detail.vy.codes.AI_BUDGET_EXHAUSTED');
    expect(mapVySummaryErrorCode('UNKNOWN_CODE')).toBe('meetings.detail.vy.codes.default');
    expect(mapVySummaryStatusReasonKey('budget')).toBe('meetings.detail.vy.status.budget');
    expect(mapVySummaryStatusReasonKey('paused')).toBe('meetings.detail.vy.status.paused');
    expect(mapVySummaryStatusReasonKey('forbidden')).toBe('meetings.detail.vy.status.forbidden');
    expect(mapVySummaryStatusReasonKey('off')).toBe('meetings.detail.vy.status.off');
    expect(safeMeetingErrorKey('vy-not-allowed')).toBe('meetings.detail.vy.error.notAllowed');
    expect(safeMeetingErrorKey('draft-not-reviewed')).toBe('meetings.detail.publish.error.notReviewed');

    const meetingsDir = join(import.meta.dirname, '..', 'src', 'screens', 'meetings');
    const detailSource = readFileSync(join(meetingsDir, 'MeetingDetailScreen.tsx'), 'utf8');
    const draftCardSource = readFileSync(join(meetingsDir, 'DraftMinutesCard.tsx'), 'utf8');

    expect(detailSource).toContain('DraftMinutesCard');
    expect(detailSource).toContain('hasLiveResults={Boolean(liveData?.results)}');
    expect(detailSource).toContain('refreshed.isError || !refreshed.data?.results');
    expect(draftCardSource).toContain('saveMeetingDraftSummary');
    expect(draftCardSource).toContain('meetings.detail.draft.reloadError');
    expect(draftCardSource).toContain('maxLength={SECTION_TEXT_MAX}');
    expect(draftCardSource).not.toContain('maxLength={draftReflowed');
    expect(draftCardSource).toContain('areMeetingTemplatesEqual');
    expect(draftCardSource).toContain('setEditingTemplate');
    expect(draftCardSource).toContain('loadMeetingSummaryStatus');
    expect(draftCardSource).toContain('summarizeMeetingWithVy');
    expect(draftCardSource).toContain('copyMeetingVySummaryToDraft');
    expect(draftCardSource).toContain('reviewMeetingDraft');
    expect(draftCardSource).toContain('publishMeetingMinutes');
    expect(draftCardSource).toContain('Alert.alert(');
    expect(draftCardSource).toContain('isSameTenantEpoch');
    expect(draftCardSource).toContain('SUMMARY_STATUS_POLL_MS');
  });

  it('detects built-in and custom template shifts during an edit session via areMeetingTemplatesEqual', () => {
    const customCopyA = {
      name: 'Hop tuan',
      hash: 'a'.repeat(32),
      sections: [
        { key: 's1', title: 'Tien do', hint: '' },
        { key: 's2', title: 'De xuat', hint: '' },
      ],
    };
    const customCopyB = {
      name: 'Hop tuan',
      hash: 'b'.repeat(32),
      sections: [
        { key: 's1', title: 'Tien do', hint: '' },
        { key: 's3', title: 'Rui ro', hint: '' },
      ],
    };

    expect(
      areMeetingTemplatesEqual(
        { summaryTemplate: 'supplier', minutesTemplate: null },
        { summaryTemplate: 'supplier', minutesTemplate: null },
      ),
    ).toBe(true);
    expect(
      areMeetingTemplatesEqual(
        { summaryTemplate: 'supplier', minutesTemplate: null },
        { summaryTemplate: 'briefing', minutesTemplate: null },
      ),
    ).toBe(false);
    expect(
      areMeetingTemplatesEqual(
        { summaryTemplate: 'general', minutesTemplate: null },
        { summaryTemplate: 'briefing', minutesTemplate: null },
      ),
    ).toBe(false);
    expect(
      areMeetingTemplatesEqual(
        { summaryTemplate: 'custom', minutesTemplate: customCopyA },
        { summaryTemplate: 'custom', minutesTemplate: { ...customCopyA, sections: [...customCopyA.sections] } },
      ),
    ).toBe(true);
    expect(
      areMeetingTemplatesEqual(
        { summaryTemplate: 'custom', minutesTemplate: customCopyA },
        { summaryTemplate: 'custom', minutesTemplate: customCopyB },
      ),
    ).toBe(false);
    expect(
      areMeetingTemplatesEqual(
        { summaryTemplate: 'custom', minutesTemplate: customCopyA },
        { summaryTemplate: 'custom', minutesTemplate: null },
      ),
    ).toBe(false);
  });

  it('computes active transcript segment, nearest tap-to-seek target, window anchoring, and audio UI helpers (Slice 3g)', () => {
    const segs = [
      { id: '00000000-0000-4000-8000-000000000001', startSeconds: 5, endSeconds: 12 },
      { id: '00000000-0000-4000-8000-000000000002', startSeconds: 15, endSeconds: 22 },
      { id: '00000000-0000-4000-8000-000000000003', startSeconds: 20, endSeconds: 30 },
      { id: '00000000-0000-4000-8000-000000000004', startSeconds: 35, endSeconds: 35 },
    ];

    expect(findActiveSegmentIndex(segs, null)).toBe(-1);
    expect(findActiveSegmentIndex(segs, -1)).toBe(-1);
    expect(findActiveSegmentIndex(segs, Number.NaN)).toBe(-1);
    expect(findActiveSegmentIndex(segs, 2)).toBe(-1);
    expect(findActiveSegmentIndex(segs, 5)).toBe(0);
    expect(findActiveSegmentIndex(segs, 10)).toBe(0);
    expect(findActiveSegmentIndex(segs, 13.5)).toBe(-1);
    // Overlapping windows [15, 22] and [20, 30] pick the latest-starting match.
    expect(findActiveSegmentIndex(segs, 21)).toBe(2);
    // Zero-duration segment matches once it is the latest started segment.
    expect(findActiveSegmentIndex(segs, 40)).toBe(3);

    expect(findNearestTranscriptSegmentIndex(segs, 13.5)).toBe(1);
    expect(findNearestTranscriptSegmentIndex(segs, 2)).toBe(0);
    expect(findNearestTranscriptSegmentIndex(segs, 50)).toBe(3);
    expect(findNearestTranscriptSegmentIndex([], 10)).toBe(-1);

    const manySegs = Array.from({ length: 150 }, (_, idx) => ({
      id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
      startSeconds: idx * 5,
      endSeconds: idx * 5 + 4,
      speakerLabel: 'An',
      text: `Dòng ${idx + 1}`,
      stage: 'published' as const,
      corrected: false,
      source: 'ludy' as const,
    }));
    const focusedWin = buildTranscriptWindow(manySegs, {
      focusedSegmentId: manySegs[10]?.id,
      activeSegmentId: manySegs[120]?.id,
      windowSize: 40,
    });
    expect(focusedWin.focusedIndex).toBe(10);
    expect(focusedWin.items.some((s) => s.id === manySegs[120]?.id)).toBe(true);

    expect(formatPlaybackClock(0)).toBe('00:00');
    expect(formatPlaybackClock(125)).toBe('02:05');
    expect(formatPlaybackClock(null)).toBe('00:00');
    expect(computeAudioProgressRatio(30, 120)).toBe(0.25);
    expect(computeAudioProgressRatio(150, 120)).toBe(1);
    expect(computeAudioProgressRatio(10, 0)).toBe(0);
    expect(seekSecondsFromTrackTap(100, 200, 120)).toBe(60);
    expect(seekSecondsFromTrackTap(-10, 200, 120)).toBe(0);
    expect(seekSecondsFromTrackTap(100, 0, 120)).toBeNull();
    expect(seekSecondsFromAccessibilityAction('increment', 30, 120)).toBe(45);
    expect(seekSecondsFromAccessibilityAction('increment', 112, 120)).toBe(120);
    expect(seekSecondsFromAccessibilityAction('decrement', 10, 120)).toBe(0);
    expect(seekSecondsFromAccessibilityAction('decrement', 45, 120)).toBe(30);
    expect(seekSecondsFromAccessibilityAction('activate', 30, 120)).toBeNull();
    expect(seekSecondsFromAccessibilityAction('increment', 30, 0)).toBeNull();

    expect(
      canShowMeetingAudioPlayer({
        meeting: { hasAudio: true },
        role: 'member',
        isModuleDisabled: false,
        isNotFound: false,
        isAuthError: false,
      }),
    ).toBe(true);
    expect(
      canShowMeetingAudioPlayer({
        meeting: { hasAudio: true },
        role: 'viewer',
        isModuleDisabled: false,
        isNotFound: false,
        isAuthError: false,
      }),
    ).toBe(false);
    expect(
      canShowMeetingAudioPlayer({
        meeting: { hasAudio: false },
        role: 'owner',
        isModuleDisabled: false,
        isNotFound: false,
        isAuthError: false,
      }),
    ).toBe(false);
    expect(
      canShowMeetingAudioPlayer({
        meeting: { hasAudio: true },
        role: 'owner',
        isModuleDisabled: false,
        isNotFound: true,
        isAuthError: false,
      }),
    ).toBe(false);

    expect(audioErrorMessageKey('offline')).toBe('meetings.detail.audio.offline');
    expect(audioErrorMessageKey('audio-expired')).toBe('meetings.detail.audio.expired');
    expect(audioErrorMessageKey('meeting-not-found')).toBe('meetings.detail.audio.expired');
    expect(audioErrorMessageKey('auth')).toBe('meetings.detail.audio.forbidden');
    expect(audioErrorMessageKey('rate-limited')).toBe('meetings.detail.error.rateLimited');
    expect(audioErrorMessageKey('kernel-step-up')).toBe('stepUp.kernel');
    expect(audioErrorMessageKey('playback-error')).toBe('meetings.detail.audio.playbackError');

    const meetingsDir = join(import.meta.dirname, '..', 'src', 'screens', 'meetings');
    const detailSource = readFileSync(join(meetingsDir, 'MeetingDetailScreen.tsx'), 'utf8');
    const miniPlayerSource = readFileSync(join(meetingsDir, 'AudioMiniPlayerCard.tsx'), 'utf8');

    expect(detailSource).toContain('AudioMiniPlayerCard');
    expect(detailSource).toContain('findActiveSegmentIndex');
    expect(detailSource).toContain('findNearestTranscriptSegmentIndex');
    expect(detailSource).toContain('AUDIO_SKIP_SECONDS');
    expect(detailSource).toContain('handleSeekAndPlay');
    expect(detailSource).toContain('onSeekTo');
    expect(detailSource).toContain('isSameTenantEpoch');
    expect(detailSource).toContain('setAutoFollow(false)');
    expect(detailSource).toContain('delete current[id]');
    expect(miniPlayerSource).toContain('minHeight: 48');
    expect(miniPlayerSource).toContain('tabular-nums');
    expect(miniPlayerSource).toContain('accessibilityActions');
    expect(miniPlayerSource).toContain('onAccessibilityAction');
    expect(miniPlayerSource).toContain('onCycleRate');
    expect(miniPlayerSource).toContain('onToggleAutoFollow');
  });

  it('gates Ask Vy visibility, validates questions, resolves AI-off/budget fallbacks, and maps citations to segments/audio (Slice 3h)', () => {
    expect(
      canShowMeetingAskVy({
        meeting: { hasTranscript: true },
        role: 'member',
        isModuleDisabled: false,
        isNotFound: false,
        isAuthError: false,
      }),
    ).toBe(true);
    expect(
      canShowMeetingAskVy({
        meeting: { hasTranscript: false },
        hasTranscriptSegments: true,
        role: 'owner',
        isModuleDisabled: false,
        isNotFound: false,
        isAuthError: false,
      }),
    ).toBe(true);
    expect(
      canShowMeetingAskVy({
        meeting: { hasTranscript: true },
        role: 'viewer',
        isModuleDisabled: false,
        isNotFound: false,
        isAuthError: false,
      }),
    ).toBe(false);
    expect(
      canShowMeetingAskVy({
        meeting: { hasTranscript: true },
        role: 'admin',
        isModuleDisabled: true,
        isNotFound: false,
        isAuthError: false,
      }),
    ).toBe(false);
    expect(
      canShowMeetingAskVy({
        meeting: { hasTranscript: true },
        role: 'owner',
        isModuleDisabled: false,
        isNotFound: true,
        isAuthError: false,
      }),
    ).toBe(false);
    expect(
      canShowMeetingAskVy({
        meeting: { hasTranscript: true },
        role: 'owner',
        isModuleDisabled: false,
        isNotFound: false,
        isAuthError: true,
      }),
    ).toBe(false);
    expect(
      canShowMeetingAskVy({
        meeting: { hasTranscript: false },
        role: 'member',
        isModuleDisabled: false,
        isNotFound: false,
        isAuthError: false,
      }),
    ).toBe(false);

    expect(normalizeMeetingAskQuestion('  Khách \u0000 chốt giá bao nhiêu?  ')).toBe('Khách  chốt giá bao nhiêu?');
    expect(validateMeetingAskQuestion('   \u0000   ')).toEqual({ ok: false, reason: 'empty' });
    expect(validateMeetingAskQuestion('giá')).toEqual({ ok: false, reason: 'too-short' });
    expect(validateMeetingAskQuestion('a'.repeat(ASK_QUESTION_MAX + 1))).toEqual({ ok: false, reason: 'too-long' });
    expect(validateMeetingAskQuestion('  Chiết khấu 10%?  ')).toEqual({ ok: true, question: 'Chiết khấu 10%?' });
    expect(ASK_QUESTION_MIN).toBe(6);
    expect(ASK_QUESTION_MAX).toBe(300);

    expect(resolveAskVyAvailability({ aiEnabled: true, isReadOnly: true, status: { enabled: true, reason: null } })).toEqual({
      mode: 'offline',
      blockedReason: 'offline',
    });
    expect(resolveAskVyAvailability({ aiEnabled: false, isReadOnly: false, status: { enabled: true, reason: null } })).toEqual({
      mode: 'plain',
      blockedReason: 'off',
    });
    expect(resolveAskVyAvailability({ aiEnabled: true, isReadOnly: false, status: null })).toEqual({
      mode: 'plain',
      blockedReason: 'off',
    });
    expect(resolveAskVyAvailability({ aiEnabled: true, isReadOnly: false, status: { enabled: false, reason: 'budget' } })).toEqual({
      mode: 'plain',
      blockedReason: 'budget',
    });
    expect(resolveAskVyAvailability({ aiEnabled: true, isReadOnly: false, status: { enabled: false, reason: 'paused' } })).toEqual({
      mode: 'plain',
      blockedReason: 'paused',
    });
    expect(resolveAskVyAvailability({ aiEnabled: true, isReadOnly: false, status: { enabled: false, reason: 'forbidden' } })).toEqual({
      mode: 'plain',
      blockedReason: 'forbidden',
    });
    expect(resolveAskVyAvailability({ aiEnabled: true, isReadOnly: false, status: { enabled: true, reason: null } })).toEqual({
      mode: 'vy',
      blockedReason: null,
    });

    expect(mapAskBlockedReasonKey('off')).toBe('meetings.detail.ask.status.off');
    expect(mapAskBlockedReasonKey('budget')).toBe('meetings.detail.ask.status.budget');
    expect(mapAskBlockedReasonKey('paused')).toBe('meetings.detail.ask.status.paused');
    expect(mapAskBlockedReasonKey('forbidden')).toBe('meetings.detail.ask.status.forbidden');
    expect(mapAskBlockedReasonKey('offline')).toBe('meetings.detail.ask.status.offline');

    expect(mapAskErrorCodeKey('AI_BUDGET_EXHAUSTED')).toBe('meetings.detail.ask.codes.AI_BUDGET_EXHAUSTED');
    expect(mapAskErrorCodeKey('ASK_TIMEOUT')).toBe('meetings.detail.ask.codes.ASK_TIMEOUT');
    expect(mapAskErrorCodeKey('ASK_BUSY')).toBe('meetings.detail.ask.codes.ASK_BUSY');
    expect(mapAskErrorCodeKey('UNKNOWN')).toBe('meetings.detail.ask.codes.default');

    expect(formatAskEstimateCost('0.012500', 'vi')).toBe('0,0125');
    expect(formatAskEstimateCost('0.012500', 'en')).toBe('0.0125');
    expect(formatAskEstimateCost('bad', 'vi')).toBeNull();
    expect(formatAskEstimateCost(null, 'en')).toBeNull();

    const segA = '00000000-0000-4000-8000-000000000a01';
    const segB = '00000000-0000-4000-8000-000000000a02';
    const segments = [
      { id: segA, startSeconds: 10, endSeconds: 20 },
      { id: segB, startSeconds: 30, endSeconds: 45 },
    ];
    expect(resolveCitedSegmentTarget(segments, { segmentId: segB.toUpperCase(), startSeconds: 32 })).toEqual({
      segmentId: segB,
      isExactSegment: true,
      seekSeconds: 32,
    });
    expect(resolveCitedSegmentTarget(segments, { segmentId: 'missing-id', startSeconds: 28 })).toEqual({
      segmentId: segB,
      isExactSegment: false,
      seekSeconds: 28,
    });
    expect(resolveCitedSegmentTarget([], { segmentId: segA, startSeconds: -5 })).toEqual({
      segmentId: null,
      isExactSegment: false,
      seekSeconds: 0,
    });
  });

  it('validates speaker rename inputs, normalizes invisible characters, builds deterministic suggestions, and checks Slice 3h UI wiring', () => {
    expect(
      canRenameMeetingSpeaker({
        role: 'member',
        isRecorder: true,
        transcriptStage: 'draft',
        isReadOnly: false,
      }),
    ).toBe(true);
    expect(
      canRenameMeetingSpeaker({
        role: 'viewer',
        isRecorder: true,
        transcriptStage: 'draft',
        isReadOnly: false,
      }),
    ).toBe(false);
    expect(
      canRenameMeetingSpeaker({
        role: 'owner',
        isRecorder: false,
        transcriptStage: 'draft',
        isReadOnly: false,
      }),
    ).toBe(false);
    expect(
      canRenameMeetingSpeaker({
        role: 'member',
        isRecorder: true,
        transcriptStage: 'published',
        isReadOnly: false,
      }),
    ).toBe(false);
    expect(
      canRenameMeetingSpeaker({
        role: 'member',
        isRecorder: true,
        transcriptStage: 'draft',
        isReadOnly: true,
      }),
    ).toBe(false);

    expect(normalizeSpeakerDisplayText('  Chị\u200b  Lan\u202e  ')).toBe('Chị Lan');
    expect(cleanSpeakerDisplayName('A'.repeat(TRANSCRIPT_SPEAKER_MAX))).toBe('A'.repeat(TRANSCRIPT_SPEAKER_MAX));
    expect(cleanSpeakerDisplayName('A'.repeat(TRANSCRIPT_SPEAKER_MAX + 1))).toBe('');
    expect(foldSpeakerName('Nguyễn Văn Đạt')).toBe('nguyen van dat');

    expect(
      validateSpeakerRenameInput({
        oldLabel: 'Người nói 1',
        rawName: '   \u200b   ',
      }),
    ).toEqual({ ok: false, reason: 'empty' });
    expect(
      validateSpeakerRenameInput({
        oldLabel: 'Người nói 1',
        rawName: 'A'.repeat(TRANSCRIPT_SPEAKER_MAX + 1),
      }),
    ).toEqual({ ok: false, reason: 'too-long' });
    expect(
      validateSpeakerRenameInput({
        oldLabel: 'Người nói 1',
        rawName: '  Người nói 1  ',
      }),
    ).toEqual({ ok: false, reason: 'unchanged' });
    expect(
      validateSpeakerRenameInput({
        oldLabel: 'Người nói 2',
        rawName: 'trần thị lan',
        existingLabels: ['Trần Thị Lan', 'Người nói 2'],
      }),
    ).toEqual({
      ok: true,
      newName: 'trần thị lan',
      requiresMergeConfirm: true,
    });
    expect(
      validateSpeakerRenameInput({
        oldLabel: 'Người nói 2',
        rawName: 'Anh\u200b  Minh (Khách)',
        existingLabels: ['Trần Thị Lan', 'Người nói 2'],
      }),
    ).toEqual({
      ok: true,
      newName: 'Anh Minh (Khách)',
      requiresMergeConfirm: false,
    });

    const segs = [
      { speakerLabel: 'Người nói 1', stage: 'draft' as const },
      { speakerLabel: 'Người nói 2', stage: 'draft' as const },
      { speakerLabel: 'Người nói 1', stage: 'published' as const },
      { speakerLabel: 'Trần Thị Lan', stage: 'draft' as const },
      { speakerLabel: 'Đã chốt', stage: 'published' as const },
    ];
    expect(collectDistinctSpeakerLabels(segs)).toEqual(['Người nói 1', 'Người nói 2', 'Trần Thị Lan', 'Đã chốt']);
    expect(collectDistinctSpeakerLabels(segs, { stage: 'draft' })).toEqual([
      'Người nói 1',
      'Người nói 2',
      'Trần Thị Lan',
    ]);
    expect(countSpeakerLines(segs, 'Người nói 1')).toBe(2);
    expect(countSpeakerLines(segs, 'Người nói 1', { stage: 'draft' })).toBe(1);
    expect(countSpeakerLines(segs, null)).toBe(0);

    const options = buildSpeakerSuggestionOptions({
      targetLabel: 'Người nói 1',
      vySuggestions: [
        { label: 'Người nói 1', name: 'Hoàng Văn Ghi', seconds: 15 },
        { label: 'Người nói 2', name: 'Ignored Other Label', seconds: 30 },
      ],
      attendeeNames: ['Hoàng Văn Ghi', 'Trần Thị Lan', 'An', 'Ân'],
      contactNames: ['Chị Hương (Khách hàng)'],
      existingLabels: ['Người nói 1', 'Người nói 2', 'Trần Thị Lan'],
    });
    expect(options).toEqual([
      { name: 'Hoàng Văn Ghi', source: 'vy', seconds: 15, isMerge: false },
      { name: 'Trần Thị Lan', source: 'attendee', isMerge: true },
      { name: 'An', source: 'attendee', isMerge: false },
      { name: 'Ân', source: 'attendee', isMerge: false },
      { name: 'Chị Hương (Khách hàng)', source: 'contact', isMerge: false },
      { name: 'Người nói 2', source: 'existing', isMerge: true },
    ]);

    expect(safeMeetingErrorKey('ask-off')).toBe('meetings.detail.ask.error.off');
    expect(safeMeetingErrorKey('ask-busy')).toBe('meetings.detail.ask.error.busy');
    expect(safeMeetingErrorKey('speaker-label-gone')).toBe('meetings.detail.speaker.error.labelGone');
    expect(safeMeetingErrorKey('speaker-name-invalid')).toBe('meetings.detail.speaker.error.invalidName');
    expect(safeMeetingErrorKey('speaker-name-taken')).toBe('meetings.detail.speaker.error.nameTaken');
    expect(safeMeetingErrorKey('speaker-name-unchanged')).toBe('meetings.detail.speaker.error.unchanged');
    expect(safeMeetingErrorKey('speaker-personal-data')).toBe('meetings.detail.speaker.error.personalData');
    expect(safeMeetingErrorKey('speaker-redaction-forged')).toBe('meetings.detail.speaker.error.redactionForged');

    const meetingsDir = join(import.meta.dirname, '..', 'src', 'screens', 'meetings');
    const detailSource = readFileSync(join(meetingsDir, 'MeetingDetailScreen.tsx'), 'utf8');
    const askCardSource = readFileSync(join(meetingsDir, 'AskVyMeetingCard.tsx'), 'utf8');
    const renameModalSource = readFileSync(join(meetingsDir, 'SpeakerRenameModal.tsx'), 'utf8');
    const draftCardSource = readFileSync(join(meetingsDir, 'DraftMinutesCard.tsx'), 'utf8');

    expect(detailSource).toContain('AskVyMeetingCard');
    expect(detailSource).toContain('SpeakerRenameModal');
    expect(detailSource).toContain('handleJumpToCitation');
    expect(detailSource).toContain('handleSpeakerRenamed');
    expect(detailSource).toContain('canShowMeetingAskVy');
    expect(detailSource).toContain('canRenameMeetingSpeaker');
    expect(detailSource).toContain('onSummaryRunReady');
    expect(draftCardSource).toContain('onSummaryRunReady?.(outcome.value.runId)');

    expect(askCardSource).toContain('minHeight: 48');
    expect(askCardSource).toContain('minWidth: 48');
    expect(askCardSource).toContain('isSameTenantEpoch');
    expect(askCardSource).toContain('requestSeqRef');
    expect(askCardSource).toContain('session.subscribe');
    for (const forbiddenButton of ['Hỏi Ly', 'Hỏi Uy', 'Hỏi Dy', 'Hỏi My', 'Hỏi Ty', 'Ask Ly', 'Ask Uy', 'Ask Dy', 'Ask My', 'Ask Ty']) {
      expect(askCardSource).not.toContain(forbiddenButton);
      expect(detailSource).not.toContain(forbiddenButton);
    }

    expect(renameModalSource).toContain('minHeight: 48');
    expect(renameModalSource).toContain('minWidth: 48');
    expect(renameModalSource).toContain('isSameTenantEpoch');
    expect(renameModalSource).toContain('requestSeqRef');
    expect(renameModalSource).toContain('session.subscribe');
    expect(renameModalSource).toContain('pendingMerge');
  });
});
