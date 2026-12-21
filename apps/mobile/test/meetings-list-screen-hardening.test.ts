// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for Mobile MeetingsListScreen (#11112):
// (1) Cross-tenant selectedMeetingId/selectedMeetingSummary/webFeedback wipe & deep-link lifecycle,
// (2) Fenced onKernelError behind !signal.aborted + mount/scope/userId/epoch across all 5 queries,
// (3) Fail-closed userId binding in session checks, queries, meetingsCache.upsertList, and handleRecordingUploaded,
// (4) Complete revocation purge + childRevocationReason in prepQuery and transcriptSearchQuery,
// (5) Synchronous ref tap-locks + post-await fencing on handleOpenWeb and handleCopySearchQuote,
// (6) Hermes-safe code-unit NFC/diacritic/invisible-char offline title matching and AI-off usability.

import type { InfiniteData, QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { CachedMeetingsSnapshot } from '../src/screens/meetings/cache.ts';
import type {
  MeetingActionFailureReason,
  LoadedAgendaPrep,
  LoadedUpcomingAgenda,
} from '../src/screens/meetings/actions.ts';
import type {
  MeetingListItem,
  MeetingSearchHit,
  MeetingSearchResult,
  MeetingsTodayFacts,
} from '../src/screens/meetings/model.ts';
import type { QueuedMeetingRecording } from '../src/screens/meetings/recording-queue.ts';
import type { CopyOrShareOutcome } from '../src/screens/meetings/transcript-search.ts';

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

type QueryKind = 'list' | 'today' | 'agenda' | 'prep' | 'transcript-search' | 'server-config-ai';

interface RegisteredQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { pageParam?: unknown; signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
}

interface MockQueryState {
  data: unknown;
  isPending: boolean;
  isFetching: boolean;
  isFetchingNextPage: boolean;
  isSuccess: boolean;
  isError: boolean;
  error: (Error & { reason?: MeetingActionFailureReason; retryAfterSeconds?: number | null }) | null;
  hasNextPage: boolean;
  dataUpdatedAt: number;
  refetch: ReturnType<typeof vi.fn>;
  fetchNextPage: ReturnType<typeof vi.fn>;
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

const SERVER_A = 'https://a.ludy.vn';
const SERVER_B = 'https://b.ludy.vn';
const ORG_A = 'org-a';
const ORG_B = 'org-b';
const USER_1 = '11111111-1111-4111-8111-111111111111';
const USER_2 = '22222222-2222-4222-8222-222222222222';
const ORG_ID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MEETING_1 = '33333333-3333-4333-8333-333333333333';
const MEETING_2 = '44444444-4444-4444-8444-444444444444';
const MEETING_3 = '55555555-5555-4555-8555-555555555555';
const SEGMENT_1 = '66666666-6666-4666-8666-666666666666';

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

const sessionListeners = vi.hoisted(() => new Set<() => void>());
const recordingListeners = vi.hoisted(() => new Set<() => void>());

const runtimeHarness = vi.hoisted(() => ({
  epoch: 1,
  sessionState: {
    status: 'active',
    serverUrl: 'https://a.ludy.vn',
    orgSlug: 'org-a',
  } as SessionState,
  boundUserId: '11111111-1111-4111-8111-111111111111' as string | null,
  reportKernelError: vi.fn(),
  cacheLoad: vi.fn(async (): Promise<CachedMeetingsSnapshot | null> => null),
  cacheUpsertList: vi.fn(
    async (_params: {
      serverUrl: string;
      orgSlug: string;
      userId: string | null;
      savedAt: number;
      items: MeetingListItem[];
      expectedEpoch?: number;
      signal?: AbortSignal;
      isSessionStillActive?: () => boolean;
    }): Promise<CachedMeetingsSnapshot | null> => null,
  ),
  cacheClearScope: vi.fn(async () => undefined),
  recordingLoad: vi.fn(async (): Promise<QueuedMeetingRecording[]> => []),
  recordingDrain: vi.fn(async () => undefined),
  rememberVerifiedOrgId: vi.fn(async () => undefined),
  resolveVerifiedOrgId: vi.fn(async (): Promise<string | null> => null),
  openWeb: vi.fn(async () => true),
  copyOrShareQuoteText: vi.fn(
    async (): Promise<CopyOrShareOutcome> => 'copied',
  ),
  fetchDeploymentAiEnabled: vi.fn(async () => false),
}));

const actionsMock = vi.hoisted(() => ({
  listMeetings: vi.fn(),
  loadMeetingsTodayFacts: vi.fn(),
  loadUpcomingAgenda: vi.fn(),
  loadAgendaPrep: vi.fn(),
  searchMeetingTranscripts: vi.fn(),
}));

const makeDefaultQueryState = (): MockQueryState => ({
  data: undefined,
  isPending: false,
  isFetching: false,
  isFetchingNextPage: false,
  isSuccess: false,
  isError: false,
  error: null,
  hasNextPage: false,
  dataUpdatedAt: 1000,
  refetch: vi.fn(async () => undefined),
  fetchNextPage: vi.fn(async () => undefined),
});

const queryHarness = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  invalidateQueries: vi.fn(async (_filter?: { queryKey: readonly unknown[] }) => undefined),
  removeQueries: vi.fn(),
  registered: new Map<QueryKind, RegisteredQuery>(),
  states: {} as Record<QueryKind, MockQueryState>,
}));

