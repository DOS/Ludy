// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import type { LudyClient } from '@ludy/client';
import {
  acceptCleanMeetingActionItems,
  acceptMeetingActionItem,
  acceptOpenActionItem,
  copyMeetingVySummaryToDraft,
  createMeetingMinutesLink,
  dismissMeetingActionItem,
  listMeetings,
  loadAgendaPrep,
  loadMeetingDetail,
  loadMeetingLinkTargets,
  loadMeetingMinutesLinks,
  loadMeetingSummaryStatus,
  loadMeetingTranscript,
  loadOpenActionItems,
  publishMeetingMinutes,
  reviewMeetingDraft,
  revokeMeetingMinutesLink,
  saveMeetingDraftSummary,
  searchMeetingTranscripts,
  summarizeMeetingWithVy,
} from '../src/screens/meetings/actions.ts';
import type {
  MeetingActionItem,
  MeetingDetail,
  MeetingListItem,
  MeetingResults,
  OpenActionItemRow,
} from '../src/screens/meetings/model.ts';

const MEETING_ID = '00000000-0000-4000-8000-000000000101';
const ITEM_ID = '00000000-0000-4000-8000-000000000201';
const TASK_ID = '00000000-0000-4000-8000-000000000301';
const POS_1 = '00000000-0000-4000-8000-000000000401';
const POS_2 = '00000000-0000-4000-8000-000000000402';
const USER_ID = '00000000-0000-4000-8000-000000000501';

function fakeMeeting(): MeetingDetail {
  return {
    id: MEETING_ID,
    title: 'Họp kế hoạch tháng 12',
    language: 'vi',
    visibility: 'attendees',
    status: 'completed',
    recorderUserId: USER_ID,
    startedAt: '2026-12-01T08:00:00.000Z',
    endedAt: '2026-12-01T09:00:00.000Z',
    lengthSeconds: 3600,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: 'Phòng họp 2',
    audioRetentionDate: '2026-12-31',
    textRetentionDate: null,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: true,
    platform: null,
    readersCount: 3,
    createdAt: '2026-12-01T07:55:00.000Z',
    updatedAt: '2026-12-01T09:05:00.000Z',
    consentMethod: 'told_at_start',
    consentConfirmedBy: USER_ID,
    consentConfirmedAt: '2026-12-01T08:00:00.000Z',
    consentNoticeVersion: '2026-11-v1',
    recordingStopReason: null,
    platformTranscriptCut: false,
    readers: [USER_ID],
    videoRetentionDate: null,
    isRecorder: false,
    minutesTemplate: null,
  };
}

function fakeItem(overrides: Partial<MeetingActionItem> = {}): MeetingActionItem {
  return {
    id: ITEM_ID,
    stage: 'published',
    status: 'suggested',
    title: 'Gửi hợp đồng cho khách',
    who: 'An',
    whoUserId: USER_ID,
    when: '04/12/2026',
    whenDate: '2026-12-04',
    transcriptSeconds: 120,
    flags: [],
    tainted: false,
    taskId: null,
    positions: [{ id: POS_1, title: 'Chuyên viên kinh doanh' }],
    clean: true,
    suggestion: null,
    ...overrides,
  };
}

describe('listMeetings action executor', () => {
  it('passes search and cursor params and maps module-disabled and offline states', async () => {
    let seenInput: unknown = null;
    const item: MeetingListItem = { ...fakeMeeting(), labels: [] };
    const client = {
      meetings: {
        list: async (input: unknown) => {
          seenInput = input;
          return [item];
        },
      },
    } as unknown as LudyClient;

    expect(await listMeetings({ client, isOffline: true })).toEqual({ ok: false, reason: 'offline' });

    const ok = await listMeetings({ client }, { search: '  tháng 12 ', limit: 10 });
    expect(ok).toEqual({ ok: true, value: [item] });
    expect(seenInput).toEqual({ limit: 10, search: 'tháng 12' });

    const disabledClient = {
      meetings: {
        list: async () => {
          throw Object.assign(new Error('Mô-đun Cuộc họp chưa được bật'), { status: 404 });
        },
      },
    } as unknown as LudyClient;
    expect(await listMeetings({ client: disabledClient })).toMatchObject({
      ok: false,
      reason: 'module-disabled',
    });
  });
});

describe('loadMeetingDetail action executor', () => {
  it('loads meeting detail, published results, and active chart seats, and tolerates viewer results restriction', async () => {
    const results: MeetingResults = {
      meetingId: MEETING_ID,
      isRecorder: false,
      draft: null,
      published: {
        id: '00000000-0000-4000-8000-000000000701',
        feature: 'manual',
        stage: 'published',
        summary: 'Đã thống nhất mục tiêu tuần.',
        decisions: ['Chốt lịch giao hàng'],
        tainted: false,
      },
      items: [fakeItem()],
      transcriptDraft: 0,
      transcriptUnread: 0,
      transcriptUnreadKey: '',
    };

    const client = {
      meetings: {
        get: async () => fakeMeeting(),
        results: { get: async () => results },
      },
      chart: {
        get: async () => ({ positions: [{ id: POS_1, title: 'Chuyên viên kinh doanh', status: 'active' }] }),
      },
    } as unknown as LudyClient;

    expect(await loadMeetingDetail({ client }, { meetingId: 'not-a-uuid' })).toEqual({
      ok: false,
      reason: 'invalid-input',
    });

    const ok = await loadMeetingDetail({ client }, { meetingId: MEETING_ID });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.meeting.id).toBe(MEETING_ID);
      expect(ok.value.results?.published?.summary).toBe('Đã thống nhất mục tiêu tuần.');
      expect(ok.value.resultsRestricted).toBe(false);
      expect(ok.value.chartPositions).toHaveLength(1);
    }

    const viewerClient = {
      meetings: {
        get: async () => fakeMeeting(),
        results: {
          get: async () => {
            throw Object.assign(new Error('Forbidden'), { code: 'FORBIDDEN', status: 403 });
          },
        },
      },
    } as unknown as LudyClient;

    const restricted = await loadMeetingDetail({ client: viewerClient }, { meetingId: MEETING_ID });
    expect(restricted.ok).toBe(true);
    if (restricted.ok) {
      expect(restricted.value.results).toBeNull();
      expect(restricted.value.resultsRestricted).toBe(true);
    }
  });
});

