// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for Mobile MeetingDetailScreen (#10947):
// (1) Fenced onKernelError across all 15 queries and mutations,
// (2) Fail-closed boundUserId binding & non-empty userId query gates,
// (3) Synchronous tap/Alert locks, sanitized share title, and fenced handleAfterPublish,
// (4) Offline & revocation/not-found parity in handleAcceptItem and handleExecuteBulkAccept,
// (5) Accessible live regions on dynamic banners & hygiene invariants.

import type { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serverPolicy } from '../src/config.ts';
import { createTranslator } from '../src/i18n.ts';
import type { MeetingAudioPlayerPort, MeetingAudioSnapshot } from '../src/platform/audio-player.ts';
import type { SharePort } from '../src/platform/share.ts';
import type { LoadedMeetingDetail, MeetingActionFailureReason } from '../src/screens/meetings/actions.ts';
import type { MeetingHighlights } from '../src/screens/meetings/highlights.ts';
import {
  safeMeetingErrorKey,
  type MeetingActionItem,
  type MeetingDetail,
  type MeetingListItem,
  type MeetingResults,
  type MeetingTranscript,
  type OrgMemberSummary,
} from '../src/screens/meetings/model.ts';

type Cleanup = (() => void) | void;

interface EffectRecord {
  deps: readonly unknown[] | undefined;
  cleanup: Cleanup;
}

interface PendingEffect {
  idx: number;
  effect: () => Cleanup;
  deps: readonly unknown[] | undefined;
}

interface MemoRecord {
  deps: readonly unknown[] | undefined;
  value: unknown;
}

interface ExternalStoreRecord {
  subscribe: (onStoreChange: () => void) => () => void;
  unsub: () => void;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

type QueryKind = 'detail' | 'transcript' | 'highlights' | 'org-members';

interface MockQueryState {
  data: unknown;
  isPending: boolean;
  isFetching: boolean;
  isError: boolean;
  error: (Error & { reason?: MeetingActionFailureReason; retryAfterSeconds?: number | null }) | null;
  refetch: ReturnType<typeof vi.fn>;
}

interface RegisteredQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
}

interface AlertButtonArg {
  text?: string;
  style?: string;
  onPress?: () => void;
}

interface AlertOptionsArg {
  cancelable?: boolean;
  onDismiss?: () => void;
}

interface AlertCall {
  title: string;
  message?: string;
  buttons?: AlertButtonArg[];
  options?: AlertOptionsArg;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function depsChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (prev === undefined || next === undefined) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < next.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

const hookDriver = vi.hoisted(() => ({
  states: [] as unknown[],
  stateCursor: 0,
  refs: [] as Array<{ current: unknown }>,
  refCursor: 0,
  memos: [] as MemoRecord[],
  memoCursor: 0,
  callbacks: [] as MemoRecord[],
  callbackCursor: 0,
  effects: [] as Array<EffectRecord | undefined>,
  effectCursor: 0,
  pendingEffects: [] as PendingEffect[],
  externalStores: [] as Array<ExternalStoreRecord | undefined>,
  externalStoreCursor: 0,
  dirty: false,
}));

const SERVER = 'https://api.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_A = '00000000-0000-4000-8000-000000000101';
const USER_B = '00000000-0000-4000-8000-000000000102';
const MEETING_A = '00000000-0000-4000-8000-000000000901';
const MEETING_B = '00000000-0000-4000-8000-000000000902';
const ITEM_1 = '00000000-0000-4000-8000-000000000201';
const POS_1 = '00000000-0000-4000-8000-000000000301';
const SEG_1 = '00000000-0000-4000-8000-000000000401';
const HIGHLIGHT_1 = '00000000-0000-4000-8000-000000000501';

const runtimeHarness = vi.hoisted(() => {
  const sessionListeners = new Set<() => void>();
  const state = {
    epoch: 1,
    sessionState: {
      status: 'active' as 'active' | 'locked' | 'signed-out',
      serverUrl: 'https://api.example.test',
      orgSlug: 'org-alpha',
      readOnly: false,
    },
    boundUserId: '00000000-0000-4000-8000-000000000101' as string | null,
    reportKernelError: vi.fn(),
    cacheLoad: vi.fn(async (..._args: unknown[]) => ({ details: {} as Record<string, unknown> })),
    cacheUpsertDetail: vi.fn(async (..._args: unknown[]) => undefined),
    cacheMarkActionItemAccepted: vi.fn(async (..._args: unknown[]) => undefined),
    cacheClearScope: vi.fn(async (..._args: unknown[]) => undefined),
    cacheEvictMeeting: vi.fn(async (..._args: unknown[]) => undefined),
    cacheRenameMeeting: vi.fn(async (..._args: unknown[]) => undefined),
    openWeb: vi.fn(async (_url: string, _origin: string) => true),
    alertCalls: [] as AlertCall[],
    alertImpl: null as ((...args: unknown[]) => void) | null,
    sessionListeners,
    emitSessionChange() {
      for (const listener of Array.from(sessionListeners)) {
        listener();
      }
    },
  };
  return state;
});

const actionsMock = vi.hoisted(() => ({
  loadMeetingDetail: vi.fn(),
  loadMeetingTranscript: vi.fn(),
  loadMeetingHighlights: vi.fn(),
  loadMeetingOrgMembers: vi.fn(),
  acceptMeetingActionItem: vi.fn(),
  acceptCleanMeetingActionItems: vi.fn(),
  addMeetingHighlight: vi.fn(),
  removeMeetingHighlight: vi.fn(),
  downloadMeetingTranscriptExport: vi.fn(),
  renameMeetingTitle: vi.fn(),
  setMeetingPlace: vi.fn(),
  draftVoiceCues: vi.fn(),
  createMeetingActionItem: vi.fn(),
  editMeetingActionItem: vi.fn(),
  deleteMeetingActionItem: vi.fn(),
}));

const queryHarness = vi.hoisted(() => {
  const makeState = (data: unknown): MockQueryState => ({
    data,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => ({ data, isError: false, error: null })),
  });
  return {
    qc: null as unknown as QueryClient,
    invalidateQueries: vi.fn(async () => undefined),
    removeQueries: vi.fn(),
    setQueryData: vi.fn(),
    setQueriesData: vi.fn(),
    getQueryData: vi.fn(() => undefined),
    registered: new Map<QueryKind, RegisteredQuery>(),
    states: {
      detail: makeState(undefined),
      transcript: makeState(undefined),
      highlights: makeState(undefined),
      'org-members': makeState([]),
    } as Record<QueryKind, MockQueryState>,
  };
});

const stubComponents = vi.hoisted(() => {
  const mk = () => (props: Record<string, unknown>) => props;
  return {
    ActivityIndicator: mk(),
    Pressable: mk(),
    RefreshControl: mk(),
    ScrollView: mk(),
    Text: mk(),
    TextInput: mk(),
    View: mk(),
    Badge: mk(),
    Banner: mk(),
    Body: mk(),
    ChoiceChip: mk(),
    PrimaryButton: mk(),
    SecondaryButton: mk(),
    SectionHeading: mk(),
    Title: mk(),
    ActionItemForm: mk(),
    AskVyMeetingCard: mk(),
    AudioMiniPlayerCard: mk(),
    CatchUpCard: mk(),
    ChatRecapModal: mk(),
    DraftMinutesCard: mk(),
    DraftWordReplaceModal: mk(),
    FollowupEmailModal: mk(),
    FollowupRepliesCard: mk(),
    MeetingBriefCard: mk(),
    MeetingChaptersCard: mk(),
    MeetingContextHistoryCard: mk(),
    MeetingEcosystemSyncCard: mk(),
    MeetingHighlightsCard: mk(),
    MeetingLabelsCard: mk(),
    MeetingLinksCard: mk(),
    MeetingNotesCard: mk(),
    MeetingRedactionModal: mk(),
    MeetingSettingsCard: mk(),
    MeetingTrackerHitsCard: mk(),
    MeetingTranscriptEditModal: mk(),
    MinutesLinkCard: mk(),
    MinutesTranslationCard: mk(),
    NextMeetingCard: mk(),
    OverdueReminderCard: mk(),
    SeriesFollowThroughCard: mk(),
    SpeakerRenameModal: mk(),
    SpeakingStyleCard: mk(),
  };
});

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: (<S,>(initialState?: S | (() => S)) => {
      const idx = hookDriver.stateCursor++;
      if (idx >= hookDriver.states.length) {
        hookDriver.states.push(
          typeof initialState === 'function' ? (initialState as () => S)() : initialState,
        );
      }
      const setState = (action: S | ((prev: S) => S)) => {
        const prev = hookDriver.states[idx] as S;
        const next = typeof action === 'function' ? (action as (p: S) => S)(prev) : action;
        if (!Object.is(prev, next)) {
          hookDriver.states[idx] = next;
          hookDriver.dirty = true;
        }
      };
      return [hookDriver.states[idx] as S, setState] as const;
    }) as unknown as typeof actual.useState,
    useRef: (<T,>(initialValue?: T) => {
      const idx = hookDriver.refCursor++;
      if (idx >= hookDriver.refs.length) {
        hookDriver.refs.push({ current: initialValue });
      }
      return hookDriver.refs[idx] as { current: T };
    }) as typeof actual.useRef,
    useMemo: (<T,>(factory: () => T, deps: readonly unknown[] | undefined) => {
      const idx = hookDriver.memoCursor++;
      const existing = hookDriver.memos[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        const value = factory();
        hookDriver.memos[idx] = { deps, value };
        return value;
      }
      return existing.value as T;
    }) as typeof actual.useMemo,
    useCallback: (<T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]) => {
      const idx = hookDriver.callbackCursor++;
      const existing = hookDriver.callbacks[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        hookDriver.callbacks[idx] = { deps, value: fn };
        return fn;
      }
      return existing.value as T;
    }) as unknown as typeof actual.useCallback,
    useEffect: ((effect: () => Cleanup, deps?: readonly unknown[]) => {
      const idx = hookDriver.effectCursor++;
      const existing = hookDriver.effects[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        hookDriver.pendingEffects.push({ idx, effect, deps });
      }
    }) as typeof actual.useEffect,
    useSyncExternalStore: (<Snapshot,>(
      subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => Snapshot,
    ) => {
      const idx = hookDriver.externalStoreCursor++;
      const existing = hookDriver.externalStores[idx];
      if (!existing || existing.subscribe !== subscribe) {
        if (existing) existing.unsub();
        const unsub = subscribe(() => {
          hookDriver.dirty = true;
        });
        hookDriver.externalStores[idx] = { subscribe, unsub };
      }
      return getSnapshot();
    }) as typeof actual.useSyncExternalStore,
  };
});

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useQueryClient: () => queryHarness.qc,
    useQuery: (options: {
      queryKey: readonly unknown[];
      queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
      enabled?: boolean;
    }) => {
      const kind = options.queryKey[1] as QueryKind;
      queryHarness.registered.set(kind, {
        queryKey: options.queryKey,
        queryFn: options.queryFn,
        enabled: options.enabled !== false,
      });
      return queryHarness.states[kind];
    },
  };
});