const stubComponents = vi.hoisted(() => {
  const ActivityIndicator = (props: Record<string, unknown>) => props;
  const FlatList = (props: Record<string, unknown>) => props;
  const Pressable = (props: Record<string, unknown>) => props;
  const RefreshControl = (props: Record<string, unknown>) => props;
  const Text = (props: Record<string, unknown>) => props;
  const TextInput = (props: Record<string, unknown>) => props;
  const View = (props: Record<string, unknown>) => props;
  const Badge = (props: Record<string, unknown>) => props;
  const Banner = (props: Record<string, unknown>) => props;
  const Body = (props: Record<string, unknown>) => props;
  const ChoiceChip = (props: Record<string, unknown>) => props;
  const LinkButton = (props: Record<string, unknown>) => props;
  const PrimaryButton = (props: Record<string, unknown>) => props;
  const SecondaryButton = (props: Record<string, unknown>) => props;
  const SectionHeading = (props: Record<string, unknown>) => props;
  const Title = (props: Record<string, unknown>) => props;
  const DecisionsView = (props: Record<string, unknown>) => props;
  const MeetingDetailScreen = (props: Record<string, unknown>) => props;
  const MeetingInsightsView = (props: Record<string, unknown>) => props;
  const MeetingsOrgAdminModal = (props: Record<string, unknown>) => props;
  const MeetingsPersonalSettingsModal = (props: Record<string, unknown>) => props;
  const OpenActionsView = (props: Record<string, unknown>) => props;
  const PreMeetingPrepCard = (props: Record<string, unknown>) => props;
  const RecordMeetingScreen = (props: Record<string, unknown>) => props;
  const TodayMeetingsHubCard = (props: Record<string, unknown>) => props;
  const UpcomingMeetingsCard = (props: Record<string, unknown>) => props;
  const WeeklyDigestView = (props: Record<string, unknown>) => props;
  return {
    ActivityIndicator,
    FlatList,
    Pressable,
    RefreshControl,
    Text,
    TextInput,
    View,
    Badge,
    Banner,
    Body,
    ChoiceChip,
    LinkButton,
    PrimaryButton,
    SecondaryButton,
    SectionHeading,
    Title,
    DecisionsView,
    MeetingDetailScreen,
    MeetingInsightsView,
    MeetingsOrgAdminModal,
    MeetingsPersonalSettingsModal,
    OpenActionsView,
    PreMeetingPrepCard,
    RecordMeetingScreen,
    TodayMeetingsHubCard,
    UpcomingMeetingsCard,
    WeeklyDigestView,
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
  const resolveKind = (queryKey: readonly unknown[]): QueryKind => {
    if (queryKey[0] === 'server-config-ai') return 'server-config-ai';
    return queryKey[1] as QueryKind;
  };
  return {
    ...actual,
    useQueryClient: () => queryHarness.qc,
    useQuery: (options: {
      queryKey: readonly unknown[];
      queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
      enabled?: boolean;
    }) => {
      const kind = resolveKind(options.queryKey);
      queryHarness.registered.set(kind, {
        queryKey: options.queryKey,
        queryFn: (ctx) => options.queryFn({ signal: ctx.signal }),
        enabled: options.enabled !== false,
      });
      return queryHarness.states[kind];
    },
    useInfiniteQuery: (options: {
      queryKey: readonly unknown[];
      queryFn: (ctx: { pageParam?: unknown; signal: AbortSignal }) => Promise<unknown>;
      enabled?: boolean;
    }) => {
      const kind = resolveKind(options.queryKey);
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
  FlatList: stubComponents.FlatList,
  Pressable: stubComponents.Pressable,
  RefreshControl: stubComponents.RefreshControl,
  Share: { share: vi.fn(async () => ({ action: 'sharedAction' })) },
  Text: stubComponents.Text,
  TextInput: stubComponents.TextInput,
  View: stubComponents.View,
}));

vi.mock('../src/platform/browser.ts', () => ({
  externalBrowser: {
    openWeb: (...args: unknown[]) =>
      (runtimeHarness.openWeb as (...a: unknown[]) => Promise<boolean>)(...args),
  },
}));

vi.mock('../src/screens/meetings/transcript-search.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/screens/meetings/transcript-search.ts')>();
  return {
    ...actual,
    copyOrShareQuoteText: (...args: unknown[]) =>
      (runtimeHarness.copyOrShareQuoteText as (...a: unknown[]) => Promise<CopyOrShareOutcome>)(...args),
  };
});

vi.mock('../src/screens/conversations/model.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/screens/conversations/model.ts')>();
  return {
    ...actual,
    fetchDeploymentAiEnabled: () => runtimeHarness.fetchDeploymentAiEnabled(),
  };
});

vi.mock('../src/screens/meetings/actions.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/screens/meetings/actions.ts')>();
  return {
    ...actual,
    listMeetings: (...args: unknown[]) => actionsMock.listMeetings(...args),
    loadMeetingsTodayFacts: (...args: unknown[]) => actionsMock.loadMeetingsTodayFacts(...args),
    loadUpcomingAgenda: (...args: unknown[]) => actionsMock.loadUpcomingAgenda(...args),
    loadAgendaPrep: (...args: unknown[]) => actionsMock.loadAgendaPrep(...args),
    searchMeetingTranscripts: (...args: unknown[]) => actionsMock.searchMeetingTranscripts(...args),
  };
});

vi.mock('../src/runtime.ts', async () => {
  const { createTranslator: makeTranslator } = await import('../src/i18n.ts');
  const { serverPolicy } = await import('../src/config.ts');
  const { createActiveRecordingStore } = await import('../src/screens/meetings/active-recording.ts');
  return {
    activeRecordingStore: createActiveRecordingStore(),
    clientFor: () => ({}),
    meetingRecordingController: {
      load: (...args: unknown[]) =>
        (runtimeHarness.recordingLoad as (...a: unknown[]) => Promise<QueuedMeetingRecording[]>)(...args),
      drain: (...args: unknown[]) =>
        (runtimeHarness.recordingDrain as (...a: unknown[]) => Promise<void>)(...args),
      subscribe: (listener: () => void) => {
        recordingListeners.add(listener);
        return () => {
          recordingListeners.delete(listener);
        };
      },
    },
    meetingRecordingQueueStore: {
      epoch: () => runtimeHarness.epoch,
      rememberVerifiedOrgId: (...args: unknown[]) =>
        (runtimeHarness.rememberVerifiedOrgId as (...a: unknown[]) => Promise<void>)(...args),
      resolveVerifiedOrgId: (...args: unknown[]) =>
        (runtimeHarness.resolveVerifiedOrgId as (...a: unknown[]) => Promise<string | null>)(...args),
    },
    meetingsCache: {
      epoch: () => runtimeHarness.epoch,
      load: (...args: unknown[]) =>
        (runtimeHarness.cacheLoad as (...a: unknown[]) => Promise<CachedMeetingsSnapshot | null>)(...args),
      upsertList: (params: {
        serverUrl: string;
        orgSlug: string;
        userId: string | null;
        savedAt: number;
        items: MeetingListItem[];
        expectedEpoch?: number;
        signal?: AbortSignal;
        isSessionStillActive?: () => boolean;
      }) => runtimeHarness.cacheUpsertList(params),
      clearScope: (...args: unknown[]) =>
        (runtimeHarness.cacheClearScope as (...a: unknown[]) => Promise<void>)(...args),
    },
    SERVER_POLICY: serverPolicy(undefined, '1'),
    session: {
      state: () => runtimeHarness.sessionState,
      boundUserId: () => runtimeHarness.boundUserId,
      reportKernelError: (err: unknown) => runtimeHarness.reportKernelError(err),
      subscribe: (listener: () => void) => {
        sessionListeners.add(listener);
        return () => {
          sessionListeners.delete(listener);
        };
      },
    },
    t: makeTranslator('vi'),
  };
});

