// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for Mobile MeetingChaptersCard (#11278):
// (1) Strict non-null user binding across session.subscribe, isSameTenantSessionEpoch,
//     isSwitchedToOtherTenant, queryFn pre-flight, query enabled, and query error watcher,
// (2) Immediate React Query cache eviction (cancelQueries + removeQueries) on session
//     invalidation, scope teardown, unmount, and auth / module-disabled / not-found outcomes,
// (3) Synchronous useRef-locked Chapters Retry & Vy Status Retry buttons disabled offline,
//     without live detail, or while fetching, plus 'stale-session' banner suppression,
// (4) Hermes-safe Unicode sanitization of chapter titles and transcript anchor labels
//     (visible Text + accessibilityLabel) and finite non-negative startSeconds clamping,
// (5) Accessible alert/live-region announcements and 100% deterministic AI-off manual flow,
// (6) Source-level Hermes regex safety and strict binding invariants.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { QueryClient } from '@tanstack/react-query';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type {
  MeetingChapters,
  MeetingChaptersStatus,
  MeetingTranscriptSegment,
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

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

type MockQueryError = Error & {
  reason?: string;
  retryAfterSeconds?: number | null;
  scope?: string;
  epoch?: number;
  fromKernelError?: boolean;
};

interface RegisteredQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
}

interface MockQueryState<T> {
  data: T | undefined;
  isPending: boolean;
  isFetching: boolean;
  isSuccess: boolean;
  isError: boolean;
  error: MockQueryError | null;
  refetch: ReturnType<typeof vi.fn>;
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
  effects: [] as Array<EffectRecord | undefined>,
  effectCursor: 0,
  pendingEffects: [] as PendingEffect[],
  dirty: false,
}));

const runtimeHarness = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    epoch: 1,
    sessionState: {
      status: 'active',
      serverUrl: 'https://api.example.test',
      orgSlug: 'org-alpha',
    } as SessionState,
    boundUserId: '00000000-0000-4000-8000-000000000101' as string | null,
    listeners,
    reportKernelError: vi.fn(),
    emitSessionChange() {
      for (const listener of Array.from(listeners)) {
        listener();
      }
    },
  };
});

const queryHarness = vi.hoisted(() => ({
  invalidateQueries: vi.fn(async () => undefined),
  cancelQueries: vi.fn(async () => undefined),
  removeQueries: vi.fn(),
  chaptersRegistered: null as RegisteredQuery | null,
  statusRegistered: null as RegisteredQuery | null,
  chaptersState: {
    data: undefined as MeetingChapters | undefined,
    isPending: false,
    isFetching: false,
    isSuccess: true,
    isError: false,
    error: null as MockQueryError | null,
    refetch: vi.fn(),
  } as MockQueryState<MeetingChapters>,
  statusState: {
    data: undefined as MeetingChaptersStatus | undefined,
    isPending: false,
    isFetching: false,
    isSuccess: true,
    isError: false,
    error: null as MockQueryError | null,
    refetch: vi.fn(),
  } as MockQueryState<MeetingChaptersStatus>,
}));

const actionsMock = vi.hoisted(() => ({
  loadMeetingChapters: vi.fn(),
  saveMeetingChapters: vi.fn(),
  loadMeetingChaptersStatus: vi.fn(),
  runMeetingChaptersWithVy: vi.fn(),
  copyMeetingVyChaptersToDraft: vi.fn(),
  reviewMeetingDraft: vi.fn(),
}));

const stubComponents = vi.hoisted(() => {
  const View = (props: Record<string, unknown>) => props;
  const Text = (props: Record<string, unknown>) => props;
  const TextInput = (props: Record<string, unknown>) => props;
  const Pressable = (props: Record<string, unknown>) => props;
  const ActivityIndicator = (props: Record<string, unknown>) => props;
  const Badge = (props: Record<string, unknown>) => props;
  const Banner = (props: Record<string, unknown>) => props;
  const Body = (props: Record<string, unknown>) => props;
  const PrimaryButton = (props: Record<string, unknown>) => props;
  const SecondaryButton = (props: Record<string, unknown>) => props;
  const SectionHeading = (props: Record<string, unknown>) => props;
  return {
    View,
    Text,
    TextInput,
    Pressable,
    ActivityIndicator,
    Badge,
    Banner,
    Body,
    PrimaryButton,
    SecondaryButton,
    SectionHeading,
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
    useEffect: ((effect: () => Cleanup, deps?: readonly unknown[]) => {
      const idx = hookDriver.effectCursor++;
      const existing = hookDriver.effects[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        hookDriver.pendingEffects.push({ idx, effect, deps });
      }
    }) as typeof actual.useEffect,
  };
});

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  const stableQueryClient = {
    invalidateQueries: queryHarness.invalidateQueries,
    cancelQueries: queryHarness.cancelQueries,
    removeQueries: queryHarness.removeQueries,
  } as unknown as QueryClient;
  return {
    ...actual,
    useQueryClient: () => stableQueryClient,
    useQuery: (options: {
      queryKey: readonly unknown[];
      queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
      enabled?: boolean;
    }) => {
      const kind = options.queryKey[1];
      const entry: RegisteredQuery = {
        queryKey: options.queryKey,
        queryFn: options.queryFn,
        enabled: options.enabled !== false,
      };
      if (kind === 'chapters-status') {
        queryHarness.statusRegistered = entry;
        return queryHarness.statusState;
      }
      queryHarness.chaptersRegistered = entry;
      return queryHarness.chaptersState;
    },
  };
});

