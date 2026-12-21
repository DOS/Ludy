// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for Mobile DraftMinutesCard (#11071):
// fail-closed strict user binding and bounded bind-recheck timer,
// fenced onKernelError across all 6 RPC call sites,
// scoped meetingsCache + React Query purge before onScopeRevoked across all 6 paths,
// synchronous Vy status Retry tap-lock + busy/disabled guards,
// Unicode control/bidi/lone-surrogate sanitization, retryAfterSeconds clamping,
// and live-region / alert accessibility wrappers.

import type { QueryClient } from '@tanstack/react-query';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type {
  MeetingResults,
  MeetingSummaryStatus,
  MinutesTemplateCopy,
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
  message: string;
  buttons: AlertButtonArg[];
  options?: AlertOptionsArg;
}

interface RegisteredSummaryQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
  refetchInterval: number | false | undefined;
}

interface MockSummaryQueryState {
  data: MeetingSummaryStatus | undefined;
  isPending: boolean;
  isFetching: boolean;
  isError: boolean;
  error: (Error & { reason?: string; retryAfterSeconds?: number | null; scope?: string; epoch?: number }) | null;
  refetch: ReturnType<typeof vi.fn>;
}

interface RemoveQueriesArg {
  queryKey?: readonly unknown[];
  predicate?: (query: { queryKey: readonly unknown[] }) => boolean;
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
    clearScope: vi.fn(
      async (_params?: { serverUrl: string; orgSlug: string; userId?: string | null }) =>
        undefined,
    ),
    emitSessionChange() {
      for (const listener of Array.from(listeners)) {
        listener();
      }
    },
  };
});

const alertHarness = vi.hoisted(() => ({
  calls: [] as AlertCall[],
  alert: vi.fn((title: string, message: string, buttons?: AlertButtonArg[], options?: AlertOptionsArg) => {
    alertHarness.calls.push({
      title,
      message,
      buttons: buttons ?? [],
      ...(options ? { options } : {}),
    });
  }),
}));

const queryHarness = vi.hoisted(() => ({
  invalidateQueries: vi.fn(async () => undefined),
  removeQueries: vi.fn((_arg?: RemoveQueriesArg) => undefined),
  registered: null as RegisteredSummaryQuery | null,
  state: {
    data: {
      meetingId: '00000000-0000-4000-8000-000000000201',
      enabled: true,
      reason: null,
    } as MeetingSummaryStatus | undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  } as MockSummaryQueryState,
}));

const actionsMock = vi.hoisted(() => ({
  loadMeetingSummaryStatus: vi.fn(),
  saveMeetingDraftSummary: vi.fn(),
  summarizeMeetingWithVy: vi.fn(),
  copyMeetingVySummaryToDraft: vi.fn(),
  reviewMeetingDraft: vi.fn(),
  publishMeetingMinutes: vi.fn(),
}));

const stubComponents = vi.hoisted(() => {
  const View = (props: Record<string, unknown>) => props;
  const Text = (props: Record<string, unknown>) => props;
  const TextInput = (props: Record<string, unknown>) => props;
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
  const stableClient = {
    invalidateQueries: queryHarness.invalidateQueries,
    removeQueries: queryHarness.removeQueries,
  } as unknown as QueryClient;
  return {
    ...actual,
    useQueryClient: () => stableClient,
    useQuery: (options: {
      queryKey: readonly unknown[];
      queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
      enabled?: boolean;
      refetchInterval?: number | false;
    }) => {
      queryHarness.registered = {
        queryKey: options.queryKey,
        queryFn: options.queryFn,
        enabled: options.enabled !== false,
        refetchInterval: options.refetchInterval,
      };
      return queryHarness.state;
    },
  };
});

vi.mock('react-native', () => ({
  ActivityIndicator: stubComponents.ActivityIndicator,
  Alert: {
    alert: (...args: [string, string, AlertButtonArg[]?, AlertOptionsArg?]) =>
      alertHarness.alert(...args),
  },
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
      clearScope: (params: { serverUrl: string; orgSlug: string; userId?: string | null }) =>
        runtimeHarness.clearScope(params),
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
  loadMeetingSummaryStatus: (...args: unknown[]) => actionsMock.loadMeetingSummaryStatus(...args),
  saveMeetingDraftSummary: (...args: unknown[]) => actionsMock.saveMeetingDraftSummary(...args),
  summarizeMeetingWithVy: (...args: unknown[]) => actionsMock.summarizeMeetingWithVy(...args),
  copyMeetingVySummaryToDraft: (...args: unknown[]) =>
    actionsMock.copyMeetingVySummaryToDraft(...args),
  reviewMeetingDraft: (...args: unknown[]) => actionsMock.reviewMeetingDraft(...args),
  publishMeetingMinutes: (...args: unknown[]) => actionsMock.publishMeetingMinutes(...args),
}));

const {
  DraftMinutesCard,
  isStrictlyBoundUser,
  safeRetryAfterSeconds,
  sanitizeDisplayLine,
} = await import('../src/screens/meetings/DraftMinutesCard.tsx');

type CardProps = Parameters<typeof DraftMinutesCard>[0];

const t = createTranslator('vi');
const SERVER = 'https://api.example.test';
const OTHER_SERVER = 'https://other.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const RESULT_1 = '00000000-0000-4000-8000-000000000301';
const RUN_1 = '00000000-0000-4000-8000-000000000501';