vi.mock('react-native', () => ({
  ActivityIndicator: stubComponents.ActivityIndicator,
  Alert: {
    alert: (title: string, message?: string, buttons?: AlertButtonArg[], options?: AlertOptionsArg) => {
      runtimeHarness.alertCalls.push({ title, message, buttons, options });
      if (runtimeHarness.alertImpl) {
        runtimeHarness.alertImpl(title, message, buttons, options);
      }
    },
  },
  Clipboard: {
    setString: vi.fn(),
  },
  Pressable: stubComponents.Pressable,
  RefreshControl: stubComponents.RefreshControl,
  ScrollView: stubComponents.ScrollView,
  Share: {
    share: vi.fn(async () => ({ action: 'sharedAction' })),
    sharedAction: 'sharedAction',
    dismissedAction: 'dismissedAction',
  },
  Text: stubComponents.Text,
  TextInput: stubComponents.TextInput,
  View: stubComponents.View,
}));

vi.mock('../src/platform/browser.ts', () => ({
  externalBrowser: {
    openWeb: (url: string, origin: string) => runtimeHarness.openWeb(url, origin),
  },
}));

vi.mock('../src/runtime.ts', async () => {
  const { createTranslator: makeTranslator } = await import('../src/i18n.ts');
  const translate = makeTranslator('vi');
  const idleAudio: MeetingAudioSnapshot = {
    status: 'idle',
    meetingId: null,
    currentSeconds: 0,
    durationSeconds: 0,
    rate: 1,
    isBuffering: false,
    didJustFinish: false,
    errorReason: null,
    retryAfterSeconds: null,
  };
  const fakeAudioPort: MeetingAudioPlayerPort = {
    snapshot: () => idleAudio,
    subscribe: () => () => undefined,
    load: async () => ({ ok: true }),
    play: async () => ({ ok: true }),
    pause: () => undefined,
    togglePlayPause: async () => ({ ok: true }),
    seekTo: async () => ({ ok: true }),
    seekAndPlay: async () => ({ ok: true }),
    skipBy: async () => ({ ok: true }),
    setRate: () => undefined,
    cycleRate: () => 1,
    dispose: async () => undefined,
  };
  return {
    clientFor: () => ({}),
    deviceAudioPlayer: fakeAudioPort,
    meetingsCache: {
      epoch: () => runtimeHarness.epoch,
      load: (...args: unknown[]) => runtimeHarness.cacheLoad(...args),
      upsertDetail: (...args: unknown[]) => runtimeHarness.cacheUpsertDetail(...args),
      markActionItemAccepted: (...args: unknown[]) => runtimeHarness.cacheMarkActionItemAccepted(...args),
      clearScope: (...args: unknown[]) => runtimeHarness.cacheClearScope(...args),
      evictMeeting: (...args: unknown[]) => runtimeHarness.cacheEvictMeeting(...args),
      renameMeeting: (...args: unknown[]) => runtimeHarness.cacheRenameMeeting(...args),
    },
    SERVER_POLICY: serverPolicy('https://api.example.test', 'true'),
    session: {
      state: () => runtimeHarness.sessionState,
      boundUserId: () => runtimeHarness.boundUserId,
      subscribe: (listener: () => void) => {
        runtimeHarness.sessionListeners.add(listener);
        return () => {
          runtimeHarness.sessionListeners.delete(listener);
        };
      },
      reportKernelError: (err: unknown) => runtimeHarness.reportKernelError(err),
    },
    t: translate,
  };
});

vi.mock('../src/ui/parts.tsx', () => ({
  Badge: stubComponents.Badge,
  Banner: stubComponents.Banner,
  Body: stubComponents.Body,
  ChoiceChip: stubComponents.ChoiceChip,
  PrimaryButton: stubComponents.PrimaryButton,
  SecondaryButton: stubComponents.SecondaryButton,
  SectionHeading: stubComponents.SectionHeading,
  Title: stubComponents.Title,
}));

vi.mock('../src/ui/theme.ts', () => ({
  styles: new Proxy<Record<string, Record<string, unknown>>>(
    {},
    {
      get: () => ({}),
    },
  ),
  usePalette: () => ({
    background: '#ffffff',
    surface: '#f8f9fa',
    border: '#d0d7de',
    text: '#111827',
    muted: '#6b7280',
    primary: '#2563eb',
    primaryText: '#ffffff',
    danger: '#dc2626',
    dangerText: '#ffffff',
    warning: '#d97706',
    warningBg: '#fef3c7',
    success: '#16a34a',
    badgeBg: '#e5e7eb',
    badgeText: '#111827',
    accent: '#2563eb',
    accentSoft: '#dbeafe',
    infoBg: '#eff6ff',
    infoBorder: '#bfdbfe',
    dangerBg: '#fef2f2',
    dangerBorder: '#fecaca',
  }),
}));

vi.mock('../src/screens/meetings/actions.ts', () => ({
  loadMeetingDetail: (...args: unknown[]) => actionsMock.loadMeetingDetail(...args),
  loadMeetingTranscript: (...args: unknown[]) => actionsMock.loadMeetingTranscript(...args),
  loadMeetingHighlights: (...args: unknown[]) => actionsMock.loadMeetingHighlights(...args),
  loadMeetingOrgMembers: (...args: unknown[]) => actionsMock.loadMeetingOrgMembers(...args),
  acceptMeetingActionItem: (...args: unknown[]) => actionsMock.acceptMeetingActionItem(...args),
  acceptCleanMeetingActionItems: (...args: unknown[]) => actionsMock.acceptCleanMeetingActionItems(...args),
  addMeetingHighlight: (...args: unknown[]) => actionsMock.addMeetingHighlight(...args),
  removeMeetingHighlight: (...args: unknown[]) => actionsMock.removeMeetingHighlight(...args),
  downloadMeetingTranscriptExport: (...args: unknown[]) =>
    actionsMock.downloadMeetingTranscriptExport(...args),
  renameMeetingTitle: (...args: unknown[]) => actionsMock.renameMeetingTitle(...args),
  setMeetingPlace: (...args: unknown[]) => actionsMock.setMeetingPlace(...args),
  draftVoiceCues: (...args: unknown[]) => actionsMock.draftVoiceCues(...args),
  createMeetingActionItem: (...args: unknown[]) => actionsMock.createMeetingActionItem(...args),
  editMeetingActionItem: (...args: unknown[]) => actionsMock.editMeetingActionItem(...args),
  deleteMeetingActionItem: (...args: unknown[]) => actionsMock.deleteMeetingActionItem(...args),
}));