vi.mock('../src/ui/parts.tsx', () => ({
  Badge: stubComponents.Badge,
  Banner: stubComponents.Banner,
  Body: stubComponents.Body,
  ChoiceChip: stubComponents.ChoiceChip,
  LinkButton: stubComponents.LinkButton,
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
    warning: '#b45309',
    warningBg: '#fef3c7',
    success: '#15803d',
    badgeBg: '#e5e7eb',
    badgeText: '#111827',
  }),
}));

vi.mock('../src/screens/meetings/DecisionsView.tsx', () => ({
  DecisionsView: stubComponents.DecisionsView,
}));
vi.mock('../src/screens/meetings/MeetingDetailScreen.tsx', () => ({
  MeetingDetailScreen: stubComponents.MeetingDetailScreen,
}));
vi.mock('../src/screens/meetings/MeetingInsightsView.tsx', () => ({
  MeetingInsightsView: stubComponents.MeetingInsightsView,
}));
vi.mock('../src/screens/meetings/MeetingsOrgAdminModal.tsx', () => ({
  MeetingsOrgAdminModal: stubComponents.MeetingsOrgAdminModal,
}));
vi.mock('../src/screens/meetings/MeetingsPersonalSettingsModal.tsx', () => ({
  MeetingsPersonalSettingsModal: stubComponents.MeetingsPersonalSettingsModal,
}));
vi.mock('../src/screens/meetings/OpenActionsView.tsx', () => ({
  OpenActionsView: stubComponents.OpenActionsView,
}));
vi.mock('../src/screens/meetings/PreMeetingPrepCard.tsx', () => ({
  PreMeetingPrepCard: stubComponents.PreMeetingPrepCard,
}));
vi.mock('../src/screens/meetings/RecordMeetingScreen.tsx', () => ({
  RecordMeetingScreen: stubComponents.RecordMeetingScreen,
}));
vi.mock('../src/screens/meetings/TodayMeetingsHubCard.tsx', () => ({
  TodayMeetingsHubCard: stubComponents.TodayMeetingsHubCard,
}));
vi.mock('../src/screens/meetings/UpcomingMeetingsCard.tsx', () => ({
  UpcomingMeetingsCard: stubComponents.UpcomingMeetingsCard,
}));
vi.mock('../src/screens/meetings/WeeklyDigestView.tsx', () => ({
  WeeklyDigestView: stubComponents.WeeklyDigestView,
}));

import {
  foldMeetingTitleForOfflineSearch,
  isMeetingsListSessionBound,
  isStrictlyBoundUser,
  matchesOfflineMeetingTitle,
  MeetingsListScreen,
} from '../src/screens/meetings/MeetingsListScreen.tsx';

const t = createTranslator('vi');

type ScreenProps = Parameters<typeof MeetingsListScreen>[0];

function defaultProps(overrides: Partial<ScreenProps> = {}): ScreenProps {
  return {
    serverUrl: SERVER_A,
    orgId: ORG_ID_A,
    orgSlug: ORG_A,
    orgName: 'Org A',
    role: 'member',
    userId: USER_1,
    locale: 'vi',
    canSwitchOrg: true,
    onSwitchOrg: vi.fn(),
    isActiveTab: true,
    isReadOnly: false,
    ...overrides,
  };
}

function sampleMeeting(id: string, title: string): MeetingListItem {
  return {
    id,
    title,
    language: 'vi',
    visibility: 'attendees',
    status: 'completed',
    recorderUserId: USER_1,
    startedAt: '2026-12-20T09:00:00.000Z',
    endedAt: '2026-12-20T09:30:00.000Z',
    lengthSeconds: 1800,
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
    readersCount: 2,
    createdAt: '2026-12-20T08:55:00.000Z',
    updatedAt: '2026-12-20T09:35:00.000Z',
    labels: [],
  };
}

function sampleSearchHit(meetingId: string, segmentId: string, text: string): MeetingSearchHit {
  return {
    meetingId,
    meetingTitle: 'Họp báo giá Q4',
    heldAt: '2026-12-20T09:00:00Z',
    segmentId,
    speakerLabel: 'Minh',
    startSeconds: 42,
    text,
    stage: 'published',
  };
}

function resetHarness() {
  for (const eff of hookDriver.effects) {
    if (eff && typeof eff.cleanup === 'function') eff.cleanup();
  }
  for (const store of hookDriver.externalStores) {
    if (store) store.unsub();
  }
  hookDriver.states.length = 0;
  hookDriver.stateCursor = 0;
  hookDriver.refs.length = 0;
  hookDriver.refCursor = 0;
  hookDriver.memos.length = 0;
  hookDriver.memoCursor = 0;
  hookDriver.callbacks.length = 0;
  hookDriver.callbackCursor = 0;
  hookDriver.effects.length = 0;
  hookDriver.effectCursor = 0;
  hookDriver.pendingEffects.length = 0;
  hookDriver.externalStores.length = 0;
  hookDriver.externalStoreCursor = 0;
  hookDriver.dirty = false;

  sessionListeners.clear();
  recordingListeners.clear();

  runtimeHarness.epoch = 1;
  runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_A };
  runtimeHarness.boundUserId = USER_1;
  runtimeHarness.reportKernelError.mockReset();
  runtimeHarness.cacheLoad.mockReset().mockResolvedValue(null);
  runtimeHarness.cacheUpsertList.mockReset().mockResolvedValue(null);
  runtimeHarness.cacheClearScope.mockReset().mockResolvedValue(undefined);
  runtimeHarness.recordingLoad.mockReset().mockResolvedValue([]);
  runtimeHarness.recordingDrain.mockReset().mockResolvedValue(undefined);
  runtimeHarness.rememberVerifiedOrgId.mockReset().mockResolvedValue(undefined);
  runtimeHarness.resolveVerifiedOrgId.mockReset().mockResolvedValue(null);
  runtimeHarness.openWeb.mockReset().mockResolvedValue(true);
  runtimeHarness.copyOrShareQuoteText.mockReset().mockResolvedValue('copied');
  runtimeHarness.fetchDeploymentAiEnabled.mockReset().mockResolvedValue(false);

  actionsMock.listMeetings.mockReset();
  actionsMock.loadMeetingsTodayFacts.mockReset();
  actionsMock.loadUpcomingAgenda.mockReset();
  actionsMock.loadAgendaPrep.mockReset();
  actionsMock.searchMeetingTranscripts.mockReset();

  queryHarness.invalidateQueries.mockReset().mockResolvedValue(undefined);
  queryHarness.removeQueries.mockReset();
  queryHarness.qc = {
    invalidateQueries: queryHarness.invalidateQueries,
    removeQueries: queryHarness.removeQueries,
  } as unknown as QueryClient;
  queryHarness.registered.clear();
  queryHarness.states = {
    list: makeDefaultQueryState(),
    today: makeDefaultQueryState(),
    agenda: makeDefaultQueryState(),
    prep: makeDefaultQueryState(),
    'transcript-search': makeDefaultQueryState(),
    'server-config-ai': makeDefaultQueryState(),
  };
}