describe('acceptMeetingActionItem action executor', () => {
  it('requires explicit confirmation, non-viewer role, online connection, and unambiguous seat', async () => {
    const calls: unknown[] = [];
    const client = {
      meetings: {
        actionItems: {
          accept: async (input: unknown) => {
            calls.push(input);
            return { itemId: ITEM_ID, taskId: TASK_ID };
          },
        },
      },
    } as unknown as LudyClient;

    const item = fakeItem();

    expect(
      await acceptMeetingActionItem({ client, isOffline: true }, { item, role: 'member', confirmed: true }),
    ).toEqual({ ok: false, reason: 'offline' });

    expect(
      await acceptMeetingActionItem({ client }, { item, role: 'viewer', confirmed: true }),
    ).toEqual({ ok: false, reason: 'viewer' });

    expect(
      await acceptMeetingActionItem({ client }, { item, role: 'member', confirmed: false }),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    const multiSeatItem = fakeItem({
      positions: [
        { id: POS_1, title: 'Vị trí 1' },
        { id: POS_2, title: 'Vị trí 2' },
      ],
    });
    expect(
      await acceptMeetingActionItem({ client }, { item: multiSeatItem, role: 'member', confirmed: true }),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    expect(calls).toHaveLength(0);

    // One-tap accept when item has exactly one offered position:
    const accepted = await acceptMeetingActionItem({ client }, { item, role: 'member', confirmed: true });
    expect(accepted).toEqual({ ok: true, value: { itemId: ITEM_ID, taskId: TASK_ID } });
    expect(calls[0]).toEqual({
      itemId: ITEM_ID,
      confirmed: true,
      title: 'Gửi hợp đồng cho khách',
      due: '2026-12-04',
      positionId: POS_1,
    });

    // Explicit human seat choice when multiple seats exist:
    const chosen = await acceptMeetingActionItem(
      { client },
      { item: multiSeatItem, role: 'member', confirmed: true, positionId: POS_2 },
    );
    expect(chosen).toEqual({ ok: true, value: { itemId: ITEM_ID, taskId: TASK_ID } });
    expect(calls[1]).toEqual({
      itemId: ITEM_ID,
      confirmed: true,
      title: 'Gửi hợp đồng cho khách',
      due: '2026-12-04',
      positionId: POS_2,
    });
  });

  it('sends the stamp of the item as the phone loaded it, so a redacted title is not put on a task, and reads a DRAFT_STALE refusal as "stale" without the raw text (#5941)', async () => {
    const calls: unknown[] = [];
    const client = {
      meetings: {
        actionItems: {
          accept: async (input: unknown) => {
            calls.push(input);
            return { itemId: ITEM_ID, taskId: TASK_ID };
          },
        },
      },
    } as unknown as LudyClient;
    const stamp = '2026-12-02T10:11:12.345Z';
    await acceptMeetingActionItem({ client }, { item: fakeItem({ updatedAt: stamp }), role: 'member', confirmed: true });
    expect(calls[0]).toEqual({ itemId: ITEM_ID, confirmed: true, title: 'Gửi hợp đồng cho khách', due: '2026-12-04', positionId: POS_1, basedOn: stamp });
    // An item the server did not stamp (an older server) is sent as before, with no stamp.
    await acceptMeetingActionItem({ client }, { item: fakeItem(), role: 'member', confirmed: true });
    expect(calls[1]).not.toHaveProperty('basedOn');

    const staleClient = {
      meetings: {
        actionItems: {
          accept: async () => {
            throw Object.assign(new Error('This draft changed since you opened it; sensitive detail'), { code: 'DRAFT_STALE', status: 409 });
          },
        },
      },
    } as unknown as LudyClient;
    const stale = await acceptMeetingActionItem({ client: staleClient }, { item: fakeItem({ updatedAt: stamp }), role: 'member', confirmed: true });
    expect(stale).toEqual({ ok: false, reason: 'stale', code: 'DRAFT_STALE' });
    expect('message' in stale).toBe(false);
  });

  it('maps already-accepted, auth blocking, and rate-limited refusals without leaking raw server text', async () => {
    let reportedKernelError = false;
    const acceptedClient = {
      meetings: {
        actionItems: {
          accept: async () => {
            throw Object.assign(new Error('sensitive internal detail should not leak'), {
              code: 'ACTION_ITEM_ACCEPTED',
              status: 409,
            });
          },
        },
      },
    } as unknown as LudyClient;

    const alreadyRes = await acceptMeetingActionItem(
      { client: acceptedClient },
      { item: fakeItem(), role: 'member', confirmed: true },
    );
    expect(alreadyRes).toEqual({ ok: false, reason: 'already-accepted', code: 'ACTION_ITEM_ACCEPTED' });
    expect('message' in alreadyRes).toBe(false);

    const authClient = {
      meetings: {
        actionItems: {
          accept: async () => {
            throw Object.assign(new Error('Unauthorized'), { code: 'UNAUTHORIZED', status: 401 });
          },
        },
      },
    } as unknown as LudyClient;

    const authRes = await acceptMeetingActionItem(
      {
        client: authClient,
        onKernelError: () => {
          reportedKernelError = true;
        },
      },
      { item: fakeItem(), role: 'member', confirmed: true },
    );
    expect(authRes).toEqual({ ok: false, reason: 'auth' });
    expect(reportedKernelError).toBe(true);
  });
});

describe('loadMeetingLinkTargets action executor', () => {
  it('returns bounded valid targets and degrades silently when offline or unavailable', async () => {
    const projectId = '00000000-0000-4000-8000-000000000601';
    const partyId = '00000000-0000-4000-8000-000000000602';
    const client = {
      meetings: {
        linkTargets: async () => ({
          projects: [
            { id: projectId, name: '  Dự án A  ' },
            { id: 'bad-id', name: 'Bad' },
          ],
          parties: [{ id: partyId, name: 'Khách hàng B' }],
        }),
      },
    } as unknown as LudyClient;

    expect(await loadMeetingLinkTargets({ client, isOffline: true })).toEqual({ projects: [], parties: [] });
    expect(await loadMeetingLinkTargets({ client })).toEqual({
      projects: [{ id: projectId, name: 'Dự án A' }],
      parties: [{ id: partyId, name: 'Khách hàng B' }],
    });

    const failingClient = {
      meetings: {
        linkTargets: async () => {
          throw Object.assign(new Error('Forbidden'), { code: 'FORBIDDEN', status: 403 });
        },
      },
    } as unknown as LudyClient;
    expect(await loadMeetingLinkTargets({ client: failingClient })).toEqual({ projects: [], parties: [] });

    let authReported = false;
    const unauthClient = {
      meetings: {
        linkTargets: async () => {
          throw Object.assign(new Error('Unauthorized'), { code: 'UNAUTHORIZED', status: 401 });
        },
      },
    } as unknown as LudyClient;
    expect(
      await loadMeetingLinkTargets({
        client: unauthClient,
        onKernelError: () => {
          authReported = true;
        },
      }),
    ).toEqual({ projects: [], parties: [] });
    expect(authReported).toBe(true);
  });
});

describe('acceptCleanMeetingActionItems action executor', () => {
  it('uses meetings.actionItems.acceptClean when permitted and guards viewer, offline, and unconfirmed calls', async () => {
    const acceptCleanCalls: unknown[] = [];
    const client = {
      meetings: {
        actionItems: {
          acceptClean: async (input: unknown) => {
            acceptCleanCalls.push(input);
            return { meetingId: MEETING_ID, accepted: 1, taskIds: [TASK_ID] };
          },
          accept: async () => ({ itemId: ITEM_ID, taskId: TASK_ID }),
        },
      },
    } as unknown as LudyClient;

    const cleanItem = fakeItem();
    const dirtyItem = fakeItem({ id: '00000000-0000-4000-8000-000000000202', clean: false });

    expect(
      await acceptCleanMeetingActionItems(
        { client, isOffline: true },
        { meetingId: MEETING_ID, items: [cleanItem], role: 'member', confirmed: true },
      ),
    ).toEqual({ ok: false, reason: 'offline' });

    expect(
      await acceptCleanMeetingActionItems(
        { client },
        { meetingId: MEETING_ID, items: [cleanItem], role: 'viewer', confirmed: true },
      ),
    ).toEqual({ ok: false, reason: 'viewer' });

    expect(
      await acceptCleanMeetingActionItems(
        { client },
        { meetingId: MEETING_ID, items: [cleanItem], role: 'member', confirmed: false },
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    expect(
      await acceptCleanMeetingActionItems(
        { client },
        { meetingId: MEETING_ID, items: [dirtyItem], role: 'member', confirmed: true },
      ),
    ).toEqual({ ok: false, reason: 'no-clean-items', code: 'NO_CLEAN_ITEMS' });

    expect(acceptCleanCalls).toHaveLength(0);

    const res = await acceptCleanMeetingActionItems(
      { client },
      { meetingId: MEETING_ID, items: [cleanItem, dirtyItem], role: 'member', confirmed: true },
    );
    expect(res).toEqual({
      ok: true,
      value: {
        accepted: 1,
        taskIds: [TASK_ID],
        skippedCount: 0,
        failed: [],
        usedFallback: false,
      },
    });
    expect(acceptCleanCalls).toEqual([{ meetingId: MEETING_ID, confirmed: true }]);
  });

  it('falls back to bounded sequential accept with per-item failure reporting when acceptClean is absent or returns 404 NOT_FOUND', async () => {
    const item2 = fakeItem({ id: '00000000-0000-4000-8000-000000000202', title: 'Mục bị thay đổi' });
    const client = {
      meetings: {
        actionItems: {
          accept: async (input: { itemId: string }) => {
            if (input.itemId === item2.id) {
              throw Object.assign(new Error('stale'), { code: 'DRAFT_STALE', status: 409 });
            }
            return { itemId: input.itemId, taskId: TASK_ID };
          },
        },
      },
    } as unknown as LudyClient;

    const res = await acceptCleanMeetingActionItems(
      { client },
      { meetingId: MEETING_ID, items: [fakeItem(), item2], role: 'member', confirmed: true },
    );
    expect(res).toEqual({
      ok: true,
      value: {
        accepted: 1,
        taskIds: [TASK_ID],
        skippedCount: 0,
        failed: [{ itemId: item2.id, title: 'Mục bị thay đổi', reason: 'stale' }],
        usedFallback: true,
      },
    });

    const oldServerClient = {
      meetings: {
        actionItems: {
          acceptClean: async () => {
            throw Object.assign(new Error('Not found'), { code: 'NOT_FOUND', status: 404 });
          },
          accept: async (input: { itemId: string }) => ({ itemId: input.itemId, taskId: TASK_ID }),
        },
      },
    } as unknown as LudyClient;

    const resOldServer = await acceptCleanMeetingActionItems(
      { client: oldServerClient },
      { meetingId: MEETING_ID, items: [fakeItem()], role: 'member', confirmed: true },
    );
    expect(resOldServer).toEqual({
      ok: true,
      value: {
        accepted: 1,
        taskIds: [TASK_ID],
        skippedCount: 0,
        failed: [],
        usedFallback: true,
      },
    });
  });

  it('aborts cleanly without N redundant RPCs when the meeting is missing (MEETING_NOT_FOUND or meeting NOT_FOUND)', async () => {
    const item2 = fakeItem({ id: '00000000-0000-4000-8000-000000000202', title: 'Mục thứ hai' });
    let acceptCalls = 0;

    // Direct meeting NOT_FOUND message on acceptClean surfaces not-found immediately with 0 fallback calls.
    const missingMeetingCleanClient = {
      meetings: {
        actionItems: {
          acceptClean: async () => {
            throw Object.assign(new Error('Meeting not found'), { code: 'NOT_FOUND', status: 404 });
          },
          accept: async () => {
            acceptCalls += 1;
            return { itemId: ITEM_ID, taskId: TASK_ID };
          },
        },
      },
    } as unknown as LudyClient;

    expect(
      await acceptCleanMeetingActionItems(
        { client: missingMeetingCleanClient },
        { meetingId: MEETING_ID, items: [fakeItem(), item2], role: 'member', confirmed: true },
      ),
    ).toEqual({ ok: false, reason: 'not-found', code: 'NOT_FOUND' });
    expect(acceptCalls).toBe(0);

    // Even when fallback runs (generic 404 NOT_FOUND on acceptClean), meeting-level not-found aborts on the 1st item.
    const fallbackMissingMeetingClient = {
      meetings: {
        actionItems: {
          acceptClean: async () => {
            throw Object.assign(new Error('Not found'), { code: 'NOT_FOUND', status: 404 });
          },
          accept: async () => {
            acceptCalls += 1;
            throw Object.assign(new Error('Meeting missing'), { code: 'MEETING_NOT_FOUND', status: 404 });
          },
        },
      },
    } as unknown as LudyClient;

    expect(
      await acceptCleanMeetingActionItems(
        { client: fallbackMissingMeetingClient },
        { meetingId: MEETING_ID, items: [fakeItem(), item2], role: 'member', confirmed: true },
      ),
    ).toEqual({ ok: false, reason: 'not-found', code: 'MEETING_NOT_FOUND' });
    expect(acceptCalls).toBe(1);

    // Per-item ACTION_ITEM_NOT_FOUND continues through the remaining items.
    let perItemCalls = 0;
    const oneItemMissingClient = {
      meetings: {
        actionItems: {
          accept: async (args: { itemId: string }) => {
            perItemCalls += 1;
            if (args.itemId === ITEM_ID) {
              throw Object.assign(new Error('Item missing'), { code: 'ACTION_ITEM_NOT_FOUND', status: 404 });
            }
            return { itemId: args.itemId, taskId: TASK_ID };
          },
        },
      },
    } as unknown as LudyClient;

    expect(
      await acceptCleanMeetingActionItems(
        { client: oneItemMissingClient },
        { meetingId: MEETING_ID, items: [fakeItem(), item2], role: 'member', confirmed: true },
      ),
    ).toEqual({
      ok: true,
      value: {
        accepted: 1,
        taskIds: [TASK_ID],
        skippedCount: 0,
        failed: [{ itemId: ITEM_ID, title: 'Gửi hợp đồng cho khách', reason: 'not-found' }],
        usedFallback: true,
      },
    });
    expect(perItemCalls).toBe(2);
  });
});

describe('Slice 3d Pre-Meeting Prep and Open Actions executors', () => {
  const AGENDA_1 = '00000000-0000-4000-8000-000000000601';

  function fakeOpenRow(overrides: Partial<OpenActionItemRow> = {}): OpenActionItemRow {
    return {
      id: ITEM_ID,
      meetingId: MEETING_ID,
      meetingTitle: 'Họp giao ban tuần',
      heldAt: '2026-12-01T08:00:00.000Z',
      title: 'Gửi báo giá cho khách',
      who: 'An',
      whoUserId: USER_ID,
      assigneeSeat: null,
      when: '04/12/2026',
      whenDate: '2026-12-04',
      overdue: false,
      assigned: false,
      taskStatus: null,
      flags: [],
      clean: true,
      links: [],
      positions: [{ id: POS_1, title: 'Chuyên viên kinh doanh' }],
      isRecorder: true,
      ...overrides,
    };
  }

  it('loadAgendaPrep skips RPC for viewers/offline, pairs prep with next, and degrades when next fails', async () => {
    let prepCalls = 0;
    let nextCalls = 0;
    const client = {
      meetings: {
        agenda: {
          prep: async () => {
            prepCalls += 1;
            return {
              enabled: true,
              items: [
                {
                  agendaId: AGENDA_1,
                  previousMeetingId: MEETING_ID,
                  previousMeetingTitle: 'Họp tuần trước',
                  previousMeetingDate: '2026-12-01T08:00:00.000Z',
                  decisions: ['Chốt giá bán lẻ'],
                  openActions: [{ title: 'Cập nhật bảng giá', dueDate: '2026-12-05' }],
                },
              ],
            };
          },
          next: async () => {
            nextCalls += 1;
            return {
              enabled: true,
              events: [
                {
                  id: AGENDA_1,
                  title: 'Họp tuần tới',
                  startsAt: '2026-12-08T08:00:00.000Z',
                  endsAt: '2026-12-08T09:00:00.000Z',
                  joinHost: 'zoom.us',
                },
              ],
            };
          },
        },
      },
    } as unknown as LudyClient;

    expect(await loadAgendaPrep({ client, isOffline: true }, { role: 'member' })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(await loadAgendaPrep({ client }, { role: 'viewer' })).toEqual({
      ok: false,
      reason: 'viewer',
    });
    expect(prepCalls).toBe(0);

    const paired = await loadAgendaPrep({ client }, { role: 'member' });
    expect(paired.ok).toBe(true);
    if (paired.ok) {
      expect(paired.value.enabled).toBe(true);
      expect(paired.value.cards[0]?.upcomingTitle).toBe('Họp tuần tới');
      expect(paired.value.cards[0]?.upcomingPlatform).toBe('Zoom');
      expect(paired.value.cards[0]?.decisions).toEqual(['Chốt giá bán lẻ']);
    }
    expect(prepCalls).toBe(1);
    expect(nextCalls).toBe(1);

    // Empty prep items skips calling agenda.next.
    const emptyClient = {
      meetings: {
        agenda: {
          prep: async () => ({ enabled: false, items: [] }),
          next: async () => {
            nextCalls += 1;
            return { enabled: false, events: [] };
          },
        },
      },
    } as unknown as LudyClient;
    expect(await loadAgendaPrep({ client: emptyClient }, { role: 'member' })).toEqual({
      ok: true,
      value: { enabled: false, cards: [] },
    });
    expect(nextCalls).toBe(1);

    // Non-fatal failure on agenda.next preserves prep card; auth error notifies kernel handler.
    let authNotified = false;
    const partialFailClient = {
      meetings: {
        agenda: {
          prep: async () => ({
            enabled: true,
            items: [
              {
                agendaId: AGENDA_1,
                previousMeetingId: MEETING_ID,
                previousMeetingTitle: 'Họp tuần trước',
                previousMeetingDate: '2026-12-01T08:00:00.000Z',
                decisions: ['Chốt giá'],
                openActions: [],
              },
            ],
          }),
          next: async () => {
            throw Object.assign(new Error('Unauthorized'), { code: 'UNAUTHORIZED', status: 401 });
          },
        },
      },
    } as unknown as LudyClient;

    const degraded = await loadAgendaPrep(
      {
        client: partialFailClient,
        onKernelError: () => {
          authNotified = true;
        },
      },
      { role: 'member' },
    );
    expect(degraded.ok).toBe(true);
    expect(authNotified).toBe(true);
    if (degraded.ok) {
      expect(degraded.value.cards[0]?.upcomingTitle).toBeNull();
      expect(degraded.value.cards[0]?.decisions).toEqual(['Chốt giá']);
    }
  });

  it('loadOpenActionItems passes All/Mine scope, fetches org chart when requested, and blocks viewers/offline', async () => {
    const seenInputs: unknown[] = [];
    const row = fakeOpenRow();
    const client = {
      meetings: {
        actionItems: {
          openList: async (input: unknown) => {
            seenInputs.push(input);
            return {
              rows: [row],
              hasMore: false,
              totalOpen: 1,
              overdueCount: 0,
              partyOptions: [],
              dealOptions: [],
              projectOptions: [],
            };
          },
        },
      },
      chart: {
        get: async () => ({ positions: [{ id: POS_1, title: 'Chuyên viên', status: 'active' }] }),
      },
    } as unknown as LudyClient;

    expect(await loadOpenActionItems({ client, isOffline: true }, { role: 'member' })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(await loadOpenActionItems({ client }, { role: 'viewer' })).toEqual({
      ok: false,
      reason: 'viewer',
    });
    expect(seenInputs).toHaveLength(0);

    const allRes = await loadOpenActionItems({ client }, { role: 'member', ownerScope: 'all', includeChart: true });
    expect(allRes.ok).toBe(true);
    if (allRes.ok) {
      expect(allRes.value.result.rows).toHaveLength(1);
      expect(allRes.value.chartPositions).toHaveLength(1);
    }

    await loadOpenActionItems({ client }, { role: 'admin', ownerScope: 'mine', offset: 30, limit: 30 });
    expect(seenInputs).toEqual([
      { limit: 30 },
      { ownerScope: 'mine', limit: 30, offset: 30 },
    ]);
  });

  it('acceptOpenActionItem and dismissMeetingActionItem enforce client guards and map server conflict codes', async () => {
    const acceptCalls: unknown[] = [];
    const dismissCalls: unknown[] = [];
    const client = {
      meetings: {
        actionItems: {
          accept: async (input: unknown) => {
            acceptCalls.push(input);
            return { itemId: ITEM_ID, taskId: TASK_ID };
          },
          dismiss: async (input: unknown) => {
            dismissCalls.push(input);
            return { itemId: ITEM_ID, dismissed: true as const };
          },
        },
      },
    } as unknown as LudyClient;

    const stamp = '2026-12-03T10:00:00.000Z';
    const row = fakeOpenRow({ updatedAt: stamp });
    const accepted = await acceptOpenActionItem({ client }, { row, role: 'member', confirmed: true });
    expect(accepted).toEqual({ ok: true, value: { itemId: ITEM_ID, taskId: TASK_ID } });
    expect(acceptCalls[0]).toEqual({
      itemId: ITEM_ID,
      confirmed: true,
      title: 'Gửi báo giá cho khách',
      due: '2026-12-04',
      positionId: POS_1,
      basedOn: stamp,
    });

    expect(
      await acceptOpenActionItem({ client }, { row: fakeOpenRow({ assigned: true }), role: 'member', confirmed: true }),
    ).toEqual({ ok: false, reason: 'already-accepted' });

    // Recorder-only dismiss guards:
    expect(
      await dismissMeetingActionItem({ client, isOffline: true }, { row, role: 'member', confirmed: true }),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await dismissMeetingActionItem({ client }, { row, role: 'viewer', confirmed: true }),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(
      await dismissMeetingActionItem({ client }, { row: fakeOpenRow({ isRecorder: false }), role: 'owner', confirmed: true }),
    ).toEqual({ ok: false, reason: 'auth' });
    expect(
      await dismissMeetingActionItem({ client }, { row, role: 'member', confirmed: false }),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(
      await dismissMeetingActionItem({ client }, { row: fakeOpenRow({ assigned: true }), role: 'member', confirmed: true }),
    ).toEqual({ ok: false, reason: 'already-accepted' });
    expect(dismissCalls).toHaveLength(0);

    expect(await dismissMeetingActionItem({ client }, { row, role: 'member', confirmed: true })).toEqual({
      ok: true,
      value: { itemId: ITEM_ID, dismissed: true },
    });
    expect(dismissCalls).toEqual([{ itemId: ITEM_ID, confirmed: true }]);

    const conflictClient = {
      meetings: {
        actionItems: {
          dismiss: async () => {
            throw Object.assign(new Error('Already dismissed'), { code: 'ACTION_ITEM_DISMISSED', status: 409 });
          },
        },
      },
    } as unknown as LudyClient;
    expect(await dismissMeetingActionItem({ client: conflictClient }, { row, role: 'member', confirmed: true })).toEqual({
      ok: false,
      reason: 'already-dismissed',
      code: 'ACTION_ITEM_DISMISSED',
    });

    const unpublishedClient = {
      meetings: {
        actionItems: {
          dismiss: async () => {
            throw Object.assign(new Error('Not published'), { code: 'ACTION_ITEM_NOT_PUBLISHED', status: 409 });
          },
        },
      },
    } as unknown as LudyClient;
    expect(await dismissMeetingActionItem({ client: unpublishedClient }, { row, role: 'member', confirmed: true })).toEqual({
      ok: false,
      reason: 'stale',
      code: 'ACTION_ITEM_NOT_PUBLISHED',
    });
  });
});

describe('Slice 3e transcript search, transcript read, and minutes-link executors', () => {
  const SEG_1 = '00000000-0000-4000-8000-000000000701';
  const LINK_1 = '00000000-0000-4000-8000-000000000801';
  const TOKEN_1 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_';

  it('searchMeetingTranscripts enforces min query length, blocks offline/viewer, and maps errors', async () => {
    const seen: unknown[] = [];
    const client = {
      meetings: {
        search: async (input: unknown) => {
          seen.push(input);
          return {
            hits: [
              {
                meetingId: MEETING_ID,
                meetingTitle: 'Họp quý 4',
                heldAt: '2026-12-10T08:00:00.000Z',
                segmentId: SEG_1,
                startSeconds: 95,
                speakerLabel: 'Minh',
                text: 'Chốt chiết khấu 5%',
                stage: 'published' as const,
              },
            ],
            hasMore: false,
            capped: false,
          };
        },
      },
    } as unknown as LudyClient;

    expect(await searchMeetingTranscripts({ client, isOffline: true }, { q: 'chiết khấu', role: 'member' })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(await searchMeetingTranscripts({ client }, { q: 'chiết khấu', role: 'viewer' })).toEqual({
      ok: false,
      reason: 'viewer',
    });
    expect(await searchMeetingTranscripts({ client }, { q: ' a ', role: 'member' })).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(seen).toHaveLength(0);

    const res = await searchMeetingTranscripts(
      { client },
      { q: '  chiết khấu ', role: 'member', limit: 20, offset: 0 },
    );
    expect(res.ok).toBe(true);
    expect(seen).toEqual([{ q: 'chiết khấu', limit: 20, offset: 0 }]);

    const rateClient = {
      meetings: {
        search: async () => {
          throw Object.assign(new Error('Too fast'), { code: 'RATE_LIMITED', status: 429, retryAfterSeconds: 12 });
        },
      },
    } as unknown as LudyClient;
    expect(await searchMeetingTranscripts({ client: rateClient }, { q: 'chiết khấu', role: 'member' })).toEqual({
      ok: false,
      reason: 'rate-limited',
      code: 'RATE_LIMITED',
      retryAfterSeconds: 12,
    });
  });

  it('loadMeetingTranscript validates UUID, blocks viewer/offline, and returns segments', async () => {
    const client = {
      meetings: {
        transcript: {
          get: async () => ({
            meetingId: MEETING_ID,
            isRecorder: true,
            stage: 'draft' as const,
            segments: [
              {
                id: SEG_1,
                startSeconds: 10,
                endSeconds: 20,
                speakerLabel: 'Lan',
                text: 'Xin chào cả nhóm',
                stage: 'draft' as const,
                corrected: false,
                source: 'ludy' as const,
              },
            ],
          }),
        },
      },
    } as unknown as LudyClient;

    expect(await loadMeetingTranscript({ client, isOffline: true }, { meetingId: MEETING_ID, role: 'member' })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(await loadMeetingTranscript({ client }, { meetingId: MEETING_ID, role: 'viewer' })).toEqual({
      ok: false,
      reason: 'viewer',
    });
    expect(await loadMeetingTranscript({ client }, { meetingId: 'bad-id', role: 'member' })).toEqual({
      ok: false,
      reason: 'invalid-input',
    });

    const loaded = await loadMeetingTranscript({ client }, { meetingId: MEETING_ID, role: 'member' });
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.value.stage).toBe('draft');
      expect(loaded.value.segments[0]?.id).toBe(SEG_1);
    }
  });

  it('loadMeetingMinutesLinks queries switch.get and list, respects org switch, and enforces role access', async () => {
    let switchCalls = 0;
    let listCalls = 0;
    const client = {
      meetings: {
        minutesLink: {
          switch: {
            get: async () => {
              switchCalls += 1;
              return { enabled: false };
            },
          },
          list: async () => {
            listCalls += 1;
            return {
              enabled: true,
              items: [
                {
                  id: LINK_1,
                  state: 'live' as const,
                  createdAt: '2026-12-10T08:00:00.000Z',
                  expiresAt: '2027-01-09T08:00:00.000Z',
                  revokedAt: null,
                  views: 1,
                  firstViewedAt: null,
                },
              ],
            };
          },
        },
      },
    } as unknown as LudyClient;

    expect(
      await loadMeetingMinutesLinks({ client, isOffline: true }, { meetingId: MEETING_ID, isRecorder: true, role: 'member' }),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await loadMeetingMinutesLinks({ client }, { meetingId: MEETING_ID, isRecorder: true, role: 'viewer' }),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(
      await loadMeetingMinutesLinks({ client }, { meetingId: MEETING_ID, isRecorder: false, role: 'member' }),
    ).toEqual({ ok: false, reason: 'auth' });
    expect(switchCalls).toBe(0);
    expect(listCalls).toBe(0);

    const recorderLoaded = await loadMeetingMinutesLinks(
      { client },
      { meetingId: MEETING_ID, isRecorder: true, role: 'member' },
    );
    expect(recorderLoaded.ok).toBe(true);
    if (recorderLoaded.ok) {
      expect(recorderLoaded.value.enabled).toBe(false);
      expect(recorderLoaded.value.items).toHaveLength(1);
    }
    expect(switchCalls).toBe(1);
    expect(listCalls).toBe(1);

    // Non-recorder admin can inspect existing links for moderation/revocation.
    const adminLoaded = await loadMeetingMinutesLinks(
      { client },
      { meetingId: MEETING_ID, isRecorder: false, role: 'admin' },
    );
    expect(adminLoaded.ok).toBe(true);

    // Missing switch.get fails closed (enabled: false) even when list.enabled is true.
    const noSwitchClient = {
      meetings: {
        minutesLink: {
          list: async () => ({ enabled: true, items: [] }),
        },
      },
    } as unknown as LudyClient;
    expect(
      await loadMeetingMinutesLinks(
        { client: noSwitchClient },
        { meetingId: MEETING_ID, isRecorder: true, role: 'member' },
      ),
    ).toEqual({
      ok: true,
      value: { enabled: false, items: [] },
    });

    const enabledClient = {
      meetings: {
        minutesLink: {
          switch: { get: async () => ({ enabled: true }) },
          list: async () => ({ enabled: true, items: [] }),
        },
      },
    } as unknown as LudyClient;
    expect(
      await loadMeetingMinutesLinks(
        { client: enabledClient },
        { meetingId: MEETING_ID, isRecorder: true, role: 'member' },
      ),
    ).toEqual({
      ok: true,
      value: { enabled: true, items: [] },
    });
  });

  it('createMeetingMinutesLink and revokeMeetingMinutesLink enforce recorder/confirm guards and map server errors', async () => {
    const createCalls: unknown[] = [];
    const revokeCalls: unknown[] = [];
    const client = {
      meetings: {
        minutesLink: {
          create: async (input: unknown) => {
            createCalls.push(input);
            return {
              linkId: LINK_1,
              token: TOKEN_1,
              expiresAt: '2027-01-09T08:00:00.000Z',
              path: `/-/minutes#${TOKEN_1}`,
            };
          },
          revoke: async (input: unknown) => {
            revokeCalls.push(input);
            return { linkId: LINK_1, revoked: true as const };
          },
        },
      },
    } as unknown as LudyClient;

    expect(
      await createMeetingMinutesLink({ client }, { meetingId: MEETING_ID, isRecorder: false, role: 'admin' }),
    ).toEqual({ ok: false, reason: 'auth' });
    expect(
      await createMeetingMinutesLink({ client }, { meetingId: 'bad-id', isRecorder: true, role: 'member' }),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    const created = await createMeetingMinutesLink(
      { client },
      { meetingId: MEETING_ID, isRecorder: true, role: 'member' },
    );
    expect(created).toEqual({
      ok: true,
      value: {
        linkId: LINK_1,
        token: TOKEN_1,
        expiresAt: '2027-01-09T08:00:00.000Z',
        path: `/-/minutes#${TOKEN_1}`,
      },
    });
    expect(createCalls).toEqual([{ meetingId: MEETING_ID }]);

    expect(
      await revokeMeetingMinutesLink(
        { client },
        { meetingId: MEETING_ID, linkId: LINK_1, isRecorder: true, role: 'member', confirmed: false },
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(
      await revokeMeetingMinutesLink(
        { client },
        { meetingId: MEETING_ID, linkId: LINK_1, isRecorder: false, role: 'member', confirmed: true },
      ),
    ).toEqual({ ok: false, reason: 'auth' });
    expect(revokeCalls).toHaveLength(0);

    const revokedByAdmin = await revokeMeetingMinutesLink(
      { client },
      { meetingId: MEETING_ID, linkId: LINK_1, isRecorder: false, role: 'admin', confirmed: true },
    );
    expect(revokedByAdmin).toEqual({ ok: true, value: { linkId: LINK_1, revoked: true } });
    expect(revokeCalls).toEqual([{ meetingId: MEETING_ID, linkId: LINK_1 }]);

    const errorCases: Array<{ code: string; status: number; reason: string }> = [
      { code: 'MINUTES_LINK_OFF', status: 409, reason: 'minutes-link-off' },
      { code: 'MINUTES_NOT_PUBLISHED', status: 409, reason: 'minutes-not-published' },
      { code: 'MINUTES_LINK_LIMIT', status: 409, reason: 'minutes-link-limit' },
      { code: 'MINUTES_LINK_NOT_FOUND', status: 404, reason: 'minutes-link-not-found' },
    ];
    for (const entry of errorCases) {
      const errClient = {
        meetings: {
          minutesLink: {
            create: async () => {
              throw Object.assign(new Error(entry.code), { code: entry.code, status: entry.status });
            },
            revoke: async () => {
              throw Object.assign(new Error(entry.code), { code: entry.code, status: entry.status });
            },
          },
        },
      } as unknown as LudyClient;
      if (entry.reason === 'minutes-link-not-found') {
        expect(
          await revokeMeetingMinutesLink(
            { client: errClient },
            { meetingId: MEETING_ID, linkId: LINK_1, isRecorder: true, role: 'member', confirmed: true },
          ),
        ).toEqual({ ok: false, reason: entry.reason, code: entry.code });
      } else {
        expect(
          await createMeetingMinutesLink(
            { client: errClient },
            { meetingId: MEETING_ID, isRecorder: true, role: 'member' },
          ),
        ).toEqual({ ok: false, reason: entry.reason, code: entry.code });
      }
    }
  });

  it('saveMeetingDraftSummary validates inputs, enforces recorder/offline guards, passes basedOn, and maps DRAFT_STALE and TEMPLATE_MISMATCH', async () => {
    const saveCalls: unknown[] = [];
    const client = {
      meetings: {
        results: {
          saveSummary: async (input: unknown) => {
            saveCalls.push(input);
            return { meetingId: MEETING_ID, decisions: 1 };
          },
        },
      },
    } as unknown as LudyClient;

    expect(
      await saveMeetingDraftSummary(
        { client, isOffline: true },
        {
          meetingId: MEETING_ID,
          isRecorder: true,
          role: 'member',
          template: 'general',
          summaryText: 'Tóm tắt mới',
          sectionValues: {},
          decisions: ['QĐ 1'],
          basedOn: null,
        },
      ),
    ).toEqual({ ok: false, reason: 'offline' });

    expect(
      await saveMeetingDraftSummary(
        { client },
        {
          meetingId: MEETING_ID,
          isRecorder: true,
          role: 'viewer',
          template: 'general',
          summaryText: 'Tóm tắt mới',
          sectionValues: {},
          decisions: [],
        },
      ),
    ).toEqual({ ok: false, reason: 'viewer' });

    expect(
      await saveMeetingDraftSummary(
        { client },
        {
          meetingId: MEETING_ID,
          isRecorder: false,
          role: 'owner',
          template: 'general',
          summaryText: 'Tóm tắt mới',
          sectionValues: {},
          decisions: [],
        },
      ),
    ).toEqual({ ok: false, reason: 'auth' });

    expect(
      await saveMeetingDraftSummary(
        { client },
        {
          meetingId: MEETING_ID,
          isRecorder: true,
          role: 'member',
          template: 'general',
          summaryText: '   ',
          sectionValues: {},
          decisions: ['QĐ 1'],
        },
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    expect(saveCalls).toHaveLength(0);

    const saved = await saveMeetingDraftSummary(
      { client },
      {
        meetingId: MEETING_ID,
        isRecorder: true,
        role: 'member',
        template: 'general',
        summaryText: '  Biên bản họp giao ban  ',
        sectionValues: {},
        decisions: ['  Chốt tiến độ tuần  ', ''],
        basedOn: '2026-12-10T09:00:00.000Z',
      },
    );
    expect(saved).toEqual({ ok: true, value: { meetingId: MEETING_ID, decisions: 1 } });
    expect(saveCalls[0]).toEqual({
      meetingId: MEETING_ID,
      summary: 'Biên bản họp giao ban',
      decisions: ['Chốt tiến độ tuần'],
      basedOn: '2026-12-10T09:00:00.000Z',
    });

    const staleClient = {
      meetings: {
        results: {
          saveSummary: async () => {
            throw Object.assign(new Error('DRAFT_STALE'), { code: 'DRAFT_STALE', status: 409 });
          },
        },
      },
    } as unknown as LudyClient;
    expect(
      await saveMeetingDraftSummary(
        { client: staleClient },
        {
          meetingId: MEETING_ID,
          isRecorder: true,
          role: 'member',
          template: 'general',
          summaryText: 'Nội dung mới',
          sectionValues: {},
          decisions: [],
          basedOn: '2026-12-10T08:00:00.000Z',
        },
      ),
    ).toEqual({ ok: false, reason: 'stale', code: 'DRAFT_STALE' });

    const mismatchClient = {
      meetings: {
        results: {
          saveSummary: async () => {
            throw Object.assign(new Error('TEMPLATE_MISMATCH'), { code: 'TEMPLATE_MISMATCH', status: 422 });
          },
        },
      },
    } as unknown as LudyClient;
    expect(
      await saveMeetingDraftSummary(
        { client: mismatchClient },
        {
          meetingId: MEETING_ID,
          isRecorder: true,
          role: 'member',
          template: 'general',
          summaryText: 'Nội dung mới',
          sectionValues: {},
          decisions: [],
        },
      ),
    ).toEqual({ ok: false, reason: 'template-mismatch', code: 'TEMPLATE_MISMATCH' });
  });

  it('loadMeetingSummaryStatus, summarizeMeetingWithVy, and copyMeetingVySummaryToDraft respect AI-off, budget/Vy refusals, and recorder guards', async () => {
    const RUN_ID = '00000000-0000-4000-8000-000000000601';
    let statusCalls = 0;
    let summarizeCalls = 0;
    const copyCalls: unknown[] = [];

    const client = {
      meetings: {
        results: {
          summaryStatus: async () => {
            statusCalls += 1;
            return { meetingId: MEETING_ID, enabled: true, reason: null };
          },
          summarize: async () => {
            summarizeCalls += 1;
            return { meetingId: MEETING_ID, runId: RUN_ID, state: 'ready' as const, errorCode: null };
          },
          copySummary: async (input: unknown) => {
            copyCalls.push(input);
            return { meetingId: MEETING_ID, decisions: 2, items: 1, dropped: 0 };
          },
        },
      },
    } as unknown as LudyClient;

    // With AI off, summaryStatus fails closed without RPC and summarize/copy refuse cleanly.
    expect(
      await loadMeetingSummaryStatus(
        { client },
        { meetingId: MEETING_ID, isRecorder: true, role: 'member', aiEnabled: false },
      ),
    ).toEqual({
      ok: true,
      value: { meetingId: MEETING_ID, enabled: false, reason: 'off' },
    });
    expect(statusCalls).toBe(0);

    expect(
      await summarizeMeetingWithVy(
        { client },
        { meetingId: MEETING_ID, isRecorder: true, role: 'member', aiEnabled: false },
      ),
    ).toEqual({ ok: false, reason: 'summary-off' });
    expect(
      await copyMeetingVySummaryToDraft(
        { client },
        { meetingId: MEETING_ID, runId: RUN_ID, isRecorder: true, role: 'member', aiEnabled: false },
      ),
    ).toEqual({ ok: false, reason: 'summary-off' });
    expect(summarizeCalls).toBe(0);
    expect(copyCalls).toHaveLength(0);

    expect(
      await loadMeetingSummaryStatus(
        { client },
        { meetingId: MEETING_ID, isRecorder: false, role: 'owner', aiEnabled: true },
      ),
    ).toEqual({ ok: false, reason: 'auth' });

    const statusOk = await loadMeetingSummaryStatus(
      { client },
      { meetingId: MEETING_ID, isRecorder: true, role: 'member', aiEnabled: true },
    );
    expect(statusOk).toEqual({ ok: true, value: { meetingId: MEETING_ID, enabled: true, reason: null } });

    const sumOk = await summarizeMeetingWithVy(
      { client },
      { meetingId: MEETING_ID, isRecorder: true, role: 'member', aiEnabled: true },
    );
    expect(sumOk).toEqual({
      ok: true,
      value: { meetingId: MEETING_ID, runId: RUN_ID, state: 'ready', errorCode: null },
    });

    const copyOk = await copyMeetingVySummaryToDraft(
      { client },
      { meetingId: MEETING_ID, runId: RUN_ID, isRecorder: true, role: 'member', aiEnabled: true },
    );
    expect(copyOk).toEqual({
      ok: true,
      value: { meetingId: MEETING_ID, decisions: 2, items: 1, dropped: 0 },
    });
    expect(copyCalls).toEqual([{ meetingId: MEETING_ID, runId: RUN_ID }]);

    // VY_NOT_ALLOWED (HTTP 403) must NOT map to `auth` (which would wipe meetings cache).
    const vyErrorCases: Array<{ code: string; status: number; reason: string; retryAfterSeconds?: number }> = [
      { code: 'VY_NOT_ALLOWED', status: 403, reason: 'vy-not-allowed' },
      { code: 'AI_BUDGET_EXHAUSTED', status: 422, reason: 'ai-budget' },
      { code: 'AI_STOPPED', status: 422, reason: 'ai-stopped' },
      { code: 'SUMMARY_OFF', status: 422, reason: 'summary-off' },
      { code: 'SUMMARY_BUSY', status: 429, reason: 'summary-busy', retryAfterSeconds: 45 },
      { code: 'TRANSCRIBE_RUNNING', status: 409, reason: 'transcribe-running' },
      { code: 'TRANSCRIPT_EMPTY', status: 422, reason: 'transcript-empty' },
      { code: 'DRAFT_SUMMARY_EXISTS', status: 409, reason: 'draft-exists' },
      { code: 'SUMMARY_ALREADY_COPIED', status: 409, reason: 'already-copied' },
      { code: 'SUMMARY_SOURCE_CHANGED', status: 409, reason: 'summary-source-changed' },
      { code: 'SUMMARY_TEMPLATE_CHANGED', status: 409, reason: 'summary-template-changed' },
      { code: 'SUMMARY_RESULT_NOT_FOUND', status: 404, reason: 'summary-result-unavailable' },
    ];
    for (const entry of vyErrorCases) {
      const errClient = {
        meetings: {
          results: {
            summarize: async () => {
              throw Object.assign(new Error(entry.code), {
                code: entry.code,
                status: entry.status,
                ...(entry.retryAfterSeconds ? { retryAfterSeconds: entry.retryAfterSeconds } : {}),
              });
            },
            copySummary: async () => {
              throw Object.assign(new Error(entry.code), { code: entry.code, status: entry.status });
            },
          },
        },
      } as unknown as LudyClient;
      const res =
        entry.code.startsWith('DRAFT_') || entry.code.includes('COPIED') || entry.code.includes('CHANGED') || entry.code.includes('RESULT')
          ? await copyMeetingVySummaryToDraft(
              { client: errClient },
              { meetingId: MEETING_ID, runId: RUN_ID, isRecorder: true, role: 'member', aiEnabled: true },
            )
          : await summarizeMeetingWithVy(
              { client: errClient },
              { meetingId: MEETING_ID, isRecorder: true, role: 'member', aiEnabled: true },
            );
      expect(res).toMatchObject({
        ok: false,
        reason: entry.reason,
        code: entry.code,
        ...(entry.retryAfterSeconds ? { retryAfterSeconds: entry.retryAfterSeconds } : {}),
      });
    }
  });

  it('reviewMeetingDraft and publishMeetingMinutes require explicit confirmation and map review/publish conflicts cleanly', async () => {
    const reviewCalls: unknown[] = [];
    const publishCalls: unknown[] = [];

    const client = {
      meetings: {
        results: {
          review: async (input: unknown) => {
            reviewCalls.push(input);
            return { meetingId: MEETING_ID, cleared: 2 };
          },
          publish: async (input: unknown) => {
            publishCalls.push(input);
            return { meetingId: MEETING_ID, results: 1, items: 2, chapters: 0, lines: 5 };
          },
        },
      },
    } as unknown as LudyClient;

    expect(
      await reviewMeetingDraft(
        { client },
        { meetingId: MEETING_ID, isRecorder: true, role: 'member', confirmed: false, ids: [ITEM_ID] },
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    expect(
      await reviewMeetingDraft(
        { client },
        { meetingId: MEETING_ID, isRecorder: true, role: 'member', confirmed: true, ids: [] },
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    expect(
      await publishMeetingMinutes(
        { client },
        { meetingId: MEETING_ID, isRecorder: true, role: 'member', confirmed: false },
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    expect(
      await publishMeetingMinutes(
        { client },
        { meetingId: MEETING_ID, isRecorder: false, role: 'owner', confirmed: true },
      ),
    ).toEqual({ ok: false, reason: 'auth' });

    expect(reviewCalls).toHaveLength(0);
    expect(publishCalls).toHaveLength(0);

    const reviewed = await reviewMeetingDraft(
      { client },
      {
        meetingId: MEETING_ID,
        isRecorder: true,
        role: 'member',
        confirmed: true,
        ids: [ITEM_ID, ITEM_ID, 'not-a-uuid'],
        transcriptKey: 'hash-1',
      },
    );
    expect(reviewed).toEqual({ ok: true, value: { meetingId: MEETING_ID, cleared: 2 } });
    expect(reviewCalls).toEqual([
      { meetingId: MEETING_ID, confirmed: true, ids: [ITEM_ID], transcript: 'hash-1' },
    ]);

    const published = await publishMeetingMinutes(
      { client },
      { meetingId: MEETING_ID, isRecorder: true, role: 'member', confirmed: true },
    );
    expect(published).toEqual({
      ok: true,
      value: { meetingId: MEETING_ID, results: 1, items: 2, chapters: 0, lines: 5 },
    });
    expect(publishCalls).toEqual([{ meetingId: MEETING_ID, confirmed: true }]);

    const publishErrors: Array<{ code: string; status: number; reason: string }> = [
      { code: 'DRAFT_NOT_REVIEWED', status: 409, reason: 'draft-not-reviewed' },
      { code: 'STALE_TRANSCRIPT_REVIEW', status: 409, reason: 'stale-transcript-review' },
      { code: 'NOTHING_TO_PUBLISH', status: 409, reason: 'nothing-to-publish' },
      { code: 'CHAPTER_ANCHOR_LOST', status: 409, reason: 'chapter-anchor-lost' },
    ];
    for (const entry of publishErrors) {
      const errClient = {
        meetings: {
          results: {
            review: async () => {
              throw Object.assign(new Error(entry.code), { code: entry.code, status: entry.status });
            },
            publish: async () => {
              throw Object.assign(new Error(entry.code), { code: entry.code, status: entry.status });
            },
          },
        },
      } as unknown as LudyClient;
      const res =
        entry.code === 'STALE_TRANSCRIPT_REVIEW'
          ? await reviewMeetingDraft(
              { client: errClient },
              { meetingId: MEETING_ID, isRecorder: true, role: 'member', confirmed: true, ids: [], transcriptKey: 'k' },
            )
          : await publishMeetingMinutes(
              { client: errClient },
              { meetingId: MEETING_ID, isRecorder: true, role: 'member', confirmed: true },
            );
      expect(res).toEqual({ ok: false, reason: entry.reason, code: entry.code });
    }
  });
});