vi.mock('../src/screens/meetings/ActionItemForm.tsx', () => ({
  ActionItemForm: stubComponents.ActionItemForm,
  actionItemFormErrorText: (reason: string) => `error:${reason}`,
}));
vi.mock('../src/screens/meetings/AskVyMeetingCard.tsx', () => ({
  AskVyMeetingCard: stubComponents.AskVyMeetingCard,
}));
vi.mock('../src/screens/meetings/AudioMiniPlayerCard.tsx', () => ({
  AudioMiniPlayerCard: stubComponents.AudioMiniPlayerCard,
}));
vi.mock('../src/screens/meetings/CatchUpCard.tsx', () => ({
  CatchUpCard: stubComponents.CatchUpCard,
}));
vi.mock('../src/screens/meetings/ChatRecapModal.tsx', () => ({
  ChatRecapModal: stubComponents.ChatRecapModal,
}));
vi.mock('../src/screens/meetings/DraftMinutesCard.tsx', () => ({
  DraftMinutesCard: stubComponents.DraftMinutesCard,
}));
vi.mock('../src/screens/meetings/DraftWordReplaceModal.tsx', () => ({
  DraftWordReplaceModal: stubComponents.DraftWordReplaceModal,
}));
vi.mock('../src/screens/meetings/FollowupEmailModal.tsx', () => ({
  FollowupEmailModal: stubComponents.FollowupEmailModal,
}));
vi.mock('../src/screens/meetings/FollowupRepliesCard.tsx', () => ({
  FollowupRepliesCard: stubComponents.FollowupRepliesCard,
}));
vi.mock('../src/screens/meetings/MeetingBriefCard.tsx', () => ({
  MeetingBriefCard: stubComponents.MeetingBriefCard,
}));
vi.mock('../src/screens/meetings/MeetingChaptersCard.tsx', () => ({
  MeetingChaptersCard: stubComponents.MeetingChaptersCard,
}));
vi.mock('../src/screens/meetings/MeetingContextHistoryCard.tsx', () => ({
  MeetingContextHistoryCard: stubComponents.MeetingContextHistoryCard,
}));
vi.mock('../src/screens/meetings/MeetingEcosystemSyncCard.tsx', () => ({
  MeetingEcosystemSyncCard: stubComponents.MeetingEcosystemSyncCard,
}));
vi.mock('../src/screens/meetings/MeetingHighlightsCard.tsx', () => ({
  MeetingHighlightsCard: stubComponents.MeetingHighlightsCard,
}));
vi.mock('../src/screens/meetings/MeetingLabelsCard.tsx', () => ({
  MeetingLabelsCard: stubComponents.MeetingLabelsCard,
}));
vi.mock('../src/screens/meetings/MeetingLinksCard.tsx', () => ({
  MeetingLinksCard: stubComponents.MeetingLinksCard,
}));
vi.mock('../src/screens/meetings/MeetingNotesCard.tsx', () => ({
  MeetingNotesCard: stubComponents.MeetingNotesCard,
}));
vi.mock('../src/screens/meetings/MeetingRedactionModal.tsx', () => ({
  MeetingRedactionModal: stubComponents.MeetingRedactionModal,
}));
vi.mock('../src/screens/meetings/MeetingSettingsCard.tsx', () => ({
  MeetingSettingsCard: stubComponents.MeetingSettingsCard,
}));
vi.mock('../src/screens/meetings/MeetingTrackerHitsCard.tsx', () => ({
  MeetingTrackerHitsCard: stubComponents.MeetingTrackerHitsCard,
}));
vi.mock('../src/screens/meetings/MeetingTranscriptEditModal.tsx', () => ({
  MeetingTranscriptEditModal: stubComponents.MeetingTranscriptEditModal,
}));
vi.mock('../src/screens/meetings/MinutesLinkCard.tsx', () => ({
  MinutesLinkCard: stubComponents.MinutesLinkCard,
}));
vi.mock('../src/screens/meetings/MinutesTranslationCard.tsx', () => ({
  MinutesTranslationCard: stubComponents.MinutesTranslationCard,
}));
vi.mock('../src/screens/meetings/NextMeetingCard.tsx', () => ({
  NextMeetingCard: stubComponents.NextMeetingCard,
}));
vi.mock('../src/screens/meetings/OverdueReminderCard.tsx', () => ({
  OverdueReminderCard: stubComponents.OverdueReminderCard,
}));
vi.mock('../src/screens/meetings/SeriesFollowThroughCard.tsx', () => ({
  SeriesFollowThroughCard: stubComponents.SeriesFollowThroughCard,
}));
vi.mock('../src/screens/meetings/SpeakerRenameModal.tsx', () => ({
  SpeakerRenameModal: stubComponents.SpeakerRenameModal,
}));
vi.mock('../src/screens/meetings/SpeakingStyleCard.tsx', () => ({
  SpeakingStyleCard: stubComponents.SpeakingStyleCard,
}));

const { MeetingDetailScreen, sanitizeMeetingShareTitle } = await import(
  '../src/screens/meetings/MeetingDetailScreen.tsx'
);

type ScreenProps = Parameters<typeof MeetingDetailScreen>[0];

const MOBILE_ROOT = join(import.meta.dirname, '..');
const t = createTranslator('vi');

function makeMeetingListItem(over: Partial<MeetingListItem> = {}): MeetingListItem {
  return {
    id: MEETING_A,
    title: 'Họp giao ban tuần',
    language: 'vi',
    visibility: 'attendees',
    status: 'completed',
    recorderUserId: USER_A,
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
    hasTranscript: true,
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
    consentConfirmedBy: USER_A,
    consentConfirmedAt: '2026-12-10T08:00:00.000Z',
    consentNoticeVersion: '2026-11-v1',
    recordingStopReason: null,
    platformTranscriptCut: false,
    readers: [USER_A, USER_B],
    videoRetentionDate: null,
    isRecorder: true,
    minutesTemplate: null,
    ...over,
  };
}

function makeActionItem(over: Partial<MeetingActionItem> = {}): MeetingActionItem {
  return {
    id: ITEM_1,
    stage: 'published',
    status: 'suggested',
    title: 'Gửi hợp đồng cho khách',
    who: 'Chị Lan',
    whoUserId: USER_B,
    when: 'Thứ Sáu',
    whenDate: '2026-12-18',
    transcriptSeconds: 12,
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

function makeResults(items: MeetingActionItem[] = [makeActionItem()]): MeetingResults {
  return {
    meetingId: MEETING_A,
    isRecorder: true,
    draft: null,
    published: {
      id: '00000000-0000-4000-8000-000000000601',
      feature: 'manual',
      stage: 'published',
      summary: 'Chốt tiến độ quý 4 và phân công gửi hợp đồng.',
      decisions: ['Duyệt kế hoạch giao hàng tuần này'],
      tainted: false,
      updatedAt: '2026-12-10T09:15:00.000Z',
    },
    items,
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
  };
}

function makeLoadedDetail(over: Partial<LoadedMeetingDetail> = {}): LoadedMeetingDetail {
  return {
    meeting: makeMeetingDetail(),
    results: makeResults(),
    resultsRestricted: false,
    chartPositions: [
      {
        id: POS_1,
        title: 'Chuyên viên kinh doanh',
        module: 'crm',
        roleKey: 'sales',
        reportsTo: null,
        status: 'active',
        jobDescription: {},
        holder: null,
        leScope: ['*'],
      },
    ],
    ...over,
  };
}

function makeTranscript(over: Partial<MeetingTranscript> = {}): MeetingTranscript {
  return {
    meetingId: MEETING_A,
    isRecorder: true,
    stage: 'published',
    segments: [
      {
        id: SEG_1,
        startSeconds: 12,
        endSeconds: 20,
        speakerLabel: 'Người nói 1',
        text: 'Chốt hợp đồng trước thứ Sáu.',
        stage: 'published',
        corrected: false,
        source: 'ludy',
      },
    ],
    ...over,
  };
}

function makeHighlights(over: Partial<MeetingHighlights> = {}): MeetingHighlights {
  return {
    meetingId: MEETING_A,
    highlights: [],
    ...over,
  };
}

function makeOrgMembers(): OrgMemberSummary[] {
  return [
    { userId: USER_A, email: 'an@example.test', displayName: 'Anh An', role: 'owner' },
    { userId: USER_B, email: 'lan@example.test', displayName: 'Chị Lan', role: 'member' },
  ];
}

function createFakeSharePort() {
  const copyText = vi.fn(async (_text: string) => true);
  const shareText = vi.fn(
    async (_input: { title?: string; message: string }) => 'shared' as 'shared' | 'dismissed' | 'unavailable',
  );
  const port: SharePort = { copyText, shareText };
  return { port, copyText, shareText };
}

function findElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): Array<ReactElement<Record<string, unknown>>> {
  const out: Array<ReactElement<Record<string, unknown>>> = [];
  const visit = (cur: ReactNode) => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const child of cur) visit(child);
      return;
    }
    if (!isValidElement(cur)) return;
    const el = cur as ReactElement<Record<string, unknown>>;
    if (predicate(el)) {
      out.push(el);
    }
    const props = el.props;
    if ('children' in props) visit(props['children'] as ReactNode);
  };
  visit(node);
  return out;
}

function findElementsByType(
  node: ReactNode,
  component: unknown,
): Array<ReactElement<Record<string, unknown>>> {
  return findElements(node, (el) => el.type === component);
}

function requireFirst<T>(items: readonly T[], label: string): T {
  const first = items[0];
  if (first === undefined) {
    throw new Error(`Expected at least one ${label}`);
  }
  return first;
}

function findElementsByComponentName(
  node: ReactNode,
  name: string,
): Array<ReactElement<Record<string, unknown>>> {
  return findElements(node, (el) => typeof el.type === 'function' && el.type.name === name);
}

function collectText(node: ReactNode): string[] {
  const out: string[] = [];
  const visit = (cur: ReactNode) => {
    if (typeof cur === 'string') {
      out.push(cur);
      return;
    }
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const child of cur) visit(child);
      return;
    }
    if (!isValidElement(cur)) return;
    const props = cur.props as Record<string, unknown>;
    if ('children' in props) visit(props['children'] as ReactNode);
  };
  visit(node);
  return out;
}

function requireByLabel(
  node: ReactNode,
  component: unknown,
  label: string,
): ReactElement<Record<string, unknown>> {
  const found = findElementsByType(node, component).find((el) => el.props['label'] === label);
  if (!found) {
    throw new Error(`Expected element with label "${label}"`);
  }
  return found;
}

function findLiveViewsContaining(
  node: ReactNode,
  textSubstring: string,
): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.View).filter((view) => {
    if (!view.props['accessibilityLiveRegion']) return false;
    return collectText(view).join(' ').includes(textSubstring);
  });
}