vi.mock('react-native', () => ({
  ActivityIndicator: stubComponents.ActivityIndicator,
  Pressable: stubComponents.Pressable,
  Text: stubComponents.Text,
  TextInput: stubComponents.TextInput,
  View: stubComponents.View,
}));

vi.mock('../src/runtime.ts', async () => {
  const { createTranslator: makeTranslator } = await import('../src/i18n.ts');
  const translate = makeTranslator('vi');
  return {
    clientFor: () => ({}),
    meetingsCache: {
      epoch: () => runtimeHarness.epoch,
    },
    session: {
      state: () => runtimeHarness.sessionState,
      boundUserId: () => runtimeHarness.boundUserId,
      subscribe: (listener: () => void) => {
        runtimeHarness.listeners.add(listener);
        return () => {
          runtimeHarness.listeners.delete(listener);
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
  PrimaryButton: stubComponents.PrimaryButton,
  SecondaryButton: stubComponents.SecondaryButton,
  SectionHeading: stubComponents.SectionHeading,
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
  }),
}));

vi.mock('../src/screens/meetings/actions.ts', () => ({
  loadMeetingChapters: (...args: unknown[]) => actionsMock.loadMeetingChapters(...args),
  saveMeetingChapters: (...args: unknown[]) => actionsMock.saveMeetingChapters(...args),
  loadMeetingChaptersStatus: (...args: unknown[]) => actionsMock.loadMeetingChaptersStatus(...args),
  runMeetingChaptersWithVy: (...args: unknown[]) => actionsMock.runMeetingChaptersWithVy(...args),
  copyMeetingVyChaptersToDraft: (...args: unknown[]) =>
    actionsMock.copyMeetingVyChaptersToDraft(...args),
  reviewMeetingDraft: (...args: unknown[]) => actionsMock.reviewMeetingDraft(...args),
}));

const {
  MeetingChaptersCard,
  isStrictlyBoundChapterUser,
  matchesBoundChapterSession,
  isStaleSessionError,
  sanitizeChapterStartSeconds,
} = await import('../src/screens/meetings/MeetingChaptersCard.tsx');

type CardProps = Parameters<typeof MeetingChaptersCard>[0];

const t = createTranslator('vi');
const SERVER = 'https://api.example.test';
const OTHER_SERVER = 'https://other.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const CHAPTER_1 = '00000000-0000-4000-8000-000000000701';
const CHAPTER_2 = '00000000-0000-4000-8000-000000000702';
const CHAPTER_3 = '00000000-0000-4000-8000-000000000703';
const SEG_1 = '00000000-0000-4000-8000-000000000901';
const SEG_2 = '00000000-0000-4000-8000-000000000902';

function makeTranscriptSegments(
  overrides?: MeetingTranscriptSegment[],
): MeetingTranscriptSegment[] {
  if (overrides) return overrides;
  return [
    {
      id: SEG_1,
      startSeconds: 0,
      endSeconds: 15,
      speakerLabel: 'Anh Minh',
      text: 'Mở đầu cuộc họp kế hoạch quý 1.',
      stage: 'draft',
      corrected: false,
      source: 'ludy',
    },
    {
      id: SEG_2,
      startSeconds: 60,
      endSeconds: 95,
      speakerLabel: 'Chị Lan',
      text: 'Thống nhất ngân sách và tiến độ giao hàng.',
      stage: 'draft',
      corrected: false,
      source: 'ludy',
    },
  ];
}

function makeChaptersData(overrides: Partial<MeetingChapters> = {}): MeetingChapters {
  return {
    meetingId: MEETING_1,
    published: [
      {
        id: CHAPTER_1,
        position: 1,
        title: 'Mở đầu kế hoạch',
        startSeconds: 0,
        tainted: false,
      },
    ],
    draft: [
      {
        id: CHAPTER_2,
        position: 1,
        title: 'Mở đầu bản nháp',
        startSeconds: 60,
        tainted: false,
      },
    ],
    draftVersion: '1:2026-12-18T08:00:00.000Z',
    ...overrides,
  };
}

function makeProps(overrides: Partial<CardProps> = {}): CardProps {
  return {
    meetingId: MEETING_1,
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'owner',
    isRecorder: true,
    aiEnabled: true,
    hasTranscript: true,
    transcriptSegments: makeTranscriptSegments(),
    isReadOnly: false,
    isDetailPending: false,
    hasLiveDetail: true,
    onJumpToChapter: vi.fn(),
    onChaptersMutated: vi.fn(async () => undefined),
    onScopeRevoked: vi.fn(),
    onMeetingNotFound: vi.fn(),
    ...overrides,
  };
}

function findElementsByType(
  node: ReactNode,
  component: unknown,
): Array<ReactElement<Record<string, unknown>>> {
  const out: Array<ReactElement<Record<string, unknown>>> = [];
  const visit = (cur: ReactNode) => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const child of cur) visit(child);
      return;
    }
    if (!isValidElement(cur)) return;
    if (cur.type === component) {
      out.push(cur as ReactElement<Record<string, unknown>>);
    }
    const props = cur.props as Record<string, unknown>;
    if ('children' in props) visit(props['children'] as ReactNode);
  };
  visit(node);
  return out;
}

function findButtonByLabel(
  node: ReactNode,
  component: unknown,
  label: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, component).find((el) => el.props['label'] === label);
}

function findBodyText(node: ReactNode, text: string): boolean {
  return findElementsByType(node, stubComponents.Body).some((el) => el.props['children'] === text);
}

