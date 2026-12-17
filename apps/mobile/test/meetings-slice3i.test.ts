// SPDX-License-Identifier: AGPL-3.0-only
// Comprehensive tests for Mobile Meetings Slice 3i (#9501, Refs #4889):
// manual action-item create/inline edit/delete with basedOn optimistic concurrency,
// DRAFT_STALE conflict reload & transient refetch draft preservation, bulk/publish locks,
// manual meeting title rename with AI off, assignee seat reset, revocation/org-switch cleanup,
// accessibility/VoiceOver separation, and vi/en i18n parity.
import type { LudyClient } from '@ludy/client';
import { QueryClient, type InfiniteData } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import {
  createMeetingActionItem,
  deleteMeetingActionItem,
  editMeetingActionItem,
  loadMeetingOrgMembers,
  renameMeetingTitle,
} from '../src/screens/meetings/actions.ts';
import { createMeetingsCache } from '../src/screens/meetings/cache.ts';
import {
  actionItemAssigneeSignature,
  ACTION_ITEM_TEXT_MAX,
  ACTION_ITEM_TITLE_MAX,
  attendeeOptionIds,
  buildActionItemCreatePayload,
  buildActionItemEditPayload,
  canCreateActionItem,
  canDeleteActionItem,
  canEditActionItem,
  canRenameMeeting,
  cleanMeetingTitleText,
  formatMemberDisplayLabel,
  MEETING_TITLE_MAX,
  resolveActionItemAcceptState,
  resolveActionItemEditReload,
  resolveNextSelectedSeatId,
  safeMeetingErrorKey,
  shouldCloseMeetingEditors,
  updateMeetingTitleInCaches,
  validateActionItemDateInput,
  validateMeetingRenameTitle,
  type ChartPosition,
  type MeetingActionItem,
  type MeetingDetail,
  type MeetingListItem,
  type MeetingResults,
  type MeetingSearchResult,
  type OpenActionItemsResult,
  type OrgMemberSummary,
} from '../src/screens/meetings/model.ts';
import { memoryStore, SERVER } from './helpers.ts';

const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const USER_3 = '00000000-0000-4000-8000-000000000103';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const ITEM_1 = '00000000-0000-4000-8000-000000000301';
const ITEM_2 = '00000000-0000-4000-8000-000000000302';
const POS_1 = '00000000-0000-4000-8000-000000000401';
const POS_2 = '00000000-0000-4000-8000-000000000402';
const SEG_1 = '00000000-0000-4000-8000-000000000501';

function makeMeetingListItem(over: Partial<MeetingListItem> = {}): MeetingListItem {
  return {
    id: MEETING_1,
    title: 'Họp giao ban tuần',
    language: 'vi',
    visibility: 'attendees',
    status: 'completed',
    recorderUserId: USER_1,
    startedAt: '2026-12-10T08:00:00.000Z',
    endedAt: '2026-12-10T09:00:00.000Z',
    lengthSeconds: 3600,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: 'Phòng họp 1',
    audioRetentionDate: '2026-12-31',
    textRetentionDate: null,
    hasAudio: false,
    hasVideo: false,
    hasTranscript: false,
    platform: null,
    readersCount: 2,
    createdAt: '2026-12-10T07:55:00.000Z',
    updatedAt: '2026-12-10T09:05:00.000Z',
    labels: [],
    ...over,
  };
}

function makeMeetingDetail(over: Partial<MeetingDetail> = {}): MeetingDetail {
  return {
    ...makeMeetingListItem(over),
    consentMethod: 'told_at_start',
    consentConfirmedBy: USER_1,
    consentConfirmedAt: '2026-12-10T08:00:00.000Z',
    consentNoticeVersion: '2026-11-v1',
    recordingStopReason: null,
    platformTranscriptCut: false,
    readers: [USER_1, USER_2],
    videoRetentionDate: null,
    isRecorder: true,
    minutesTemplate: null,
    ...over,
  };
}

function makeItem(over: Partial<MeetingActionItem> = {}): MeetingActionItem {
  return {
    id: ITEM_1,
    stage: 'draft',
    status: 'suggested',
    title: 'Gửi hợp đồng cho khách',
    who: 'Chị Lan',
    whoUserId: USER_2,
    when: 'Thứ Sáu',
    whenDate: '2026-12-18',
    transcriptSeconds: null,
    flags: [],
    tainted: false,
    taskId: null,
    positions: [{ id: POS_1, title: 'Chuyên viên kinh doanh' }],
    clean: true,
    suggestion: null,
    updatedAt: '2026-12-16T08:00:00.000Z',
    ...over,
  };
}

function makeResults(items: MeetingActionItem[]): MeetingResults {
  return {
    meetingId: MEETING_1,
    isRecorder: true,
    draft: null,
    published: null,
    items,
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
  };
}