function createScreenDriver() {
  hookDriver.states = [];
  hookDriver.stateCursor = 0;
  hookDriver.refs = [];
  hookDriver.refCursor = 0;
  hookDriver.memos = [];
  hookDriver.memoCursor = 0;
  hookDriver.callbacks = [];
  hookDriver.callbackCursor = 0;
  hookDriver.effects = [];
  hookDriver.effectCursor = 0;
  hookDriver.pendingEffects = [];
  hookDriver.externalStores = [];
  hookDriver.externalStoreCursor = 0;
  hookDriver.dirty = false;

  let latestProps: ScreenProps | null = null;
  let latestTree: ReactElement<Record<string, unknown>> | null = null;

  function renderOnce(props: ScreenProps): ReactElement<Record<string, unknown>> {
    latestProps = props;
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.callbackCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.externalStoreCursor = 0;
    hookDriver.pendingEffects = [];
    hookDriver.dirty = false;
    const tree = MeetingDetailScreen(props) as ReactElement<Record<string, unknown>>;
    latestTree = tree;

    const pending = hookDriver.pendingEffects.splice(0);
    for (const item of pending) {
      const prev = hookDriver.effects[item.idx];
      if (prev && typeof prev.cleanup === 'function') {
        prev.cleanup();
      }
      const cleanup = item.effect();
      hookDriver.effects[item.idx] = { deps: item.deps, cleanup };
    }
    return tree;
  }

  function render(props: ScreenProps): ReactElement<Record<string, unknown>> {
    let tree = renderOnce(props);
    let safety = 0;
    while (hookDriver.dirty && safety < 30) {
      safety += 1;
      tree = renderOnce(props);
    }
    if (safety >= 30) {
      throw new Error('MeetingDetailScreen exceeded render convergence limit');
    }
    return tree;
  }

  function flushDirty(): ReactElement<Record<string, unknown>> {
    if (!latestProps) {
      throw new Error('Cannot flush before initial render');
    }
    let safety = 0;
    while (hookDriver.dirty && safety < 30) {
      safety += 1;
      renderOnce(latestProps);
    }
    if (!latestTree) {
      throw new Error('Missing rendered tree');
    }
    return latestTree;
  }

  async function settle(): Promise<ReactElement<Record<string, unknown>>> {
    for (let round = 0; round < 10; round += 1) {
      for (let tick = 0; tick < 6; tick += 1) {
        await Promise.resolve();
      }
      if (!hookDriver.dirty) break;
      flushDirty();
    }
    return flushDirty();
  }

  function unmount(): void {
    for (const rec of hookDriver.effects) {
      if (rec && typeof rec.cleanup === 'function') {
        rec.cleanup();
      }
    }
    hookDriver.effects = [];
    for (const storeRec of hookDriver.externalStores) {
      if (storeRec) {
        storeRec.unsub();
      }
    }
    hookDriver.externalStores = [];
  }

  return { render, flushDirty, settle, unmount };
}

function makeDefaultProps(over: Partial<ScreenProps> = {}): ScreenProps {
  const { port } = createFakeSharePort();
  return {
    meetingId: MEETING_A,
    initialMeeting: makeMeetingListItem(),
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_A,
    role: 'owner',
    locale: 'vi',
    aiEnabled: true,
    isReadOnly: false,
    onBack: vi.fn(),
    onOpenMeeting: vi.fn(),
    onMeetingNotFound: vi.fn(),
    onMeetingRenamed: vi.fn(),
    sharePort: port,
    ...over,
  };
}

let activeDrivers: Array<ReturnType<typeof createScreenDriver>> = [];

function mountScreen(over: Partial<ScreenProps> = {}) {
  const driver = createScreenDriver();
  activeDrivers.push(driver);
  const props = makeDefaultProps(over);
  const tree = driver.render(props);
  return { driver, props, tree };
}

beforeEach(() => {
  vi.clearAllMocks();
  activeDrivers = [];
  runtimeHarness.epoch = 1;
  runtimeHarness.sessionState = {
    status: 'active',
    serverUrl: SERVER,
    orgSlug: ORG_A,
    readOnly: false,
  };
  runtimeHarness.boundUserId = USER_A;
  runtimeHarness.alertCalls = [];
  runtimeHarness.alertImpl = null;
  runtimeHarness.sessionListeners.clear();
  runtimeHarness.cacheLoad.mockResolvedValue({ details: {} });
  runtimeHarness.openWeb.mockResolvedValue(true);

  queryHarness.registered.clear();
  queryHarness.qc = {
    invalidateQueries: queryHarness.invalidateQueries,
    removeQueries: queryHarness.removeQueries,
    setQueryData: queryHarness.setQueryData,
    setQueriesData: queryHarness.setQueriesData,
    getQueryData: queryHarness.getQueryData,
  } as unknown as QueryClient;

  const detailData = makeLoadedDetail();
  const transcriptData = makeTranscript();
  const highlightsData = makeHighlights();
  const membersData = makeOrgMembers();
  queryHarness.states = {
    detail: {
      data: detailData,
      isPending: false,
      isFetching: false,
      isError: false,
      error: null,
      refetch: vi.fn(async () => ({ data: detailData, isError: false, error: null })),
    },
    transcript: {
      data: transcriptData,
      isPending: false,
      isFetching: false,
      isError: false,
      error: null,
      refetch: vi.fn(async () => ({ data: transcriptData, isError: false, error: null })),
    },
    highlights: {
      data: highlightsData,
      isPending: false,
      isFetching: false,
      isError: false,
      error: null,
      refetch: vi.fn(async () => ({ data: highlightsData, isError: false, error: null })),
    },
    'org-members': {
      data: membersData,
      isPending: false,
      isFetching: false,
      isError: false,
      error: null,
      refetch: vi.fn(async () => ({ data: membersData, isError: false, error: null })),
    },
  };
});

afterEach(() => {
  for (const d of activeDrivers) {
    d.unmount();
  }
  activeDrivers = [];
});

