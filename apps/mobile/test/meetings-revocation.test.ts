// SPDX-License-Identifier: AGPL-3.0-only
// Unit and behavioral tests for mobile Meetings revocation cache clearing, Open Actions gating, and #9329 follow-ups (#9217, #9290, #9329).
import { QueryClient } from '@tanstack/react-query';
import type { LudyClient } from '@ludy/client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createMeetingMinutesLink, loadMeetingMinutesLinks } from '../src/screens/meetings/actions.ts';
import { createMeetingsCache, evictMeetingFromSnapshot } from '../src/screens/meetings/cache.ts';
import {
  buildMinutesShareUrl,
  clearRevokedMeetingsQueries,
  evictNotFoundMeetingQueries,
  reconcileCreatedMinutesLink,
  resolveMeetingsListAccessState,
  type CreatedMinutesLinkState,
  type MeetingDetail,
  type MeetingListItem,
} from '../src/screens/meetings/model.ts';
import { memoryStore, SERVER } from './helpers.ts';

const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const OTHER_SERVER = 'https://other.example.test';
const USER_1 = 'user-1';
const MEETING_1 = '00000000-0000-4000-8000-000000000101';
const MEETING_2 = '00000000-0000-4000-8000-000000000102';
const LINK_1 = '00000000-0000-4000-8000-000000000801';
const TOKEN_1 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_';

function makeMeetingSummary(id: string, title: string): MeetingListItem {
  return {
    id,
    title,
    language: 'vi',
    visibility: 'attendees',
    status: 'completed',
    recorderUserId: '00000000-0000-4000-8000-000000000901',
    startedAt: '2026-12-01T08:00:00.000Z',
    endedAt: '2026-12-01T08:30:00.000Z',
    lengthSeconds: 1800,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: null,
    audioRetentionDate: '2026-12-31',
    textRetentionDate: null,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: true,
    platform: null,
    readersCount: 2,
    createdAt: '2026-12-01T07:55:00.000Z',
    updatedAt: '2026-12-01T08:35:00.000Z',
    labels: [],
  };
}

function makeMeetingDetailRecord(item: MeetingListItem): MeetingDetail {
  return {
    ...item,
    consentMethod: 'told_at_start',
    consentConfirmedBy: item.recorderUserId,
    consentConfirmedAt: '2026-12-01T08:00:00.000Z',
    consentNoticeVersion: '2026-11-v1',
    recordingStopReason: null,
    platformTranscriptCut: false,
    readers: [item.recorderUserId],
    videoRetentionDate: null,
    isRecorder: true,
    minutesTemplate: null,
  };
}

