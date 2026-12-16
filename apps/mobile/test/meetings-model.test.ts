// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createSharePort } from '../src/platform/share.ts';
import {
  agendaJoinHostLabel,
  buildMeetingListInput,
  buildMeetingsListWebPath,
  buildMeetingWebPath,
  buildOpenActionsInput,
  buildUpcomingPrepCards,
  canDismissOpenAction,
  formatActionItemDue,
  formatMeetingDuration,
  formatPublishedMinutesForShare,
  formatTranscriptClock,
  isMeetingForbiddenError,
  isMeetingNotFoundError,
  isMeetingsModuleUnavailableError,
  mergeMeetingPages,
  mergeOpenActionPages,
  nextMeetingCursor,
  nextOpenActionsOffset,
  normalizeMeetingSearchQuery,
  openActionTaskStatusLabelKey,
  resolveActionItemAcceptState,
  resolveMeetingMinutesView,
  resolveOpenActionAcceptState,
  safeMeetingErrorKey,
  sanitizeAgendaNext,
  sanitizeAgendaPrep,
  selectCleanActionItems,
  type ChartPosition,
  type MeetingActionItem,
  type MeetingListItem,
  type MeetingResults,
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