function makeManualDraftResults(overrides: Partial<MeetingResults> = {}): MeetingResults {
  return {
    meetingId: MEETING_1,
    isRecorder: true,
    draft: {
      id: RESULT_1,
      updatedAt: '2026-12-18T08:00:00.000Z',
      feature: 'manual',
      stage: 'draft',
      summary: 'Chốt tiến độ dự án quý 1.',
      decisions: ['Hoàn thành bàn giao trước 25/12.'],
      tainted: false,
    },
    published: null,
    items: [],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
    ...overrides,
  };
}

function makeTaintedUnreadResults(overrides: Partial<MeetingResults> = {}): MeetingResults {
  return {
    meetingId: MEETING_1,
    isRecorder: true,
    draft: {
      id: RESULT_1,
      updatedAt: '2026-12-18T08:05:00.000Z',
      feature: 'meetings.summary',
      stage: 'draft',
      summary: 'Tóm tắt do Vy gợi ý.',
      decisions: ['Chốt ngân sách quý 1.'],
      tainted: true,
    },
    published: null,
    items: [],
    transcriptDraft: 2,
    transcriptUnread: 1,
    transcriptUnreadKey: 'unread-key-1',
    ...overrides,
  };
}

function makeProps(overrides: Partial<CardProps> = {}): CardProps {
  return {
    meetingId: MEETING_1,
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_1,
    visibility: 'attendees',
    summaryTemplate: 'general',
    minutesTemplate: null,
    hasTranscript: true,
    results: makeManualDraftResults(),
    isRecorder: true,
    role: 'owner',
    aiEnabled: true,
    isReadOnly: false,
    isDetailPending: false,
    hasLiveResults: true,
    hasActiveActionItemEdit: false,
    onRefreshMeeting: vi.fn(async () => ({
      results: makeManualDraftResults(),
      summaryTemplate: 'general' as const,
      minutesTemplate: null,
    })),
    onAfterPublish: vi.fn(async () => undefined),
    onSummaryRunReady: vi.fn(),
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

function findBannerWrapperForText(
  node: ReactNode,
  text: string,
): ReactElement<Record<string, unknown>> | null {
  let found: ReactElement<Record<string, unknown>> | null = null;
  const visit = (cur: ReactNode, parentView: ReactElement<Record<string, unknown>> | null) => {
    if (!cur || typeof cur !== 'object' || found) return;
    if (Array.isArray(cur)) {
      for (const child of cur) visit(child, parentView);
      return;
    }
    if (!isValidElement(cur)) return;
    const el = cur as ReactElement<Record<string, unknown>>;
    if ((el.type as unknown) === stubComponents.Banner && findBodyText(el, text)) {
      found = parentView;
      return;
    }
    const nextParent = (el.type as unknown) === stubComponents.View ? el : parentView;
    const props = el.props as Record<string, unknown>;
    if ('children' in props) {
      visit(props['children'] as ReactNode, nextParent);
    }
  };
  visit(node, null);
  return found;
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
    const tree = DraftMinutesCard(props);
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
      throw new Error('DraftMinutesCard exceeded render convergence limit');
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
  runtimeHarness.clearScope.mockReset();
  runtimeHarness.clearScope.mockResolvedValue(undefined);

  alertHarness.calls = [];
  alertHarness.alert.mockClear();

  queryHarness.invalidateQueries.mockReset();
  queryHarness.invalidateQueries.mockResolvedValue(undefined);
  queryHarness.removeQueries.mockReset();
  queryHarness.registered = null;
  queryHarness.state = {
    data: {
      meetingId: MEETING_1,
      enabled: true,
      reason: null,
    },
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  };

  actionsMock.loadMeetingSummaryStatus.mockReset();
  actionsMock.saveMeetingDraftSummary.mockReset();
  actionsMock.summarizeMeetingWithVy.mockReset();
  actionsMock.copyMeetingVySummaryToDraft.mockReset();
  actionsMock.reviewMeetingDraft.mockReset();
  actionsMock.publishMeetingMinutes.mockReset();
}

describe('DraftMinutesCard hardening helpers (#11071)', () => {
  it('enforces fail-closed strict user binding', () => {
    expect(isStrictlyBoundUser(USER_1, USER_1)).toBe(true);
    expect(isStrictlyBoundUser(null, USER_1)).toBe(false);
    expect(isStrictlyBoundUser(USER_1, null)).toBe(false);
    expect(isStrictlyBoundUser(USER_2, USER_1)).toBe(false);
    expect(isStrictlyBoundUser('', '')).toBe(false);
    expect(isStrictlyBoundUser('   ', '   ')).toBe(false);
    expect(isStrictlyBoundUser(` ${USER_1} `, USER_1)).toBe(false);
  });

  it('clamps retryAfterSeconds to positive finite integers and rejects invalid inputs', () => {
    expect(safeRetryAfterSeconds(undefined)).toBeNull();
    expect(safeRetryAfterSeconds(null)).toBeNull();
    expect(safeRetryAfterSeconds(Number.NaN)).toBeNull();
    expect(safeRetryAfterSeconds(Number.POSITIVE_INFINITY)).toBeNull();
    expect(safeRetryAfterSeconds(Number.NEGATIVE_INFINITY)).toBeNull();
    expect(safeRetryAfterSeconds(0)).toBeNull();
    expect(safeRetryAfterSeconds(-12)).toBeNull();
    expect(safeRetryAfterSeconds('15')).toBeNull();
    expect(safeRetryAfterSeconds(0.1)).toBe(1);
    expect(safeRetryAfterSeconds(2.3)).toBe(3);
    expect(safeRetryAfterSeconds(45)).toBe(45);
  });

  it('sanitizes control, bidi, invisible, tag, and lone surrogate characters while preserving Vietnamese NFC', () => {
    expect(sanitizeDisplayLine(null)).toBe('');
    expect(sanitizeDisplayLine('')).toBe('');
    expect(sanitizeDisplayLine('\u202E\u0000\u0007\u200B\uFEFF')).toBe('');
    // Lone high and lone low surrogates are stripped; valid surrogate pair emoji survives.
    const raw = `Bie\u0302n ba\u0309n\u202E\u0007\n\t\uD800quy\u0301 1\uDFFF \u{E0041}📋`;
    const cleaned = sanitizeDisplayLine(raw);
    expect(cleaned).toBe('Biên bản quý 1 📋');
  });
});

describe('DraftMinutesCard hardening (#11071)', () => {
  let activeDriver: ReturnType<typeof createCardDriver> | null = null;

  beforeEach(() => {
    resetHarness();
    activeDriver = createCardDriver();
  });

  afterEach(() => {
    activeDriver?.unmount();
    activeDriver = null;
    vi.useRealTimers();
  });

  it('fails closed on unbound userId and transitions cleanly via bounded bind-recheck timer', async () => {
    vi.useFakeTimers();
    const driver = activeDriver!;
    const onScopeRevoked = vi.fn();
    const onMeetingNotFound = vi.fn();

    // 1. Null userId prop: query stays disabled and no bind-recheck timer loops
    runtimeHarness.boundUserId = null;
    driver.render(makeProps({ userId: null, onScopeRevoked, onMeetingNotFound }));
    expect(queryHarness.registered?.enabled).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    // 2. Non-empty userId while boundUserId is null: query stays disabled until binding completes
    const props = makeProps({ userId: USER_1, onScopeRevoked, onMeetingNotFound });
    driver.render(props);
    expect(queryHarness.registered?.enabled).toBe(false);
    expect(vi.getTimerCount()).toBe(1);

    // Direct queryFn invocation while unbound must reject without calling RPC
    await expect(
      queryHarness.registered!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('stale-session');
    expect(actionsMock.loadMeetingSummaryStatus).not.toHaveBeenCalled();

    // Error effect while boundUserId === null must fail closed (no revocation or not-found)
    queryHarness.state = {
      ...queryHarness.state,
      isError: true,
      error: Object.assign(new Error('auth'), { reason: 'auth' }),
    };
    driver.render(props);
    expect(onScopeRevoked).not.toHaveBeenCalled();

    // Advance one tick while still unbound, then bind USER_1 and let timer re-check
    vi.advanceTimersByTime(0);
    driver.flushDirty();
    expect(queryHarness.registered?.enabled).toBe(false);

    runtimeHarness.boundUserId = USER_1;
    vi.advanceTimersByTime(250);
    driver.flushDirty();
    expect(queryHarness.registered?.enabled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    // 3. When binding never happens, the bind-recheck timer is strictly bounded (stops after 40 attempts)
    driver.unmount();
    resetHarness();
    const boundedDriver = createCardDriver();
    activeDriver = boundedDriver;
    runtimeHarness.boundUserId = null;
    boundedDriver.render(makeProps({ userId: USER_1 }));
    expect(queryHarness.registered?.enabled).toBe(false);
    vi.advanceTimersByTime(20_000);
    boundedDriver.flushDirty();
    expect(queryHarness.registered?.enabled).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('invalidates transient state in session.subscribe when boundUserId drops to null', async () => {
    const driver = activeDriver!;
    const props = makeProps();
    let tree = driver.render(props);

    const editBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.draft.editButton'),
    );
    (editBtn!.props['onPress'] as () => void)();
    tree = driver.flushDirty();
    expect(findElementsByType(tree, stubComponents.TextInput).length).toBeGreaterThan(0);

    runtimeHarness.boundUserId = null;
    runtimeHarness.emitSessionChange();
    tree = driver.flushDirty();

    expect(findElementsByType(tree, stubComponents.TextInput)).toHaveLength(0);
    expect(queryHarness.registered?.enabled).toBe(false);
  });

  it('fences onKernelError across all 6 RPC call sites against unmount, scope change, user switch, epoch bump, and abort', async () => {
    const driver = activeDriver!;
    const kernelErr = new Error('HTTP 401 unauthorized');

    // 1. loadMeetingSummaryStatus: active calls reportKernelError; aborted / epoch / user / unmount / scope suppress it
    driver.render(makeProps());
    let capturedOnError: ((err: unknown) => void) | null = null;
    actionsMock.loadMeetingSummaryStatus.mockImplementationOnce(
      async (ctx: { onKernelError?: (err: unknown) => void }) => {
        capturedOnError = ctx.onKernelError ?? null;
        return { ok: true, value: { meetingId: MEETING_1, enabled: true, reason: null } };
      },
    );
    const ac1 = new AbortController();
    await queryHarness.registered!.queryFn({ signal: ac1.signal });
    expect(capturedOnError).toBeTypeOf('function');

    // Active bound session forwards error
    capturedOnError!(kernelErr);
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    // Aborted signal blocks late error
    ac1.abort();
    capturedOnError!(kernelErr);
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    // Non-aborted query callback blocked by epoch bump, unbound user, org switch, and meeting switch
    const ac2 = new AbortController();
    let capturedQueryErr2: ((err: unknown) => void) | null = null;
    actionsMock.loadMeetingSummaryStatus.mockImplementationOnce(
      async (ctx: { onKernelError?: (err: unknown) => void }) => {
        capturedQueryErr2 = ctx.onKernelError ?? null;
        return { ok: true, value: { meetingId: MEETING_1, enabled: true, reason: null } };
      },
    );
    await queryHarness.registered!.queryFn({ signal: ac2.signal });

    runtimeHarness.epoch = 2;
    capturedQueryErr2!(kernelErr);
    runtimeHarness.epoch = 1;
    runtimeHarness.boundUserId = null;
    capturedQueryErr2!(kernelErr);
    runtimeHarness.boundUserId = USER_2;
    capturedQueryErr2!(kernelErr);
    runtimeHarness.boundUserId = USER_1;
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    capturedQueryErr2!(kernelErr);
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    // 2. saveMeetingDraftSummary: late onKernelError after user switch and unmount is suppressed
    let tree = driver.render(makeProps());
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.draft.editButton'),
      )!.props['onPress'] as () => void
    )();
    tree = driver.flushDirty();

    const saveDef = createDeferred<{ ok: false; reason: 'auth' }>();
    let saveOnErr: ((err: unknown) => void) | null = null;
    actionsMock.saveMeetingDraftSummary.mockImplementationOnce(
      (ctx: { onKernelError?: (err: unknown) => void }) => {
        saveOnErr = ctx.onKernelError ?? null;
        return saveDef.promise;
      },
    );
    (
      findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        t('meetings.detail.draft.saveButton'),
      )!.props['onPress'] as () => void
    )();
    tree = driver.flushDirty();
    expect(saveOnErr).toBeTypeOf('function');
    runtimeHarness.boundUserId = USER_2;
    saveOnErr!(kernelErr);
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
    saveDef.resolve({ ok: false, reason: 'auth' });
    await driver.settle();
    runtimeHarness.boundUserId = USER_1;

    // 3. summarizeMeetingWithVy + 4. copyMeetingVySummaryToDraft: fenced on aiEnabled off & epoch bump
    driver.unmount();
    resetHarness();
    const vyDriver = createCardDriver();
    activeDriver = vyDriver;
    tree = vyDriver.render(makeProps({ results: makeManualDraftResults({ draft: null }) }));

    const sumDef = createDeferred<{
      ok: true;
      value: { meetingId: string; runId: string; state: 'ready'; errorCode: null };
    }>();
    let sumOnErr: ((err: unknown) => void) | null = null;
    actionsMock.summarizeMeetingWithVy.mockImplementationOnce(
      (ctx: { onKernelError?: (err: unknown) => void }) => {
        sumOnErr = ctx.onKernelError ?? null;
        return sumDef.promise;
      },
    );
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.vy.startButton'),
      )!.props['onPress'] as () => void
    )();
    tree = vyDriver.flushDirty();
    expect(sumOnErr).toBeTypeOf('function');

    const copyDef = createDeferred<{ ok: false; reason: 'auth' }>();
    let copyOnErr: ((err: unknown) => void) | null = null;
    actionsMock.copyMeetingVySummaryToDraft.mockImplementationOnce(
      (ctx: { onKernelError?: (err: unknown) => void }) => {
        copyOnErr = ctx.onKernelError ?? null;
        return copyDef.promise;
      },
    );

    sumDef.resolve({
      ok: true,
      value: { meetingId: MEETING_1, runId: RUN_1, state: 'ready', errorCode: null },
    });
    await vyDriver.settle();
    expect(copyOnErr).toBeTypeOf('function');

    // Flipping aiEnabled off mid-flight fences both summarize and copy onKernelError
    vyDriver.render(makeProps({ results: makeManualDraftResults({ draft: null }), aiEnabled: false }));
    sumOnErr!(kernelErr);
    copyOnErr!(kernelErr);
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
    copyDef.resolve({ ok: false, reason: 'auth' });
    await vyDriver.settle();

    // 5. reviewMeetingDraft: fenced on scope switch (meetingId change)
    vyDriver.unmount();
    resetHarness();
    const revDriver = createCardDriver();
    activeDriver = revDriver;
    const revProps = makeProps({ results: makeTaintedUnreadResults() });
    tree = revDriver.render(revProps);

    const revDef = createDeferred<{ ok: false; reason: 'auth' }>();
    let revOnErr: ((err: unknown) => void) | null = null;
    actionsMock.reviewMeetingDraft.mockImplementationOnce(
      (ctx: { onKernelError?: (err: unknown) => void }) => {
        revOnErr = ctx.onKernelError ?? null;
        return revDef.promise;
      },
    );
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.review.button'),
      )!.props['onPress'] as () => void
    )();
    tree = revDriver.flushDirty();
    expect(revOnErr).toBeTypeOf('function');

    // Switch meetingId mid-flight -> late error is dropped
    revDriver.render({ ...revProps, meetingId: MEETING_2 });
    revOnErr!(kernelErr);
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
    revDef.resolve({ ok: false, reason: 'auth' });
    await revDriver.settle();

    // 6. publishMeetingMinutes: fenced on unmount
    revDriver.unmount();
    resetHarness();
    const pubDriver = createCardDriver();
    activeDriver = pubDriver;
    tree = pubDriver.render(makeProps());

    const pubDef = createDeferred<{ ok: false; reason: 'auth' }>();
    let pubOnErr: ((err: unknown) => void) | null = null;
    actionsMock.publishMeetingMinutes.mockImplementationOnce(
      (ctx: { onKernelError?: (err: unknown) => void }) => {
        pubOnErr = ctx.onKernelError ?? null;
        return pubDef.promise;
      },
    );
    (
      findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        t('meetings.detail.publish.button'),
      )!.props['onPress'] as () => void
    )();
    const confirmBtn = alertHarness.calls[0]?.buttons.find(
      (b) => b.text === t('meetings.detail.publish.confirmAction'),
    );
    confirmBtn!.onPress!();
    pubDriver.flushDirty();
    expect(pubOnErr).toBeTypeOf('function');

    pubDriver.unmount();
    pubOnErr!(kernelErr);
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
    pubDef.resolve({ ok: false, reason: 'auth' });
    await Promise.resolve();
  });

  it('purges meetingsCache scope and scoped React Query entries before invoking onScopeRevoked across all 6 paths', async () => {
    const reasons: Array<'module-disabled' | 'auth'> = ['module-disabled', 'auth'];

    function assertPurgePredicateScoped(arg: RemoveQueriesArg | undefined) {
      expect(arg?.queryKey).toEqual(['meetings']);
      expect(arg?.predicate).toBeTypeOf('function');
      const predicate = arg!.predicate!;
      expect(
        predicate({ queryKey: ['meetings', 'summary-status', SERVER, ORG_A, USER_1, MEETING_1] }),
      ).toBe(true);
      expect(
        predicate({ queryKey: ['meetings', 'detail', SERVER, ORG_A, USER_1, MEETING_1] }),
      ).toBe(true);
      expect(
        predicate({ queryKey: ['meetings', 'summary-status', SERVER, ORG_B, USER_1, MEETING_1] }),
      ).toBe(false);
      expect(
        predicate({ queryKey: ['meetings', 'summary-status', OTHER_SERVER, ORG_A, USER_1, MEETING_1] }),
      ).toBe(false);
      expect(
        predicate({ queryKey: ['other', 'summary-status', SERVER, ORG_A, USER_1, MEETING_1] }),
      ).toBe(false);
    }

    for (const reason of reasons) {
      // Path 1: summaryStatusQuery.error effect
      activeDriver?.unmount();
      resetHarness();
      const d1 = createCardDriver();
      activeDriver = d1;
      const order1: string[] = [];
      runtimeHarness.clearScope.mockImplementationOnce(async () => {
        order1.push('clearScope');
      });
      queryHarness.removeQueries.mockImplementationOnce(() => {
        order1.push('removeQueries');
      });
      const onScopeRevoked1 = vi.fn(() => {
        order1.push('onScopeRevoked');
      });
      queryHarness.state = {
        ...queryHarness.state,
        isError: true,
        error: Object.assign(new Error(reason), { reason }),
      };
      d1.render(makeProps({ onScopeRevoked: onScopeRevoked1 }));
      expect(order1, `query error ${reason}`).toEqual([
        'clearScope',
        'removeQueries',
        'onScopeRevoked',
      ]);
      // Revocation disables summaryStatusQuery for the revoked scope to prevent refetch loops
      expect(queryHarness.registered?.enabled, `query error ${reason} disables query`).toBe(false);
      expect(runtimeHarness.clearScope).toHaveBeenCalledWith({
        serverUrl: SERVER,
        orgSlug: ORG_A,
        userId: USER_1,
      });
      assertPurgePredicateScoped(queryHarness.removeQueries.mock.calls[0]?.[0]);

      // Path 2: handleSaveDraft
      d1.unmount();
      resetHarness();
      const d2 = createCardDriver();
      activeDriver = d2;
      const order2: string[] = [];
      runtimeHarness.clearScope.mockImplementationOnce(async () => {
        order2.push('clearScope');
      });
      queryHarness.removeQueries.mockImplementationOnce(() => {
        order2.push('removeQueries');
      });
      const onScopeRevoked2 = vi.fn(() => {
        order2.push('onScopeRevoked');
      });
      let tree = d2.render(makeProps({ onScopeRevoked: onScopeRevoked2 }));
      (
        findButtonByLabel(
          tree,
          stubComponents.SecondaryButton,
          t('meetings.detail.draft.editButton'),
        )!.props['onPress'] as () => void
      )();
      tree = d2.flushDirty();
      actionsMock.saveMeetingDraftSummary.mockResolvedValueOnce({ ok: false, reason });
      (
        findButtonByLabel(
          tree,
          stubComponents.PrimaryButton,
          t('meetings.detail.draft.saveButton'),
        )!.props['onPress'] as () => void
      )();
      tree = await d2.settle();
      expect(order2, `saveDraft ${reason}`).toEqual([
        'clearScope',
        'removeQueries',
        'onScopeRevoked',
      ]);
      expect(findElementsByType(tree, stubComponents.TextInput)).toHaveLength(0);
      assertPurgePredicateScoped(queryHarness.removeQueries.mock.calls[0]?.[0]);

      // Path 3: copyRunIntoDraft (via auto-copy after summarizeMeetingWithVy)
      d2.unmount();
      resetHarness();
      const d3 = createCardDriver();
      activeDriver = d3;
      const order3: string[] = [];
      runtimeHarness.clearScope.mockImplementationOnce(async () => {
        order3.push('clearScope');
      });
      queryHarness.removeQueries.mockImplementationOnce(() => {
        order3.push('removeQueries');
      });
      const onScopeRevoked3 = vi.fn(() => {
        order3.push('onScopeRevoked');
      });
      tree = d3.render(
        makeProps({
          results: makeManualDraftResults({ draft: null }),
          onScopeRevoked: onScopeRevoked3,
        }),
      );
      actionsMock.summarizeMeetingWithVy.mockResolvedValueOnce({
        ok: true,
        value: { meetingId: MEETING_1, runId: RUN_1, state: 'ready', errorCode: null },
      });
      actionsMock.copyMeetingVySummaryToDraft.mockResolvedValueOnce({ ok: false, reason });
      (
        findButtonByLabel(
          tree,
          stubComponents.SecondaryButton,
          t('meetings.detail.vy.startButton'),
        )!.props['onPress'] as () => void
      )();
      await d3.settle();
      expect(order3, `copyRunIntoDraft ${reason}`).toEqual([
        'clearScope',
        'removeQueries',
        'onScopeRevoked',
      ]);
      assertPurgePredicateScoped(queryHarness.removeQueries.mock.calls[0]?.[0]);

      // Path 4: handleSummarizeWithVy (must NOT call invalidateQueries on revocation)
      d3.unmount();
      resetHarness();
      const d4 = createCardDriver();
      activeDriver = d4;
      const order4: string[] = [];
      runtimeHarness.clearScope.mockImplementationOnce(async () => {
        order4.push('clearScope');
      });
      queryHarness.removeQueries.mockImplementationOnce(() => {
        order4.push('removeQueries');
      });
      const onScopeRevoked4 = vi.fn(() => {
        order4.push('onScopeRevoked');
      });
      tree = d4.render(makeProps({ onScopeRevoked: onScopeRevoked4 }));
      actionsMock.summarizeMeetingWithVy.mockResolvedValueOnce({ ok: false, reason });
      (
        findButtonByLabel(
          tree,
          stubComponents.SecondaryButton,
          t('meetings.detail.vy.regenerateButton'),
        )!.props['onPress'] as () => void
      )();
      await d4.settle();
      expect(order4, `summarizeWithVy ${reason}`).toEqual([
        'clearScope',
        'removeQueries',
        'onScopeRevoked',
      ]);
      expect(queryHarness.invalidateQueries).not.toHaveBeenCalled();
      assertPurgePredicateScoped(queryHarness.removeQueries.mock.calls[0]?.[0]);

      // Path 5: handleConfirmReview
      d4.unmount();
      resetHarness();
      const d5 = createCardDriver();
      activeDriver = d5;
      const order5: string[] = [];
      runtimeHarness.clearScope.mockImplementationOnce(async () => {
        order5.push('clearScope');
      });
      queryHarness.removeQueries.mockImplementationOnce(() => {
        order5.push('removeQueries');
      });
      const onScopeRevoked5 = vi.fn(() => {
        order5.push('onScopeRevoked');
      });
      tree = d5.render(
        makeProps({
          results: makeTaintedUnreadResults(),
          onScopeRevoked: onScopeRevoked5,
        }),
      );
      actionsMock.reviewMeetingDraft.mockResolvedValueOnce({ ok: false, reason });
      (
        findButtonByLabel(
          tree,
          stubComponents.SecondaryButton,
          t('meetings.detail.review.button'),
        )!.props['onPress'] as () => void
      )();
      await d5.settle();
      expect(order5, `confirmReview ${reason}`).toEqual([
        'clearScope',
        'removeQueries',
        'onScopeRevoked',
      ]);
      assertPurgePredicateScoped(queryHarness.removeQueries.mock.calls[0]?.[0]);

      // Path 6: handleExecutePublish
      d5.unmount();
      resetHarness();
      const d6 = createCardDriver();
      activeDriver = d6;
      const order6: string[] = [];
      runtimeHarness.clearScope.mockImplementationOnce(async () => {
        order6.push('clearScope');
      });
      queryHarness.removeQueries.mockImplementationOnce(() => {
        order6.push('removeQueries');
      });
      const onScopeRevoked6 = vi.fn(() => {
        order6.push('onScopeRevoked');
      });
      tree = d6.render(makeProps({ onScopeRevoked: onScopeRevoked6 }));
      actionsMock.publishMeetingMinutes.mockResolvedValueOnce({ ok: false, reason });
      (
        findButtonByLabel(
          tree,
          stubComponents.PrimaryButton,
          t('meetings.detail.publish.button'),
        )!.props['onPress'] as () => void
      )();
      const confirmBtn = alertHarness.calls[0]?.buttons.find(
        (b) => b.text === t('meetings.detail.publish.confirmAction'),
      );
      confirmBtn!.onPress!();
      await d6.settle();
      expect(order6, `executePublish ${reason}`).toEqual([
        'clearScope',
        'removeQueries',
        'onScopeRevoked',
      ]);
      assertPurgePredicateScoped(queryHarness.removeQueries.mock.calls[0]?.[0]);
    }
  });

  it('prevents stacked Vy status Retry refetches via synchronous tap-lock and disables button while fetching, busy, or offline', async () => {
    const driver = activeDriver!;
    const refetchDef = createDeferred<unknown>();
    const refetch = vi.fn(() => refetchDef.promise);
    queryHarness.state = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: Object.assign(new Error('network'), { reason: 'network' }),
      refetch,
    };

    const baseProps = makeProps();
    let tree = driver.render(baseProps);
    let retryBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.prep.retry'),
    );
    expect(retryBtn).toBeDefined();
    expect(retryBtn?.props['busy']).toBe(false);
    expect(retryBtn?.props['disabled']).toBe(false);

    // Rapid synchronous double-tap triggers refetch only once
    const onRetryPress = retryBtn!.props['onPress'] as () => void;
    onRetryPress();
    onRetryPress();
    onRetryPress();
    expect(refetch).toHaveBeenCalledTimes(1);

    // Settle refetch -> lock releases cleanly and subsequent tap triggers second refetch
    refetchDef.resolve(undefined);
    await driver.settle();

    const refetchDef2 = createDeferred<unknown>();
    refetch.mockReturnValueOnce(refetchDef2.promise);
    onRetryPress();
    expect(refetch).toHaveBeenCalledTimes(2);
    refetchDef2.reject(new Error('retry-failed'));
    await driver.settle();

    // While isFetching === true: busy=true, disabled=true, direct press blocked
    queryHarness.state = {
      ...queryHarness.state,
      isFetching: true,
    };
    tree = driver.render(baseProps);
    retryBtn = findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.prep.retry'));
    expect(retryBtn?.props['busy']).toBe(true);
    expect(retryBtn?.props['disabled']).toBe(true);
    (retryBtn!.props['onPress'] as () => void)();
    expect(refetch).toHaveBeenCalledTimes(2);

    // While actionsDisabled (isDetailPending or !hasLiveResults): disabled=true and press blocked
    queryHarness.state = {
      ...queryHarness.state,
      isFetching: false,
    };
    tree = driver.render({ ...baseProps, isDetailPending: true });
    retryBtn = findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.prep.retry'));
    expect(retryBtn?.props['disabled']).toBe(true);
    (retryBtn!.props['onPress'] as () => void)();
    expect(refetch).toHaveBeenCalledTimes(2);

    tree = driver.render({ ...baseProps, hasLiveResults: false });
    retryBtn = findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.prep.retry'));
    expect(retryBtn?.props['disabled']).toBe(true);
    (retryBtn!.props['onPress'] as () => void)();
    expect(refetch).toHaveBeenCalledTimes(2);

    // While anyBusy (review in flight): disabled=true and press blocked
    const reviewDef = createDeferred<{ ok: false; reason: 'network' }>();
    actionsMock.reviewMeetingDraft.mockReturnValueOnce(reviewDef.promise);
    tree = driver.render({ ...baseProps, results: makeTaintedUnreadResults() });
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.review.button'),
      )!.props['onPress'] as () => void
    )();
    tree = driver.flushDirty();
    retryBtn = findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.prep.retry'));
    expect(retryBtn?.props['disabled']).toBe(true);
    (retryBtn!.props['onPress'] as () => void)();
    expect(refetch).toHaveBeenCalledTimes(2);
    reviewDef.resolve({ ok: false, reason: 'network' });
    await driver.settle();
  });

  it('sanitizes server-controlled template and section titles in badges, preview headings, and editor inputs', () => {
    const driver = activeDriver!;
    const rawSection1Title = 'Mu\u0323c tie\u0302u\u202E\u0007\u200B\uD800';
    const rawSection2Title = 'Ke\u0302t\tqua\u0309\u2066\u001B\uDFFF';
    const customTemplate: MinutesTemplateCopy = {
      name: 'Ma\u0302u ho\u0323p\u202E\u0000\u200B',
      hash: '0123456789abcdef0123456789abcdef',
      sections: [
        { key: 'goals', title: rawSection1Title, hint: '' },
        { key: 'outcomes', title: rawSection2Title, hint: '' },
      ],
    };
    const draftSummary = `${rawSection1Title.trim()}\nHoàn tất Q1\n\n${rawSection2Title.trim()}\nĐạt 100%`;

    let tree = driver.render(
      makeProps({
        summaryTemplate: 'custom',
        minutesTemplate: customTemplate,
        results: makeManualDraftResults({
          draft: {
            id: RESULT_1,
            updatedAt: '2026-12-18T08:00:00.000Z',
            feature: 'manual',
            stage: 'draft',
            summary: draftSummary,
            decisions: [],
            tainted: false,
          },
        }),
      }),
    );

    // Badge label is sanitized
    const badges = findElementsByType(tree, stubComponents.Badge);
    expect(badges[0]?.props['label']).toBe('Mâu họp');

    // Preview section headings are sanitized
    const previewTexts = findElementsByType(tree, stubComponents.Text).map(
      (el) => el.props['children'],
    );
    expect(previewTexts).toContain('Mục tiêu');
    expect(previewTexts).toContain('Kêt quả');
    expect(previewTexts).not.toContain(rawSection1Title);
    expect(previewTexts).not.toContain(rawSection2Title);

    // Edit mode section headings, accessibilityLabel, and placeholder are sanitized
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.draft.editButton'),
      )!.props['onPress'] as () => void
    )();
    tree = driver.flushDirty();

    const editTexts = findElementsByType(tree, stubComponents.Text).map(
      (el) => el.props['children'],
    );
    expect(editTexts).toContain('Mục tiêu');
    expect(editTexts).toContain('Kêt quả');

    const inputs = findElementsByType(tree, stubComponents.TextInput);
    expect(inputs[0]?.props['accessibilityLabel']).toBe('Mục tiêu');
    expect(inputs[0]?.props['placeholder']).toBe(
      t('meetings.detail.draft.sectionPlaceholder', { title: 'Mục tiêu' }),
    );
    expect(inputs[1]?.props['accessibilityLabel']).toBe('Kêt quả');
    expect(inputs[1]?.props['placeholder']).toBe(
      t('meetings.detail.draft.sectionPlaceholder', { title: 'Kêt quả' }),
    );

    // Template name made solely of invisible/control chars falls back cleanly to general label
    const invisibleTemplate: MinutesTemplateCopy = {
      name: '\u202E\u0007\u200B\uFEFF',
      hash: 'abcdef0123456789abcdef0123456789',
      sections: [],
    };
    tree = driver.render(
      makeProps({
        summaryTemplate: 'custom',
        minutesTemplate: invisibleTemplate,
      }),
    );
    expect(findElementsByType(tree, stubComponents.Badge)[0]?.props['label']).toBe(
      t('meetings.record.template.general'),
    );
  });

  it('clamps invalid retryAfterSeconds cleanly and exposes alert / live-region accessibility wrappers on feedback banners', async () => {
    const driver = activeDriver!;

    // 1. summaryStatusQuery stale-session sentinel does NOT render a spurious danger alert banner
    queryHarness.state = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: new Error('stale-session'),
      refetch: vi.fn(),
    };
    let tree = driver.render(makeProps());
    expect(findBodyText(tree, t('meetings.detail.vy.codes.default'))).toBe(false);

    // 2. summaryStatusQuery rate-limited with invalid retryAfterSeconds falls back to generic rateLimited message
    queryHarness.state = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: Object.assign(new Error('rate-limited'), {
        reason: 'rate-limited',
        retryAfterSeconds: Number.NaN,
      }),
      refetch: vi.fn(),
    };
    tree = driver.render(makeProps());
    expect(findBodyText(tree, t('meetings.detail.error.rateLimited'))).toBe(true);
    const statusErrWrapper = findBannerWrapperForText(tree, t('meetings.detail.error.rateLimited'));
    expect(statusErrWrapper?.props['accessibilityRole']).toBe('alert');
    expect(statusErrWrapper?.props['accessibilityLiveRegion']).toBe('polite');

    // Fractional positive retryAfterSeconds rounds up cleanly
    queryHarness.state = {
      ...queryHarness.state,
      error: Object.assign(new Error('rate-limited'), {
        reason: 'rate-limited',
        retryAfterSeconds: 2.2,
      }),
    };
    tree = driver.render(makeProps());
    expect(
      findBodyText(tree, t('meetings.detail.error.rateLimitedWait', { seconds: '3' })),
    ).toBe(true);

    // 2. Offline warn banner + AI-off info banner have accessibilityLiveRegion="polite"
    queryHarness.state = {
      data: { meetingId: MEETING_1, enabled: true, reason: null },
      isPending: false,
      isFetching: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
    };
    tree = driver.render(makeProps({ isReadOnly: true, aiEnabled: false }));
    const offlineWrapper = findBannerWrapperForText(tree, t('meetings.detail.draft.offlineNote'));
    expect(offlineWrapper?.props['accessibilityLiveRegion']).toBe('polite');
    const aiOffWrapper = findBannerWrapperForText(tree, t('meetings.detail.vy.aiOff'));
    expect(aiOffWrapper?.props['accessibilityLiveRegion']).toBe('polite');

    // 3. Tainted notice warn banner + review prompt banners have accessibilityLiveRegion="polite"
    tree = driver.render(makeProps({ results: makeTaintedUnreadResults() }));
    expect(
      findBannerWrapperForText(tree, t('meetings.detail.taintedNotice'))?.props[
        'accessibilityLiveRegion'
      ],
    ).toBe('polite');
    expect(
      findBannerWrapperForText(
        tree,
        t('meetings.detail.review.promptTranscript', { count: '1' }),
      )?.props['accessibilityLiveRegion'],
    ).toBe('polite');

    // 4. summary-busy with non-positive retryAfterSeconds falls back to generic summaryBusy + alert role
    actionsMock.summarizeMeetingWithVy.mockResolvedValueOnce({
      ok: false,
      reason: 'summary-busy',
      retryAfterSeconds: -5,
    });
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.vy.regenerateButton'),
      )!.props['onPress'] as () => void
    )();
    tree = await driver.settle();
    const vyBusyText = t('meetings.detail.vy.error.busy');
    expect(findBodyText(tree, vyBusyText)).toBe(true);
    const vyWrapper = findBannerWrapperForText(tree, vyBusyText);
    expect(vyWrapper?.props['accessibilityRole']).toBe('alert');
    expect(vyWrapper?.props['accessibilityLiveRegion']).toBe('polite');

    // 5. Publish danger feedback has accessibilityRole="alert", while info feedback uses polite without alert
    actionsMock.publishMeetingMinutes.mockResolvedValueOnce({
      ok: false,
      reason: 'rate-limited',
      retryAfterSeconds: Number.POSITIVE_INFINITY,
    });
    tree = driver.render(makeProps());
    (
      findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        t('meetings.detail.publish.button'),
      )!.props['onPress'] as () => void
    )();
    const confirmFail = alertHarness.calls[0]?.buttons.find(
      (b) => b.text === t('meetings.detail.publish.confirmAction'),
    );
    confirmFail!.onPress!();
    tree = await driver.settle();
    const pubErrWrapper = findBannerWrapperForText(tree, t('meetings.detail.error.rateLimited'));
    expect(pubErrWrapper?.props['accessibilityRole']).toBe('alert');
    expect(pubErrWrapper?.props['accessibilityLiveRegion']).toBe('polite');

    actionsMock.publishMeetingMinutes.mockResolvedValueOnce({
      ok: true,
      value: { meetingId: MEETING_1 },
    });
    (
      findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        t('meetings.detail.publish.button'),
      )!.props['onPress'] as () => void
    )();
    const confirmOk = alertHarness.calls[1]?.buttons.find(
      (b) => b.text === t('meetings.detail.publish.confirmAction'),
    );
    confirmOk!.onPress!();
    tree = await driver.settle();
    const pubOkWrapper = findBannerWrapperForText(tree, t('meetings.detail.publish.success'));
    expect(pubOkWrapper?.props['accessibilityRole']).toBeUndefined();
    expect(pubOkWrapper?.props['accessibilityLiveRegion']).toBe('polite');
  });
});