function renderOnce(props: ScreenProps): ReactNode {
  hookDriver.stateCursor = 0;
  hookDriver.refCursor = 0;
  hookDriver.memoCursor = 0;
  hookDriver.callbackCursor = 0;
  hookDriver.effectCursor = 0;
  hookDriver.externalStoreCursor = 0;
  hookDriver.dirty = false;
  return MeetingsListScreen(props);
}

function flushEffects() {
  const queue = hookDriver.pendingEffects.splice(0, hookDriver.pendingEffects.length);
  for (const item of queue) {
    const prev = hookDriver.effects[item.idx];
    if (prev && typeof prev.cleanup === 'function') prev.cleanup();
    const cleanup = item.effect();
    hookDriver.effects[item.idx] = { deps: item.deps, cleanup };
  }
}

function unmountScreen() {
  for (let i = 0; i < hookDriver.effects.length; i += 1) {
    const eff = hookDriver.effects[i];
    if (eff && typeof eff.cleanup === 'function') eff.cleanup();
    hookDriver.effects[i] = undefined;
  }
  for (let i = 0; i < hookDriver.externalStores.length; i += 1) {
    const store = hookDriver.externalStores[i];
    if (store) store.unsub();
    hookDriver.externalStores[i] = undefined;
  }
}

async function flushMicrotasks(rounds = 4) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

async function renderAndSettle(props: ScreenProps): Promise<ReactNode> {
  let tree = renderOnce(props);
  for (let i = 0; i < 6; i += 1) {
    flushEffects();
    await flushMicrotasks(4);
    if (!hookDriver.dirty && hookDriver.pendingEffects.length === 0) break;
    tree = renderOnce(props);
  }
  return tree;
}

function collectElements(node: ReactNode, out: ReactElement[] = []): ReactElement[] {
  if (node === null || node === undefined || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') {
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  if (isValidElement(node)) {
    out.push(node);
    const props = node.props as Record<string, unknown>;
    if ('children' in props) collectElements(props.children as ReactNode, out);
    if ('ListHeaderComponent' in props) collectElements(props.ListHeaderComponent as ReactNode, out);
    if ('ListEmptyComponent' in props) collectElements(props.ListEmptyComponent as ReactNode, out);
    if ('ListFooterComponent' in props) collectElements(props.ListFooterComponent as ReactNode, out);
    if ('refreshControl' in props) collectElements(props.refreshControl as ReactNode, out);
  }
  return out;
}

function findByType(tree: ReactNode, type: unknown): ReactElement[] {
  return collectElements(tree).filter((el) => el.type === type);
}

function findBodyTexts(tree: ReactNode): string[] {
  return findByType(tree, stubComponents.Body)
    .map((el) => (el.props as { children?: unknown }).children)
    .filter((v): v is string => typeof v === 'string');
}

function notifySessionListeners() {
  for (const fn of sessionListeners) fn();
}

function notifyRecordingListeners() {
  for (const fn of recordingListeners) fn();
}

describe('MeetingsListScreen pure helpers & Hermes safety (#11112)', () => {
  it('enforces fail-closed strict userId and session scope binding', () => {
    expect(isStrictlyBoundUser(USER_1, USER_1)).toBe(true);
    expect(isStrictlyBoundUser(null, USER_1)).toBe(false);
    expect(isStrictlyBoundUser(USER_2, USER_1)).toBe(false);
    expect(isStrictlyBoundUser(USER_1, null)).toBe(false);
    expect(isStrictlyBoundUser('', '')).toBe(false);
    expect(isStrictlyBoundUser('   ', '   ')).toBe(false);

    const valid = {
      sessionState: { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_A } as SessionState,
      boundUserId: USER_1,
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_1,
    };
    expect(isMeetingsListSessionBound(valid)).toBe(true);
    expect(isMeetingsListSessionBound({ ...valid, boundUserId: null })).toBe(false);
    expect(isMeetingsListSessionBound({ ...valid, boundUserId: USER_2 })).toBe(false);
    expect(isMeetingsListSessionBound({ ...valid, userId: null })).toBe(false);
    expect(
      isMeetingsListSessionBound({
        ...valid,
        sessionState: { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_A, readOnly: true },
      }),
    ).toBe(false);
    expect(
      isMeetingsListSessionBound({
        ...valid,
        sessionState: { status: 'locked', serverUrl: SERVER_A },
      }),
    ).toBe(false);
    expect(
      isMeetingsListSessionBound({
        ...valid,
        sessionState: { status: 'signed-out', notice: null },
      }),
    ).toBe(false);
    expect(
      isMeetingsListSessionBound({
        ...valid,
        sessionState: { status: 'active', serverUrl: SERVER_B, orgSlug: ORG_A },
      }),
    ).toBe(false);
    expect(
      isMeetingsListSessionBound({
        ...valid,
        sessionState: { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_B },
      }),
    ).toBe(false);
    expect(isMeetingsListSessionBound({ ...valid, orgSlug: '  ' })).toBe(false);
  });

  it('folds NFC/NFD Vietnamese diacritics, đ/Đ, invisible chars, and lone surrogates without Hermes-unsafe regexes', () => {
    const nfdTitle = 'Họp báo giá Q4'.normalize('NFD');
    const nfcQuery = 'báo giá'.normalize('NFC');
    expect(matchesOfflineMeetingTitle(nfdTitle, nfcQuery)).toBe(true);
    expect(matchesOfflineMeetingTitle(nfdTitle, 'bao gia')).toBe(true);
    expect(matchesOfflineMeetingTitle('Đơn hàng tháng 12', 'don hang')).toBe(true);
    expect(matchesOfflineMeetingTitle('đối soát công nợ', 'DOI SOAT')).toBe(true);
    expect(matchesOfflineMeetingTitle('Họp\u200b báo\u00ad\ufeff giá\u202e Q4', 'báo giá')).toBe(true);
    expect(matchesOfflineMeetingTitle('Họp\uD800 báo\uDC00 giá', 'bao gia')).toBe(true);
    expect(foldMeetingTitleForOfflineSearch('Họp\t\u00a0  báo\u{E0001} giá')).toBe('hop bao gia');
    expect(matchesOfflineMeetingTitle('Họp báo giá', '\u200b\ufeff\u00ad')).toBe(false);
    expect(matchesOfflineMeetingTitle('Họp báo giá', 'khác hẳn')).toBe(false);

    const src = readFileSync(
      join(import.meta.dirname, '..', 'src', 'screens', 'meetings', 'MeetingsListScreen.tsx'),
      'utf8',
    );
    expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(src).not.toContain('\u2014');
    expect(src).not.toMatch(/\\p\{/);
    expect(src).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty|Vy)\b/);
  });
});

