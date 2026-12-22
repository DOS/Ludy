// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral and regression tests for Mobile MeetingChaptersCard (#10120):
// Vy chapters status query error recovery with retry while preserving manual AI-off editing,
// session.subscribe() epoch tracking and complete transient-state reset,
// split monotonic actionSeqRef / vyActionSeqRef guards and aiEnabled/isReadOnly off-transition cleanup,
// preserving auth / module-disabled query errors across onKernelError epoch/session transitions with scope/epoch tagging,
// and handleReloadLatestChapters error reason preservation and scope routing.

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
  chaptersRegistered: null as RegisteredQuery | null,
  statusRegistered: null as RegisteredQuery | null,
  chaptersState: {
    data: undefined as MeetingChapters | undefined,
    isPending: false,
    isSuccess: true,
    isError: false,
    error: null as MockQueryError | null,
    refetch: vi.fn(),
  } as MockQueryState<MeetingChapters>,
  statusState: {
    data: undefined as MeetingChaptersStatus | undefined,
    isPending: false,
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
  return {
    ...actual,
    useQueryClient: () =>
      ({
        invalidateQueries: queryHarness.invalidateQueries,
      }) as unknown as QueryClient,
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

const { MeetingChaptersCard } = await import(
  '../src/screens/meetings/MeetingChaptersCard.tsx'
);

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
const RUN_1 = '00000000-0000-4000-8000-000000000801';
const SEG_1 = '00000000-0000-4000-8000-000000000901';
const SEG_2 = '00000000-0000-4000-8000-000000000902';

function makeTranscriptSegments(): MeetingTranscriptSegment[] {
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
        startSeconds: 0,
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
  queryHarness.chaptersRegistered = null;
  queryHarness.statusRegistered = null;
  queryHarness.chaptersState = {
    data: makeChaptersData(),
    isPending: false,
    isSuccess: true,
    isError: false,
    error: null,
    refetch: vi.fn(async () => ({ isError: false, data: makeChaptersData() })),
  };
  queryHarness.statusState = {
    data: { meetingId: MEETING_1, enabled: true, reason: null },
    isPending: false,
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

describe('MeetingChaptersCard hardening (#10120)', () => {
  let activeDriver: ReturnType<typeof createCardDriver> | null = null;

  beforeEach(() => {
    resetHarness();
    activeDriver = createCardDriver();
  });

  afterEach(() => {
    activeDriver?.unmount();
    activeDriver = null;
  });

  it('surfaces chaptersStatusQuery error with retry instead of silently disabling Vy while keeping manual chapter editing working', async () => {
    const driver = activeDriver!;
    const statusRefetch = vi.fn(async () => ({ isError: false }));
    queryHarness.statusState = {
      data: undefined,
      isPending: false,
      isSuccess: false,
      isError: true,
      error: Object.assign(new Error('rate-limited'), {
        reason: 'rate-limited',
        retryAfterSeconds: 45,
      }),
      refetch: statusRefetch,
    };

    const props = makeProps();
    let tree = driver.render(props);

    // Renders explicit error banner + retry button, NOT a silently disabled Vy run button
    expect(
      findBodyText(tree, t('meetings.detail.error.rateLimitedWait', { seconds: '45' })),
    ).toBe(true);
    expect(
      findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.chapters.vy.runButton')),
    ).toBeUndefined();

    const retryBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.chapters.retry'),
    );
    expect(retryBtn).toBeDefined();
    expect(retryBtn?.props['disabled']).toBe(false);
    (retryBtn!.props['onPress'] as () => void)();
    expect(statusRefetch).toHaveBeenCalledTimes(1);

    // Untagged non-stale status error falls back to chapters.vy.codes.default
    // ('stale-session' errors are now intentionally suppressed per #11278)
    queryHarness.statusState = {
      ...queryHarness.statusState,
      error: new Error('unexpected'),
    };
    tree = driver.render(props);
    expect(findBodyText(tree, t('meetings.detail.chapters.vy.codes.default'))).toBe(true);

    // Manual chapter editing and saving still work 100% while chaptersStatusQuery is in error
    const editBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.chapters.editButton'),
    );
    expect(editBtn).toBeDefined();
    expect(editBtn?.props['disabled']).toBe(false);
    (editBtn!.props['onPress'] as () => void)();
    tree = driver.flushDirty();

    actionsMock.saveMeetingChapters.mockResolvedValueOnce({
      ok: true,
      value: { meetingId: MEETING_1, chapters: 1 },
    });
    const saveBtn = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.detail.chapters.saveButton'),
    );
    expect(saveBtn).toBeDefined();
    expect(saveBtn?.props['disabled']).toBe(false);
    (saveBtn!.props['onPress'] as () => void)();
    tree = await driver.settle();

    expect(actionsMock.saveMeetingChapters).toHaveBeenCalledTimes(1);
    expect(findBodyText(tree, t('meetings.detail.chapters.savedSuccess'))).toBe(true);

    // Pending status query renders checking indicator only while enabled (online + hasLiveDetail)
    queryHarness.statusState = {
      data: undefined,
      isPending: true,
      isSuccess: false,
      isError: false,
      error: null,
      refetch: statusRefetch,
    };
    tree = driver.render(props);
    expect(findBodyText(tree, t('meetings.detail.vy.checking'))).toBe(true);

    // Disabled query (hasLiveDetail: false or isReadOnly: true) must NOT spin forever when isPending is true
    tree = driver.render({ ...props, hasLiveDetail: false });
    expect(findBodyText(tree, t('meetings.detail.vy.checking'))).toBe(false);
    tree = driver.render({ ...props, isReadOnly: true });
    expect(findBodyText(tree, t('meetings.detail.vy.checking'))).toBe(false);

    queryHarness.statusState = {
      data: { meetingId: MEETING_1, enabled: false, reason: 'budget' },
      isPending: false,
      isSuccess: true,
      isError: false,
      error: null,
      refetch: statusRefetch,
    };
    tree = driver.render(props);
    expect(findBodyText(tree, t('meetings.detail.vy.status.budget'))).toBe(true);
  });

  it('tracks meetingsCache.epoch() in session.subscribe and resets all transient editor, conflict, feedback, Vy, and busy states', async () => {
    const scenarios: Array<{ name: string; mutate: () => void }> = [
      {
        name: 'locked',
        mutate: () => {
          runtimeHarness.sessionState = { status: 'locked', serverUrl: SERVER };
        },
      },
      {
        name: 'signed-out',
        mutate: () => {
          runtimeHarness.sessionState = { status: 'signed-out', notice: null };
        },
      },
      {
        name: 'read-only',
        mutate: () => {
          runtimeHarness.sessionState = {
            status: 'active',
            serverUrl: SERVER,
            orgSlug: ORG_A,
            readOnly: true,
          };
        },
      },
      {
        name: 'user switch',
        mutate: () => {
          runtimeHarness.boundUserId = USER_2;
        },
      },
      {
        name: 'org switch',
        mutate: () => {
          runtimeHarness.sessionState = {
            status: 'active',
            serverUrl: SERVER,
            orgSlug: ORG_B,
          };
        },
      },
      {
        name: 'server switch',
        mutate: () => {
          runtimeHarness.sessionState = {
            status: 'active',
            serverUrl: OTHER_SERVER,
            orgSlug: ORG_A,
          };
        },
      },
      {
        name: 'meetingsCache epoch bump',
        mutate: () => {
          runtimeHarness.epoch += 1;
        },
      },
    ];

    for (const scenario of scenarios) {
      activeDriver?.unmount();
      resetHarness();
      const driver = createCardDriver();
      activeDriver = driver;

      const onChaptersMutated = vi.fn(async () => undefined);
      const props = makeProps({ onChaptersMutated });
      let tree = driver.render(props);
      expect(runtimeHarness.listeners.size, scenario.name).toBe(1);

      // 1. Produce vyReadyRunId via Vy run, open editor, open anchor picker, and trigger stale conflict
      actionsMock.runMeetingChaptersWithVy.mockResolvedValueOnce({
        ok: true,
        value: { meetingId: MEETING_1, runId: RUN_1, state: 'ready', errorCode: null },
      });
      (
        findButtonByLabel(
          tree,
          stubComponents.SecondaryButton,
          t('meetings.detail.chapters.vy.runButton'),
        )!.props['onPress'] as () => void
      )();
      tree = await driver.settle();

      (
        findButtonByLabel(
          tree,
          stubComponents.SecondaryButton,
          t('meetings.detail.chapters.editButton'),
        )!.props['onPress'] as () => void
      )();
      tree = driver.flushDirty();

      // Trigger stale conflict on save
      actionsMock.saveMeetingChapters.mockResolvedValueOnce({ ok: false, reason: 'stale' });
      (
        findButtonByLabel(
          tree,
          stubComponents.PrimaryButton,
          t('meetings.detail.chapters.saveButton'),
        )!.props['onPress'] as () => void
      )();
      tree = await driver.settle();

      expect(
        findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.chapters.vy.copyButton')),
        `${scenario.name} vyReadyRunId live before invalidation`,
      ).toBeDefined();
      expect(
        findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.chapters.reloadLatest')),
        `${scenario.name} staleConflict live before invalidation`,
      ).toBeDefined();
      expect(findElementsByType(tree, stubComponents.TextInput).length, scenario.name).toBeGreaterThan(0);

      // Benign session notification on same active tenant/user/epoch keeps all transient state
      runtimeHarness.emitSessionChange();
      tree = driver.flushDirty();
      expect(
        findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.chapters.vy.copyButton')),
        `${scenario.name} benign preserves vyReadyRunId`,
      ).toBeDefined();
      expect(findElementsByType(tree, stubComponents.TextInput).length, scenario.name).toBeGreaterThan(0);

      // Trigger invalidation -> resets editing, draftRows, staleConflict, vyReadyRunId, feedback
      scenario.mutate();
      runtimeHarness.emitSessionChange();
      tree = driver.flushDirty();

      expect(findElementsByType(tree, stubComponents.TextInput), `${scenario.name} editor closed`).toHaveLength(0);
      expect(
        findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.chapters.reloadLatest')),
        `${scenario.name} staleConflict cleared`,
      ).toBeUndefined();
      expect(
        findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.chapters.vy.copyButton')),
        `${scenario.name} vyReadyRunId cleared`,
      ).toBeUndefined();

      // 2. Restore active session, start an in-flight manual save, invalidate, start a new save,
      //    then resolve the abandoned first save and verify it neither writes state nor unlocks the new save.
      runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
      runtimeHarness.boundUserId = USER_1;
      onChaptersMutated.mockClear();

      (
        findButtonByLabel(
          tree,
          stubComponents.SecondaryButton,
          t('meetings.detail.chapters.editButton'),
        )!.props['onPress'] as () => void
      )();
      tree = driver.flushDirty();

      const abandonedSave = createDeferred<{ ok: true; value: { meetingId: string; chapters: number } }>();
      actionsMock.saveMeetingChapters.mockReturnValueOnce(abandonedSave.promise);
      (
        findButtonByLabel(
          tree,
          stubComponents.PrimaryButton,
          t('meetings.detail.chapters.saveButton'),
        )!.props['onPress'] as () => void
      )();
      tree = driver.flushDirty();
      expect(
        findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.chapters.saving')),
        `${scenario.name} saving busy active`,
      ).toBeDefined();

      // Invalidate mid-flight: busy flag & editor reset immediately
      scenario.mutate();
      runtimeHarness.emitSessionChange();
      tree = driver.flushDirty();
      expect(
        findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.chapters.saving')),
        `${scenario.name} saving cleared on invalidation`,
      ).toBeUndefined();

      // Restore session and start a NEW save before the abandoned save settles
      runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
      runtimeHarness.boundUserId = USER_1;
      (
        findButtonByLabel(
          tree,
          stubComponents.SecondaryButton,
          t('meetings.detail.chapters.editButton'),
        )!.props['onPress'] as () => void
      )();
      tree = driver.flushDirty();

      const freshSave = createDeferred<{ ok: true; value: { meetingId: string; chapters: number } }>();
      actionsMock.saveMeetingChapters.mockReturnValueOnce(freshSave.promise);
      (
        findButtonByLabel(
          tree,
          stubComponents.PrimaryButton,
          t('meetings.detail.chapters.saveButton'),
        )!.props['onPress'] as () => void
      )();
      tree = driver.flushDirty();

      // Late resolution of abandonedSave MUST NOT write savedSuccess or clear freshSave's saving/actingRef lock
      abandonedSave.resolve({ ok: true, value: { meetingId: MEETING_1, chapters: 1 } });
      tree = await driver.settle();
      expect(onChaptersMutated, `${scenario.name} abandoned save dropped`).not.toHaveBeenCalled();
      expect(
        findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.chapters.saving')),
        `${scenario.name} fresh save stays locked`,
      ).toBeDefined();

      // Now finish freshSave cleanly
      freshSave.resolve({ ok: true, value: { meetingId: MEETING_1, chapters: 1 } });
      tree = await driver.settle();
      expect(onChaptersMutated, `${scenario.name} fresh save commits`).toHaveBeenCalledTimes(1);
      expect(findBodyText(tree, t('meetings.detail.chapters.savedSuccess')), scenario.name).toBe(true);
    }
  });

  it('splits actionSeqRef and vyActionSeqRef and cleans Vy state on aiEnabled/isReadOnly off without disrupting manual saves', async () => {
    const driver = activeDriver!;
    const onChaptersMutated = vi.fn(async () => undefined);
    const props = makeProps({ aiEnabled: true, onChaptersMutated });
    let tree = driver.render(props);

    // 1. Populate vyReadyRunId + vyFeedback (failed copy keeps preview + danger feedback)
    actionsMock.runMeetingChaptersWithVy.mockResolvedValueOnce({
      ok: true,
      value: { meetingId: MEETING_1, runId: RUN_1, state: 'ready', errorCode: null },
    });
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.chapters.vy.runButton'),
      )!.props['onPress'] as () => void
    )();
    tree = await driver.settle();

    actionsMock.copyMeetingVyChaptersToDraft.mockResolvedValueOnce({
      ok: false,
      reason: 'refused',
    });
    (
      findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        t('meetings.detail.chapters.vy.copyButton'),
      )!.props['onPress'] as () => void
    )();
    tree = await driver.settle();
    expect(findBodyText(tree, t('meetings.detail.error.refused'))).toBe(true);
    expect(
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.chapters.vy.copyButton')),
    ).toBeDefined();

    // Flip aiEnabled: true -> false immediately clears both vyReadyRunId and vyFeedback
    tree = driver.render({ ...props, aiEnabled: false });
    expect(queryHarness.statusRegistered?.enabled).toBe(false);
    expect(findBodyText(tree, t('meetings.detail.chapters.vy.aiOffHint'))).toBe(true);
    expect(findBodyText(tree, t('meetings.detail.error.refused'))).toBe(false);
    expect(
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.chapters.vy.copyButton')),
    ).toBeUndefined();

    // 2. Re-enable AI, start in-flight Vy run, flip aiEnabled -> false, immediately start manual save,
    //    then resolve stale Vy run: stale Vy run MUST NOT clobber manual save's actingRef lock or state.
    queryHarness.invalidateQueries.mockClear();
    tree = driver.render({ ...props, aiEnabled: true });
    const staleVyRun = createDeferred<{
      ok: true;
      value: { meetingId: string; runId: string; state: 'ready'; errorCode: null };
    }>();
    actionsMock.runMeetingChaptersWithVy.mockReturnValueOnce(staleVyRun.promise);
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.chapters.vy.runButton'),
      )!.props['onPress'] as () => void
    )();
    tree = driver.flushDirty();
    expect(
      findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.chapters.vy.running')),
    ).toBeDefined();

    // Turn AI off -> immediately clears runningVy + actingRef
    tree = driver.render({ ...props, aiEnabled: false });
    expect(
      findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.chapters.vy.running')),
    ).toBeUndefined();

    // Immediately open editor & start manual save (AI off!) while staleVyRun is still pending
    const editBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.chapters.editButton'),
    );
    expect(editBtn?.props['disabled']).toBe(false);
    (editBtn!.props['onPress'] as () => void)();
    tree = driver.flushDirty();

    const manualSaveWhileVyPending = createDeferred<{
      ok: true;
      value: { meetingId: string; chapters: number };
    }>();
    actionsMock.saveMeetingChapters.mockReturnValueOnce(manualSaveWhileVyPending.promise);
    (
      findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        t('meetings.detail.chapters.saveButton'),
      )!.props['onPress'] as () => void
    )();
    tree = driver.flushDirty();

    // Stale Vy run settles now: must NOT invalidate status query, set vyReadyRunId, or unlock manual save!
    staleVyRun.resolve({
      ok: true,
      value: { meetingId: MEETING_1, runId: RUN_1, state: 'ready', errorCode: null },
    });
    tree = await driver.settle();
    expect(queryHarness.invalidateQueries).not.toHaveBeenCalled();
    expect(
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.chapters.saving')),
    ).toBeDefined();

    // Manual save settles cleanly
    manualSaveWhileVyPending.resolve({ ok: true, value: { meetingId: MEETING_1, chapters: 1 } });
    tree = await driver.settle();
    expect(findBodyText(tree, t('meetings.detail.chapters.savedSuccess'))).toBe(true);

    // 3. Flipping aiEnabled: true -> false while a manual save is in flight MUST NOT abort the manual save
    tree = driver.render({ ...props, aiEnabled: true });
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.chapters.editButton'),
      )!.props['onPress'] as () => void
    )();
    tree = driver.flushDirty();

    const inFlightManualSave = createDeferred<{
      ok: true;
      value: { meetingId: string; chapters: number };
    }>();
    actionsMock.saveMeetingChapters.mockReturnValueOnce(inFlightManualSave.promise);
    (
      findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        t('meetings.detail.chapters.saveButton'),
      )!.props['onPress'] as () => void
    )();
    tree = driver.flushDirty();

    tree = driver.render({ ...props, aiEnabled: false });
    inFlightManualSave.resolve({ ok: true, value: { meetingId: MEETING_1, chapters: 1 } });
    tree = await driver.settle();
    expect(findBodyText(tree, t('meetings.detail.chapters.savedSuccess'))).toBe(true);

    // 4. Flipping isReadOnly -> true while a Vy copy is in flight drops its late result
    tree = driver.render({ ...props, aiEnabled: true, isReadOnly: false });
    actionsMock.runMeetingChaptersWithVy.mockResolvedValueOnce({
      ok: true,
      value: { meetingId: MEETING_1, runId: RUN_1, state: 'ready', errorCode: null },
    });
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.chapters.vy.runButton'),
      )!.props['onPress'] as () => void
    )();
    tree = await driver.settle();

    const staleCopy = createDeferred<{
      ok: true;
      value: { meetingId: string; chapters: number; dropped: number };
    }>();
    actionsMock.copyMeetingVyChaptersToDraft.mockReturnValueOnce(staleCopy.promise);
    (
      findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        t('meetings.detail.chapters.vy.copyButton'),
      )!.props['onPress'] as () => void
    )();
    tree = driver.flushDirty();

    onChaptersMutated.mockClear();
    tree = driver.render({ ...props, aiEnabled: true, isReadOnly: true });
    staleCopy.resolve({ ok: true, value: { meetingId: MEETING_1, chapters: 2, dropped: 0 } });
    tree = await driver.settle();
    expect(onChaptersMutated).not.toHaveBeenCalled();

    // Returning online does not revive stale vyFeedback or vyReadyRunId
    tree = driver.render({ ...props, aiEnabled: true, isReadOnly: false });
    expect(
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.chapters.vy.copyButton')),
    ).toBeUndefined();
    expect(
      findBodyText(tree, t('meetings.detail.chapters.vy.copiedSuccess', { count: '2' })),
    ).toBe(false);
  });

  it('preserves auth and module-disabled query errors across onKernelError epoch/session transitions and gates error effects by scope/epoch', async () => {
    const onScopeRevoked = vi.fn();
    const onMeetingNotFound = vi.fn();
    const driver = activeDriver!;
    const props = makeProps({ onScopeRevoked, onMeetingNotFound });
    const expectedScope = `${SERVER}:${ORG_A}:${USER_1}:${MEETING_1}`;

    driver.render(props);
    expect(queryHarness.chaptersRegistered).not.toBeNull();
    expect(queryHarness.statusRegistered).not.toBeNull();

    // 1. chaptersQuery: onKernelError bumps epoch + signs out before returning { ok: false, reason: 'auth' }
    //    MUST preserve QueryReasonError with reason/scope/epoch/fromKernelError instead of throwing 'stale-session'
    runtimeHarness.reportKernelError.mockImplementationOnce(() => {
      runtimeHarness.epoch += 1;
      runtimeHarness.sessionState = { status: 'signed-out', notice: 'revoked' };
      return true;
    });
    actionsMock.loadMeetingChapters.mockImplementationOnce(
      async (deps: { onKernelError?: (err: unknown) => void }) => {
        deps.onKernelError?.(new Error('401'));
        return { ok: false, reason: 'auth' };
      },
    );

    let chaptersAuthErr: MockQueryError | null = null;
    try {
      await queryHarness.chaptersRegistered!.queryFn({ signal: new AbortController().signal });
    } catch (err) {
      chaptersAuthErr = err as MockQueryError;
    }
    expect(chaptersAuthErr?.reason).toBe('auth');
    expect(chaptersAuthErr?.scope).toBe(expectedScope);
    expect(chaptersAuthErr?.epoch).toBe(runtimeHarness.epoch);
    expect(chaptersAuthErr?.fromKernelError).toBe(true);
    expect(onScopeRevoked).not.toHaveBeenCalled();

    // Surfacing the preserved error fires onScopeRevoked ONCE even though reportKernelError already flipped session state
    queryHarness.chaptersState = {
      ...queryHarness.chaptersState,
      isError: true,
      isSuccess: false,
      error: chaptersAuthErr,
    };
    driver.render(props);
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);

    // Re-rendering with same error reference and a NEW callback identity does NOT re-fire (ref-stabilized)
    driver.render({ ...props, onScopeRevoked: vi.fn(() => onScopeRevoked()) });
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);

    // 2. Restore active session and verify chaptersStatusQuery preserves module-disabled across epoch bump
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    queryHarness.chaptersState = {
      ...queryHarness.chaptersState,
      isError: false,
      isSuccess: true,
      error: null,
    };
    driver.render(props);

    runtimeHarness.reportKernelError.mockImplementationOnce(() => {
      runtimeHarness.epoch += 1;
      return false;
    });
    actionsMock.loadMeetingChaptersStatus.mockImplementationOnce(
      async (deps: { onKernelError?: (err: unknown) => void }) => {
        deps.onKernelError?.(new Error('403'));
        return { ok: false, reason: 'module-disabled' };
      },
    );

    let statusDisabledErr: MockQueryError | null = null;
    try {
      await queryHarness.statusRegistered!.queryFn({ signal: new AbortController().signal });
    } catch (err) {
      statusDisabledErr = err as MockQueryError;
    }
    expect(statusDisabledErr?.reason).toBe('module-disabled');
    expect(statusDisabledErr?.scope).toBe(expectedScope);
    expect(statusDisabledErr?.epoch).toBe(runtimeHarness.epoch);

    queryHarness.statusState = {
      ...queryHarness.statusState,
      isError: true,
      isSuccess: false,
      error: statusDisabledErr,
    };
    driver.render(props);
    expect(onScopeRevoked).toHaveBeenCalledTimes(2);

    // 3. Stale scope / stale epoch / cross-user errors MUST NOT fire onScopeRevoked or onMeetingNotFound
    queryHarness.statusState = {
      ...queryHarness.statusState,
      isError: false,
      isSuccess: true,
      error: null,
    };
    driver.render(props);

    // Wrong scope
    queryHarness.chaptersState = {
      ...queryHarness.chaptersState,
      isError: true,
      isSuccess: false,
      error: Object.assign(new Error('not-found'), {
        reason: 'not-found',
        scope: `${SERVER}:${ORG_A}:${USER_1}:${MEETING_2}`,
        epoch: runtimeHarness.epoch,
      }),
    };
    driver.render(props);
    expect(onMeetingNotFound).not.toHaveBeenCalled();

    // Stale epoch
    queryHarness.chaptersState = {
      ...queryHarness.chaptersState,
      isError: true,
      isSuccess: false,
      error: Object.assign(new Error('not-found'), {
        reason: 'not-found',
        scope: expectedScope,
        epoch: runtimeHarness.epoch - 1,
      }),
    };
    driver.render(props);
    expect(onMeetingNotFound).not.toHaveBeenCalled();

    // Matching scope & epoch fires onMeetingNotFound ONCE and dedupes across new callback identity
    const liveNotFoundErr = Object.assign(new Error('not-found'), {
      reason: 'not-found',
      scope: expectedScope,
      epoch: runtimeHarness.epoch,
    });
    queryHarness.chaptersState = {
      ...queryHarness.chaptersState,
      isError: true,
      isSuccess: false,
      error: liveNotFoundErr,
    };
    driver.render(props);
    expect(onMeetingNotFound).toHaveBeenCalledTimes(1);
    driver.render({ ...props, onMeetingNotFound: vi.fn(() => onMeetingNotFound()) });
    expect(onMeetingNotFound).toHaveBeenCalledTimes(1);

    // 4. Mid-flight cross-user switch or unmount causes queryFn to throw 'stale-session' even on auth error
    const crossUserDeferred = createDeferred<{ ok: false; reason: 'auth' }>();
    actionsMock.loadMeetingChapters.mockReturnValueOnce(crossUserDeferred.promise);
    const crossUserPromise = queryHarness.chaptersRegistered!.queryFn({
      signal: new AbortController().signal,
    });
    runtimeHarness.boundUserId = USER_2;
    crossUserDeferred.resolve({ ok: false, reason: 'auth' });
    await expect(crossUserPromise).rejects.toThrow('stale-session');

    runtimeHarness.boundUserId = USER_1;
    const unmountDeferred = createDeferred<{ ok: false; reason: 'auth' }>();
    actionsMock.loadMeetingChaptersStatus.mockReturnValueOnce(unmountDeferred.promise);
    const unmountPromise = queryHarness.statusRegistered!.queryFn({
      signal: new AbortController().signal,
    });
    driver.unmount();
    unmountDeferred.resolve({ ok: false, reason: 'auth' });
    await expect(unmountPromise).rejects.toThrow('stale-session');
    expect(onScopeRevoked).toHaveBeenCalledTimes(2);
    expect(onMeetingNotFound).toHaveBeenCalledTimes(1);
  });

  it('preserves error reason and scope routing in handleReloadLatestChapters', async () => {
    const driver = activeDriver!;
    const onScopeRevoked = vi.fn();
    const onMeetingNotFound = vi.fn();
    const expectedScope = `${SERVER}:${ORG_A}:${USER_1}:${MEETING_1}`;
    const props = makeProps({ onScopeRevoked, onMeetingNotFound });
    let tree = driver.render(props);

    // Enter edit mode and trigger stale conflict so Reload button renders
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.chapters.editButton'),
      )!.props['onPress'] as () => void
    )();
    tree = driver.flushDirty();

    actionsMock.saveMeetingChapters.mockResolvedValueOnce({ ok: false, reason: 'stale' });
    (
      findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        t('meetings.detail.chapters.saveButton'),
      )!.props['onPress'] as () => void
    )();
    tree = await driver.settle();

    // 1. Rate-limited reload failure renders formatted error alongside stale-conflict banner (not generic loadError)
    queryHarness.chaptersState.refetch.mockResolvedValueOnce({
      isError: true,
      error: Object.assign(new Error('rate-limited'), {
        reason: 'rate-limited',
        retryAfterSeconds: 30,
        scope: expectedScope,
        epoch: runtimeHarness.epoch,
      }),
    });
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.chapters.reloadLatest'),
      )!.props['onPress'] as () => void
    )();
    tree = await driver.settle();
    expect(
      findBodyText(tree, t('meetings.detail.error.rateLimitedWait', { seconds: '30' })),
    ).toBe(true);
    expect(findBodyText(tree, t('meetings.detail.chapters.loadError'))).toBe(false);

    // 2. Untagged error falls back to generic loadError
    queryHarness.chaptersState.refetch.mockResolvedValueOnce({
      isError: true,
      error: new Error('unexpected'),
    });
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.chapters.reloadLatest'),
      )!.props['onPress'] as () => void
    )();
    tree = await driver.settle();
    expect(findBodyText(tree, t('meetings.detail.chapters.loadError'))).toBe(true);

    // 3. 'not-found' error routes to onMeetingNotFound (and does not show generic loadError)
    queryHarness.chaptersState.refetch.mockResolvedValueOnce({
      isError: true,
      error: Object.assign(new Error('not-found'), {
        reason: 'not-found',
        scope: expectedScope,
        epoch: runtimeHarness.epoch,
      }),
    });
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.chapters.reloadLatest'),
      )!.props['onPress'] as () => void
    )();
    tree = await driver.settle();
    expect(onMeetingNotFound).toHaveBeenCalledTimes(1);

    // 4. 'module-disabled' routes to onScopeRevoked
    queryHarness.chaptersState.refetch.mockResolvedValueOnce({
      isError: true,
      error: Object.assign(new Error('module-disabled'), {
        reason: 'module-disabled',
        scope: expectedScope,
        epoch: runtimeHarness.epoch,
      }),
    });
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.chapters.reloadLatest'),
      )!.props['onPress'] as () => void
    )();
    tree = await driver.settle();
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);

    // 5. 'auth' error with fromKernelError: true (after reportKernelError bumped epoch & signed out) still routes to onScopeRevoked
    const authRefetchDeferred = createDeferred<{ isError: true; error: MockQueryError }>();
    queryHarness.chaptersState.refetch.mockReturnValueOnce(authRefetchDeferred.promise);
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.chapters.reloadLatest'),
      )!.props['onPress'] as () => void
    )();
    tree = driver.flushDirty();

    runtimeHarness.epoch += 1;
    runtimeHarness.sessionState = { status: 'signed-out', notice: 'revoked' };
    runtimeHarness.emitSessionChange();
    tree = driver.flushDirty();

    authRefetchDeferred.resolve({
      isError: true,
      error: Object.assign(new Error('auth'), {
        reason: 'auth',
        scope: expectedScope,
        epoch: runtimeHarness.epoch,
        fromKernelError: true,
      }),
    });
    tree = await driver.settle();
    expect(onScopeRevoked).toHaveBeenCalledTimes(2);

    // 6. Stale 'auth' error from a switched-away user is dropped without calling onScopeRevoked
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    runtimeHarness.boundUserId = USER_1;
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.chapters.editButton'),
      )!.props['onPress'] as () => void
    )();
    tree = driver.flushDirty();
    actionsMock.saveMeetingChapters.mockResolvedValueOnce({ ok: false, reason: 'stale' });
    (
      findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        t('meetings.detail.chapters.saveButton'),
      )!.props['onPress'] as () => void
    )();
    tree = await driver.settle();

    const staleRefetch = createDeferred<{ isError: true; error: MockQueryError }>();
    queryHarness.chaptersState.refetch.mockReturnValueOnce(staleRefetch.promise);
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.chapters.reloadLatest'),
      )!.props['onPress'] as () => void
    )();
    tree = driver.flushDirty();

    runtimeHarness.boundUserId = USER_2;
    staleRefetch.resolve({
      isError: true,
      error: Object.assign(new Error('auth'), {
        reason: 'auth',
        scope: expectedScope,
        epoch: runtimeHarness.epoch,
        fromKernelError: true,
      }),
    });
    await driver.settle();
    expect(onScopeRevoked).toHaveBeenCalledTimes(2);
  });
});