describe('Mobile Meetings Slice 3i action executors and error mapping', () => {
  it('creates a manual action item with trimmed inputs and guards role, offline, and limits', async () => {
    let seenPayload: unknown = null;
    const client = {
      meetings: {
        actionItems: {
          create: async (input: unknown) => {
            seenPayload = input;
            return { itemId: ITEM_1 };
          },
        },
      },
    } as unknown as LudyClient;

    expect(
      await createMeetingActionItem(
        { client, isOffline: true },
        { meetingId: MEETING_1, isRecorder: true, role: 'member', title: 'Gửi báo giá' },
      ),
    ).toEqual({ ok: false, reason: 'offline' });

    expect(
      await createMeetingActionItem(
        { client },
        { meetingId: MEETING_1, isRecorder: true, role: 'viewer', title: 'Gửi báo giá' },
      ),
    ).toEqual({ ok: false, reason: 'viewer' });

    expect(
      await createMeetingActionItem(
        { client },
        { meetingId: MEETING_1, isRecorder: false, role: 'admin', title: 'Gửi báo giá' },
      ),
    ).toEqual({ ok: false, reason: 'auth' });

    expect(
      await createMeetingActionItem(
        { client },
        {
          meetingId: MEETING_1,
          isRecorder: true,
          role: 'member',
          title: 'Gửi báo giá',
          whenDate: '2026-02-29',
        },
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    const created = await createMeetingActionItem(
      { client },
      {
        meetingId: MEETING_1,
        isRecorder: true,
        role: 'member',
        title: '  Gửi báo giá Q4  ',
        who: '  Chị Lan  ',
        whoUserId: USER_2,
        when: '  Ngày mai  ',
        whenDate: '2026-12-18',
      },
    );
    expect(created).toEqual({ ok: true, value: { itemId: ITEM_1 } });
    expect(seenPayload).toEqual({
      meetingId: MEETING_1,
      title: 'Gửi báo giá Q4',
      who: 'Chị Lan',
      whoUserId: USER_2,
      when: 'Ngày mai',
      whenDate: '2026-12-18',
      transcriptSeconds: null,
    });

    const tooManyClient = {
      meetings: {
        actionItems: {
          create: async () => {
            throw Object.assign(new Error('limit'), { code: 'TOO_MANY_ITEMS', status: 422 });
          },
        },
      },
    } as unknown as LudyClient;
    expect(
      await createMeetingActionItem(
        { client: tooManyClient },
        { meetingId: MEETING_1, isRecorder: true, role: 'member', title: 'Việc 101' },
      ),
    ).toEqual({ ok: false, reason: 'too-many-items', code: 'TOO_MANY_ITEMS' });

    const invalidReaderClient = {
      meetings: {
        actionItems: {
          create: async () => {
            throw Object.assign(new Error('bad reader'), { code: 'INVALID_READER', status: 422 });
          },
        },
      },
    } as unknown as LudyClient;
    expect(
      await createMeetingActionItem(
        { client: invalidReaderClient },
        { meetingId: MEETING_1, isRecorder: true, role: 'member', title: 'Gửi mail', whoUserId: USER_3 },
      ),
    ).toEqual({ ok: false, reason: 'invalid-reader', code: 'INVALID_READER' });
  });

  it('edits draft action items with basedOn, omits unchanged whoUserId, and maps DRAFT_STALE vs ACTION_ITEM_NOT_FOUND', async () => {
    const sent: unknown[] = [];
    const client = {
      meetings: {
        actionItems: {
          edit: async (input: unknown) => {
            sent.push(input);
            return { itemId: ITEM_1 };
          },
        },
      },
    } as unknown as LudyClient;

    const itemWithRemovedReader = makeItem({ whoUserId: USER_3, updatedAt: '2026-12-16T08:00:00.000Z' });
    const noOpOutcome = await editMeetingActionItem(
      { client },
      {
        item: itemWithRemovedReader,
        isRecorder: true,
        role: 'member',
        draft: {
          title: itemWithRemovedReader.title,
          who: itemWithRemovedReader.who,
          whoUserId: USER_3,
          when: itemWithRemovedReader.when,
          whenDate: '2026-12-18',
        },
      },
    );
    expect(noOpOutcome).toEqual({ ok: true, value: { itemId: ITEM_1, unchanged: true } });
    expect(sent).toHaveLength(0);

    const partialOutcome = await editMeetingActionItem(
      { client },
      {
        item: itemWithRemovedReader,
        isRecorder: true,
        role: 'member',
        draft: {
          title: '  Gửi hợp đồng bản cuối  ',
          who: itemWithRemovedReader.who,
          whoUserId: USER_3,
          when: '',
          whenDate: '',
        },
      },
    );
    expect(partialOutcome).toEqual({ ok: true, value: { itemId: ITEM_1 } });
    expect(sent).toEqual([
      {
        itemId: ITEM_1,
        title: 'Gửi hợp đồng bản cuối',
        when: '',
        whenDate: null,
        basedOn: '2026-12-16T08:00:00.000Z',
      },
    ]);

    expect(
      await editMeetingActionItem(
        { client },
        {
          item: makeItem({ stage: 'published' }),
          isRecorder: true,
          role: 'member',
          draft: { title: 'Đổi', who: '', whoUserId: null, when: '', whenDate: '' },
        },
      ),
    ).toEqual({ ok: false, reason: 'item-locked' });

    expect(
      await editMeetingActionItem(
        { client },
        {
          item: makeItem({ status: 'accepted' }),
          isRecorder: true,
          role: 'member',
          draft: { title: 'Đổi', who: '', whoUserId: null, when: '', whenDate: '' },
        },
      ),
    ).toEqual({ ok: false, reason: 'already-accepted' });

    const staleClient = {
      meetings: {
        actionItems: {
          edit: async () => {
            throw Object.assign(new Error('stale'), { code: 'DRAFT_STALE', status: 409 });
          },
        },
      },
    } as unknown as LudyClient;
    expect(
      await editMeetingActionItem(
        { client: staleClient },
        {
          item: makeItem(),
          isRecorder: true,
          role: 'member',
          draft: { title: 'Tiêu đề mới', who: 'Lan', whoUserId: USER_2, when: '', whenDate: '' },
        },
      ),
    ).toEqual({ ok: false, reason: 'stale', code: 'DRAFT_STALE' });

    const bareConflictEditClient = {
      meetings: {
        actionItems: {
          edit: async () => {
            throw Object.assign(new Error('conflict'), { status: 409 });
          },
        },
      },
    } as unknown as LudyClient;
    expect(
      await editMeetingActionItem(
        { client: bareConflictEditClient },
        {
          item: makeItem(),
          isRecorder: true,
          role: 'member',
          draft: { title: 'Tiêu đề mới', who: 'Lan', whoUserId: USER_2, when: '', whenDate: '' },
        },
      ),
    ).toEqual({ ok: false, reason: 'stale', code: null });

    const bareConflictRenameClient = {
      meetings: {
        rename: async () => {
          throw Object.assign(new Error('conflict'), { status: 409 });
        },
      },
    } as unknown as LudyClient;
    expect(
      await renameMeetingTitle(
        { client: bareConflictRenameClient },
        { meetingId: MEETING_1, title: 'Họp tuần 2', isRecorder: true, role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'refused', code: null });

    const itemGoneClient = {
      meetings: {
        actionItems: {
          edit: async () => {
            throw Object.assign(new Error('gone'), { code: 'ACTION_ITEM_NOT_FOUND', status: 404 });
          },
        },
      },
    } as unknown as LudyClient;
    expect(
      await editMeetingActionItem(
        { client: itemGoneClient },
        {
          item: makeItem(),
          isRecorder: true,
          role: 'member',
          draft: { title: 'Tiêu đề mới', who: 'Lan', whoUserId: USER_2, when: '', whenDate: '' },
        },
      ),
    ).toEqual({ ok: false, reason: 'not-found', code: 'ACTION_ITEM_NOT_FOUND' });
  });

  it('deletes draft action items only after confirmation and enforces role/stage locks', async () => {
    let deletedPayload: unknown = null;
    const client = {
      meetings: {
        actionItems: {
          delete: async (input: unknown) => {
            deletedPayload = input;
            return { itemId: ITEM_1, deleted: true as const };
          },
        },
      },
    } as unknown as LudyClient;

    expect(
      await deleteMeetingActionItem(
        { client },
        { item: makeItem(), isRecorder: true, role: 'member', confirmed: false },
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    expect(
      await deleteMeetingActionItem(
        { client },
        { item: makeItem({ stage: 'published' }), isRecorder: true, role: 'member', confirmed: true },
      ),
    ).toEqual({ ok: false, reason: 'item-locked' });

    expect(
      await deleteMeetingActionItem(
        { client },
        { item: makeItem(), isRecorder: false, role: 'owner', confirmed: true },
      ),
    ).toEqual({ ok: false, reason: 'auth' });

    expect(
      await deleteMeetingActionItem(
        { client },
        { item: makeItem(), isRecorder: true, role: 'member', confirmed: true },
      ),
    ).toEqual({ ok: true, value: { itemId: ITEM_1, deleted: true } });
    expect(deletedPayload).toEqual({ itemId: ITEM_1 });
  });

  it('renames meeting title deterministically with AI off and validates length/invisible characters', async () => {
    let renamedInput: unknown = null;
    const client = {
      meetings: {
        rename: async (input: unknown) => {
          renamedInput = input;
          const typed = input as { meetingId: string; title: string };
          return { meetingId: typed.meetingId, title: typed.title };
        },
      },
    } as unknown as LudyClient;

    expect(
      await renameMeetingTitle(
        { client, isOffline: true },
        { meetingId: MEETING_1, title: 'Họp mới', isRecorder: true, role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'offline' });

    expect(
      await renameMeetingTitle(
        { client },
        { meetingId: MEETING_1, title: 'Họp mới', isRecorder: true, role: 'viewer' },
      ),
    ).toEqual({ ok: false, reason: 'viewer' });

    expect(
      await renameMeetingTitle(
        { client },
        { meetingId: MEETING_1, title: 'Họp mới', isRecorder: false, role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'auth' });

    expect(
      await renameMeetingTitle(
        { client },
        { meetingId: MEETING_1, title: '  \u200b\u0000  ', isRecorder: true, role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'meeting-title-empty' });

    expect(
      await renameMeetingTitle(
        { client },
        {
          meetingId: MEETING_1,
          title: 'X'.repeat(MEETING_TITLE_MAX + 1),
          isRecorder: true,
          role: 'member',
        },
      ),
    ).toEqual({ ok: false, reason: 'meeting-title-too-long' });

    const ok = await renameMeetingTitle(
      { client },
      {
        meetingId: MEETING_1,
        title: '  Họp\u200b   khách hàng   Q4\u202e ',
        isRecorder: true,
        role: 'member',
      },
    );
    expect(ok).toEqual({ ok: true, value: { meetingId: MEETING_1, title: 'Họp khách hàng Q4' } });
    expect(renamedInput).toEqual({ meetingId: MEETING_1, title: 'Họp khách hàng Q4' });
  });

  it('loads org members for recorders safely and handles error key mappings', async () => {
    const members: OrgMemberSummary[] = [
      { userId: USER_1, email: 'an@example.com', displayName: 'Nguyễn An', role: 'member' },
      { userId: USER_2, email: 'lan@example.com', displayName: null, role: 'admin' },
    ];
    let kernelErrors = 0;
    const okClient = { org: { get: async () => ({ members }) } } as unknown as LudyClient;
    const authFailClient = {
      org: {
        get: async () => {
          throw Object.assign(new Error('unauth'), { status: 401, code: 'UNAUTHORIZED' });
        },
      },
    } as unknown as LudyClient;

    expect(await loadMeetingOrgMembers({ client: okClient, isOffline: true }, { role: 'member', isRecorder: true })).toEqual([]);
    expect(await loadMeetingOrgMembers({ client: okClient }, { role: 'viewer', isRecorder: true })).toEqual([]);
    expect(await loadMeetingOrgMembers({ client: okClient }, { role: 'member', isRecorder: false })).toEqual([]);
    expect(await loadMeetingOrgMembers({ client: okClient }, { role: 'member', isRecorder: true })).toEqual(members);
    expect(
      await loadMeetingOrgMembers(
        { client: authFailClient, onKernelError: () => { kernelErrors += 1; } },
        { role: 'member', isRecorder: true },
      ),
    ).toEqual([]);
    expect(kernelErrors).toBe(1);

    expect(safeMeetingErrorKey('too-many-items')).toBe('meetings.detail.actionItem.error.tooManyItems');
    expect(safeMeetingErrorKey('invalid-reader')).toBe('meetings.detail.actionItem.error.invalidReader');
    expect(safeMeetingErrorKey('meeting-title-empty')).toBe('meetings.detail.rename.validation.empty');
    expect(safeMeetingErrorKey('meeting-title-too-long')).toBe('meetings.detail.rename.error.tooLong');
    expect(safeMeetingErrorKey('item-locked')).toBe('meetings.detail.actionItem.error.locked');
  });
});

describe('Mobile Meetings Slice 3i safety guards, concurrency, and cache updates', () => {
  it('enforces recorder/role/stage permissions, strict ISO date checks, and editor close rules', () => {
    expect(canRenameMeeting({ isRecorder: true, role: 'member', isReadOnly: false })).toBe(true);
    expect(canRenameMeeting({ isRecorder: true, role: 'viewer', isReadOnly: false })).toBe(false);
    expect(canRenameMeeting({ isRecorder: false, role: 'owner', isReadOnly: false })).toBe(false);
    expect(canRenameMeeting({ isRecorder: true, role: 'member', isReadOnly: true })).toBe(false);

    const sampleResults = makeResults([makeItem()]);
    expect(
      canCreateActionItem({
        isRecorder: true,
        role: 'member',
        isReadOnly: false,
        resultsRestricted: false,
        results: sampleResults,
      }),
    ).toBe(true);
    expect(
      canCreateActionItem({
        isRecorder: true,
        role: 'viewer',
        isReadOnly: false,
        resultsRestricted: false,
        results: sampleResults,
      }),
    ).toBe(false);
    expect(
      canCreateActionItem({
        isRecorder: true,
        role: 'member',
        isReadOnly: false,
        resultsRestricted: true,
        results: sampleResults,
      }),
    ).toBe(false);

    expect(canEditActionItem({ isRecorder: true, role: 'member', stage: 'draft', status: 'suggested' })).toBe(true);
    expect(canEditActionItem({ isRecorder: true, role: 'member', stage: 'published', status: 'suggested' })).toBe(false);
    expect(canEditActionItem({ isRecorder: true, role: 'member', stage: 'draft', status: 'accepted' })).toBe(false);
    expect(canEditActionItem({ isRecorder: true, role: 'member', stage: 'draft', status: 'dismissed' })).toBe(false);
    expect(canDeleteActionItem({ isRecorder: true, role: 'viewer', stage: 'draft', status: 'suggested' })).toBe(false);
    expect(canDeleteActionItem({ isRecorder: false, role: 'admin', stage: 'draft', status: 'suggested' })).toBe(false);

    expect(validateActionItemDateInput('')).toEqual({ ok: true, value: null });
    expect(validateActionItemDateInput(' 2024-02-29 ')).toEqual({ ok: true, value: '2024-02-29' });
    expect(validateActionItemDateInput('2026-02-29')).toEqual({ ok: false, reason: 'invalid-date' });
    expect(validateActionItemDateInput('2026-04-31')).toEqual({ ok: false, reason: 'invalid-date' });
    expect(validateActionItemDateInput('18/12/2026')).toEqual({ ok: false, reason: 'invalid-date' });

    expect(
      shouldCloseMeetingEditors({
        accessRevoked: false,
        isReadOnly: false,
        isRecorder: true,
        role: 'member',
        resultsRestricted: false,
      }),
    ).toBe(false);
    expect(
      shouldCloseMeetingEditors({
        accessRevoked: true,
        isReadOnly: false,
        isRecorder: true,
        role: 'member',
      }),
    ).toBe(true);
    expect(
      shouldCloseMeetingEditors({
        accessRevoked: false,
        isReadOnly: true,
        isRecorder: true,
        role: 'member',
      }),
    ).toBe(true);
    expect(
      shouldCloseMeetingEditors({
        accessRevoked: false,
        isReadOnly: false,
        isRecorder: true,
        role: 'member',
        resultsRestricted: true,
      }),
    ).toBe(true);

    // Payload validation & cleaning edge cases
    expect(cleanMeetingTitleText('  Họp\u200b   đầu   tuần  ')).toBe('Họp đầu tuần');
    expect(validateMeetingRenameTitle('  Họp\u200b tuần  ', 'Họp tuần')).toEqual({
      ok: true,
      title: 'Họp tuần',
      unchanged: true,
    });
    expect(validateMeetingRenameTitle('   ', 'Họp tuần')).toEqual({ ok: false, reason: 'empty' });
    expect(validateMeetingRenameTitle('A'.repeat(MEETING_TITLE_MAX + 1))).toEqual({
      ok: false,
      reason: 'too-long',
    });

    expect(
      buildActionItemCreatePayload({
        meetingId: 'not-a-uuid',
        title: 'Việc A',
        who: '',
        whoUserId: null,
        when: '',
        whenDate: '',
      }),
    ).toEqual({ ok: false, reason: 'invalid-meeting' });
    expect(
      buildActionItemCreatePayload({
        meetingId: MEETING_1,
        title: '   ',
        who: '',
        whoUserId: null,
        when: '',
        whenDate: '',
      }),
    ).toEqual({ ok: false, reason: 'title-empty' });
    expect(
      buildActionItemCreatePayload({
        meetingId: MEETING_1,
        title: 'X'.repeat(ACTION_ITEM_TITLE_MAX + 1),
        who: '',
        whoUserId: null,
        when: '',
        whenDate: '',
      }),
    ).toEqual({ ok: false, reason: 'title-too-long' });
    expect(
      buildActionItemCreatePayload({
        meetingId: MEETING_1,
        title: 'Việc A',
        who: 'X'.repeat(ACTION_ITEM_TEXT_MAX + 1),
        whoUserId: null,
        when: '',
        whenDate: '',
      }),
    ).toEqual({ ok: false, reason: 'who-too-long' });
    expect(
      buildActionItemCreatePayload({
        meetingId: MEETING_1,
        title: 'Việc A',
        who: '',
        whoUserId: null,
        when: 'X'.repeat(ACTION_ITEM_TEXT_MAX + 1),
        whenDate: '',
      }),
    ).toEqual({ ok: false, reason: 'when-too-long' });
    expect(
      buildActionItemCreatePayload({
        meetingId: MEETING_1,
        title: 'Việc A',
        who: '',
        whoUserId: 'bad-user-id',
        when: '',
        whenDate: '',
      }),
    ).toEqual({ ok: false, reason: 'invalid-assignee' });

    const clearEdit = buildActionItemEditPayload({
      itemId: ITEM_2,
      baseline: {
        title: 'Việc B',
        who: 'Lan',
        whoUserId: USER_2,
        when: 'Ngày mai',
        whenDate: '2026-12-18',
        basedOn: '2026-12-16T08:00:00.000Z',
      },
      draft: {
        title: 'Việc B',
        who: '',
        whoUserId: null,
        when: '',
        whenDate: '',
      },
    });
    expect(clearEdit).toEqual({
      ok: true,
      payload: {
        itemId: ITEM_2,
        who: '',
        whoUserId: null,
        when: '',
        whenDate: null,
        basedOn: '2026-12-16T08:00:00.000Z',
      },
    });
  });

  it('preserves unsaved edit draft on transient DRAFT_STALE reload failure and updates basedOn on fresh reload', () => {
    expect(
      resolveActionItemEditReload({
        refreshedResults: null,
        itemId: ITEM_1,
        isRecorder: true,
        role: 'member',
        isReadOnly: false,
      }),
    ).toEqual({ kind: 'preserve-transient-error' });

    expect(
      resolveActionItemEditReload({
        refreshedResults: makeResults([]),
        itemId: ITEM_1,
        isRecorder: true,
        role: 'member',
        isReadOnly: false,
      }),
    ).toEqual({ kind: 'missing-on-server' });

    const lockedItem = makeItem({ stage: 'published', updatedAt: '2026-12-16T09:00:00.000Z' });
    expect(
      resolveActionItemEditReload({
        refreshedResults: makeResults([lockedItem]),
        itemId: ITEM_1,
        isRecorder: true,
        role: 'member',
        isReadOnly: false,
      }),
    ).toEqual({ kind: 'locked', item: lockedItem });

    const freshItem = makeItem({
      title: 'Bản mới từ đồng nghiệp',
      who: 'Minh',
      whoUserId: USER_1,
      when: 'Thứ Hai',
      whenDate: '2026-12-21',
      updatedAt: '2026-12-16T09:15:00.000Z',
    });
    expect(
      resolveActionItemEditReload({
        refreshedResults: makeResults([freshItem]),
        itemId: ITEM_1,
        isRecorder: true,
        role: 'member',
        isReadOnly: false,
      }),
    ).toEqual({
      kind: 'reloaded',
      item: freshItem,
      draft: {
        title: 'Bản mới từ đồng nghiệp',
        who: 'Minh',
        whoUserId: USER_1,
        when: 'Thứ Hai',
        whenDate: '2026-12-21',
      },
      baseline: {
        title: 'Bản mới từ đồng nghiệp',
        who: 'Minh',
        whoUserId: USER_1,
        when: 'Thứ Hai',
        whenDate: '2026-12-21',
        basedOn: '2026-12-16T09:15:00.000Z',
      },
    });
  });

  it('resets stale selectedSeatId when who/whoUserId/suggestion changes and preserves valid seat on title-only edits', () => {
    const chartPositions: ChartPosition[] = [
      { id: POS_1, title: 'Chuyên viên kinh doanh', module: 'crm', roleKey: 'sales', status: 'active', reportsTo: null, holder: null, jobDescription: {}, leScope: ['*'] },
      { id: POS_2, title: 'Trưởng nhóm', module: 'crm', roleKey: 'lead', status: 'active', reportsTo: null, holder: null, jobDescription: {}, leScope: ['*'] },
    ];
    const multiSeatItem = makeItem({
      positions: [
        { id: POS_1, title: 'Chuyên viên kinh doanh' },
        { id: POS_2, title: 'Trưởng nhóm' },
      ],
    });
    const editedWhoItem = makeItem({
      who: 'Minh',
      whoUserId: USER_1,
      positions: [{ id: POS_2, title: 'Trưởng nhóm' }],
    });

    const titleOnlyItem: MeetingActionItem = { ...multiSeatItem, title: 'Đổi tiêu đề' };
    const sigBefore = actionItemAssigneeSignature(multiSeatItem);
    const sigTitleOnly = actionItemAssigneeSignature(titleOnlyItem);
    const sigWhoEdited = actionItemAssigneeSignature(editedWhoItem);
    expect(sigTitleOnly).toBe(sigBefore);
    expect(sigWhoEdited).not.toBe(sigBefore);

    expect(
      buildActionItemEditPayload({
        itemId: ITEM_1,
        baseline: {
          title: 'Gửi hợp đồng',
          who: 'Lan',
          whoUserId: USER_2.toUpperCase(),
          when: '',
          whenDate: null,
          basedOn: '2026-12-16T08:00:00.000Z',
        },
        draft: {
          title: 'Gửi hợp đồng',
          who: 'Lan',
          whoUserId: USER_2,
          when: '',
          whenDate: '',
        },
      }),
    ).toEqual({ ok: true, payload: null });

    const stateMulti = resolveActionItemAcceptState(multiSeatItem, { role: 'member', chartPositions });
    expect(
      resolveNextSelectedSeatId({
        previousSeatId: POS_2,
        assigneeChanged: false,
        acceptState: stateMulti,
      }),
    ).toBe(POS_2);

    const multiAfterWhoEdit = makeItem({
      who: 'Người mới',
      whoUserId: USER_3,
      positions: [
        { id: POS_1, title: 'Chuyên viên kinh doanh' },
        { id: POS_2, title: 'Trưởng nhóm' },
      ],
    });
    const stateMultiNew = resolveActionItemAcceptState(multiAfterWhoEdit, { role: 'member', chartPositions });
    expect(
      resolveNextSelectedSeatId({
        previousSeatId: POS_2,
        assigneeChanged: true,
        acceptState: stateMultiNew,
      }),
    ).toBeNull();

    const stateSingleNew = resolveActionItemAcceptState(editedWhoItem, { role: 'member', chartPositions });
    expect(
      resolveNextSelectedSeatId({
        previousSeatId: POS_1,
        assigneeChanged: true,
        acceptState: stateSingleNew,
      }),
    ).toBe(POS_2);

    const sampleMembers: OrgMemberSummary[] = [
      { userId: USER_1, email: 'an@example.com', displayName: 'Nguyễn An', role: 'member' },
      { userId: USER_2, email: 'lan@example.com', displayName: null, role: 'member' },
    ];
    expect(attendeeOptionIds([USER_2, USER_1], USER_1, USER_3)).toEqual([USER_1, USER_2, USER_3]);
    expect(formatMemberDisplayLabel(sampleMembers, USER_2, 'Thành viên')).toBe('lan@example.com');
    expect(formatMemberDisplayLabel([], USER_3, 'Thành viên')).toBe('Thành viên');
  });

  it('updates React Query caches and persisted MeetingsCache on manual rename strictly for the active tenant scope', async () => {
    const qc = new QueryClient();
    const detailKeyUser1 = ['meetings', 'detail', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const listKeyUser1 = ['meetings', 'list', SERVER, ORG_A, USER_1, 'all'] as const;
    const listKeyUser2 = ['meetings', 'list', SERVER, ORG_A, USER_2, 'all'] as const;
    const listKeyOrgB = ['meetings', 'list', SERVER, ORG_B, USER_1, 'all'] as const;
    const openActionsKey = ['meetings', 'open-actions', SERVER, ORG_A, USER_1, 'mine'] as const;
    const searchKey = ['meetings', 'transcript-search', SERVER, ORG_A, USER_1, 'hợp đồng'] as const;

    qc.setQueryData(detailKeyUser1, { meeting: makeMeetingDetail(), results: makeResults([]) });
    qc.setQueryData<InfiniteData<MeetingListItem[]>>(listKeyUser1, {
      pageParams: [null],
      pages: [[makeMeetingListItem(), makeMeetingListItem({ id: MEETING_2, title: 'Họp khác' })]],
    });
    qc.setQueryData<InfiniteData<MeetingListItem[]>>(listKeyUser2, {
      pageParams: [null],
      pages: [[makeMeetingListItem()]],
    });
    qc.setQueryData<InfiniteData<MeetingListItem[]>>(listKeyOrgB, {
      pageParams: [null],
      pages: [[makeMeetingListItem()]],
    });
    qc.setQueryData<InfiniteData<{ result: OpenActionItemsResult }>>(openActionsKey, {
      pageParams: [0],
      pages: [
        {
          result: {
            rows: [
              {
                id: ITEM_1,
                meetingId: MEETING_1,
                meetingTitle: 'Họp giao ban tuần',
                heldAt: '2026-12-10T08:00:00.000Z',
                title: 'Gửi hợp đồng',
                who: 'Lan',
                whoUserId: USER_2,
                assigneeSeat: null,
                when: 'Thứ Sáu',
                whenDate: '2026-12-18',
                overdue: false,
                assigned: false,
                taskStatus: null,
                flags: [],
                clean: true,
                links: [],
                isRecorder: true,
              },
            ],
            hasMore: false,
            totalOpen: 1,
            overdueCount: 0,
            partyOptions: [],
            dealOptions: [],
            projectOptions: [],
          },
        },
      ],
    });
    qc.setQueryData<InfiniteData<MeetingSearchResult>>(searchKey, {
      pageParams: [0],
      pages: [
        {
          hasMore: false,
          capped: false,
          hits: [
            {
              meetingId: MEETING_1,
              meetingTitle: 'Họp giao ban tuần',
              heldAt: '2026-12-10T08:00:00.000Z',
              segmentId: SEG_1,
              startSeconds: 10,
              speakerLabel: 'Lan',
              text: 'Gửi hợp đồng hôm nay',
              stage: 'draft',
            },
          ],
        },
      ],
    });

    updateMeetingTitleInCaches(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      meetingId: MEETING_1,
      title: 'Họp tổng kết Q4',
    });

    expect((qc.getQueryData<{ meeting: MeetingDetail }>(detailKeyUser1))?.meeting.title).toBe('Họp tổng kết Q4');
    expect(qc.getQueryData<InfiniteData<MeetingListItem[]>>(listKeyUser1)?.pages[0]?.[0]?.title).toBe('Họp tổng kết Q4');
    expect(qc.getQueryData<InfiniteData<MeetingListItem[]>>(listKeyUser1)?.pages[0]?.[1]?.title).toBe('Họp khác');
    expect(qc.getQueryData<InfiniteData<{ result: OpenActionItemsResult }>>(openActionsKey)?.pages[0]?.result.rows[0]?.meetingTitle).toBe('Họp tổng kết Q4');
    expect(qc.getQueryData<InfiniteData<MeetingSearchResult>>(searchKey)?.pages[0]?.hits[0]?.meetingTitle).toBe('Họp tổng kết Q4');

    // Other user & other org caches remain untouched.
    expect(qc.getQueryData<InfiniteData<MeetingListItem[]>>(listKeyUser2)?.pages[0]?.[0]?.title).toBe('Họp giao ban tuần');
    expect(qc.getQueryData<InfiniteData<MeetingListItem[]>>(listKeyOrgB)?.pages[0]?.[0]?.title).toBe('Họp giao ban tuần');

    // Persisted offline cache rename is also strictly tenant/user/epoch scoped.
    const store = memoryStore();
    let now = 1_765_000_000_000;
    const cache = createMeetingsCache(store, { now: () => now });
    const startEpoch = cache.epoch();
    const initialSavedAt = now;
    await cache.upsertList({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      savedAt: initialSavedAt,
      items: [makeMeetingListItem()],
      expectedEpoch: startEpoch,
    });
    await cache.upsertDetail({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      savedAt: initialSavedAt,
      meeting: makeMeetingDetail(),
      results: makeResults([makeItem()]),
      expectedEpoch: startEpoch,
    });

    now += 1000;
    // Different org or different user cannot rename ORG_A's persisted snapshot.
    expect(
      await cache.renameMeeting({
        serverUrl: SERVER,
        orgSlug: ORG_B,
        userId: USER_1,
        savedAt: now,
        meetingId: MEETING_1,
        title: 'Sai tổ chức',
        expectedEpoch: startEpoch,
      }),
    ).toBeNull();
    expect(
      await cache.renameMeeting({
        serverUrl: SERVER,
        orgSlug: ORG_A,
        userId: USER_2,
        savedAt: now,
        meetingId: MEETING_1,
        title: 'Sai người dùng',
        expectedEpoch: startEpoch,
      }),
    ).toBeNull();

    const renamedSnap = await cache.renameMeeting({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      savedAt: now,
      meetingId: MEETING_1,
      title: 'Họp tổng kết Q4',
      expectedEpoch: startEpoch,
    });
    expect(renamedSnap?.meetings[0]?.title).toBe('Họp tổng kết Q4');
    expect(renamedSnap?.details[MEETING_1]?.meeting.title).toBe('Họp tổng kết Q4');
    // Title-only cache patch must preserve the existing detail retention timestamp.
    expect(renamedSnap?.details[MEETING_1]?.cachedAt).toBe(initialSavedAt);
    expect(await cache.load(SERVER, ORG_B, USER_1)).toBeNull();
    expect((await cache.load(SERVER, ORG_A, USER_1))?.meetings[0]?.title).toBe('Họp tổng kết Q4');

    await cache.clearScope({ serverUrl: SERVER, orgSlug: ORG_A, userId: USER_1 });
    const staleWrite = await cache.renameMeeting({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      savedAt: now + 1000,
      meetingId: MEETING_1,
      title: 'Không được ghi đè',
      expectedEpoch: startEpoch,
    });
    expect(staleWrite).toBeNull();
  });
});

describe('Mobile Meetings Slice 3i component wiring, accessibility, and i18n parity', () => {
  it('wires manual rename, action-item CRUD, bulk/publish locks, DRAFT_STALE recovery, and accessibility cleanly', () => {
    const mobileRoot = join(import.meta.dirname, '..');
    const meetingsDir = join(mobileRoot, 'src', 'screens', 'meetings');
    const detailSource = readFileSync(join(meetingsDir, 'MeetingDetailScreen.tsx'), 'utf8');
    const formSource = readFileSync(join(meetingsDir, 'ActionItemForm.tsx'), 'utf8');
    const draftCardSource = readFileSync(join(meetingsDir, 'DraftMinutesCard.tsx'), 'utf8');
    const listSource = readFileSync(join(meetingsDir, 'MeetingsListScreen.tsx'), 'utf8');

    // 1. Inline rename is rendered outside AI/transcript gates and propagates to list/caches.
    expect(detailSource).toContain('canRenameMeeting');
    expect(detailSource).toContain('renameMeetingTitle');
    expect(detailSource).toContain('updateMeetingTitleInCaches');
    expect(detailSource).toContain('onMeetingRenamed?.(meetingId, savedTitle)');
    expect(listSource).toContain('onMeetingRenamed={(renamedId, nextTitle) =>');

    // 2. Bulk acceptClean and Publish are both disabled during active or pending create/edit/delete.
    expect(detailSource).toMatch(/hasActionItemMutationLock\s*=[\s\S]*?createItemOpen\s*\|\|\s*creatingItem\s*\|\|\s*hasActiveItemEdit\s*\|\|\s*deletingItemId\s*!==\s*null/);
    expect(detailSource).toContain('hasActiveActionItemEdit={hasActionItemMutationLock}');
    expect(draftCardSource).toContain('hasActiveActionItemEdit');

    // 3. DRAFT_STALE preserves draft on transient failure (refetch offline must not trigger editor close),
    // while access revocation / session read-only / switch clears all editors.
    expect(detailSource).toContain('resolveActionItemEditReload');
    expect(detailSource).toContain('shouldCloseMeetingEditors');
    expect(detailSource).toMatch(/shouldCloseActionEditors\s*=\s*shouldCloseMeetingEditors\(\{\s*accessRevoked,\s*isReadOnly,/);
    expect(detailSource).not.toMatch(/shouldCloseActionEditors\s*=\s*shouldCloseMeetingEditors\(\{[^}]*?isReadOnly:\s*effectiveReadOnly/);
    expect(detailSource).toContain('isSessionReadOnly={isReadOnly}');
    expect(detailSource).toContain('actionItemAssigneeSignature');
    expect(detailSource).toContain('resolveNextSelectedSeatId');
    expect(detailSource).toContain('outcome.code !== \'ACTION_ITEM_NOT_FOUND\'');
    expect(detailSource).toContain('Alert.alert(');

    // 4. Touch targets >= 48px and VoiceOver-friendly separate controls in ActionItemForm and ActionItemCard.
    expect(formSource).toContain('<ChoiceChip');
    expect(formSource).toContain('<PrimaryButton');
    expect(formSource).toContain('<SecondaryButton');
    expect(formSource).toContain('onReloadLatest');
    expect(formSource).not.toContain('accessible={true}');
    expect(formSource).not.toMatch(/\bconsole\.(?:log|warn|error|info|debug)\b/);

    // ActionItemCard root View does not wrap Edit/Delete/Accept buttons in accessible={true}.
    const cardStart = detailSource.indexOf('function ActionItemCard(');
    const cardEnd = detailSource.indexOf('export function MeetingDetailScreen(', cardStart);
    const cardSlice = detailSource.slice(cardStart, cardEnd);
    expect(cardSlice).not.toContain('accessible={true}');
    expect(cardSlice).toContain('meetings.detail.actionItem.editA11y');
    expect(cardSlice).toContain('meetings.detail.actionItem.deleteA11y');

    // Coworker assistant rule: never add "Hỏi <coworker>" or "Ask <coworker>".
    expect(detailSource).not.toMatch(/\b(?:Hỏi|Ask)\s+(?:Ly|Uy|Dy|My|Ty|Vy)\b/u);
    expect(formSource).not.toMatch(/\b(?:Hỏi|Ask)\s+(?:Ly|Uy|Dy|My|Ty|Vy)\b/u);
  });

  it('maintains complete vi/en i18n parity with <= 140 chars, zero em/en dashes, and zero SQL-like strings', () => {
    const newKeys = [
      'meetings.detail.rename.button',
      'meetings.detail.rename.buttonA11y',
      'meetings.detail.rename.inputLabel',
      'meetings.detail.rename.placeholder',
      'meetings.detail.rename.save',
      'meetings.detail.rename.saving',
      'meetings.detail.rename.cancel',
      'meetings.detail.rename.saved',
      'meetings.detail.rename.validation.empty',
      'meetings.detail.rename.validation.tooLong',
      'meetings.detail.rename.error.tooLong',
      'meetings.detail.actionItem.addButton',
      'meetings.detail.actionItem.addA11y',
      'meetings.detail.actionItem.createHeading',
      'meetings.detail.actionItem.createSubmit',
      'meetings.detail.actionItem.creating',
      'meetings.detail.actionItem.createdSuccess',
      'meetings.detail.actionItem.editButton',
      'meetings.detail.actionItem.editA11y',
      'meetings.detail.actionItem.editHeading',
      'meetings.detail.actionItem.saveButton',
      'meetings.detail.actionItem.saving',
      'meetings.detail.actionItem.cancelButton',
      'meetings.detail.actionItem.savedSuccess',
      'meetings.detail.actionItem.reloadButton',
      'meetings.detail.actionItem.reloading',
      'meetings.detail.actionItem.reloadedNotice',
      'meetings.detail.actionItem.reloadError',
      'meetings.detail.actionItem.deleteButton',
      'meetings.detail.actionItem.deleting',
      'meetings.detail.actionItem.deleteA11y',
      'meetings.detail.actionItem.deleteConfirmTitle',
      'meetings.detail.actionItem.deleteConfirmBody',
      'meetings.detail.actionItem.deleteConfirmAction',
      'meetings.detail.actionItem.deleteCancel',
      'meetings.detail.actionItem.deletedSuccess',
      'meetings.detail.actionItem.titleLabel',
      'meetings.detail.actionItem.titlePlaceholder',
      'meetings.detail.actionItem.whoLabel',
      'meetings.detail.actionItem.whoPlaceholder',
      'meetings.detail.actionItem.attendeeLabel',
      'meetings.detail.actionItem.noAttendee',
      'meetings.detail.actionItem.unknownMember',
      'meetings.detail.actionItem.whenLabel',
      'meetings.detail.actionItem.whenPlaceholder',
      'meetings.detail.actionItem.whenDateLabel',
      'meetings.detail.actionItem.whenDatePlaceholder',
      'meetings.detail.actionItem.editPendingBulkGuard',
      'meetings.detail.actionItem.limitReached',
      'meetings.detail.actionItem.validation.titleEmpty',
      'meetings.detail.actionItem.validation.titleTooLong',
      'meetings.detail.actionItem.validation.whoTooLong',
      'meetings.detail.actionItem.validation.whenTooLong',
      'meetings.detail.actionItem.validation.invalidDate',
      'meetings.detail.actionItem.error.conflict',
      'meetings.detail.actionItem.error.locked',
      'meetings.detail.actionItem.error.deletedOnServer',
      'meetings.detail.actionItem.error.tooManyItems',
      'meetings.detail.actionItem.error.invalidReader',
    ] as const;

    const sqlDmlPattern = /\b(?:INSERT\s+INTO|DELETE\s+FROM|MERGE\s+INTO|TRUNCATE\s+TABLE)\b/i;

    for (const locale of ['vi', 'en'] as const) {
      for (const key of newKeys) {
        const value = MESSAGES[locale][key];
        expect(value, `${locale}.${key}`).toBeTypeOf('string');
        expect(value.trim().length, `${locale}.${key}`).toBeGreaterThan(0);
        expect(value.length, `${locale}.${key}`).toBeLessThanOrEqual(140);
        expect(value, `${locale}.${key}`).not.toMatch(/[—–]/);
        expect(value, `${locale}.${key}`).not.toMatch(sqlDmlPattern);
      }
    }
  });
});