describe('mobile Meetings revocation React Query cache clearing (#9217)', () => {
  it('removes open-actions, detail, transcript-search, prep, and sibling meetings caches for the revoked scope while preserving the failing query and other tenants', () => {
    const qc = new QueryClient();

    const activeListKey = ['meetings', 'list', SERVER, ORG_A, USER_1, ''] as const;
    const searchListKey = ['meetings', 'list', SERVER, ORG_A, USER_1, 'báo giá'] as const;
    const detailKey = ['meetings', 'detail', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const openActionsAllKey = ['meetings', 'open-actions', SERVER, ORG_A, USER_1, 'all'] as const;
    const openActionsMineKey = ['meetings', 'open-actions', SERVER, ORG_A, USER_1, 'mine'] as const;
    const transcriptSearchKey = ['meetings', 'transcript-search', SERVER, ORG_A, USER_1, 'chiết khấu'] as const;
    const prepKey = ['meetings', 'prep', SERVER, ORG_A, USER_1] as const;
    const transcriptKey = ['meetings', 'transcript', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const minutesLinkKey = ['meetings', 'minutes-link', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const linkTargetsKey = ['meetings', 'link-targets', SERVER, ORG_A, USER_1] as const;
    const consentPolicyKey = ['meetings', 'consent-policy', SERVER, ORG_A] as const;

    const otherOrgOpenActionsKey = ['meetings', 'open-actions', SERVER, ORG_B, USER_1, 'all'] as const;
    const otherOrgDetailKey = ['meetings', 'detail', SERVER, ORG_B, USER_1, MEETING_1] as const;
    const otherServerOpenActionsKey = ['meetings', 'open-actions', OTHER_SERVER, ORG_A, USER_1, 'all'] as const;
    const unrelatedApprovalsKey = ['approvals', 'list', SERVER, ORG_A, USER_1] as const;

    for (const key of [
      activeListKey,
      searchListKey,
      detailKey,
      openActionsAllKey,
      openActionsMineKey,
      transcriptSearchKey,
      prepKey,
      transcriptKey,
      minutesLinkKey,
      linkTargetsKey,
      consentPolicyKey,
      otherOrgOpenActionsKey,
      otherOrgDetailKey,
      otherServerOpenActionsKey,
      unrelatedApprovalsKey,
    ]) {
      qc.setQueryData(key, { seeded: key.join(':') });
    }

    clearRevokedMeetingsQueries(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      preserveQueryKey: activeListKey,
    });

    // Revoked tenant's sibling meetings caches are cleared immediately (preventing 30s staleTime leaks).
    expect(qc.getQueryData(searchListKey)).toBeUndefined();
    expect(qc.getQueryData(detailKey)).toBeUndefined();
    expect(qc.getQueryData(openActionsAllKey)).toBeUndefined();
    expect(qc.getQueryData(openActionsMineKey)).toBeUndefined();
    expect(qc.getQueryData(transcriptSearchKey)).toBeUndefined();
    expect(qc.getQueryData(prepKey)).toBeUndefined();
    expect(qc.getQueryData(transcriptKey)).toBeUndefined();
    expect(qc.getQueryData(minutesLinkKey)).toBeUndefined();
    expect(qc.getQueryData(linkTargetsKey)).toBeUndefined();
    expect(qc.getQueryData(consentPolicyKey)).toBeUndefined();

    // Preserved query key stays intact so its error banner remains visible, and other scopes stay untouched.
    expect(qc.getQueryData(activeListKey)).toBeDefined();
    expect(qc.getQueryData(otherOrgOpenActionsKey)).toBeDefined();
    expect(qc.getQueryData(otherOrgDetailKey)).toBeDefined();
    expect(qc.getQueryData(otherServerOpenActionsKey)).toBeDefined();
    expect(qc.getQueryData(unrelatedApprovalsKey)).toBeDefined();
  });

  it('clears list and open-actions caches when transcript-search or open-actions revokes access', () => {
    const qc = new QueryClient();
    const listKey = ['meetings', 'list', SERVER, ORG_A, USER_1, ''] as const;
    const openActionsAllKey = ['meetings', 'open-actions', SERVER, ORG_A, USER_1, 'all'] as const;
    const openActionsMineKey = ['meetings', 'open-actions', SERVER, ORG_A, USER_1, 'mine'] as const;
    const transcriptSearchKey = ['meetings', 'transcript-search', SERVER, ORG_A, USER_1, 'hợp đồng'] as const;

    qc.setQueryData(listKey, [{ id: MEETING_1 }]);
    qc.setQueryData(openActionsAllKey, { rows: [{ id: 'a1' }] });
    qc.setQueryData(openActionsMineKey, { rows: [{ id: 'a2' }] });
    qc.setQueryData(transcriptSearchKey, { hits: [] });

    clearRevokedMeetingsQueries(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      preserveQueryKey: transcriptSearchKey,
    });
    expect(qc.getQueryData(listKey)).toBeUndefined();
    expect(qc.getQueryData(openActionsAllKey)).toBeUndefined();
    expect(qc.getQueryData(openActionsMineKey)).toBeUndefined();
    expect(qc.getQueryData(transcriptSearchKey)).toBeDefined();

    // When OpenActionsView itself fails, list, transcript-search, and sibling ownerScope caches are cleared.
    qc.setQueryData(listKey, [{ id: MEETING_1 }]);
    qc.setQueryData(openActionsAllKey, { rows: [{ id: 'a1' }] });
    qc.setQueryData(openActionsMineKey, { rows: [{ id: 'a2' }] });
    qc.setQueryData(transcriptSearchKey, { hits: [] });

    clearRevokedMeetingsQueries(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      preserveQueryKey: openActionsMineKey,
    });
    expect(qc.getQueryData(listKey)).toBeUndefined();
    expect(qc.getQueryData(openActionsAllKey)).toBeUndefined();
    expect(qc.getQueryData(transcriptSearchKey)).toBeUndefined();
    expect(qc.getQueryData(openActionsMineKey)).toBeDefined();
  });
});