describe('MeetingsListScreen runtime hardening (#11112)', () => {
  beforeEach(() => {
    resetHarness();
  });

  afterEach(() => {
    unmountScreen();
  });

  it('wipes selectedMeetingId, selectedMeetingSummary, and webFeedback on org/user/server switch while preserving initial deep link', async () => {
    const consumed = vi.fn();
    const propsA = defaultProps({
      initialMeetingId: MEETING_1,
      onInitialMeetingConsumed: consumed,
    });
    let tree = await renderAndSettle(propsA);
    let detailViews = findByType(tree, stubComponents.MeetingDetailScreen);
    expect(detailViews).toHaveLength(1);
    const initialDetail = detailViews[0]!;
    expect((initialDetail.props as { meetingId?: string }).meetingId).toBe(MEETING_1);
    expect(consumed).toHaveBeenCalledTimes(1);

    // Switching org wipes selectedMeetingId & summary even if parent still holds the spent initialMeetingId
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_B };
    const propsB = defaultProps({
      orgSlug: ORG_B,
      orgName: 'Org B',
      initialMeetingId: MEETING_1,
      onInitialMeetingConsumed: consumed,
    });
    tree = await renderAndSettle(propsB);
    expect(findByType(tree, stubComponents.MeetingDetailScreen)).toHaveLength(0);
    expect(findByType(tree, stubComponents.FlatList)).toHaveLength(1);

    // Select a meeting from Org B's list, trigger a webFeedback error, then switch userId -> both wipe
    const m2 = sampleMeeting(MEETING_2, 'Họp Org B');
    queryHarness.states.list = {
      ...makeDefaultQueryState(),
      isSuccess: true,
      data: { pages: [[m2]], pageParams: [undefined] } as InfiniteData<MeetingListItem[]>,
    };
    runtimeHarness.openWeb.mockResolvedValueOnce(false);
    tree = await renderAndSettle(propsB);
    const openWebBtn = findByType(tree, stubComponents.SecondaryButton).find(
      (el) => (el.props as { label?: string }).label === t('meetings.openWeb'),
    );
    expect(openWebBtn).toBeDefined();
    (openWebBtn!.props as { onPress: () => void }).onPress();
    await flushMicrotasks(4);
    tree = await renderAndSettle(propsB);
    expect(findBodyTexts(tree)).toContain(t('approvals.outcome.webError'));

    // Open meeting from FlatList renderItem
    const listEl = findByType(tree, stubComponents.FlatList)[0];
    expect(listEl).toBeDefined();
    const renderItem = (listEl!.props as { renderItem: (arg: { item: MeetingListItem }) => ReactElement }).renderItem;
    const rowEl = renderItem({ item: m2 });
    (rowEl.props as { onPress: () => void }).onPress();
    tree = await renderAndSettle(propsB);
    detailViews = findByType(tree, stubComponents.MeetingDetailScreen);
    expect(detailViews).toHaveLength(1);
    expect((detailViews[0]!.props as { initialMeeting?: MeetingListItem | null }).initialMeeting?.id).toBe(MEETING_2);

    // Switch userId -> wipes selectedMeetingId, selectedMeetingSummary, and webFeedback
    runtimeHarness.boundUserId = USER_2;
    const propsUser2 = defaultProps({
      orgSlug: ORG_B,
      orgName: 'Org B',
      userId: USER_2,
      initialMeetingId: null,
    });
    tree = await renderAndSettle(propsUser2);
    expect(findByType(tree, stubComponents.MeetingDetailScreen)).toHaveLength(0);
    expect(findBodyTexts(tree)).not.toContain(t('approvals.outcome.webError'));

    // Switch serverUrl with a brand-new deep link -> opens the new meeting cleanly with null summary
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER_B, orgSlug: ORG_B };
    const propsServerB = defaultProps({
      serverUrl: SERVER_B,
      orgSlug: ORG_B,
      userId: USER_2,
      initialMeetingId: MEETING_3,
      onInitialMeetingConsumed: consumed,
    });
    tree = await renderAndSettle(propsServerB);
    detailViews = findByType(tree, stubComponents.MeetingDetailScreen);
    expect(detailViews).toHaveLength(1);
    const serverBDetail = detailViews[0]!;
    expect((serverBDetail.props as { meetingId?: string }).meetingId).toBe(MEETING_3);
    expect((serverBDetail.props as { initialMeeting?: unknown }).initialMeeting).toBeNull();
  });

  it('fences onKernelError behind !signal.aborted, mount, scope, userId, and epoch across all 5 queries', async () => {
    const props = defaultProps();
    await renderAndSettle(props);

    const querySpecs: Array<{
      kind: Exclude<QueryKind, 'server-config-ai'>;
      mockFn: ReturnType<typeof vi.fn>;
    }> = [
      { kind: 'list', mockFn: actionsMock.listMeetings },
      { kind: 'today', mockFn: actionsMock.loadMeetingsTodayFacts },
      { kind: 'agenda', mockFn: actionsMock.loadUpcomingAgenda },
      { kind: 'prep', mockFn: actionsMock.loadAgendaPrep },
      { kind: 'transcript-search', mockFn: actionsMock.searchMeetingTranscripts },
    ];

    for (const spec of querySpecs) {
      const reg = queryHarness.registered.get(spec.kind);
      expect(reg, `registered query ${spec.kind}`).toBeDefined();

      // 1. Aborted signal blocks onKernelError
      runtimeHarness.reportKernelError.mockClear();
      const abortCtrl = new AbortController();
      spec.mockFn.mockImplementationOnce(
        async (deps: { onKernelError: (err: unknown) => void }) => {
          abortCtrl.abort();
          deps.onKernelError(new Error('401-aborted'));
          return { ok: false, reason: 'auth' };
        },
      );
      await expect(reg!.queryFn({ pageParam: spec.kind === 'transcript-search' ? 0 : undefined, signal: abortCtrl.signal })).rejects.toThrow('stale-session');
      expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

      // 2. Epoch bump mid-flight blocks onKernelError
      runtimeHarness.reportKernelError.mockClear();
      const acEpoch = new AbortController();
      spec.mockFn.mockImplementationOnce(
        async (deps: { onKernelError: (err: unknown) => void }) => {
          runtimeHarness.epoch += 1;
          deps.onKernelError(new Error('401-epoch'));
          return { ok: false, reason: 'auth' };
        },
      );
      await expect(reg!.queryFn({ pageParam: spec.kind === 'transcript-search' ? 0 : undefined, signal: acEpoch.signal })).rejects.toThrow('stale-session');
      expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

      // 3. boundUserId change mid-flight blocks onKernelError
      runtimeHarness.reportKernelError.mockClear();
      const acUser = new AbortController();
      spec.mockFn.mockImplementationOnce(
        async (deps: { onKernelError: (err: unknown) => void }) => {
          runtimeHarness.boundUserId = USER_2;
          deps.onKernelError(new Error('401-user-switch'));
          return { ok: false, reason: 'auth' };
        },
      );
      await expect(reg!.queryFn({ pageParam: spec.kind === 'transcript-search' ? 0 : undefined, signal: acUser.signal })).rejects.toThrow('stale-session');
      expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
      runtimeHarness.boundUserId = USER_1;

      // 4. Active matching tenant/user/epoch with non-aborted signal forwards error
      runtimeHarness.reportKernelError.mockClear();
      const acLive = new AbortController();
      const liveErr = new Error('live-500');
      spec.mockFn.mockImplementationOnce(
        async (deps: { onKernelError: (err: unknown) => void }) => {
          deps.onKernelError(liveErr);
          return { ok: false, reason: 'generic' };
        },
      );
      await expect(reg!.queryFn({ pageParam: spec.kind === 'transcript-search' ? 0 : undefined, signal: acLive.signal })).rejects.toThrow('generic');
      expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
      expect(runtimeHarness.reportKernelError).toHaveBeenCalledWith(liveErr);
    }

    // 5. Unmounted screen blocks onKernelError
    const regList = queryHarness.registered.get('list')!;
    const acUnmount = new AbortController();
    runtimeHarness.reportKernelError.mockClear();
    actionsMock.listMeetings.mockImplementationOnce(
      async (deps: { onKernelError: (err: unknown) => void }) => {
        unmountScreen();
        deps.onKernelError(new Error('401-unmounted'));
        return { ok: false, reason: 'auth' };
      },
    );
    await expect(regList.queryFn({ signal: acUnmount.signal })).rejects.toThrow('stale-session');
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
  });

  it('enforces strict userId binding across queries, session.subscribe(), meetingsCache.upsertList, and handleRecordingUploaded', async () => {
    // Start unbound -> all queries disabled and reject stale-session without calling actions
    runtimeHarness.boundUserId = null;
    const props = defaultProps();
    await renderAndSettle(props);

    for (const kind of ['list', 'today', 'agenda', 'prep', 'transcript-search'] as const) {
      expect(queryHarness.registered.get(kind)?.enabled, `${kind} disabled when unbound`).toBe(false);
    }
    await expect(
      queryHarness.registered.get('list')!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('stale-session');
    await expect(
      queryHarness.registered.get('prep')!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('stale-session');
    expect(actionsMock.listMeetings).not.toHaveBeenCalled();
    expect(actionsMock.loadAgendaPrep).not.toHaveBeenCalled();

    // Session finishes bindUser(USER_1) -> session.subscribe() re-renders and enables queries
    runtimeHarness.boundUserId = USER_1;
    notifySessionListeners();
    await renderAndSettle(props);
    expect(queryHarness.registered.get('list')?.enabled).toBe(true);
    expect(queryHarness.registered.get('today')?.enabled).toBe(true);
    expect(queryHarness.registered.get('agenda')?.enabled).toBe(true);
    expect(queryHarness.registered.get('prep')?.enabled).toBe(true);

    // Simulate silent bindUser(USER_1) (without subscribe firing) followed by lock/unbind via subscribe
    // Unbind transition must still trigger re-render and disable all queries
    runtimeHarness.boundUserId = null;
    notifySessionListeners();
    await renderAndSettle(props);
    expect(queryHarness.registered.get('list')?.enabled).toBe(false);
    expect(queryHarness.registered.get('prep')?.enabled).toBe(false);

    // Re-bind USER_1 for remaining assertions
    runtimeHarness.boundUserId = USER_1;
    notifySessionListeners();
    await renderAndSettle(props);
    expect(queryHarness.registered.get('list')?.enabled).toBe(true);

    // meetingsCache.upsertList receives isSessionStillActive bound to userId
    const m1 = sampleMeeting(MEETING_1, 'Họp đầu tuần');
    actionsMock.listMeetings.mockResolvedValueOnce({ ok: true, value: [m1] });
    const listResult = await queryHarness.registered.get('list')!.queryFn({
      signal: new AbortController().signal,
    });
    expect(listResult).toEqual([m1]);
    expect(runtimeHarness.cacheUpsertList).toHaveBeenCalledTimes(1);
    const upsertArg = runtimeHarness.cacheUpsertList.mock.calls[0]?.[0];
    expect(upsertArg?.userId).toBe(USER_1);
    expect(upsertArg?.isSessionStillActive?.()).toBe(true);
    runtimeHarness.boundUserId = USER_2;
    expect(upsertArg?.isSessionStillActive?.()).toBe(false);
    runtimeHarness.boundUserId = null;
    expect(upsertArg?.isSessionStillActive?.()).toBe(false);
    runtimeHarness.boundUserId = USER_1;

    // Recording upload transition invalidates all 8 keys scoped with userId
    const queuedItem: QueuedMeetingRecording = {
      id: 'rec-1',
      idempotencyKey: 'idem-rec-1',
      title: 'Ghi âm 1',
      language: 'vi',
      visibility: 'attendees',
      consentMethod: 'told_at_start',
      consentNoticeVersion: 'v1',
      consentConfirmed: true,
      filename: 'rec-1.m4a',
      mimeType: 'audio/mp4',
      sizeBytes: 1024,
      lengthSeconds: 30,
      uri: 'file:///rec-1.m4a',
      status: 'queued',
      attempts: 0,
      nextRetryAt: null,
      retryable: true,
      lastErrorCode: null,
      serverMeetingId: null,
      serverFileId: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    runtimeHarness.recordingLoad.mockResolvedValueOnce([queuedItem]);
    notifyRecordingListeners();
    await flushMicrotasks(4);
    expect(queryHarness.invalidateQueries).not.toHaveBeenCalled();

    runtimeHarness.recordingLoad.mockResolvedValueOnce([{ ...queuedItem, status: 'uploaded' }]);
    notifyRecordingListeners();
    await flushMicrotasks(4);
    expect(queryHarness.invalidateQueries).toHaveBeenCalledTimes(8);
    const invalidatedKeys = queryHarness.invalidateQueries.mock.calls.map(
      (call) => call[0]?.queryKey,
    );
    expect(invalidatedKeys).toEqual([
      ['meetings', 'list', SERVER_A, ORG_A, USER_1],
      ['meetings', 'today', SERVER_A, ORG_A, USER_1],
      ['meetings', 'agenda', SERVER_A, ORG_A, USER_1],
      ['meetings', 'prep', SERVER_A, ORG_A, USER_1],
      ['meetings', 'open-actions', SERVER_A, ORG_A, USER_1],
      ['meetings', 'digest', SERVER_A, ORG_A, USER_1],
      ['meetings', 'tracker-week', SERVER_A, ORG_A, USER_1],
      ['meetings', 'load-week', SERVER_A, ORG_A, USER_1],
    ]);
  });

  it('purges cache, clears sibling queries, and sets childRevocationReason on auth/module-disabled in prepQuery and transcriptSearchQuery', async () => {
    const cachedSnap: CachedMeetingsSnapshot = {
      v: 1,
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_1,
      savedAt: Date.now(),
      meetings: [sampleMeeting(MEETING_1, 'Cached meeting')],
      details: {},
    };
    runtimeHarness.cacheLoad.mockResolvedValue(cachedSnap);
    const props = defaultProps();
    let tree = await renderAndSettle(props);

    // 1. prepQuery returns module-disabled -> clears scope, removes sibling queries, sets childRevocationReason -> blocked banner
    actionsMock.loadAgendaPrep.mockResolvedValueOnce({
      ok: false,
      reason: 'module-disabled',
    } as { ok: false; reason: MeetingActionFailureReason });
    await expect(
      queryHarness.registered.get('prep')!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('module-disabled');
    expect(runtimeHarness.cacheClearScope).toHaveBeenCalledWith({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_1,
    });
    expect(queryHarness.removeQueries).toHaveBeenCalled();

    tree = await renderAndSettle(props);
    expect(findBodyTexts(tree)).toContain(t('meetings.moduleDisabled'));
    expect(queryHarness.registered.get('list')?.enabled).toBe(false);
    expect(queryHarness.registered.get('today')?.enabled).toBe(false);
    expect(queryHarness.registered.get('agenda')?.enabled).toBe(false);
    expect(queryHarness.registered.get('prep')?.enabled).toBe(false);

    // Pull-to-refresh while unbound or read-only must NOT clear childRevocationReason
    runtimeHarness.boundUserId = null;
    const refreshCtrl = findByType(tree, stubComponents.RefreshControl)[0];
    expect(refreshCtrl).toBeDefined();
    (refreshCtrl!.props as { onRefresh: () => void }).onRefresh();
    tree = await renderAndSettle(props);
    expect(findBodyTexts(tree)).toContain(t('meetings.moduleDisabled'));
    expect(queryHarness.states.list.refetch).not.toHaveBeenCalled();

    // Late initialMeetingId arriving while already blocked must NOT mount MeetingDetailScreen
    runtimeHarness.boundUserId = USER_1;
    tree = await renderAndSettle(defaultProps({ initialMeetingId: MEETING_3 }));
    expect(findByType(tree, stubComponents.MeetingDetailScreen)).toHaveLength(0);
    expect(findBodyTexts(tree)).toContain(t('meetings.moduleDisabled'));

    // 2. Fresh mount: transcriptSearchQuery returns auth -> purges cache, clears siblings, sets childRevocationReason
    unmountScreen();
    resetHarness();
    runtimeHarness.cacheLoad.mockResolvedValue(cachedSnap);
    await renderAndSettle(props);
    actionsMock.searchMeetingTranscripts.mockResolvedValueOnce({
      ok: false,
      reason: 'auth',
    });
    await expect(
      queryHarness.registered.get('transcript-search')!.queryFn({
        pageParam: 0,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('auth');
    expect(runtimeHarness.cacheClearScope).toHaveBeenCalledWith({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_1,
    });
    expect(queryHarness.removeQueries).toHaveBeenCalled();

    tree = await renderAndSettle(props);
    expect(findBodyTexts(tree)).toContain(t('meetings.error.forbidden'));
    expect(queryHarness.registered.get('today')?.enabled).toBe(false);
    expect(queryHarness.registered.get('prep')?.enabled).toBe(false);
  });

  it('applies synchronous tap-locks and post-await scope/mount fencing to handleOpenWeb and handleCopySearchQuote', async () => {
    const propsA = defaultProps();
    let tree = await renderAndSettle(propsA);

    // 1. handleOpenWeb synchronous double-tap lock + scope-switch fencing
    const webDeferred1 = createDeferred<boolean>();
    runtimeHarness.openWeb.mockReturnValueOnce(webDeferred1.promise);
    const openWebBtnA = findByType(tree, stubComponents.SecondaryButton).find(
      (el) => (el.props as { label?: string }).label === t('meetings.openWeb'),
    );
    expect(openWebBtnA).toBeDefined();
    const pressOpenWebA = (openWebBtnA!.props as { onPress: () => void }).onPress;
    // Rapid synchronous double tap
    pressOpenWebA();
    pressOpenWebA();
    expect(runtimeHarness.openWeb).toHaveBeenCalledTimes(1);

    // Switch to Org B while Org A's openWeb is still pending -> Org B can tap immediately, and Org A's late false does not pollute Org B
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_B };
    const propsB = defaultProps({ orgSlug: ORG_B, orgName: 'Org B' });
    tree = await renderAndSettle(propsB);
    runtimeHarness.openWeb.mockResolvedValueOnce(true);
    const openWebBtnB = findByType(tree, stubComponents.SecondaryButton).find(
      (el) => (el.props as { label?: string }).label === t('meetings.openWeb'),
    );
    (openWebBtnB!.props as { onPress: () => void }).onPress();
    await flushMicrotasks(4);
    expect(runtimeHarness.openWeb).toHaveBeenCalledTimes(2);

    // Late rejection/failure from Org A is ignored in Org B
    webDeferred1.resolve(false);
    await flushMicrotasks(4);
    tree = await renderAndSettle(propsB);
    expect(findBodyTexts(tree)).not.toContain(t('approvals.outcome.webError'));

    // Rejected promise in active scope shows error feedback and releases lock
    runtimeHarness.openWeb.mockRejectedValueOnce(new Error('browser-crash'));
    const openWebBtnB2 = findByType(tree, stubComponents.SecondaryButton).find(
      (el) => (el.props as { label?: string }).label === t('meetings.openWeb'),
    );
    (openWebBtnB2!.props as { onPress: () => void }).onPress();
    await flushMicrotasks(4);
    tree = await renderAndSettle(propsB);
    expect(findBodyTexts(tree)).toContain(t('approvals.outcome.webError'));

    // 2. handleCopySearchQuote synchronous double-tap lock + post-await scope fencing
    vi.useFakeTimers();
    try {
      const searchInput = findByType(tree, stubComponents.TextInput)[0];
      (searchInput!.props as { onChangeText: (text: string) => void }).onChangeText('báo giá');
      vi.advanceTimersByTime(400);
    } finally {
      vi.useRealTimers();
    }
    const hit = sampleSearchHit(MEETING_1, SEGMENT_1, 'Chốt báo giá Q4 với khách');
    queryHarness.states['transcript-search'] = {
      ...makeDefaultQueryState(),
      isSuccess: true,
      data: {
        pages: [{ hits: [hit], hasMore: false, capped: false }],
        pageParams: [0],
      } as InfiniteData<MeetingSearchResult>,
    };
    tree = await renderAndSettle(propsB);
    const copyBtn = findByType(tree, stubComponents.SecondaryButton).find(
      (el) => (el.props as { label?: string }).label === t('meetings.search.copyQuote'),
    );
    expect(copyBtn).toBeDefined();

    const quoteDeferred = createDeferred<CopyOrShareOutcome>();
    runtimeHarness.copyOrShareQuoteText.mockReturnValueOnce(quoteDeferred.promise);
    const pressCopy = (copyBtn!.props as { onPress: () => void }).onPress;
    // Synchronous double tap before React re-renders
    pressCopy();
    pressCopy();
    expect(runtimeHarness.copyOrShareQuoteText).toHaveBeenCalledTimes(1);

    // Switch back to Org A while quote share is in flight -> late resolution must not write Org B feedback into Org A
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_A };
    tree = await renderAndSettle(propsA);
    quoteDeferred.resolve('unavailable');
    await flushMicrotasks(4);
    tree = await renderAndSettle(propsA);
    expect(findBodyTexts(tree)).not.toContain(t('meetings.search.quoteUnavailable'));
  });

  it('works 100% with AI off and filters offline cached meetings using NFC/diacritic folding', async () => {
    const cachedSnap: CachedMeetingsSnapshot = {
      v: 1,
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_1,
      savedAt: Date.now(),
      meetings: [
        sampleMeeting(MEETING_1, 'Họp báo giá Q4'.normalize('NFD')),
        sampleMeeting(MEETING_2, 'Đơn hàng tháng 12'),
      ],
      details: {},
    };
    runtimeHarness.cacheLoad.mockResolvedValue(cachedSnap);
    runtimeHarness.fetchDeploymentAiEnabled.mockResolvedValue(false);
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      readOnly: true,
    };

    const props = defaultProps({ isReadOnly: true });
    let tree = await renderAndSettle(props);
    let listEl = findByType(tree, stubComponents.FlatList)[0];
    expect(listEl).toBeDefined();
    expect((listEl!.props as { data?: MeetingListItem[] }).data?.map((m) => m.id)).toEqual([
      MEETING_1,
      MEETING_2,
    ]);

    vi.useFakeTimers();
    try {
      const searchInput = findByType(tree, stubComponents.TextInput)[0];
      (searchInput!.props as { onChangeText: (text: string) => void }).onChangeText('bao gia');
      vi.advanceTimersByTime(400);
    } finally {
      vi.useRealTimers();
    }
    tree = await renderAndSettle(props);
    listEl = findByType(tree, stubComponents.FlatList)[0];
    expect(listEl).toBeDefined();
    expect((listEl!.props as { data?: MeetingListItem[] }).data?.map((m) => m.id)).toEqual([
      MEETING_1,
    ]);

    // Verify today/agenda types remain unused-free and valid
    const _todayCheck: MeetingsTodayFacts | null = null;
    const _agendaCheck: LoadedUpcomingAgenda | null = null;
    const _prepCheck: LoadedAgendaPrep | null = null;
    expect([_todayCheck, _agendaCheck, _prepCheck]).toEqual([null, null, null]);
  });
});