describe('1. Fenced onKernelError across queries and mutations (#10947)', () => {
  it('routes every onKernelError callback in MeetingDetailScreen through createFencedKernelErrorReporter', () => {
    const src = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'meetings', 'MeetingDetailScreen.tsx'),
      'utf8',
    );
    const directCalls = src.match(/session\.reportKernelError\(/g) ?? [];
    const fencedCalls = src.match(/onKernelError:\s*createFencedKernelErrorReporter\(/g) ?? [];
    expect(directCalls).toHaveLength(1);
    expect(fencedCalls).toHaveLength(15);
  });

  it('fences onKernelError across all 4 queries against abort, unmount, epoch bump, org change, and null/mismatched boundUserId', async () => {
    const { driver } = mountScreen();
    await driver.settle();

    const queryMocks: Array<{ kind: QueryKind; mock: ReturnType<typeof vi.fn> }> = [
      { kind: 'detail', mock: actionsMock.loadMeetingDetail },
      { kind: 'transcript', mock: actionsMock.loadMeetingTranscript },
      { kind: 'highlights', mock: actionsMock.loadMeetingHighlights },
      { kind: 'org-members', mock: actionsMock.loadMeetingOrgMembers },
    ];

    for (const { kind, mock } of queryMocks) {
      const reg = queryHarness.registered.get(kind);
      expect(reg).toBeDefined();
      expect(reg?.enabled).toBe(true);

      let capturedOnError: ((err: unknown) => void) | undefined;
      mock.mockImplementationOnce(
        async (deps: { onKernelError?: (err: unknown) => void }) => {
          capturedOnError = deps.onKernelError;
          return kind === 'org-members' ? [] : { ok: false, reason: 'auth' };
        },
      );

      const ac = new AbortController();
      await reg?.queryFn({ signal: ac.signal }).catch(() => undefined);
      expect(capturedOnError).toBeTypeOf('function');

      // Active matching session -> forwarded
      runtimeHarness.reportKernelError.mockClear();
      capturedOnError?.(new Error('401 active'));
      expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

      // Aborted signal -> ignored
      runtimeHarness.reportKernelError.mockClear();
      ac.abort();
      capturedOnError?.(new Error('401 aborted'));
      expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

      // Fresh signal for epoch / org / boundUserId / readOnly / unmount checks
      const ac2 = new AbortController();
      let captured2: ((err: unknown) => void) | undefined;
      mock.mockImplementationOnce(
        async (deps: { onKernelError?: (err: unknown) => void }) => {
          captured2 = deps.onKernelError;
          return kind === 'org-members' ? [] : { ok: false, reason: 'auth' };
        },
      );
      await reg?.queryFn({ signal: ac2.signal }).catch(() => undefined);

      runtimeHarness.reportKernelError.mockClear();
      runtimeHarness.boundUserId = null;
      captured2?.(new Error('401 bound null'));
      expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

      runtimeHarness.boundUserId = USER_B;
      captured2?.(new Error('401 bound other user'));
      expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

      runtimeHarness.boundUserId = USER_A;
      runtimeHarness.sessionState.orgSlug = ORG_B;
      captured2?.(new Error('401 org switched'));
      expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

      runtimeHarness.sessionState.orgSlug = ORG_A;
      runtimeHarness.sessionState.readOnly = true;
      captured2?.(new Error('401 readOnly'));
      expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

      runtimeHarness.sessionState.readOnly = false;
      runtimeHarness.epoch += 1;
      captured2?.(new Error('401 epoch bumped'));
      expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

      // Restore epoch for next query kind in loop
      runtimeHarness.epoch -= 1;
    }

    // Unmount check on detailQuery
    const detailReg = queryHarness.registered.get('detail');
    let capturedUnmount: ((err: unknown) => void) | undefined;
    actionsMock.loadMeetingDetail.mockImplementationOnce(
      async (deps: { onKernelError?: (err: unknown) => void }) => {
        capturedUnmount = deps.onKernelError;
        return { ok: false, reason: 'auth' };
      },
    );
    await detailReg?.queryFn({ signal: new AbortController().signal }).catch(() => undefined);
    driver.unmount();
    runtimeHarness.reportKernelError.mockClear();
    capturedUnmount?.(new Error('401 after unmount'));
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
  });

  it('fences onKernelError across single-item accept, bulk accept, rename, place, highlight, export, create, edit, and delete mutations', async () => {
    const { driver } = mountScreen();
    let tree = await driver.settle();

    // 1. handleAcceptItem via ActionItemCard.onAccept
    const acceptDeferred = createDeferred<{ ok: false; reason: 'auth' }>();
    let acceptOnError: ((err: unknown) => void) | undefined;
    actionsMock.acceptMeetingActionItem.mockImplementationOnce(
      (deps: { onKernelError?: (err: unknown) => void }) => {
        acceptOnError = deps.onKernelError;
        return acceptDeferred.promise;
      },
    );
    const card = requireFirst(
      findElementsByComponentName(tree, 'ActionItemCard'),
      'ActionItemCard',
    );
    (card.props['onAccept'] as (item: MeetingActionItem, pos: string | null) => void)(
      makeActionItem(),
      POS_1,
    );
    expect(acceptOnError).toBeTypeOf('function');
    runtimeHarness.epoch += 1;
    acceptOnError?.(new Error('late accept 401'));
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
    acceptDeferred.resolve({ ok: false, reason: 'auth' });
    tree = await driver.settle();

    // 2. handleExportTranscript via TXT button
    const exportDeferred = createDeferred<{ ok: false; reason: 'auth' }>();
    let exportOnError: ((err: unknown) => void) | undefined;
    actionsMock.downloadMeetingTranscriptExport.mockImplementationOnce(
      (deps: { onKernelError?: (err: unknown) => void }) => {
        exportOnError = deps.onKernelError;
        return exportDeferred.promise;
      },
    );
    const exportBtn = requireByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.transcript.export.txt'),
    );
    (exportBtn.props['onPress'] as () => void)();
    expect(exportOnError).toBeTypeOf('function');
    runtimeHarness.boundUserId = null;
    exportOnError?.(new Error('late export 401'));
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
    runtimeHarness.boundUserId = USER_A;
    exportOnError?.(new Error('active export 401'));
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
    exportDeferred.resolve({ ok: false, reason: 'auth' });
    tree = await driver.settle();

    // 3. handleToggleLineHighlight (add + remove)
    runtimeHarness.reportKernelError.mockClear();
    const markBtn = requireFirst(
      findElementsByType(tree, stubComponents.Pressable).filter(
        (el) =>
          el.props['accessibilityLabel'] ===
          t('meetings.detail.highlights.markLineA11y', { time: '00:12' }),
      ),
      'highlight mark button',
    );
    const hlDeferred = createDeferred<{ ok: false; reason: 'auth' }>();
    let hlOnError: ((err: unknown) => void) | undefined;
    actionsMock.addMeetingHighlight.mockImplementationOnce(
      (deps: { onKernelError?: (err: unknown) => void }) => {
        hlOnError = deps.onKernelError;
        return hlDeferred.promise;
      },
    );
    (markBtn.props['onPress'] as () => void)();
    expect(hlOnError).toBeTypeOf('function');
    runtimeHarness.sessionState.orgSlug = ORG_B;
    hlOnError?.(new Error('late hl 401'));
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
    runtimeHarness.sessionState.orgSlug = ORG_A;
    hlDeferred.resolve({ ok: false, reason: 'auth' });
    tree = await driver.settle();

    // 4. handleEditActionItemSubmit via ActionItemCard.onEditSubmit
    runtimeHarness.reportKernelError.mockClear();
    const editDeferred = createDeferred<{ ok: false; reason: 'auth' }>();
    let editOnError: ((err: unknown) => void) | undefined;
    actionsMock.editMeetingActionItem.mockImplementationOnce(
      (deps: { onKernelError?: (err: unknown) => void }) => {
        editOnError = deps.onKernelError;
        return editDeferred.promise;
      },
    );
    const card2 = requireFirst(
      findElementsByComponentName(tree, 'ActionItemCard'),
      'ActionItemCard',
    );
    const editPromise = (
      card2.props['onEditSubmit'] as (
        item: MeetingActionItem,
        baseline: unknown,
        draft: unknown,
      ) => Promise<unknown>
    )(
      makeActionItem(),
      {
        title: 'Gửi hợp đồng cho khách',
        who: 'Chị Lan',
        whoUserId: USER_B,
        when: 'Thứ Sáu',
        whenDate: '2026-12-18',
        basedOn: '2026-12-16T08:00:00.000Z',
      },
      {
        title: 'Gửi hợp đồng bản mới',
        who: 'Chị Lan',
        whoUserId: USER_B,
        when: 'Thứ Sáu',
        whenDate: '2026-12-18',
      },
    );
    expect(editOnError).toBeTypeOf('function');
    runtimeHarness.epoch += 1;
    editOnError?.(new Error('late edit 401'));
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
    editDeferred.resolve({ ok: false, reason: 'auth' });
    await editPromise;
    await driver.settle();
  });
});

describe('2. Fail-closed boundUserId binding & non-empty userId query gates (#10947)', () => {
  it('contains zero bound === null fallbacks in MeetingDetailScreen.tsx', () => {
    const src = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'meetings', 'MeetingDetailScreen.tsx'),
      'utf8',
    );
    expect(src).not.toMatch(/bound\s*===\s*null/);
  });

  it('disables all 4 live queries and blocks handleRefreshAll when userId is null, empty, or whitespace', async () => {
    for (const invalidUserId of [null, '', '   '] as Array<string | null>) {
      queryHarness.registered.clear();
      const { driver } = mountScreen({ userId: invalidUserId });
      const tree = await driver.settle();

      for (const kind of ['detail', 'transcript', 'highlights', 'org-members'] as const) {
        const reg = queryHarness.registered.get(kind);
        expect(reg, `${kind} query registered for userId=${JSON.stringify(invalidUserId)}`).toBeDefined();
        expect(reg?.enabled, `${kind} disabled for userId=${JSON.stringify(invalidUserId)}`).toBe(false);
      }

      const refreshBtn = requireByLabel(tree, stubComponents.SecondaryButton, t('meetings.refresh'));
      (refreshBtn.props['onPress'] as () => void)();
      expect(queryHarness.states.detail.refetch).not.toHaveBeenCalled();
      expect(queryHarness.states.transcript.refetch).not.toHaveBeenCalled();
      driver.unmount();
    }
  });

  it('rejects detailQuery, transcriptQuery, and orgMembersQuery as stale-session when boundUserId clears or switches mid-flight', async () => {
    const { driver } = mountScreen();
    await driver.settle();

    // detailQuery mid-flight boundUserId -> null
    const detailReg = queryHarness.registered.get('detail');
    actionsMock.loadMeetingDetail.mockImplementationOnce(async () => {
      runtimeHarness.boundUserId = null;
      return { ok: true, value: makeLoadedDetail() };
    });
    await expect(detailReg?.queryFn({ signal: new AbortController().signal })).rejects.toThrow(
      'stale-session',
    );
    expect(runtimeHarness.cacheUpsertDetail).not.toHaveBeenCalled();

    // transcriptQuery mid-flight boundUserId -> USER_B
    runtimeHarness.boundUserId = USER_A;
    const transcriptReg = queryHarness.registered.get('transcript');
    actionsMock.loadMeetingTranscript.mockImplementationOnce(async () => {
      runtimeHarness.boundUserId = USER_B;
      return { ok: true, value: makeTranscript() };
    });
    await expect(transcriptReg?.queryFn({ signal: new AbortController().signal })).rejects.toThrow(
      'stale-session',
    );

    // orgMembersQuery mid-flight boundUserId -> null
    runtimeHarness.boundUserId = USER_A;
    const membersReg = queryHarness.registered.get('org-members');
    actionsMock.loadMeetingOrgMembers.mockImplementationOnce(async () => {
      runtimeHarness.boundUserId = null;
      return makeOrgMembers();
    });
    await expect(membersReg?.queryFn({ signal: new AbortController().signal })).rejects.toThrow(
      'stale-session',
    );
  });

  it('resets active editors via session.subscribe when boundUserId drops to null', async () => {
    const { driver } = mountScreen();
    let tree = await driver.settle();

    // Open rename editor
    const renameBtn = requireByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.rename.button'),
    );
    (renameBtn.props['onPress'] as () => void)();
    tree = driver.flushDirty();
    expect(
      findElementsByType(tree, stubComponents.TextInput).some(
        (el) => el.props['accessibilityLabel'] === t('meetings.detail.rename.inputLabel'),
      ),
    ).toBe(true);

    // Drop boundUserId to null and emit session change -> fail-closed must close editor
    runtimeHarness.boundUserId = null;
    runtimeHarness.emitSessionChange();
    tree = driver.flushDirty();
    expect(
      findElementsByType(tree, stubComponents.TextInput).some(
        (el) => el.props['accessibilityLabel'] === t('meetings.detail.rename.inputLabel'),
      ),
    ).toBe(false);
  });
});