describe('mobile MeetingsListScreen access & Open Actions gating (#9217)', () => {
  it('blocks OpenActionsView, sub-tab switcher, search controls, record, and prep when module-disabled or auth revoked', () => {
    for (const reason of ['module-disabled', 'auth'] as const) {
      const fromList = resolveMeetingsListAccessState({
        meetingsErrorReason: reason,
        searchErrorReason: null,
        isReadOnly: false,
        role: 'owner',
        subTab: 'actions',
      });
      expect(fromList.isBlocked).toBe(true);
      expect(fromList.isModuleDisabled).toBe(reason === 'module-disabled');
      expect(fromList.isForbidden).toBe(reason === 'auth');
      expect(fromList.showOpenActionsView).toBe(false);
      expect(fromList.showSubTabs).toBe(false);
      expect(fromList.showSearchControls).toBe(false);
      expect(fromList.showRecordButton).toBe(false);
      expect(fromList.showPrepCard).toBe(false);

      const fromSearch = resolveMeetingsListAccessState({
        meetingsErrorReason: null,
        searchErrorReason: reason,
        isReadOnly: false,
        role: 'member',
        subTab: 'actions',
      });
      expect(fromSearch.isBlocked).toBe(true);
      expect(fromSearch.showOpenActionsView).toBe(false);
      expect(fromSearch.showSubTabs).toBe(false);
      expect(fromSearch.showSearchControls).toBe(false);

      const fromChild = resolveMeetingsListAccessState({
        meetingsErrorReason: null,
        searchErrorReason: null,
        childRevocationReason: reason,
        isReadOnly: false,
        role: 'member',
        subTab: 'actions',
      });
      expect(fromChild.isBlocked).toBe(true);
      expect(fromChild.showOpenActionsView).toBe(false);
      expect(fromChild.showSubTabs).toBe(false);
      expect(fromChild.showSearchControls).toBe(false);
    }
  });

  it('allows OpenActionsView and sub-tabs only when active and unblocked, and respects viewer/offline limits', () => {
    const allowed = resolveMeetingsListAccessState({
      meetingsErrorReason: null,
      searchErrorReason: null,
      isReadOnly: false,
      role: 'member',
      subTab: 'actions',
    });
    expect(allowed).toEqual({
      isModuleDisabled: false,
      isForbidden: false,
      isBlocked: false,
      isOffline: false,
      searchIsOffline: false,
      showSubTabs: true,
      showOpenActionsView: true,
      showSearchControls: true,
      showRecordButton: true,
      showPrepCard: true,
    });

    const viewer = resolveMeetingsListAccessState({
      meetingsErrorReason: null,
      searchErrorReason: null,
      isReadOnly: false,
      role: 'viewer',
      subTab: 'meetings',
    });
    expect(viewer.showSubTabs).toBe(true);
    expect(viewer.showOpenActionsView).toBe(false);
    expect(viewer.showSearchControls).toBe(true);
    expect(viewer.showRecordButton).toBe(false);
    expect(viewer.showPrepCard).toBe(false);

    const offline = resolveMeetingsListAccessState({
      meetingsErrorReason: 'offline',
      searchErrorReason: null,
      isReadOnly: false,
      role: 'member',
      subTab: 'actions',
    });
    expect(offline.isBlocked).toBe(false);
    expect(offline.isOffline).toBe(true);
    expect(offline.showSubTabs).toBe(true);
    expect(offline.showOpenActionsView).toBe(true);
  });

  it('wires revocation query clearing and access gating across mobile Meetings screens without importing @ludy/kernel-contract', () => {
    const mobileRoot = join(import.meta.dirname, '..');
    const meetingsDir = join(mobileRoot, 'src', 'screens', 'meetings');
    const listSource = readFileSync(join(meetingsDir, 'MeetingsListScreen.tsx'), 'utf8');
    const openActionsSource = readFileSync(join(meetingsDir, 'OpenActionsView.tsx'), 'utf8');
    const detailSource = readFileSync(join(meetingsDir, 'MeetingDetailScreen.tsx'), 'utf8');
    const askCardSource = readFileSync(join(meetingsDir, 'AskVyMeetingCard.tsx'), 'utf8');
    const renameModalSource = readFileSync(join(meetingsDir, 'SpeakerRenameModal.tsx'), 'utf8');
    const cardSource = readFileSync(join(meetingsDir, 'MinutesLinkCard.tsx'), 'utf8');
    const modelSource = readFileSync(join(meetingsDir, 'model.ts'), 'utf8');

    expect(listSource).toContain('clearRevokedMeetingsQueries');
    expect(listSource).toContain('resolveMeetingsListAccessState');
    expect(listSource).toContain('if (access.showOpenActionsView)');
    expect(listSource).toContain('access.showSubTabs');
    expect(listSource).toContain('access.showSearchControls');
    expect(listSource).toContain('setOpenActionsTotal(null)');

    expect(openActionsSource).toContain('clearRevokedMeetingsQueries');
    expect(openActionsSource).toContain('onScopeRevoked?.(outcome.reason)');
    expect(detailSource).toContain('clearRevokedMeetingsQueries');

    for (const src of [listSource, openActionsSource, detailSource, askCardSource, renameModalSource, cardSource, modelSource]) {
      expect(src).not.toContain('@ludy/kernel-contract');
    }
  });
});

