// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral and regression tests for Mobile DraftMinutesCard (#10061):
// cross-user boundUserId tenant isolation, session.subscribe() invalidation cleanup,
// aiEnabled off transition cleanup (preserving manual AI-off workflows),
// publish confirmation Alert double-tap guard & live prerequisite re-verification,
// deduped query error effects outside queryFn, and conflict Reload busy-state guard.

import type { QueryClient } from '@tanstack/react-query';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type {
  MeetingResults,
  MeetingSummaryStatus,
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
  isError: boolean;
  error: (Error & { reason?: string; retryAfterSeconds?: number | null; scope?: string; epoch?: number }) | null;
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
  registered: null as RegisteredSummaryQuery | null,
  state: {
    data: {
      meetingId: '00000000-0000-4000-8000-000000000201',
      enabled: true,
      reason: null,
    } as MeetingSummaryStatus | undefined,
    isPending: false,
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
  return {
    ...actual,
    useQueryClient: () =>
      ({
        invalidateQueries: queryHarness.invalidateQueries,
        removeQueries: vi.fn(),
      }) as unknown as QueryClient,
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
      clearScope: vi.fn(async () => undefined),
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

const { DraftMinutesCard } = await import(
  '../src/screens/meetings/DraftMinutesCard.tsx'
);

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

  alertHarness.calls = [];
  alertHarness.alert.mockClear();

  queryHarness.invalidateQueries.mockReset();
  queryHarness.invalidateQueries.mockResolvedValue(undefined);
  queryHarness.registered = null;
  queryHarness.state = {
    data: {
      meetingId: MEETING_1,
      enabled: true,
      reason: null,
    },
    isPending: false,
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

describe('DraftMinutesCard hardening (#10061)', () => {
  let activeDriver: ReturnType<typeof createCardDriver> | null = null;

  beforeEach(() => {
    resetHarness();
    activeDriver = createCardDriver();
  });

  afterEach(() => {
    activeDriver?.unmount();
    activeDriver = null;
  });

  it('blocks stale summaryStatusQuery and mutation callbacks when boundUserId switches on the same (serverUrl, orgSlug)', async () => {
    const queryDeferred = createDeferred<{ ok: true; value: MeetingSummaryStatus }>();
    const saveDeferred = createDeferred<{ ok: true; value: { meetingId: string } }>();
    const summarizeDeferred = createDeferred<{
      ok: true;
      value: { meetingId: string; runId: string; state: 'ready'; errorCode: null };
    }>();

    actionsMock.loadMeetingSummaryStatus.mockReturnValueOnce(queryDeferred.promise);
    actionsMock.saveMeetingDraftSummary.mockReturnValueOnce(saveDeferred.promise);
    actionsMock.summarizeMeetingWithVy.mockReturnValueOnce(summarizeDeferred.promise);

    const onRefreshMeeting = vi.fn(async () => ({
      results: makeManualDraftResults(),
      summaryTemplate: 'general' as const,
      minutesTemplate: null,
    }));
    const onSummaryRunReady = vi.fn();
    const onScopeRevoked = vi.fn();
    const onMeetingNotFound = vi.fn();

    const driver = activeDriver!;
    const props = makeProps({
      onRefreshMeeting,
      onSummaryRunReady,
      onScopeRevoked,
      onMeetingNotFound,
    });

    let tree = driver.render(props);
    const registered = queryHarness.registered;
    expect(registered).not.toBeNull();

    // Start summaryStatusQuery for USER_1, then switch boundUserId -> USER_2 on same (SERVER, ORG_A)
    const abortController = new AbortController();
    const queryPromise = registered!.queryFn({ signal: abortController.signal });
    runtimeHarness.boundUserId = USER_2;
    queryDeferred.resolve({
      ok: true,
      value: { meetingId: MEETING_1, enabled: true, reason: null },
    });
    await expect(queryPromise).rejects.toThrow('stale-session');
    expect(onScopeRevoked).not.toHaveBeenCalled();
    expect(onMeetingNotFound).not.toHaveBeenCalled();

    // Restore USER_1 and start manual draft save, then switch boundUserId -> USER_2 before resolution
    runtimeHarness.boundUserId = USER_1;
    const editBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.draft.editButton'),
    );
    expect(editBtn).toBeDefined();
    (editBtn!.props['onPress'] as () => void)();
    tree = driver.flushDirty();

    const saveBtn = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.detail.draft.saveButton'),
    );
    expect(saveBtn).toBeDefined();
    (saveBtn!.props['onPress'] as () => void)();
    tree = driver.flushDirty();
    expect(actionsMock.saveMeetingDraftSummary).toHaveBeenCalledTimes(1);

    // Cross-user switch on same (SERVER, ORG_A) without changing epoch
    runtimeHarness.boundUserId = USER_2;
    saveDeferred.resolve({ ok: true, value: { meetingId: MEETING_1 } });
    tree = await driver.settle();
    expect(onRefreshMeeting).not.toHaveBeenCalled();
    expect(findBodyText(tree, t('meetings.detail.draft.savedSuccess'))).toBe(false);

    // Restore USER_1, cancel edit, start Vy summarize, switch boundUserId -> USER_2 mid-flight
    runtimeHarness.boundUserId = USER_1;
    const cancelBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.draft.cancelButton'),
    );
    expect(cancelBtn).toBeDefined();
    (cancelBtn!.props['onPress'] as () => void)();
    tree = driver.flushDirty();

    const vyBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.vy.regenerateButton'),
    );
    expect(vyBtn).toBeDefined();
    (vyBtn!.props['onPress'] as () => void)();
    tree = driver.flushDirty();
    expect(actionsMock.summarizeMeetingWithVy).toHaveBeenCalledTimes(1);

    runtimeHarness.boundUserId = USER_2;
    summarizeDeferred.resolve({
      ok: true,
      value: { meetingId: MEETING_1, runId: RUN_1, state: 'ready', errorCode: null },
    });
    tree = await driver.settle();
    expect(onSummaryRunReady).not.toHaveBeenCalled();
    expect(queryHarness.invalidateQueries).not.toHaveBeenCalled();
    expect(findBodyText(tree, t('meetings.detail.vy.readyManualExists'))).toBe(false);

    // Fail-closed strict user binding (#11071): boundUserId === null must reject as stale-session
    // without issuing loadMeetingSummaryStatus.
    actionsMock.loadMeetingSummaryStatus.mockClear();
    runtimeHarness.boundUserId = null;
    await expect(
      queryHarness.registered!.queryFn({
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('stale-session');
    expect(actionsMock.loadMeetingSummaryStatus).not.toHaveBeenCalled();
  });

  it('subscribes to session.subscribe() and immediately clears polling, Vy state, refs, and edit/conflict state on invalidation', async () => {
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
        name: 'tenant epoch bump',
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

      const onSummaryRunReady = vi.fn();
      const props = makeProps({ onSummaryRunReady });
      let tree = driver.render(props);
      expect(runtimeHarness.listeners.size, scenario.name).toBe(1);

      // Step 1: produce a pendingVyRunId + vyFeedback via manual-draft summarize
      actionsMock.summarizeMeetingWithVy.mockResolvedValueOnce({
        ok: true,
        value: { meetingId: MEETING_1, runId: RUN_1, state: 'ready', errorCode: null },
      });
      const vyBtn = findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.vy.regenerateButton'),
      );
      (vyBtn!.props['onPress'] as () => void)();
      tree = await driver.settle();

      // Step 2: open draft editor and induce stale conflict while pendingVyRunId + vyFeedback are still set
      const editBtn = findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.draft.editButton'),
      );
      (editBtn!.props['onPress'] as () => void)();
      tree = driver.flushDirty();

      actionsMock.saveMeetingDraftSummary.mockResolvedValueOnce({
        ok: false,
        reason: 'stale',
      });
      const saveBtn = findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        t('meetings.detail.draft.saveButton'),
      );
      (saveBtn!.props['onPress'] as () => void)();
      tree = await driver.settle();

      // Precondition check: pendingVyRunId, vyFeedback, editor, and conflict are ALL live right before invalidation
      expect(
        findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.vy.copyButton')),
        `${scenario.name} copy button live before invalidation`,
      ).toBeDefined();
      expect(
        findBodyText(tree, t('meetings.detail.vy.readyManualExists')),
        `${scenario.name} vyFeedback live before invalidation`,
      ).toBe(true);
      expect(
        findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.draft.reloadButton')),
        `${scenario.name} conflict reload live before invalidation`,
      ).toBeDefined();
      expect(findElementsByType(tree, stubComponents.TextInput).length, scenario.name).toBeGreaterThan(0);

      // Benign notification on same active tenant/user/epoch must NOT clear live state
      runtimeHarness.emitSessionChange();
      tree = driver.flushDirty();
      expect(
        findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.vy.copyButton')),
        `${scenario.name} benign keeps pendingVyRunId`,
      ).toBeDefined();
      expect(
        findBodyText(tree, t('meetings.detail.vy.readyManualExists')),
        `${scenario.name} benign keeps vyFeedback`,
      ).toBe(true);
      expect(findElementsByType(tree, stubComponents.TextInput).length, scenario.name).toBeGreaterThan(0);

      // Trigger invalidation: immediately clears pendingVyRunId, vyFeedback, editor, and conflict state
      scenario.mutate();
      runtimeHarness.emitSessionChange();
      tree = driver.flushDirty();

      expect(findElementsByType(tree, stubComponents.TextInput), `${scenario.name} editor closed`).toHaveLength(0);
      expect(
        findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.draft.reloadButton')),
        `${scenario.name} conflict cleared`,
      ).toBeUndefined();
      expect(
        findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.vy.copyButton')),
        `${scenario.name} pendingVyRunId cleared`,
      ).toBeUndefined();
      expect(
        findBodyText(tree, t('meetings.detail.vy.readyManualExists')),
        `${scenario.name} vyFeedback cleared`,
      ).toBe(false);

      // Step 3: restore active session, start an in-flight summarize (polling active), then invalidate again
      runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
      runtimeHarness.boundUserId = USER_1;
      onSummaryRunReady.mockClear();

      const inFlightSummarize = createDeferred<{
        ok: true;
        value: { meetingId: string; runId: string; state: 'ready'; errorCode: null };
      }>();
      actionsMock.summarizeMeetingWithVy.mockReturnValueOnce(inFlightSummarize.promise);
      const vyBtn2 = findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.vy.regenerateButton'),
      );
      (vyBtn2!.props['onPress'] as () => void)();
      tree = driver.flushDirty();
      expect(queryHarness.registered?.refetchInterval, `${scenario.name} polling active`).toBe(5000);

      // Benign notification keeps polling active
      runtimeHarness.emitSessionChange();
      tree = driver.flushDirty();
      expect(queryHarness.registered?.refetchInterval, `${scenario.name} benign keeps poll`).toBe(5000);

      // Invalidate mid-flight: stops polling immediately and clears actingRef
      scenario.mutate();
      runtimeHarness.emitSessionChange();
      tree = driver.flushDirty();
      expect(queryHarness.registered?.refetchInterval, `${scenario.name} polling stopped`).toBe(false);

      // Late resolution of old summarize is ignored (even if session becomes active again)
      runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
      runtimeHarness.boundUserId = USER_1;
      inFlightSummarize.resolve({
        ok: true,
        value: { meetingId: MEETING_1, runId: RUN_1, state: 'ready', errorCode: null },
      });
      tree = await driver.settle();
      expect(onSummaryRunReady, `${scenario.name} late callback ignored`).not.toHaveBeenCalled();
      expect(
        findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.vy.copyButton')),
        `${scenario.name} late pendingVyRunId ignored`,
      ).toBeUndefined();
    }
  });

  it('clears pendingVyRunId, vyFeedback, and isSummarizing when aiEnabled transitions true -> false while keeping manual AI-off workflows intact', async () => {
    const driver = activeDriver!;
    const props = makeProps({ aiEnabled: true });
    let tree = driver.render(props);

    // 1. Populate pendingVyRunId + vyFeedback and confirm BOTH are live right before flipping aiEnabled off
    actionsMock.summarizeMeetingWithVy.mockResolvedValueOnce({
      ok: true,
      value: { meetingId: MEETING_1, runId: RUN_1, state: 'ready', errorCode: null },
    });
    const vyBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.vy.regenerateButton'),
    );
    (vyBtn!.props['onPress'] as () => void)();
    tree = await driver.settle();
    expect(
      findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.vy.copyButton')),
    ).toBeDefined();
    expect(findBodyText(tree, t('meetings.detail.vy.readyManualExists'))).toBe(true);

    // Flip aiEnabled: true -> false directly clears stale pendingVyRunId and vyFeedback
    tree = driver.render({ ...props, aiEnabled: false });
    expect(queryHarness.registered?.enabled).toBe(false);
    expect(findBodyText(tree, t('meetings.detail.vy.aiOff'))).toBe(true);
    expect(findBodyText(tree, t('meetings.detail.vy.readyManualExists'))).toBe(false);
    expect(
      findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.vy.copyButton')),
    ).toBeUndefined();

    // 2. Re-enable AI, start an in-flight Vy summarize so isSummarizing=true & polling is active, then flip aiEnabled off
    tree = driver.render({ ...props, aiEnabled: true });
    const summarizeDeferred = createDeferred<{
      ok: true;
      value: { meetingId: string; runId: string; state: 'ready'; errorCode: null };
    }>();
    actionsMock.summarizeMeetingWithVy.mockReturnValueOnce(summarizeDeferred.promise);
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.vy.regenerateButton'),
      )!.props['onPress'] as () => void
    )();
    tree = driver.flushDirty();
    expect(queryHarness.registered?.refetchInterval).toBe(5000);

    // 3. Flip aiEnabled: true -> false stops polling and drops late Vy resolution
    tree = driver.render({ ...props, aiEnabled: false });
    expect(queryHarness.registered?.enabled).toBe(false);
    expect(queryHarness.registered?.refetchInterval).toBe(false);
    expect(findBodyText(tree, t('meetings.detail.vy.aiOff'))).toBe(true);

    summarizeDeferred.resolve({
      ok: true,
      value: { meetingId: MEETING_1, runId: RUN_1, state: 'ready', errorCode: null },
    });
    tree = await driver.settle();
    expect(findBodyText(tree, t('meetings.detail.vy.readyManualExists'))).toBe(false);
    expect(
      findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.vy.copyButton')),
    ).toBeUndefined();

    // 4. Manual editing + saving still works 100% in AI-off mode (actingRef was released cleanly)
    const editBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.draft.editButton'),
    );
    expect(editBtn?.props['disabled']).toBe(false);
    (editBtn!.props['onPress'] as () => void)();
    tree = driver.flushDirty();

    actionsMock.saveMeetingDraftSummary.mockResolvedValueOnce({
      ok: true,
      value: { meetingId: MEETING_1 },
    });
    const saveBtn = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.detail.draft.saveButton'),
    );
    (saveBtn!.props['onPress'] as () => void)();
    tree = await driver.settle();
    expect(actionsMock.saveMeetingDraftSummary).toHaveBeenCalledTimes(1);
    expect(findBodyText(tree, t('meetings.detail.draft.savedSuccess'))).toBe(true);

    // 5. Turning aiEnabled off while a manual draft save is in flight must NOT abort the manual save
    tree = driver.render({ ...props, aiEnabled: true });
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.draft.editButton'),
      )!.props['onPress'] as () => void
    )();
    tree = driver.flushDirty();

    const manualSaveDeferred = createDeferred<{ ok: true; value: { meetingId: string } }>();
    actionsMock.saveMeetingDraftSummary.mockReturnValueOnce(manualSaveDeferred.promise);
    (
      findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        t('meetings.detail.draft.saveButton'),
      )!.props['onPress'] as () => void
    )();
    tree = driver.flushDirty();

    tree = driver.render({ ...props, aiEnabled: false });
    manualSaveDeferred.resolve({ ok: true, value: { meetingId: MEETING_1 } });
    tree = await driver.settle();
    expect(findBodyText(tree, t('meetings.detail.draft.savedSuccess'))).toBe(true);
  });

  it('prevents stacked Publish confirmation Alerts and re-checks all live publish prerequisites on Confirm', async () => {
    const driver = activeDriver!;
    const onAfterPublish = vi.fn(async () => undefined);
    const baseProps = makeProps({ onAfterPublish });
    let tree = driver.render(baseProps);

    const publishBtn = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.detail.publish.button'),
    );
    expect(publishBtn).toBeDefined();
    expect(publishBtn?.props['disabled']).toBe(false);

    // Rapid synchronous double-tap must open only ONE native Alert
    const onPublishPress = publishBtn!.props['onPress'] as () => void;
    onPublishPress();
    onPublishPress();
    expect(alertHarness.calls).toHaveLength(1);

    // Cancel releases confirmingPublishRef so tapping Publish again opens a fresh Alert
    const cancelBtn = alertHarness.calls[0]?.buttons.find((b) => b.style === 'cancel');
    expect(cancelBtn?.onPress).toBeTypeOf('function');
    cancelBtn!.onPress!();

    onPublishPress();
    expect(alertHarness.calls).toHaveLength(2);

    // Android onDismiss releases confirmingPublishRef too
    const onDismiss = alertHarness.calls[1]?.options?.onDismiss;
    expect(onDismiss).toBeTypeOf('function');
    onDismiss!();

    // Test every prerequisite becoming invalid while an Alert is open
    const invalidationCases: Array<{
      name: string;
      mutateWhileOpen: () => void;
      restore: () => void;
    }> = [
      {
        name: 'isEditingDraft becomes true',
        mutateWhileOpen: () => {
          const editBtn = findButtonByLabel(
            driver.tree(),
            stubComponents.SecondaryButton,
            t('meetings.detail.draft.editButton'),
          );
          (editBtn!.props['onPress'] as () => void)();
          driver.flushDirty();
        },
        restore: () => {
          const cancelEdit = findButtonByLabel(
            driver.tree(),
            stubComponents.SecondaryButton,
            t('meetings.detail.draft.cancelButton'),
          );
          (cancelEdit!.props['onPress'] as () => void)();
          driver.flushDirty();
        },
      },
      {
        name: 'hasActiveActionItemEdit becomes true',
        mutateWhileOpen: () => {
          driver.render({ ...baseProps, hasActiveActionItemEdit: true });
        },
        restore: () => {
          driver.render(baseProps);
        },
      },
      {
        name: 'unreadTargets.needsReview becomes true',
        mutateWhileOpen: () => {
          driver.render({ ...baseProps, results: makeTaintedUnreadResults() });
        },
        restore: () => {
          driver.render(baseProps);
        },
      },
      {
        name: 'canPublish drops (role viewer)',
        mutateWhileOpen: () => {
          driver.render({ ...baseProps, role: 'viewer' });
        },
        restore: () => {
          driver.render(baseProps);
        },
      },
      {
        name: 'actionsDisabled flips (isReadOnly true)',
        mutateWhileOpen: () => {
          driver.render({ ...baseProps, isReadOnly: true });
        },
        restore: () => {
          driver.render(baseProps);
        },
      },
      {
        name: 'cross-user boundUserId changes while Alert is open',
        mutateWhileOpen: () => {
          runtimeHarness.boundUserId = USER_2;
        },
        restore: () => {
          runtimeHarness.boundUserId = USER_1;
        },
      },
    ];

    for (const tc of invalidationCases) {
      alertHarness.calls = [];
      actionsMock.publishMeetingMinutes.mockReset();

      const btn = findButtonByLabel(
        driver.tree(),
        stubComponents.PrimaryButton,
        t('meetings.detail.publish.button'),
      );
      expect(btn, tc.name).toBeDefined();
      (btn!.props['onPress'] as () => void)();
      expect(alertHarness.calls, tc.name).toHaveLength(1);

      tc.mutateWhileOpen();
      const confirmBtn = alertHarness.calls[0]?.buttons.find(
        (b) => b.text === t('meetings.detail.publish.confirmAction'),
      );
      expect(confirmBtn?.onPress, tc.name).toBeTypeOf('function');
      confirmBtn!.onPress!();
      await driver.settle();

      expect(actionsMock.publishMeetingMinutes, tc.name).not.toHaveBeenCalled();
      tc.restore();
    }

    // Scope change while Alert is open invalidates old Alert and releases confirmingPublishRef
    alertHarness.calls = [];
    (
      findButtonByLabel(
        driver.tree(),
        stubComponents.PrimaryButton,
        t('meetings.detail.publish.button'),
      )!.props['onPress'] as () => void
    )();
    expect(alertHarness.calls).toHaveLength(1);
    const oldAlertConfirm = alertHarness.calls[0]?.buttons.find(
      (b) => b.text === t('meetings.detail.publish.confirmAction'),
    );

    tree = driver.render({ ...baseProps, meetingId: MEETING_2 });
    oldAlertConfirm?.onPress?.();
    await driver.settle();
    expect(actionsMock.publishMeetingMinutes).not.toHaveBeenCalled();

    // Session invalidation while Alert is open also releases confirmingPublishRef and invalidates old Alert
    (
      findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        t('meetings.detail.publish.button'),
      )!.props['onPress'] as () => void
    )();
    expect(alertHarness.calls).toHaveLength(2);
    const lockedOutConfirm = alertHarness.calls[1]?.buttons.find(
      (b) => b.text === t('meetings.detail.publish.confirmAction'),
    );
    runtimeHarness.sessionState = { status: 'locked', serverUrl: SERVER };
    runtimeHarness.emitSessionChange();
    tree = driver.flushDirty();
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    lockedOutConfirm?.onPress?.();
    await driver.settle();
    expect(actionsMock.publishMeetingMinutes).not.toHaveBeenCalled();

    // New scope can open and complete publish cleanly
    actionsMock.publishMeetingMinutes.mockResolvedValueOnce({
      ok: true,
      value: { meetingId: MEETING_2 },
    });
    (
      findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        t('meetings.detail.publish.button'),
      )!.props['onPress'] as () => void
    )();
    expect(alertHarness.calls).toHaveLength(3);
    const freshConfirm = alertHarness.calls[2]?.buttons.find(
      (b) => b.text === t('meetings.detail.publish.confirmAction'),
    );
    freshConfirm!.onPress!();
    tree = await driver.settle();
    expect(actionsMock.publishMeetingMinutes).toHaveBeenCalledTimes(1);
    expect(onAfterPublish).toHaveBeenCalledTimes(1);
    expect(findBodyText(tree, t('meetings.detail.publish.success'))).toBe(true);
  });

  it('handles onScopeRevoked and onMeetingNotFound deduped in useEffect, never inside queryFn, and never after unmount or tenant mismatch', async () => {
    const onScopeRevoked = vi.fn();
    const onMeetingNotFound = vi.fn();
    const driver = activeDriver!;
    const props = makeProps({ onScopeRevoked, onMeetingNotFound });

    driver.render(props);
    expect(queryHarness.registered).not.toBeNull();

    // 1. queryFn must NOT invoke onScopeRevoked or onMeetingNotFound directly
    actionsMock.loadMeetingSummaryStatus.mockResolvedValueOnce({
      ok: false,
      reason: 'module-disabled',
    });
    let thrownRevoked: (Error & { reason?: string; scope?: string; epoch?: number }) | null = null;
    try {
      await queryHarness.registered!.queryFn({ signal: new AbortController().signal });
    } catch (err) {
      thrownRevoked = err as Error & { reason?: string; scope?: string; epoch?: number };
    }
    expect(thrownRevoked?.reason).toBe('module-disabled');
    expect(onScopeRevoked).not.toHaveBeenCalled();

    actionsMock.loadMeetingSummaryStatus.mockResolvedValueOnce({
      ok: false,
      reason: 'not-found',
    });
    let thrownNotFound: (Error & { reason?: string; scope?: string; epoch?: number }) | null = null;
    try {
      await queryHarness.registered!.queryFn({ signal: new AbortController().signal });
    } catch (err) {
      thrownNotFound = err as Error & { reason?: string; scope?: string; epoch?: number };
    }
    expect(thrownNotFound?.reason).toBe('not-found');
    expect(onMeetingNotFound).not.toHaveBeenCalled();

    // 2. Surfacing the error to useQuery triggers useEffect once and dedupes across re-renders
    queryHarness.state = {
      data: undefined,
      isPending: false,
      isError: true,
      error: thrownRevoked,
      refetch: vi.fn(),
    };
    driver.render(props);
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);

    // Re-rendering with the SAME error reference (even with new callback identity) must NOT re-fire
    driver.render({ ...props, onScopeRevoked: vi.fn(onScopeRevoked) });
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);

    // 3. not-found error fires once and dedupes
    queryHarness.state = {
      data: undefined,
      isPending: false,
      isError: true,
      error: thrownNotFound,
      refetch: vi.fn(),
    };
    driver.render(props);
    expect(onMeetingNotFound).toHaveBeenCalledTimes(1);
    driver.render(props);
    expect(onMeetingNotFound).toHaveBeenCalledTimes(1);

    // 4. Tenant user mismatch or cache epoch mismatch blocks effect firing for a new error
    queryHarness.state = {
      data: undefined,
      isPending: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
    };
    driver.render(props);

    runtimeHarness.boundUserId = USER_2;
    queryHarness.state = {
      data: undefined,
      isPending: false,
      isError: true,
      error: Object.assign(new Error('auth'), { reason: 'auth' }),
      refetch: vi.fn(),
    };
    driver.render(props);
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);

    runtimeHarness.boundUserId = USER_1;
    runtimeHarness.epoch = 2;
    queryHarness.state = {
      data: undefined,
      isPending: false,
      isError: true,
      error: Object.assign(new Error('not-found'), { reason: 'not-found', epoch: 1 }),
      refetch: vi.fn(),
    };
    driver.render(props);
    expect(onMeetingNotFound).toHaveBeenCalledTimes(1);

    // 5. After unmount, in-flight queryFn rejects as stale-session and neither callback fires
    const unmountDeferred = createDeferred<{ ok: false; reason: 'auth' }>();
    actionsMock.loadMeetingSummaryStatus.mockReturnValueOnce(unmountDeferred.promise);
    const unmountQueryPromise = queryHarness.registered!.queryFn({
      signal: new AbortController().signal,
    });
    driver.unmount();
    unmountDeferred.resolve({ ok: false, reason: 'auth' });
    await expect(unmountQueryPromise).rejects.toThrow('stale-session');
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);
    expect(onMeetingNotFound).toHaveBeenCalledTimes(1);
  });

  it('disables the conflict Reload button whenever anyBusy or isReadOnly is true', async () => {
    const onRefreshMeeting = vi.fn(async () => ({
      results: makeTaintedUnreadResults(),
      summaryTemplate: 'general' as const,
      minutesTemplate: null,
    }));
    const driver = activeDriver!;
    const props = makeProps({
      results: makeTaintedUnreadResults(),
      onRefreshMeeting,
    });
    let tree = driver.render(props);

    // Enter edit mode and trigger stale conflict so conflict Reload button renders
    const editBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.draft.editButton'),
    );
    (editBtn!.props['onPress'] as () => void)();
    tree = driver.flushDirty();

    actionsMock.saveMeetingDraftSummary.mockResolvedValueOnce({
      ok: false,
      reason: 'stale',
    });
    (
      findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        t('meetings.detail.draft.saveButton'),
      )!.props['onPress'] as () => void
    )();
    tree = await driver.settle();

    // Idle & online: Reload button enabled
    let reloadBtn = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.detail.draft.reloadButton'),
    );
    expect(reloadBtn).toBeDefined();
    expect(reloadBtn?.props['disabled']).toBe(false);

    // While isSummarizing (anyBusy === true): Reload button disabled and press is blocked
    const summarizeDeferred = createDeferred<{
      ok: false;
      reason: 'network';
    }>();
    actionsMock.summarizeMeetingWithVy.mockReturnValueOnce(summarizeDeferred.promise);
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.vy.regenerateButton'),
      )!.props['onPress'] as () => void
    )();
    tree = driver.flushDirty();

    reloadBtn = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.detail.draft.reloadButton'),
    );
    expect(reloadBtn?.props['disabled']).toBe(true);
    (reloadBtn!.props['onPress'] as () => void)();
    expect(onRefreshMeeting).not.toHaveBeenCalled();

    summarizeDeferred.resolve({ ok: false, reason: 'network' });
    tree = await driver.settle();

    // While reviewing (anyBusy === true): Reload button disabled and press is blocked
    const reviewDeferred = createDeferred<{ ok: false; reason: 'network' }>();
    actionsMock.reviewMeetingDraft.mockReturnValueOnce(reviewDeferred.promise);
    const reviewBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.review.button'),
    );
    expect(reviewBtn).toBeDefined();
    (reviewBtn!.props['onPress'] as () => void)();
    tree = driver.flushDirty();

    reloadBtn = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.detail.draft.reloadButton'),
    );
    expect(reloadBtn?.props['disabled']).toBe(true);
    (reloadBtn!.props['onPress'] as () => void)();
    expect(onRefreshMeeting).not.toHaveBeenCalled();

    reviewDeferred.resolve({ ok: false, reason: 'network' });
    tree = await driver.settle();

    // When isReadOnly === true: Reload button disabled
    tree = driver.render({ ...props, isReadOnly: true });
    reloadBtn = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.detail.draft.reloadButton'),
    );
    expect(reloadBtn?.props['disabled']).toBe(true);
  });
});