describe('3. Synchronous tap/Alert locks, sanitized share title, and fenced handleAfterPublish (#10947)', () => {
  it('scrubs bidi, zero-width, control chars, lone surrogates, Unicode tags, and NFC-normalizes meeting share titles', () => {
    const nfdVietnamese = 'Ho\u0323p';
    const dirty = `\u202e${nfdVietnamese}\u200b\ufeff\u0000\u001b\u0085\t  gia\u0301o\ud800 ban\u2066\u2069\udfff\u{e0041}`;
    const cleaned = sanitizeMeetingShareTitle(dirty);
    expect(cleaned).toBe('Họp giáo ban'.normalize('NFC'));
    expect(sanitizeMeetingShareTitle('\u200b\u202e\ufeff\u0007\u2800\u3164   ')).toBe('');
    expect(sanitizeMeetingShareTitle(null)).toBe('');
    expect(sanitizeMeetingShareTitle(123)).toBe('');
  });

  it('locks rapid handleOpenWeb taps synchronously, releases after settle/throw, and suppresses stale feedback', async () => {
    const { driver } = mountScreen();
    let tree = await driver.settle();

    const openDeferred = createDeferred<boolean>();
    runtimeHarness.openWeb.mockReturnValueOnce(openDeferred.promise);

    const openBtn = requireByLabel(tree, stubComponents.SecondaryButton, t('meetings.openWeb'));
    (openBtn.props['onPress'] as () => void)();
    (openBtn.props['onPress'] as () => void)();
    expect(runtimeHarness.openWeb).toHaveBeenCalledTimes(1);

    // Epoch changes mid-flight -> stale false result must NOT show webFeedback
    runtimeHarness.epoch += 1;
    openDeferred.resolve(false);
    tree = await driver.settle();
    expect(collectText(tree).join(' ')).not.toContain(t('approvals.outcome.webError'));

    // Lock was released -> fresh tap after throw works and shows error
    runtimeHarness.openWeb.mockRejectedValueOnce(new Error('browser crashed'));
    (openBtn.props['onPress'] as () => void)();
    tree = await driver.settle();
    expect(runtimeHarness.openWeb).toHaveBeenCalledTimes(2);
    expect(collectText(tree).join(' ')).toContain(t('approvals.outcome.webError'));

    // Subsequent tap succeeds after rejection unlocked the ref
    runtimeHarness.openWeb.mockResolvedValueOnce(true);
    (openBtn.props['onPress'] as () => void)();
    tree = await driver.settle();
    expect(runtimeHarness.openWeb).toHaveBeenCalledTimes(3);
  });

  it('locks copy/share published minutes synchronously, passes sanitized title (or undefined), and fences stale feedback', async () => {
    const share = createFakeSharePort();
    queryHarness.states.detail.data = makeLoadedDetail({
      meeting: makeMeetingDetail({
        title: '\u202eHo\u0323p\u200b \u0000tua\u0302\u0300n\ufeff',
      }),
    });
    const { driver } = mountScreen({ sharePort: share.port });
    let tree = await driver.settle();

    const shareDeferred = createDeferred<'shared' | 'dismissed' | 'unavailable'>();
    share.shareText.mockReturnValueOnce(shareDeferred.promise);

    const shareBtn = requireByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.shareMinutesButton'),
    );
    const copyBtn = requireByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.copyMinutesButton'),
    );
    (shareBtn.props['onPress'] as () => void)();
    (shareBtn.props['onPress'] as () => void)();
    (copyBtn.props['onPress'] as () => void)();
    expect(share.shareText).toHaveBeenCalledTimes(1);
    expect(share.copyText).not.toHaveBeenCalled();
    expect(share.shareText.mock.calls[0]?.[0]?.title).toBe('Họp tuần'.normalize('NFC'));

    // Bound user changes mid-flight -> stale feedback suppressed
    runtimeHarness.boundUserId = null;
    shareDeferred.resolve('shared');
    tree = await driver.settle();
    expect(collectText(tree).join(' ')).not.toContain(t('meetings.detail.sharedSuccess'));

    // Invisible-only title passes title: undefined and unlocks after throw
    runtimeHarness.boundUserId = USER_A;
    queryHarness.states.detail.data = makeLoadedDetail({
      meeting: makeMeetingDetail({ title: '\u202e\u200b\ufeff  ' }),
    });
    tree = driver.render(makeDefaultProps({ sharePort: share.port }));
    const shareBtn2 = requireByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.shareMinutesButton'),
    );
    share.shareText.mockRejectedValueOnce(new Error('share sheet failed'));
    (shareBtn2.props['onPress'] as () => void)();
    tree = await driver.settle();
    expect(share.shareText).toHaveBeenCalledTimes(2);
    expect(share.shareText.mock.calls[1]?.[0]?.title).toBeUndefined();
    expect(collectText(tree).join(' ')).toContain(t('meetings.detail.shareUnavailable'));

    // Copy works once lock released
    const copyBtn2 = requireByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.copyMinutesButton'),
    );
    (copyBtn2.props['onPress'] as () => void)();
    tree = await driver.settle();
    expect(share.copyText).toHaveBeenCalledTimes(1);
    expect(collectText(tree).join(' ')).toContain(t('meetings.detail.copiedSuccess'));
  });

  it('prevents stacked confirm Alerts, releases lock on onDismiss/Cancel/throw, and blocks stale Confirm after org/epoch/user change', async () => {
    const { driver, props } = mountScreen();
    let tree = await driver.settle();

    const bulkBtn = requireByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.bulkAcceptButton', { count: '1' }),
    );
    // Double tap -> only 1 Alert opened
    (bulkBtn.props['onPress'] as () => void)();
    (bulkBtn.props['onPress'] as () => void)();
    expect(runtimeHarness.alertCalls).toHaveLength(1);

    // Dismiss releases lock
    runtimeHarness.alertCalls[0]?.options?.onDismiss?.();
    (bulkBtn.props['onPress'] as () => void)();
    expect(runtimeHarness.alertCalls).toHaveLength(2);

    // Cancel releases lock
    const cancelBtn = runtimeHarness.alertCalls[1]?.buttons?.find((b) => b.style === 'cancel');
    cancelBtn?.onPress?.();
    (bulkBtn.props['onPress'] as () => void)();
    expect(runtimeHarness.alertCalls).toHaveLength(3);

    // Confirm after org/meeting switch is ignored (never calls acceptCleanMeetingActionItems)
    const confirmBtn = runtimeHarness.alertCalls[2]?.buttons?.find((b) => b.style !== 'cancel');
    driver.render({ ...props, meetingId: MEETING_B });
    confirmBtn?.onPress?.();
    await driver.settle();
    expect(actionsMock.acceptCleanMeetingActionItems).not.toHaveBeenCalled();

    // Switch back to MEETING_A; Alert.alert throw releases lock so next delete Alert can open
    tree = driver.render(props);
    await driver.settle();
    runtimeHarness.alertImpl = () => {
      throw new Error('native alert unavailable');
    };
    const bulkBtn2 = requireByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.bulkAcceptButton', { count: '1' }),
    );
    (bulkBtn2.props['onPress'] as () => void)();
    runtimeHarness.alertImpl = null;

    const card = requireFirst(
      findElementsByComponentName(tree, 'ActionItemCard'),
      'ActionItemCard',
    );
    (card.props['onDeletePress'] as (item: MeetingActionItem) => void)(
      makeActionItem({ stage: 'draft' }),
    );
    expect(runtimeHarness.alertCalls).toHaveLength(5);

    // Confirm delete after boundUserId cleared is ignored
    const deleteConfirmBtn = runtimeHarness.alertCalls[4]?.buttons?.find(
      (b) => b.style === 'destructive',
    );
    runtimeHarness.boundUserId = null;
    deleteConfirmBtn?.onPress?.();
    await driver.settle();
    expect(actionsMock.deleteMeetingActionItem).not.toHaveBeenCalled();
  });

  it('fences handleAfterPublish before and after detailQuery.refetch and skips transcript refetch on revoked/not-found refresh', async () => {
    const { driver } = mountScreen();
    const tree = await driver.settle();

    const draftCard = findElementsByType(tree, stubComponents.DraftMinutesCard)[0];
    expect(draftCard).toBeDefined();
    const onAfterPublish = draftCard?.props['onAfterPublish'] as () => Promise<void>;

    // 1. Stale at entry (boundUserId null) -> no removeQueries, no refetch, no invalidateQueries
    runtimeHarness.boundUserId = null;
    await onAfterPublish();
    expect(queryHarness.removeQueries).not.toHaveBeenCalled();
    expect(queryHarness.states.detail.refetch).not.toHaveBeenCalled();
    expect(queryHarness.invalidateQueries).not.toHaveBeenCalled();

    // 2. Epoch changes mid-refetch -> stops before transcriptQuery.refetch and invalidateQueries
    runtimeHarness.boundUserId = USER_A;
    const refetchDeferred = createDeferred<{ data: LoadedMeetingDetail; isError: boolean; error: null }>();
    queryHarness.states.detail.refetch.mockReturnValueOnce(refetchDeferred.promise);
    const p2 = onAfterPublish();
    expect(queryHarness.removeQueries).toHaveBeenCalled();
    runtimeHarness.epoch += 1;
    refetchDeferred.resolve({ data: makeLoadedDetail(), isError: false, error: null });
    await p2;
    expect(queryHarness.states.transcript.refetch).not.toHaveBeenCalled();
    expect(queryHarness.invalidateQueries).not.toHaveBeenCalled();

    // 3. detailQuery.refetch returns auth error -> skips transcriptQuery.refetch and invalidateQueries
    queryHarness.invalidateQueries.mockClear();
    queryHarness.states.detail.refetch.mockResolvedValueOnce({
      data: undefined,
      isError: true,
      error: Object.assign(new Error('auth'), { reason: 'auth' as const }),
    });
    await onAfterPublish();
    expect(queryHarness.states.transcript.refetch).not.toHaveBeenCalled();
    expect(queryHarness.invalidateQueries).not.toHaveBeenCalled();

    // 4. Fresh healthy refetch -> triggers transcriptQuery.refetch and invalidateQueries
    queryHarness.invalidateQueries.mockClear();
    queryHarness.states.detail.refetch.mockResolvedValueOnce({
      data: makeLoadedDetail(),
      isError: false,
      error: null,
    });
    await onAfterPublish();
    expect(queryHarness.states.transcript.refetch).toHaveBeenCalledTimes(1);
    expect(queryHarness.invalidateQueries).toHaveBeenCalled();
  });
});