function createCardDriver() {
  let latestProps: CardProps | null = null;
  let latestTree: ReactNode = null;

  function renderOnce(props: CardProps): ReactNode {
    latestProps = props;
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.pendingEffects = [];
    hookDriver.dirty = false;
    const tree = MeetingChaptersCard(props);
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

  function render(props: CardProps): ReactNode {
    let tree = renderOnce(props);
    let safety = 0;
    while (hookDriver.dirty && safety < 25) {
      safety += 1;
      tree = renderOnce(props);
    }
    if (safety >= 25) {
      throw new Error('MeetingChaptersCard exceeded render convergence limit');
    }
    return tree;
  }

  function flushDirty(): ReactNode {
    if (!latestProps) {
      throw new Error('Cannot flush before initial render');
    }
    let safety = 0;
    while (hookDriver.dirty && safety < 25) {
      safety += 1;
      renderOnce(latestProps);
    }
    return latestTree;
  }

  async function settle(): Promise<ReactNode> {
    for (let round = 0; round < 10; round += 1) {
      for (let tick = 0; tick < 6; tick += 1) {
        await Promise.resolve();
      }
      if (!hookDriver.dirty) break;
      flushDirty();
    }
    return latestTree;
  }

  function unmount() {
    for (const record of hookDriver.effects) {
      if (record && typeof record.cleanup === 'function') {
        record.cleanup();
      }
    }
    hookDriver.effects = [];
  }

  return {
    render,
    flushDirty,
    settle,
    unmount,
    tree: () => latestTree,
  };
}

function resetHarness() {
  hookDriver.states = [];
  hookDriver.stateCursor = 0;
  hookDriver.refs = [];
  hookDriver.refCursor = 0;
  hookDriver.memos = [];
  hookDriver.memoCursor = 0;
  hookDriver.effects = [];
  hookDriver.effectCursor = 0;
  hookDriver.pendingEffects = [];
  hookDriver.dirty = false;

  runtimeHarness.epoch = 1;
  runtimeHarness.sessionState = {
    status: 'active',
    serverUrl: SERVER,
    orgSlug: ORG_A,
  };
  runtimeHarness.boundUserId = USER_1;
  runtimeHarness.listeners.clear();
  runtimeHarness.reportKernelError.mockReset();

  queryHarness.invalidateQueries.mockReset();
  queryHarness.invalidateQueries.mockResolvedValue(undefined);
  queryHarness.cancelQueries.mockReset();
  queryHarness.cancelQueries.mockResolvedValue(undefined);
  queryHarness.removeQueries.mockReset();
  queryHarness.chaptersRegistered = null;
  queryHarness.statusRegistered = null;
  queryHarness.chaptersState = {
    data: makeChaptersData(),
    isPending: false,
    isFetching: false,
    isSuccess: true,
    isError: false,
    error: null,
    refetch: vi.fn(async () => ({ isError: false, data: makeChaptersData() })),
  };
  queryHarness.statusState = {
    data: { meetingId: MEETING_1, enabled: true, reason: null },
    isPending: false,
    isFetching: false,
    isSuccess: true,
    isError: false,
    error: null,
    refetch: vi.fn(async () => ({
      isError: false,
      data: { meetingId: MEETING_1, enabled: true, reason: null },
    })),
  };

  actionsMock.loadMeetingChapters.mockReset();
  actionsMock.saveMeetingChapters.mockReset();
  actionsMock.loadMeetingChaptersStatus.mockReset();
  actionsMock.runMeetingChaptersWithVy.mockReset();
  actionsMock.copyMeetingVyChaptersToDraft.mockReset();
  actionsMock.reviewMeetingDraft.mockReset();
}

describe('MeetingChaptersCard hardening helpers (#11278)', () => {
  it('enforces strict non-null user binding in isStrictlyBoundChapterUser and matchesBoundChapterSession', () => {
    expect(isStrictlyBoundChapterUser(USER_1, USER_1)).toBe(true);
    expect(isStrictlyBoundChapterUser(null, USER_1)).toBe(false);
    expect(isStrictlyBoundChapterUser(USER_1, null)).toBe(false);
    expect(isStrictlyBoundChapterUser(null, null)).toBe(false);
    expect(isStrictlyBoundChapterUser('', USER_1)).toBe(false);
    expect(isStrictlyBoundChapterUser('   ', '   ')).toBe(false);
    expect(isStrictlyBoundChapterUser(USER_2, USER_1)).toBe(false);

    const activeState: SessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: ORG_A,
    };
    const expected = { serverUrl: SERVER, orgSlug: ORG_A, userId: USER_1 };

    expect(matchesBoundChapterSession(activeState, USER_1, expected)).toBe(true);
    expect(matchesBoundChapterSession(activeState, null, expected)).toBe(false);
    expect(matchesBoundChapterSession(activeState, USER_2, expected)).toBe(false);
    expect(
      matchesBoundChapterSession({ ...activeState, readOnly: true }, USER_1, expected),
    ).toBe(false);
    expect(
      matchesBoundChapterSession({ status: 'locked', serverUrl: SERVER }, USER_1, expected),
    ).toBe(false);
    expect(
      matchesBoundChapterSession({ status: 'signed-out', notice: null }, USER_1, expected),
    ).toBe(false);
    expect(
      matchesBoundChapterSession({ ...activeState, orgSlug: ORG_B }, USER_1, expected),
    ).toBe(false);
    expect(
      matchesBoundChapterSession({ ...activeState, serverUrl: OTHER_SERVER }, USER_1, expected),
    ).toBe(false);
    expect(
      matchesBoundChapterSession(activeState, USER_1, {
        serverUrl: SERVER,
        orgSlug: ORG_A,
        userId: null,
      }),
    ).toBe(false);
  });

  it('identifies only untagged stale-session errors in isStaleSessionError', () => {
    expect(isStaleSessionError(new Error('stale-session'))).toBe(true);
    expect(isStaleSessionError(null)).toBe(false);
    expect(isStaleSessionError(undefined)).toBe(false);
    expect(isStaleSessionError(new Error('unexpected'))).toBe(false);
    expect(
      isStaleSessionError(
        Object.assign(new Error('stale-session'), { reason: 'rate-limited' as const }),
      ),
    ).toBe(false);
  });

  it('guards and clamps startSeconds via sanitizeChapterStartSeconds', () => {
    expect(sanitizeChapterStartSeconds(0)).toBe(0);
    expect(Object.is(sanitizeChapterStartSeconds(-0), 0)).toBe(true);
    expect(sanitizeChapterStartSeconds(45)).toBe(45);
    expect(sanitizeChapterStartSeconds(12.5)).toBe(12.5);
    expect(sanitizeChapterStartSeconds(100_000)).toBe(86_400);
    expect(sanitizeChapterStartSeconds(-1)).toBeNull();
    expect(sanitizeChapterStartSeconds(-0.001)).toBeNull();
    expect(sanitizeChapterStartSeconds(Number.NaN)).toBeNull();
    expect(sanitizeChapterStartSeconds(Number.POSITIVE_INFINITY)).toBeNull();
    expect(sanitizeChapterStartSeconds(Number.NEGATIVE_INFINITY)).toBeNull();
    expect(sanitizeChapterStartSeconds('15')).toBeNull();
    expect(sanitizeChapterStartSeconds(null)).toBeNull();
    expect(sanitizeChapterStartSeconds(undefined)).toBeNull();
  });
});