describe('mobile Meetings not-found React Query and snapshot eviction (#9329)', () => {
  it('evicts transcript-search, search, list, open-actions, prep, and meeting-scoped caches without touching sibling meetings or other tenants', () => {
    const qc = new QueryClient();

    const listAllKey = ['meetings', 'list', SERVER, ORG_A, USER_1, ''] as const;
    const listQueryKey = ['meetings', 'list', SERVER, ORG_A, USER_1, 'báo giá'] as const;
    const transcriptSearchKey = ['meetings', 'transcript-search', SERVER, ORG_A, USER_1, 'chiết khấu'] as const;
    const searchKey = ['meetings', 'search', SERVER, ORG_A, USER_1, 'chiết khấu'] as const;
    const openActionsKey = ['meetings', 'open-actions', SERVER, ORG_A, USER_1, 'all'] as const;
    const prepKey = ['meetings', 'prep', SERVER, ORG_A, USER_1] as const;

    const detail1Key = ['meetings', 'detail', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const transcript1Key = ['meetings', 'transcript', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const minutesLink1Key = ['meetings', 'minutes-link', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const speakerSuggestions1Key = ['meetings', 'speaker-suggestions', SERVER, ORG_A, USER_1, MEETING_1, 'run-1'] as const;
    const speakerLinks1Key = ['meetings', 'speaker-links', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const shorthandDetail1Key = ['meetings', 'detail', SERVER, ORG_A, MEETING_1] as const;

    const detail2Key = ['meetings', 'detail', SERVER, ORG_A, USER_1, MEETING_2] as const;
    const transcript2Key = ['meetings', 'transcript', SERVER, ORG_A, USER_1, MEETING_2] as const;
    const minutesLink2Key = ['meetings', 'minutes-link', SERVER, ORG_A, USER_1, MEETING_2] as const;
    const speakerSuggestions2Key = ['meetings', 'speaker-suggestions', SERVER, ORG_A, USER_1, MEETING_2, 'run-2'] as const;
    const speakerLinks2Key = ['meetings', 'speaker-links', SERVER, ORG_A, USER_1, MEETING_2] as const;
    const consentPolicyKey = ['meetings', 'consent-policy', SERVER, ORG_A] as const;
    const linkTargetsKey = ['meetings', 'link-targets', SERVER, ORG_A, USER_1] as const;

    const otherOrgListKey = ['meetings', 'list', SERVER, ORG_B, USER_1, ''] as const;
    const otherOrgSearchKey = ['meetings', 'transcript-search', SERVER, ORG_B, USER_1, 'chiết khấu'] as const;
    const otherServerListKey = ['meetings', 'list', OTHER_SERVER, ORG_A, USER_1, ''] as const;
    const otherServerSearchKey = ['meetings', 'transcript-search', OTHER_SERVER, ORG_A, USER_1, 'chiết khấu'] as const;
    const unrelatedApprovalsKey = ['approvals', 'list', SERVER, ORG_A, USER_1] as const;

    const allKeys = [
      listAllKey,
      listQueryKey,
      transcriptSearchKey,
      searchKey,
      openActionsKey,
      prepKey,
      detail1Key,
      transcript1Key,
      minutesLink1Key,
      speakerSuggestions1Key,
      speakerLinks1Key,
      shorthandDetail1Key,
      detail2Key,
      transcript2Key,
      minutesLink2Key,
      speakerSuggestions2Key,
      speakerLinks2Key,
      consentPolicyKey,
      linkTargetsKey,
      otherOrgListKey,
      otherOrgSearchKey,
      otherServerListKey,
      otherServerSearchKey,
      unrelatedApprovalsKey,
    ] as const;

    for (const key of allKeys) {
      qc.setQueryData(key, { seeded: key.join(':') });
    }

    // Case 1: detailQuery fails with not-found -> preserve detail1Key, evict search/list/transcript/minutes-link.
    evictNotFoundMeetingQueries(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      meetingId: MEETING_1,
      preserveQueryKey: detail1Key,
    });

    expect(qc.getQueryData(listAllKey)).toBeUndefined();
    expect(qc.getQueryData(listQueryKey)).toBeUndefined();
    expect(qc.getQueryData(transcriptSearchKey)).toBeUndefined();
    expect(qc.getQueryData(searchKey)).toBeUndefined();
    expect(qc.getQueryData(openActionsKey)).toBeUndefined();
    expect(qc.getQueryData(prepKey)).toBeUndefined();
    expect(qc.getQueryData(transcript1Key)).toBeUndefined();
    expect(qc.getQueryData(minutesLink1Key)).toBeUndefined();
    expect(qc.getQueryData(speakerSuggestions1Key)).toBeUndefined();
    expect(qc.getQueryData(speakerLinks1Key)).toBeUndefined();
    expect(qc.getQueryData(shorthandDetail1Key)).toBeUndefined();

    // Failing query key, sibling meeting in same org, scope settings, and other orgs/servers remain intact.
    expect(qc.getQueryData(detail1Key)).toBeDefined();
    expect(qc.getQueryData(detail2Key)).toBeDefined();
    expect(qc.getQueryData(transcript2Key)).toBeDefined();
    expect(qc.getQueryData(minutesLink2Key)).toBeDefined();
    expect(qc.getQueryData(speakerSuggestions2Key)).toBeDefined();
    expect(qc.getQueryData(speakerLinks2Key)).toBeDefined();
    expect(qc.getQueryData(consentPolicyKey)).toBeDefined();
    expect(qc.getQueryData(linkTargetsKey)).toBeDefined();
    expect(qc.getQueryData(otherOrgListKey)).toBeDefined();
    expect(qc.getQueryData(otherOrgSearchKey)).toBeDefined();
    expect(qc.getQueryData(otherServerListKey)).toBeDefined();
    expect(qc.getQueryData(otherServerSearchKey)).toBeDefined();
    expect(qc.getQueryData(unrelatedApprovalsKey)).toBeDefined();

    // Case 2: transcriptQuery fails with not-found -> preserve transcript1Key, evict detail1Key & list/search.
    for (const key of [listAllKey, transcriptSearchKey, detail1Key, transcript1Key, minutesLink1Key]) {
      qc.setQueryData(key, { seeded: key.join(':') });
    }
    evictNotFoundMeetingQueries(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      meetingId: MEETING_1,
      preserveQueryKey: transcript1Key,
    });
    expect(qc.getQueryData(listAllKey)).toBeUndefined();
    expect(qc.getQueryData(transcriptSearchKey)).toBeUndefined();
    expect(qc.getQueryData(detail1Key)).toBeUndefined();
    expect(qc.getQueryData(minutesLink1Key)).toBeUndefined();
    expect(qc.getQueryData(transcript1Key)).toBeDefined();
    expect(qc.getQueryData(detail2Key)).toBeDefined();
  });

  it('prunes revoked meetings from both persisted meetingsCache and in-memory cachedSnapshot', async () => {
    const store = memoryStore();
    const now = 1_764_500_100_000;
    const cache = createMeetingsCache(store, { now: () => now });
    const m1 = makeMeetingSummary(MEETING_1, 'Cuộc họp đã thu hồi');
    const m2 = makeMeetingSummary(MEETING_2, 'Cuộc họp còn hiệu lực');

    await cache.upsertList({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      savedAt: now,
      items: [m1, m2],
    });
    const snap = await cache.upsertDetail({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      savedAt: now,
      meeting: makeMeetingDetailRecord(m1),
      results: null,
    });
    expect(snap?.meetings.map((m) => m.id)).toEqual([MEETING_1, MEETING_2]);
    expect(snap?.details[MEETING_1]).toBeDefined();

    const prunedInMemory = evictMeetingFromSnapshot(snap, MEETING_1);
    expect(prunedInMemory?.meetings.map((m) => m.id)).toEqual([MEETING_2]);
    expect(prunedInMemory?.details[MEETING_1]).toBeUndefined();
    expect(evictMeetingFromSnapshot(prunedInMemory, MEETING_1)).toBe(prunedInMemory);
    expect(evictMeetingFromSnapshot(null, MEETING_1)).toBeNull();

    await cache.evictMeeting({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      meetingId: MEETING_1,
    });
    const reloaded = await cache.load(SERVER, ORG_A, USER_1);
    expect(reloaded?.meetings.map((m) => m.id)).toEqual([MEETING_2]);
    expect(reloaded?.details[MEETING_1]).toBeUndefined();
  });

  it('wires not-found eviction in MeetingDetailScreen and MeetingsListScreen', () => {
    const meetingsDir = join(import.meta.dirname, '..', 'src', 'screens', 'meetings');
    const detailSource = readFileSync(join(meetingsDir, 'MeetingDetailScreen.tsx'), 'utf8');
    const listSource = readFileSync(join(meetingsDir, 'MeetingsListScreen.tsx'), 'utf8');

    expect(detailSource).toContain('evictNotFoundMeetingQueries');
    expect(detailSource).toContain('handleMeetingNotFoundFromQuery(detailQueryKey, startEpoch, activeScope)');
    expect(detailSource).toContain('handleMeetingNotFoundFromQuery(transcriptQueryKey, startEpoch, activeScope)');
    expect(detailSource).toContain('onMeetingNotFound?.(meetingId)');
    expect(listSource).toContain('onMeetingNotFound=');
    expect(listSource).toContain('evictMeetingFromSnapshot');
  });
});

describe('mobile MinutesLinkCard remote revoke and disabled sharing reconciliation (#9329)', () => {
  it('clears createdLink when refreshed server state disables sharing, revokes/expires the link, or omits it', async () => {
    let switchEnabled = true;
    let items: Array<{
      id: string;
      state: 'live' | 'expired' | 'revoked';
      createdAt: string;
      expiresAt: string;
      revokedAt: string | null;
      views: number;
      firstViewedAt: string | null;
    }> = [];

    const client = {
      meetings: {
        minutesLink: {
          switch: {
            get: async () => ({ enabled: switchEnabled }),
          },
          create: async () => ({
            linkId: LINK_1,
            token: TOKEN_1,
            expiresAt: '2027-01-09T08:00:00.000Z',
            path: `/-/minutes#${TOKEN_1}`,
          }),
          list: async () => ({
            enabled: switchEnabled,
            items,
          }),
        },
      },
    } as unknown as LudyClient;

    const createdOutcome = await createMeetingMinutesLink(
      { client },
      { meetingId: MEETING_1, isRecorder: true, role: 'member' },
    );
    expect(createdOutcome.ok).toBe(true);
    if (!createdOutcome.ok) return;

    const shareUrl = buildMinutesShareUrl(SERVER, {
      path: createdOutcome.value.path,
      token: createdOutcome.value.token,
    });
    expect(shareUrl).not.toBeNull();
    const createdLink: CreatedMinutesLinkState = {
      linkId: createdOutcome.value.linkId,
      url: shareUrl ?? '',
      expiresAt: createdOutcome.value.expiresAt,
    };

    // Refresh while link is live and sharing enabled -> keeps createdLink.
    items = [
      {
        id: LINK_1,
        state: 'live',
        createdAt: '2026-12-10T08:00:00.000Z',
        expiresAt: '2027-01-09T08:00:00.000Z',
        revokedAt: null,
        views: 0,
        firstViewedAt: null,
      },
    ];
    const liveRefresh = await loadMeetingMinutesLinks(
      { client },
      { meetingId: MEETING_1, isRecorder: true, role: 'member' },
    );
    expect(liveRefresh.ok).toBe(true);
    if (!liveRefresh.ok) return;
    expect(reconcileCreatedMinutesLink(createdLink, liveRefresh.value)).toBe(createdLink);

    // Sharing disabled on org even while link item is still marked live -> clears createdLink.
    switchEnabled = false;
    const disabledRefresh = await loadMeetingMinutesLinks(
      { client },
      { meetingId: MEETING_1, isRecorder: true, role: 'member' },
    );
    expect(disabledRefresh.ok).toBe(true);
    if (!disabledRefresh.ok) return;
    expect(disabledRefresh.value.enabled).toBe(false);
    expect(reconcileCreatedMinutesLink(createdLink, disabledRefresh.value)).toBeNull();

    // Sharing re-enabled, link revoked remotely on another session -> clears createdLink.
    switchEnabled = true;
    items = [
      {
        id: LINK_1,
        state: 'revoked',
        createdAt: '2026-12-10T08:00:00.000Z',
        expiresAt: '2027-01-09T08:00:00.000Z',
        revokedAt: '2026-12-10T09:00:00.000Z',
        views: 1,
        firstViewedAt: '2026-12-10T08:15:00.000Z',
      },
    ];
    const revokedRefresh = await loadMeetingMinutesLinks(
      { client },
      { meetingId: MEETING_1, isRecorder: true, role: 'member' },
    );
    expect(revokedRefresh.ok).toBe(true);
    if (!revokedRefresh.ok) return;
    expect(reconcileCreatedMinutesLink(createdLink, revokedRefresh.value)).toBeNull();

    // Link expired or absent from refreshed list -> clears createdLink.
    expect(
      reconcileCreatedMinutesLink(createdLink, {
        enabled: true,
        items: [
          {
            id: LINK_1,
            state: 'expired',
            createdAt: '2026-12-10T08:00:00.000Z',
            expiresAt: '2027-01-09T08:00:00.000Z',
            revokedAt: null,
            views: 1,
            firstViewedAt: '2026-12-10T08:15:00.000Z',
          },
        ],
      }),
    ).toBeNull();
    expect(reconcileCreatedMinutesLink(createdLink, { enabled: true, items: [] })).toBeNull();
    expect(reconcileCreatedMinutesLink(null, liveRefresh.value)).toBeNull();
    expect(reconcileCreatedMinutesLink(createdLink, null)).toBe(createdLink);
  });

  it('wires reconcileCreatedMinutesLink and disabledByOrg guard in MinutesLinkCard', () => {
    const meetingsDir = join(import.meta.dirname, '..', 'src', 'screens', 'meetings');
    const cardSource = readFileSync(join(meetingsDir, 'MinutesLinkCard.tsx'), 'utf8');

    expect(cardSource).toContain('reconcileCreatedMinutesLink');
    expect(cardSource).toContain('latestFetchSeqRef.current > minValidFetchSeqRef.current');
    expect(cardSource).toContain('{createdLink && !permissions.disabledByOrg ?');
  });
});