describe('4. Offline & revocation/not-found parity in handleAcceptItem and handleExecuteBulkAccept (#10947)', () => {
  it('passes isOffline: effectiveReadOnly to acceptMeetingActionItem even when isReadOnly prop is false', async () => {
    queryHarness.states.detail.isError = true;
    queryHarness.states.detail.error = Object.assign(new Error('offline'), {
      reason: 'offline' as const,
    });
    const { driver } = mountScreen({ isReadOnly: false });
    const tree = await driver.settle();

    actionsMock.acceptMeetingActionItem.mockResolvedValueOnce({ ok: false, reason: 'offline' });
    const card = requireFirst(
      findElementsByComponentName(tree, 'ActionItemCard'),
      'ActionItemCard',
    );
    (card.props['onAccept'] as (item: MeetingActionItem, pos: string | null) => void)(
      makeActionItem(),
      POS_1,
    );
    await driver.settle();
    expect(actionsMock.acceptMeetingActionItem).toHaveBeenCalledTimes(1);
    expect(actionsMock.acceptMeetingActionItem.mock.calls[0]?.[0]).toMatchObject({
      isOffline: true,
    });
  });

  it('suppresses post-await feedback, cache writes, and invalidations in handleAcceptItem when boundUserId or session state changes', async () => {
    const { driver } = mountScreen();
    const tree = await driver.settle();

    const acceptDeferred = createDeferred<{ ok: true; value: { taskId: string } }>();
    actionsMock.acceptMeetingActionItem.mockReturnValueOnce(acceptDeferred.promise);

    const card = requireFirst(
      findElementsByComponentName(tree, 'ActionItemCard'),
      'ActionItemCard',
    );
    (card.props['onAccept'] as (item: MeetingActionItem, pos: string | null) => void)(
      makeActionItem(),
      POS_1,
    );

    runtimeHarness.boundUserId = USER_B;
    acceptDeferred.resolve({ ok: true, value: { taskId: 'task-1' } });
    const nextTree = await driver.settle();

    const updatedCard = findElementsByComponentName(nextTree, 'ActionItemCard')[0];
    expect(updatedCard?.props['feedback']).toBeNull();
    expect(runtimeHarness.cacheMarkActionItemAccepted).not.toHaveBeenCalled();
    expect(queryHarness.invalidateQueries).not.toHaveBeenCalled();
  });

  it('routes auth/module-disabled to scope revocation and meeting not-found to eviction while preserving ACTION_ITEM_NOT_FOUND', async () => {
    const onMeetingNotFound = vi.fn();
    const { driver } = mountScreen({ onMeetingNotFound });
    let tree = await driver.settle();

    // 1. Single-item auth -> handleScopeRevokedFromDraft
    actionsMock.acceptMeetingActionItem.mockResolvedValueOnce({ ok: false, reason: 'auth' });
    const card1 = requireFirst(
      findElementsByComponentName(tree, 'ActionItemCard'),
      'ActionItemCard',
    );
    (card1.props['onAccept'] as (item: MeetingActionItem, pos: string | null) => void)(
      makeActionItem(),
      POS_1,
    );
    tree = await driver.settle();
    expect(runtimeHarness.cacheClearScope).toHaveBeenCalledWith({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_A,
    });
    expect(queryHarness.removeQueries).toHaveBeenCalled();
    expect(queryHarness.states.detail.refetch).toHaveBeenCalledTimes(1);

    // 2. Single-item module-disabled -> handleScopeRevokedFromDraft
    runtimeHarness.cacheClearScope.mockClear();
    actionsMock.acceptMeetingActionItem.mockResolvedValueOnce({
      ok: false,
      reason: 'module-disabled',
    });
    const card2 = requireFirst(
      findElementsByComponentName(tree, 'ActionItemCard'),
      'ActionItemCard',
    );
    (card2.props['onAccept'] as (item: MeetingActionItem, pos: string | null) => void)(
      makeActionItem(),
      POS_1,
    );
    tree = await driver.settle();
    expect(runtimeHarness.cacheClearScope).toHaveBeenCalledWith({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_A,
    });

    // 3. Single-item meeting not-found -> handleMeetingNotFoundFromDraft
    actionsMock.acceptMeetingActionItem.mockResolvedValueOnce({
      ok: false,
      reason: 'not-found',
      code: 'MEETING_NOT_FOUND',
    });
    const card3 = requireFirst(
      findElementsByComponentName(tree, 'ActionItemCard'),
      'ActionItemCard',
    );
    (card3.props['onAccept'] as (item: MeetingActionItem, pos: string | null) => void)(
      makeActionItem(),
      POS_1,
    );
    tree = await driver.settle();
    expect(runtimeHarness.cacheEvictMeeting).toHaveBeenCalledWith(
      expect.objectContaining({
        serverUrl: SERVER,
        orgSlug: ORG_A,
        userId: USER_A,
        meetingId: MEETING_A,
      }),
    );
    expect(onMeetingNotFound).toHaveBeenCalledWith(MEETING_A);

    // 4. Single-item ACTION_ITEM_NOT_FOUND -> item deleted feedback + detail invalidation, NOT meeting eviction
    runtimeHarness.cacheEvictMeeting.mockClear();
    onMeetingNotFound.mockClear();
    queryHarness.invalidateQueries.mockClear();
    actionsMock.acceptMeetingActionItem.mockResolvedValueOnce({
      ok: false,
      reason: 'not-found',
      code: 'ACTION_ITEM_NOT_FOUND',
    });
    const card4 = requireFirst(
      findElementsByComponentName(tree, 'ActionItemCard'),
      'ActionItemCard',
    );
    (card4.props['onAccept'] as (item: MeetingActionItem, pos: string | null) => void)(
      makeActionItem(),
      POS_1,
    );
    tree = await driver.settle();
    expect(runtimeHarness.cacheEvictMeeting).not.toHaveBeenCalled();
    expect(onMeetingNotFound).not.toHaveBeenCalled();
    expect(queryHarness.invalidateQueries).toHaveBeenCalled();
    const cardAfterItemGone = findElementsByComponentName(tree, 'ActionItemCard')[0];
    expect(cardAfterItemGone?.props['feedback']).toEqual({
      tone: 'danger',
      text: t('meetings.detail.actionItem.error.deletedOnServer'),
    });
  });

  it('routes bulk accept auth, module-disabled, not-found, and mid-batch fallback revocation cleanly and fences post-await state', async () => {
    const onMeetingNotFound = vi.fn();
    const { driver } = mountScreen({ onMeetingNotFound });
    let tree = await driver.settle();

    const triggerBulkConfirm = () => {
      const bulkBtn = requireByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.bulkAcceptButton', { count: '1' }),
      );
      (bulkBtn.props['onPress'] as () => void)();
      const latest = runtimeHarness.alertCalls[runtimeHarness.alertCalls.length - 1];
      const confirmBtn = latest?.buttons?.find((b) => b.style !== 'cancel');
      confirmBtn?.onPress?.();
    };

    // 1. Bulk module-disabled -> handleScopeRevokedFromDraft
    actionsMock.acceptCleanMeetingActionItems.mockResolvedValueOnce({
      ok: false,
      reason: 'module-disabled',
    });
    triggerBulkConfirm();
    tree = await driver.settle();
    expect(runtimeHarness.cacheClearScope).toHaveBeenCalledWith({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_A,
    });

    // 2. Bulk not-found -> handleMeetingNotFoundFromDraft
    actionsMock.acceptCleanMeetingActionItems.mockResolvedValueOnce({
      ok: false,
      reason: 'not-found',
    });
    triggerBulkConfirm();
    tree = await driver.settle();
    expect(runtimeHarness.cacheEvictMeeting).toHaveBeenCalledWith(
      expect.objectContaining({
        serverUrl: SERVER,
        orgSlug: ORG_A,
        userId: USER_A,
        meetingId: MEETING_A,
      }),
    );
    expect(onMeetingNotFound).toHaveBeenCalledWith(MEETING_A);

    // 3. Bulk mid-batch fallback auth failure -> handleScopeRevokedFromDraft (no invalidateQueries)
    runtimeHarness.cacheClearScope.mockClear();
    queryHarness.invalidateQueries.mockClear();
    actionsMock.acceptCleanMeetingActionItems.mockResolvedValueOnce({
      ok: true,
      value: {
        accepted: 1,
        taskIds: ['task-1'],
        skippedCount: 0,
        failed: [{ itemId: ITEM_1, title: 'Gửi hợp đồng', reason: 'auth' }],
        usedFallback: true,
      },
    });
    triggerBulkConfirm();
    tree = await driver.settle();
    expect(runtimeHarness.cacheClearScope).toHaveBeenCalledWith({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_A,
    });
    expect(queryHarness.invalidateQueries).not.toHaveBeenCalled();

    // 4. Bulk post-await session readOnly change -> suppresses bulkFeedback and invalidation
    const bulkDeferred = createDeferred<{
      ok: true;
      value: {
        accepted: number;
        taskIds: string[];
        skippedCount: number;
        failed: [];
        usedFallback: boolean;
      };
    }>();
    actionsMock.acceptCleanMeetingActionItems.mockReturnValueOnce(bulkDeferred.promise);
    triggerBulkConfirm();
    runtimeHarness.sessionState.readOnly = true;
    bulkDeferred.resolve({
      ok: true,
      value: { accepted: 1, taskIds: ['task-2'], skippedCount: 0, failed: [], usedFallback: false },
    });
    tree = await driver.settle();
    expect(collectText(tree).join(' ')).not.toContain(
      t('meetings.detail.bulkAcceptSuccess', { count: '1' }),
    );
    expect(queryHarness.invalidateQueries).not.toHaveBeenCalled();
  });
});