describe('MeetingChaptersCard hardening behavior (#11278)', () => {
  let activeDriver: ReturnType<typeof createCardDriver> | null = null;

  beforeEach(() => {
    resetHarness();
    activeDriver = createCardDriver();
  });

  afterEach(() => {
    activeDriver?.unmount();
    activeDriver = null;
  });

  it('dropping boundUserId to null fails pre-flight queries, resets editor state, disables queries, and purges cached chapter queries', async () => {
    const driver = activeDriver!;
    const props = makeProps();
    let tree = driver.render(props);

    const chaptersKey = ['meetings', 'chapters', SERVER, ORG_A, USER_1, MEETING_1];
    const statusKey = ['meetings', 'chapters-status', SERVER, ORG_A, USER_1, MEETING_1];
    expect(queryHarness.chaptersRegistered?.enabled).toBe(true);
    expect(queryHarness.statusRegistered?.enabled).toBe(true);

    // Open draft editor so transient editor state is active
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.chapters.editButton'),
      )!.props['onPress'] as () => void
    )();
    tree = driver.flushDirty();
    expect(findElementsByType(tree, stubComponents.TextInput).length).toBeGreaterThan(0);

    queryHarness.removeQueries.mockClear();
    queryHarness.cancelQueries.mockClear();

    // Drop session.boundUserId() to null while userId prop is non-null
    runtimeHarness.boundUserId = null;
    runtimeHarness.emitSessionChange();
    tree = driver.flushDirty();

    // 1. Draft editor state is reset immediately
    expect(findElementsByType(tree, stubComponents.TextInput)).toHaveLength(0);

    // 2. Both query keys are purged via qc.removeQueries({ queryKey, exact: true })
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: chaptersKey,
      exact: true,
    });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: statusKey,
      exact: true,
    });
    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({
      queryKey: chaptersKey,
      exact: true,
    });
    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({
      queryKey: statusKey,
      exact: true,
    });

    // 3. Both queries are disabled while unbound
    expect(queryHarness.chaptersRegistered?.enabled).toBe(false);
    expect(queryHarness.statusRegistered?.enabled).toBe(false);

    // 4. Both queryFns fail pre-flight with 'stale-session' without calling RPC loaders
    await expect(
      queryHarness.chaptersRegistered!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('stale-session');
    await expect(
      queryHarness.statusRegistered!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('stale-session');
    expect(actionsMock.loadMeetingChapters).not.toHaveBeenCalled();
    expect(actionsMock.loadMeetingChaptersStatus).not.toHaveBeenCalled();

    // 5. Query error watcher ignores not-found / non-kernel auth when boundUserId is null
    const onScopeRevoked = vi.fn();
    const onMeetingNotFound = vi.fn();
    const expectedScope = `${SERVER}:${ORG_A}:${USER_1}:${MEETING_1}`;
    queryHarness.chaptersState = {
      ...queryHarness.chaptersState,
      isError: true,
      isSuccess: false,
      error: Object.assign(new Error('not-found'), {
        reason: 'not-found',
        scope: expectedScope,
        epoch: runtimeHarness.epoch,
      }),
    };
    driver.render({ ...props, onScopeRevoked, onMeetingNotFound });
    expect(onMeetingNotFound).not.toHaveBeenCalled();
    expect(onScopeRevoked).not.toHaveBeenCalled();

    // 6. Restoring exact boundUserId re-enables queries
    runtimeHarness.boundUserId = USER_1;
    runtimeHarness.emitSessionChange();
    driver.flushDirty();
    expect(queryHarness.chaptersRegistered?.enabled).toBe(true);
    expect(queryHarness.statusRegistered?.enabled).toBe(true);
  });

  it('wakes up via bounded awaitingBind poll when session.bindUser settles after mount and avoids infinite spinners while unbound', async () => {
    vi.useFakeTimers();
    try {
      const driver = activeDriver!;
      runtimeHarness.boundUserId = null;
      queryHarness.chaptersState = {
        data: undefined,
        isPending: true,
        isFetching: false,
        isSuccess: false,
        isError: false,
        error: null,
        refetch: vi.fn(async () => ({ isError: false })),
      };
      queryHarness.statusState = {
        data: undefined,
        isPending: true,
        isFetching: false,
        isSuccess: false,
        isError: false,
        error: null,
        refetch: vi.fn(async () => ({ isError: false })),
      };

      const props = makeProps();
      let tree = driver.render(props);

      // Unbound initial mount disables both queries and does NOT render endless loading spinners
      expect(queryHarness.chaptersRegistered?.enabled).toBe(false);
      expect(queryHarness.statusRegistered?.enabled).toBe(false);
      expect(findBodyText(tree, t('meetings.detail.chapters.loading'))).toBe(false);
      expect(findBodyText(tree, t('meetings.detail.vy.checking'))).toBe(false);

      // Simulate session.bindUser(USER_1) completing WITHOUT notifying session.subscribe()
      runtimeHarness.boundUserId = USER_1;
      await vi.advanceTimersByTimeAsync(10);
      tree = driver.flushDirty();

      expect(queryHarness.chaptersRegistered?.enabled).toBe(true);
      expect(queryHarness.statusRegistered?.enabled).toBe(true);
      expect(findBodyText(tree, t('meetings.detail.chapters.loading'))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops mid-flight auth error as stale-session when active session boundUserId drops to null', async () => {
    const driver = activeDriver!;
    driver.render(makeProps());

    const deferred = createDeferred<{ ok: false; reason: 'auth' }>();
    actionsMock.loadMeetingChapters.mockReturnValueOnce(deferred.promise);
    const pending = queryHarness.chaptersRegistered!.queryFn({
      signal: new AbortController().signal,
    });

    // Active session unbinds mid-flight: isSwitchedToOtherTenant() must treat bound === null as switched
    runtimeHarness.boundUserId = null;
    deferred.resolve({ ok: false, reason: 'auth' });
    await expect(pending).rejects.toThrow('stale-session');
  });

  it('aborts pre-flight queryFn without calling RPC when signal is already aborted', async () => {
    const driver = activeDriver!;
    driver.render(makeProps());

    const controller = new AbortController();
    controller.abort();

    await expect(
      queryHarness.chaptersRegistered!.queryFn({ signal: controller.signal }),
    ).rejects.toThrow('stale-session');
    await expect(
      queryHarness.statusRegistered!.queryFn({ signal: controller.signal }),
    ).rejects.toThrow('stale-session');
    expect(actionsMock.loadMeetingChapters).not.toHaveBeenCalled();
    expect(actionsMock.loadMeetingChaptersStatus).not.toHaveBeenCalled();
  });

  it('evicts both chapter query keys on scope change, unmount, and auth / module-disabled / not-found outcomes', async () => {
    const driver = activeDriver!;
    const onScopeRevoked = vi.fn();
    const onMeetingNotFound = vi.fn();
    const expectedScope = `${SERVER}:${ORG_A}:${USER_1}:${MEETING_1}`;
    const chaptersKey = ['meetings', 'chapters', SERVER, ORG_A, USER_1, MEETING_1];
    const statusKey = ['meetings', 'chapters-status', SERVER, ORG_A, USER_1, MEETING_1];

    const props = makeProps({ onScopeRevoked, onMeetingNotFound });
    driver.render(props);

    // 1. Query error watcher: auth -> purges both keys + fires onScopeRevoked
    queryHarness.removeQueries.mockClear();
    queryHarness.chaptersState = {
      ...queryHarness.chaptersState,
      isError: true,
      isSuccess: false,
      error: Object.assign(new Error('auth'), {
        reason: 'auth',
        scope: expectedScope,
        epoch: runtimeHarness.epoch,
      }),
    };
    driver.render(props);
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: chaptersKey,
      exact: true,
    });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: statusKey,
      exact: true,
    });

    // 2. Query error watcher: module-disabled on status query -> purges both keys
    queryHarness.removeQueries.mockClear();
    queryHarness.chaptersState = {
      ...queryHarness.chaptersState,
      isError: false,
      isSuccess: true,
      error: null,
    };
    queryHarness.statusState = {
      ...queryHarness.statusState,
      isError: true,
      isSuccess: false,
      error: Object.assign(new Error('module-disabled'), {
        reason: 'module-disabled',
        scope: expectedScope,
        epoch: runtimeHarness.epoch,
      }),
    };
    driver.render(props);
    expect(onScopeRevoked).toHaveBeenCalledTimes(2);
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: chaptersKey,
      exact: true,
    });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: statusKey,
      exact: true,
    });

    // 3. Query error watcher: not-found -> purges both keys + fires onMeetingNotFound
    queryHarness.removeQueries.mockClear();
    queryHarness.statusState = {
      ...queryHarness.statusState,
      isError: false,
      isSuccess: true,
      error: null,
    };
    queryHarness.chaptersState = {
      ...queryHarness.chaptersState,
      isError: true,
      isSuccess: false,
      error: Object.assign(new Error('not-found'), {
        reason: 'not-found',
        scope: expectedScope,
        epoch: runtimeHarness.epoch,
      }),
    };
    driver.render(props);
    expect(onMeetingNotFound).toHaveBeenCalledTimes(1);
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: chaptersKey,
      exact: true,
    });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: statusKey,
      exact: true,
    });

    // 4. Mutation outcomes: Vy run auth/not-found evicts caches without invalidating status query
    queryHarness.chaptersState = {
      ...queryHarness.chaptersState,
      isError: false,
      isSuccess: true,
      error: null,
    };
    let tree = driver.render(props);
    queryHarness.removeQueries.mockClear();
    queryHarness.invalidateQueries.mockClear();

    actionsMock.runMeetingChaptersWithVy.mockResolvedValueOnce({
      ok: false,
      reason: 'module-disabled',
    });
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.chapters.vy.runButton'),
      )!.props['onPress'] as () => void
    )();
    tree = await driver.settle();
    expect(onScopeRevoked).toHaveBeenCalledTimes(3);
    expect(queryHarness.invalidateQueries).not.toHaveBeenCalled();
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: chaptersKey,
      exact: true,
    });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: statusKey,
      exact: true,
    });

    // 5. Save chapters not-found evicts both keys
    queryHarness.removeQueries.mockClear();
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.chapters.editButton'),
      )!.props['onPress'] as () => void
    )();
    tree = driver.flushDirty();
    actionsMock.saveMeetingChapters.mockResolvedValueOnce({
      ok: false,
      reason: 'not-found',
    });
    (
      findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        t('meetings.detail.chapters.saveButton'),
      )!.props['onPress'] as () => void
    )();
    await driver.settle();
    expect(onMeetingNotFound).toHaveBeenCalledTimes(2);
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: chaptersKey,
      exact: true,
    });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: statusKey,
      exact: true,
    });

    // 6. Scope switch (MEETING_1 -> MEETING_2) evicts outgoing MEETING_1 query keys
    queryHarness.removeQueries.mockClear();
    driver.render({ ...props, meetingId: MEETING_2 });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: chaptersKey,
      exact: true,
    });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: statusKey,
      exact: true,
    });

    // 7. Unmount evicts active MEETING_2 query keys
    queryHarness.removeQueries.mockClear();
    driver.unmount();
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'chapters', SERVER, ORG_A, USER_1, MEETING_2],
      exact: true,
    });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'chapters-status', SERVER, ORG_A, USER_1, MEETING_2],
      exact: true,
    });
  });

  it('fences Chapters Retry and Vy Status Retry with synchronous ref locks, disables offline/without-live-detail/fetching, and suppresses stale-session banners', async () => {
    const driver = activeDriver!;
    const props = makeProps();

    // 1. Chapters Retry synchronous ref lock on rapid taps
    const chaptersRefetchDeferred = createDeferred<{ isError: boolean }>();
    const chaptersRefetch = vi.fn(() => chaptersRefetchDeferred.promise);
    queryHarness.chaptersState = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isSuccess: false,
      isError: true,
      error: Object.assign(new Error('network'), { reason: 'network' }),
      refetch: chaptersRefetch,
    };

    let tree = driver.render(props);
    const chaptersRetryBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.chapters.retry'),
    );
    expect(chaptersRetryBtn).toBeDefined();
    expect(chaptersRetryBtn?.props['disabled']).toBe(false);

    // Fire 3 rapid taps synchronously before React even re-renders
    const pressChaptersRetry = chaptersRetryBtn!.props['onPress'] as () => void;
    pressChaptersRetry();
    pressChaptersRetry();
    pressChaptersRetry();
    expect(chaptersRefetch).toHaveBeenCalledTimes(1);

    // After flushing state, button reflects busy + disabled
    tree = driver.flushDirty();
    const busyChaptersRetry = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.chapters.retry'),
    );
    expect(busyChaptersRetry?.props['busy']).toBe(true);
    expect(busyChaptersRetry?.props['disabled']).toBe(true);

    // Settling unlocks the retry button for future taps
    chaptersRefetchDeferred.resolve({ isError: false });
    tree = await driver.settle();
    const unlockedChaptersRetry = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.chapters.retry'),
    );
    expect(unlockedChaptersRetry?.props['busy']).toBe(false);
    expect(unlockedChaptersRetry?.props['disabled']).toBe(false);

    // Disabled when isFetching === true or !hasLiveDetail
    queryHarness.chaptersState = {
      ...queryHarness.chaptersState,
      isFetching: true,
    };
    tree = driver.render(props);
    expect(
      findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.chapters.retry'))
        ?.props['disabled'],
    ).toBe(true);

    queryHarness.chaptersState = {
      ...queryHarness.chaptersState,
      isFetching: false,
    };
    tree = driver.render({ ...props, hasLiveDetail: false });
    expect(
      findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.chapters.retry'))
        ?.props['disabled'],
    ).toBe(true);

    // Offline renders offlineNote instead of retry error
    tree = driver.render({ ...props, isReadOnly: true });
    expect(findBodyText(tree, t('meetings.detail.chapters.offlineNote'))).toBe(true);
    expect(
      findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.chapters.retry')),
    ).toBeUndefined();

    // 2. 'stale-session' error on chaptersQuery NEVER renders loadError banner
    queryHarness.chaptersState = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isSuccess: false,
      isError: true,
      error: new Error('stale-session'),
      refetch: chaptersRefetch,
    };
    tree = driver.render(props);
    expect(findBodyText(tree, t('meetings.detail.chapters.loadError'))).toBe(false);
    expect(
      findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.chapters.retry')),
    ).toBeUndefined();

    // Non-recorder with 'stale-session' returns null (no error flash)
    const nonRecorderStaleTree = driver.render({ ...props, isRecorder: false });
    expect(nonRecorderStaleTree).toBeNull();

    // 3. Vy Status Retry synchronous ref lock & stale-session suppression
    queryHarness.chaptersState = {
      data: makeChaptersData(),
      isPending: false,
      isFetching: false,
      isSuccess: true,
      isError: false,
      error: null,
      refetch: vi.fn(async () => ({ isError: false, data: makeChaptersData() })),
    };

    const statusRefetchDeferred = createDeferred<{ isError: boolean }>();
    const statusRefetch = vi.fn(() => statusRefetchDeferred.promise);
    queryHarness.statusState = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isSuccess: false,
      isError: true,
      error: Object.assign(new Error('rate-limited'), {
        reason: 'rate-limited',
        retryAfterSeconds: 15,
      }),
      refetch: statusRefetch,
    };

    tree = driver.render(props);
    const statusRetryBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.chapters.retry'),
    );
    expect(statusRetryBtn).toBeDefined();
    expect(statusRetryBtn?.props['disabled']).toBe(false);

    const pressStatusRetry = statusRetryBtn!.props['onPress'] as () => void;
    pressStatusRetry();
    pressStatusRetry();
    pressStatusRetry();
    expect(statusRefetch).toHaveBeenCalledTimes(1);

    tree = driver.flushDirty();
    expect(
      findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.chapters.retry'))
        ?.props['disabled'],
    ).toBe(true);

    statusRefetchDeferred.resolve({ isError: false });
    tree = await driver.settle();
    expect(
      findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.chapters.retry'))
        ?.props['disabled'],
    ).toBe(false);

    // Disabled when status query isFetching === true
    queryHarness.statusState = {
      ...queryHarness.statusState,
      isFetching: true,
    };
    tree = driver.render(props);
    expect(
      findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.chapters.retry'))
        ?.props['disabled'],
    ).toBe(true);

    // 'stale-session' error on chaptersStatusQuery NEVER displays chapters.vy.codes.default banner
    queryHarness.statusState = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isSuccess: false,
      isError: true,
      error: new Error('stale-session'),
      refetch: statusRefetch,
    };
    tree = driver.render(props);
    expect(findBodyText(tree, t('meetings.detail.chapters.vy.codes.default'))).toBe(false);
    expect(
      findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.chapters.retry')),
    ).toBeUndefined();
  });

  it('sanitizes BiDi/control/invisible chars in chapter titles and anchor picker labels and guards onJumpToChapter', () => {
    const driver = activeDriver!;
    const onJumpToChapter = vi.fn();
    const dirtyTitle = 'Ke\u0302\u0301 hoa\u0323ch\u202E\u0007\u200B\uD800 quy\u0301 2';
    const dirtyAnchorText = 'Cho\u0302\u0301t nga\u0302n sa\u0301ch\u202E\u2066\u001B\uFEFF\uD800 hom nay';

    queryHarness.chaptersState = {
      data: makeChaptersData({
        published: [
          {
            id: CHAPTER_1,
            position: 1,
            title: dirtyTitle,
            startSeconds: 45,
            tainted: false,
          },
          {
            id: CHAPTER_2,
            position: 2,
            title: 'Negative start',
            startSeconds: -12,
            tainted: false,
          },
          {
            id: CHAPTER_3,
            position: 3,
            title: 'NaN start',
            startSeconds: Number.NaN,
            tainted: false,
          },
        ],
        draft: [],
      }),
      isPending: false,
      isFetching: false,
      isSuccess: true,
      isError: false,
      error: null,
      refetch: vi.fn(async () => ({ isError: false })),
    };

    const props = makeProps({
      onJumpToChapter,
      transcriptSegments: makeTranscriptSegments([
        {
          id: SEG_1,
          startSeconds: 10,
          endSeconds: 25,
          speakerLabel: 'Anh Minh',
          text: dirtyAnchorText,
          stage: 'draft',
          corrected: false,
          source: 'ludy',
        },
        {
          id: SEG_2,
          startSeconds: 20,
          endSeconds: 35,
          speakerLabel: 'Chị Lan',
          text: '\u202E\u200B\uFEFF\u0007',
          stage: 'draft',
          corrected: false,
          source: 'ludy',
        },
      ]),
    });

    let tree = driver.render(props);
    const chapterPressables = findElementsByType(tree, stubComponents.Pressable);
    expect(chapterPressables).toHaveLength(3);

    // 1. Valid chapter title is sanitized in both accessibilityLabel and visible Text
    const forbiddenTitleChars = ['\u202E', '\u200B', '\u0007', '\uD800'];
    const validChapter = chapterPressables[0]!;
    const validLabel = String(validChapter.props['accessibilityLabel'] ?? '');
    expect(validLabel).toContain('Kế hoạch quý 2');
    for (const ch of forbiddenTitleChars) {
      expect(validLabel.includes(ch)).toBe(false);
    }

    const chapterTexts = findElementsByType(validChapter, stubComponents.Text).map((el) =>
      String(el.props['children'] ?? ''),
    );
    expect(chapterTexts).toContain('Kế hoạch quý 2');
    for (const txt of chapterTexts) {
      for (const ch of forbiddenTitleChars) {
        expect(txt.includes(ch)).toBe(false);
      }
    }

    // Valid startSeconds invokes onJumpToChapter(45)
    expect(validChapter.props['disabled']).toBe(false);
    (validChapter.props['onPress'] as () => void)();
    expect(onJumpToChapter).toHaveBeenCalledTimes(1);
    expect(onJumpToChapter).toHaveBeenCalledWith(45);

    // 2. Negative and NaN startSeconds are disabled AND onPress never calls onJumpToChapter
    const negativeChapter = chapterPressables[1]!;
    const nanChapter = chapterPressables[2]!;
    expect(negativeChapter.props['disabled']).toBe(true);
    expect(nanChapter.props['disabled']).toBe(true);
    (negativeChapter.props['onPress'] as () => void)();
    (nanChapter.props['onPress'] as () => void)();
    expect(onJumpToChapter).toHaveBeenCalledTimes(1);

    // 3. Open editor and anchor picker -> anchor option.label is sanitized in both a11y & Text
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.chapters.editButton'),
      )!.props['onPress'] as () => void
    )();
    tree = driver.flushDirty();

    const pickAnchorBtn = findElementsByType(tree, stubComponents.SecondaryButton).find(
      (el) =>
        el.props['accessibilityLabel'] ===
        t('meetings.detail.chapters.pickAnchorA11y', { index: '1' }),
    );
    expect(pickAnchorBtn).toBeDefined();
    (pickAnchorBtn!.props['onPress'] as () => void)();
    tree = driver.flushDirty();

    const anchorPressables = findElementsByType(tree, stubComponents.Pressable).filter((el) =>
      String(el.props['accessibilityLabel'] ?? '').startsWith('00:10'),
    );
    expect(anchorPressables.length).toBeGreaterThan(0);
    const forbiddenAnchorChars = ['\u202E', '\u2066', '\u001B', '\uFEFF', '\uD800'];
    const anchorOption = anchorPressables[0]!;
    const anchorA11y = String(anchorOption.props['accessibilityLabel'] ?? '');
    expect(anchorA11y).toContain('Chốt ngân sách hom nay');
    for (const ch of forbiddenAnchorChars) {
      expect(anchorA11y.includes(ch)).toBe(false);
    }

    const anchorTexts = findElementsByType(anchorOption, stubComponents.Text).map((el) =>
      String(el.props['children'] ?? ''),
    );
    expect(anchorTexts.some((txt) => txt.includes('Chốt ngân sách hom nay'))).toBe(true);
    for (const txt of anchorTexts) {
      for (const ch of forbiddenAnchorChars) {
        expect(txt.includes(ch)).toBe(false);
      }
    }

    // Invisible-only anchor snippet falls back cleanly to clock without a dangling middot
    const invisibleOnlyAnchors = findElementsByType(tree, stubComponents.Pressable).filter((el) =>
      String(el.props['accessibilityLabel'] ?? '').startsWith('00:20'),
    );
    expect(invisibleOnlyAnchors).toHaveLength(1);
    expect(invisibleOnlyAnchors[0]!.props['accessibilityLabel']).toBe('00:20');
  });

  it('announces error/feedback banners via accessibilityRole="alert" and accessibilityLiveRegion="polite" and works 100% with AI off', async () => {
    const driver = activeDriver!;

    // 1. Chapters load error banner has alert + polite live region
    queryHarness.chaptersState = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isSuccess: false,
      isError: true,
      error: Object.assign(new Error('network'), { reason: 'network' }),
      refetch: vi.fn(async () => ({ isError: false })),
    };
    let tree = driver.render(makeProps({ aiEnabled: false }));
    const alertViews = findElementsByType(tree, stubComponents.View).filter(
      (el) =>
        el.props['accessibilityRole'] === 'alert' &&
        el.props['accessibilityLiveRegion'] === 'polite',
    );
    expect(alertViews.length).toBeGreaterThan(0);

    // 2. Manual editor + save works 100% with AI off, and feedback banner has polite live region
    queryHarness.chaptersState = {
      data: makeChaptersData(),
      isPending: false,
      isFetching: false,
      isSuccess: true,
      isError: false,
      error: null,
      refetch: vi.fn(async () => ({ isError: false, data: makeChaptersData() })),
    };
    tree = driver.render(makeProps({ aiEnabled: false }));
    expect(findBodyText(tree, t('meetings.detail.chapters.vy.aiOffHint'))).toBe(true);

    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.chapters.editButton'),
      )!.props['onPress'] as () => void
    )();
    tree = driver.flushDirty();

    actionsMock.saveMeetingChapters.mockResolvedValueOnce({
      ok: true,
      value: { meetingId: MEETING_1, chapters: 1 },
    });
    (
      findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        t('meetings.detail.chapters.saveButton'),
      )!.props['onPress'] as () => void
    )();
    tree = await driver.settle();
    expect(findBodyText(tree, t('meetings.detail.chapters.savedSuccess'))).toBe(true);
    const liveViews = findElementsByType(tree, stubComponents.View).filter(
      (el) => el.props['accessibilityLiveRegion'] === 'polite',
    );
    expect(liveViews.length).toBeGreaterThan(0);
  });

  it('enforces source-level Hermes regex safety, SPDX header, and strict binding invariants', () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const sourcePath = join(testDir, '../src/screens/meetings/MeetingChaptersCard.tsx');
    const source = readFileSync(sourcePath, 'utf8');

    expect(source.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(source).not.toContain('\u2014');
    expect(source).toContain("import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';");

    // Zero Hermes-unsafe ES2018 Unicode property escapes or regex lookbehinds
    expect(source).not.toMatch(/\\[pP]\{/);
    expect(source).not.toContain('(?<=');
    expect(source).not.toContain('(?<!');

    // Zero loose boundUserId null-pass-through checks remaining
    expect(source).not.toContain('bound === null || bound === userId');
    expect(source).not.toContain('bound !== null && bound !== userId');
  });
});