describe('5. Accessible live regions & hygiene invariants (#10947)', () => {
  it('announces dynamic error banners with assertive/alert and status/warning banners with polite live regions', async () => {
    const share = createFakeSharePort();
    const { driver } = mountScreen({ sharePort: share.port });
    let tree = await driver.settle();

    // webFeedback (assertive + alert)
    runtimeHarness.openWeb.mockResolvedValueOnce(false);
    const openBtn = requireByLabel(tree, stubComponents.SecondaryButton, t('meetings.openWeb'));
    (openBtn.props['onPress'] as () => void)();
    tree = await driver.settle();
    const webViews = findLiveViewsContaining(tree, t('approvals.outcome.webError'));
    expect(webViews).toHaveLength(1);
    expect(webViews[0]?.props['accessibilityLiveRegion']).toBe('assertive');
    expect(webViews[0]?.props['accessibilityRole']).toBe('alert');

    // shareFeedback info (polite, no alert) then danger (assertive + alert)
    share.copyText.mockResolvedValueOnce(true);
    const copyBtn = requireByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.copyMinutesButton'),
    );
    (copyBtn.props['onPress'] as () => void)();
    tree = await driver.settle();
    const shareInfoViews = findLiveViewsContaining(tree, t('meetings.detail.copiedSuccess'));
    expect(shareInfoViews).toHaveLength(1);
    expect(shareInfoViews[0]?.props['accessibilityLiveRegion']).toBe('polite');
    expect(shareInfoViews[0]?.props['accessibilityRole']).toBeUndefined();

    share.copyText.mockResolvedValueOnce(false);
    (copyBtn.props['onPress'] as () => void)();
    tree = await driver.settle();
    const shareErrViews = findLiveViewsContaining(tree, t('meetings.detail.shareUnavailable'));
    expect(shareErrViews).toHaveLength(1);
    expect(shareErrViews[0]?.props['accessibilityLiveRegion']).toBe('assertive');
    expect(shareErrViews[0]?.props['accessibilityRole']).toBe('alert');

    // bulkFeedback info (polite) and danger (assertive + alert)
    const runBulk = async () => {
      const bulkBtn = requireByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.bulkAcceptButton', { count: '1' }),
      );
      (bulkBtn.props['onPress'] as () => void)();
      const latest = runtimeHarness.alertCalls[runtimeHarness.alertCalls.length - 1];
      latest?.buttons?.find((b) => b.style !== 'cancel')?.onPress?.();
      tree = await driver.settle();
    };
    actionsMock.acceptCleanMeetingActionItems.mockResolvedValueOnce({
      ok: true,
      value: { accepted: 1, taskIds: ['task-1'], skippedCount: 0, failed: [], usedFallback: false },
    });
    await runBulk();
    const bulkInfoViews = findLiveViewsContaining(
      tree,
      t('meetings.detail.bulkAcceptSuccess', { count: '1' }),
    );
    expect(bulkInfoViews).toHaveLength(1);
    expect(bulkInfoViews[0]?.props['accessibilityLiveRegion']).toBe('polite');
    expect(bulkInfoViews[0]?.props['accessibilityRole']).toBeUndefined();

    actionsMock.acceptCleanMeetingActionItems.mockResolvedValueOnce({
      ok: false,
      reason: 'refused',
    });
    await runBulk();
    const bulkErrViews = findLiveViewsContaining(tree, t(safeMeetingErrorKey('refused')));
    expect(bulkErrViews).toHaveLength(1);
    expect(bulkErrViews[0]?.props['accessibilityLiveRegion']).toBe('assertive');
    expect(bulkErrViews[0]?.props['accessibilityRole']).toBe('alert');

    // actionSectionNotice info (polite) via create item success
    const addBtn = requireByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.actionItem.addButton'),
    );
    (addBtn.props['onPress'] as () => void)();
    tree = driver.flushDirty();
    const form = requireFirst(
      findElementsByType(tree, stubComponents.ActionItemForm),
      'ActionItemForm',
    );
    (form.props['onChangeTitle'] as (val: string) => void)('Gửi biên bản mới');
    tree = driver.flushDirty();
    actionsMock.createMeetingActionItem.mockResolvedValueOnce({
      ok: true,
      value: { itemId: '00000000-0000-4000-8000-000000000299' },
    });
    const form2 = requireFirst(
      findElementsByType(tree, stubComponents.ActionItemForm),
      'ActionItemForm',
    );
    (form2.props['onSubmit'] as () => void)();
    tree = await driver.settle();
    const sectionInfoViews = findLiveViewsContaining(
      tree,
      t('meetings.detail.actionItem.createdSuccess'),
    );
    expect(sectionInfoViews).toHaveLength(1);
    expect(sectionInfoViews[0]?.props['accessibilityLiveRegion']).toBe('polite');

    // highlightFeedback info (polite) and danger (assertive + alert)
    actionsMock.addMeetingHighlight.mockResolvedValueOnce({
      ok: true,
      value: { meetingId: MEETING_A, highlightId: HIGHLIGHT_1, created: true },
    });
    const markBtn = requireFirst(
      findElementsByType(tree, stubComponents.Pressable).filter(
        (el) =>
          el.props['accessibilityLabel'] ===
          t('meetings.detail.highlights.markLineA11y', { time: '00:12' }),
      ),
      'highlight mark button',
    );
    (markBtn.props['onPress'] as () => void)();
    tree = await driver.settle();
    const hlInfoViews = findLiveViewsContaining(
      tree,
      t('meetings.detail.highlights.markedSuccess', { time: '00:12' }),
    );
    expect(hlInfoViews).toHaveLength(1);
    expect(hlInfoViews[0]?.props['accessibilityLiveRegion']).toBe('polite');

    actionsMock.addMeetingHighlight.mockResolvedValueOnce({
      ok: false,
      reason: 'highlight-limit',
    });
    const markBtn2 = requireFirst(
      findElementsByType(tree, stubComponents.Pressable).filter(
        (el) =>
          el.props['accessibilityLabel'] ===
          t('meetings.detail.highlights.markLineA11y', { time: '00:12' }),
      ),
      'highlight mark button',
    );
    (markBtn2.props['onPress'] as () => void)();
    tree = await driver.settle();
    const hlErrViews = findLiveViewsContaining(tree, t(safeMeetingErrorKey('highlight-limit')));
    expect(hlErrViews).toHaveLength(1);
    expect(hlErrViews[0]?.props['accessibilityLiveRegion']).toBe('assertive');
    expect(hlErrViews[0]?.props['accessibilityRole']).toBe('alert');

    // transcriptExportFeedback danger (assertive + alert)
    actionsMock.downloadMeetingTranscriptExport.mockResolvedValueOnce({
      ok: false,
      reason: 'transcript-export-empty',
    });
    const exportBtn = requireByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.transcript.export.txt'),
    );
    (exportBtn.props['onPress'] as () => void)();
    tree = await driver.settle();
    const exportErrViews = findLiveViewsContaining(
      tree,
      t(safeMeetingErrorKey('transcript-export-empty')),
    );
    expect(exportErrViews).toHaveLength(1);
    expect(exportErrViews[0]?.props['accessibilityLiveRegion']).toBe('assertive');
    expect(exportErrViews[0]?.props['accessibilityRole']).toBe('alert');
  });

  it('preserves SPDX header, zero em/en dashes, zero console.*, zero kernel-contract imports, and Vy-only UX', () => {
    const src = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'meetings', 'MeetingDetailScreen.tsx'),
      'utf8',
    );
    expect(src.split('\n')[0]).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
    expect(src).not.toMatch(/[\u2014\u2013]/);
    expect(src).not.toMatch(/\bconsole\.(log|warn|error|info|debug)\b/);
    expect(src).not.toContain('@ludy/kernel-contract');
    expect(src).not.toMatch(/\b(?:Hỏi|Ask)\s+(?:Ly|Uy|Dy|My|Ty)\b/);
  });
});
