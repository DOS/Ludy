// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral and regression tests for Mobile MeetingHighlightsCard (#10147):
// immediate session.subscribe teardown across sign-out/locked/readOnly/tenant/epoch transitions,
// Alert.alert double-tap deduplication and Cancel/onDismiss/throw recovery with fresh latestRef
// closure checks, serialized Copy/Share locking with rejection handling and seq-guarded 2s timer
// safety, A->B->A same-scope removeSeqRef lock isolation, and Retry button busy/disabled guard.

import { QueryClient } from '@tanstack/react-query';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { SharePort } from '../src/platform/share.ts';
import {
  formatHighlightRangeLabel,
  type MeetingHighlight,
  type MeetingHighlights,
} from '../src/screens/meetings/highlights.ts';
import type { MeetingTranscriptSegment } from '../src/screens/meetings/model.ts';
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

interface RegisteredHighlightsQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
}

interface MockHighlightsQueryState {
  data: MeetingHighlights | undefined;
  isPending: boolean;
  isFetching: boolean;
  isError: boolean;
  error:
    | (Error & {
        reason?: string;
        retryAfterSeconds?: number | null;
      })
    | null;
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
    clientFor: vi.fn((serverUrl: string) => ({ serverUrl })),
    emitSessionChange() {
      for (const listener of Array.from(listeners)) {
        listener();
      }
    },
  };
});

const alertHarness = vi.hoisted(() => ({
  calls: [] as AlertCall[],
  throwNext: false,
  alert: vi.fn(
    (title: string, message: string, buttons?: AlertButtonArg[], options?: AlertOptionsArg) => {
      if (alertHarness.throwNext) {
        alertHarness.throwNext = false;
        throw new Error('alert-unavailable');
      }
      alertHarness.calls.push({
        title,
        message,
        buttons: buttons ?? [],
        ...(options ? { options } : {}),
      });
    },
  ),
}));

const queryHarness = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  registered: null as RegisteredHighlightsQuery | null,
  state: {
    data: undefined as MeetingHighlights | undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => undefined),
  } as MockHighlightsQueryState,
}));

const actionsMock = vi.hoisted(() => ({
  loadMeetingHighlights: vi.fn(),
  removeMeetingHighlight: vi.fn(),
}));

const copyOrShareHarness = vi.hoisted(() => ({
  realImpl: null as null | ((text: string, sharePort: SharePort, title?: string) => Promise<CopyOrShareOutcome>),
  fn: vi.fn<(text: string, sharePort: SharePort, title?: string) => Promise<CopyOrShareOutcome>>(),
}));

const stubComponents = vi.hoisted(() => {
  const View = (props: Record<string, unknown>) => props;
  const Text = (props: Record<string, unknown>) => props;
  const Pressable = (props: Record<string, unknown>) => props;
  const Badge = (props: Record<string, unknown>) => props;
  const Banner = (props: Record<string, unknown>) => props;
  const Body = (props: Record<string, unknown>) => props;
  const SecondaryButton = (props: Record<string, unknown>) => props;
  const SectionHeading = (props: Record<string, unknown>) => props;
  return {
    View,
    Text,
    Pressable,
    Badge,
    Banner,
    Body,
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
    useQueryClient: () => queryHarness.qc,
    useQuery: (options: {
      queryKey: readonly unknown[];
      queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
      enabled?: boolean;
    }) => {
      queryHarness.registered = {
        queryKey: options.queryKey,
        queryFn: options.queryFn,
        enabled: options.enabled !== false,
      };
      return queryHarness.state;
    },
  };
});

vi.mock('react-native', () => ({
  Alert: {
    alert: (...args: [string, string, AlertButtonArg[]?, AlertOptionsArg?]) =>
      alertHarness.alert(...args),
  },
  Pressable: stubComponents.Pressable,
  Text: stubComponents.Text,
  View: stubComponents.View,
}));

vi.mock('../src/runtime.ts', async () => {
  const { createTranslator: makeTranslator } = await import('../src/i18n.ts');
  const translate = makeTranslator('vi');
  return {
    clientFor: (serverUrl: string) => runtimeHarness.clientFor(serverUrl),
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
  loadMeetingHighlights: (...args: unknown[]) => actionsMock.loadMeetingHighlights(...args),
  removeMeetingHighlight: (...args: unknown[]) => actionsMock.removeMeetingHighlight(...args),
}));

vi.mock('../src/screens/meetings/transcript-search.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/screens/meetings/transcript-search.ts')>();
  copyOrShareHarness.realImpl = actual.copyOrShareQuoteText;
  copyOrShareHarness.fn.mockImplementation((text, sharePort, title) =>
    actual.copyOrShareQuoteText(text, sharePort, title),
  );
  return {
    ...actual,
    copyOrShareQuoteText: (text: string, sharePort: SharePort, title?: string) =>
      copyOrShareHarness.fn(text, sharePort, title),
  };
});

const { MeetingHighlightsCard } = await import('../src/screens/meetings/MeetingHighlightsCard.tsx');

type CardProps = Parameters<typeof MeetingHighlightsCard>[0];

const t = createTranslator('vi');
const SERVER = 'https://api.example.test';
const OTHER_SERVER = 'https://other.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const HIGHLIGHT_1 = '00000000-0000-4000-8000-000000000501';
const HIGHLIGHT_2 = '00000000-0000-4000-8000-000000000502';
const SEG_1 = '00000000-0000-4000-8000-000000000901';
const SEG_2 = '00000000-0000-4000-8000-000000000902';

function highlightsKey(
  meetingId = MEETING_1,
  userId: string | null = USER_1,
  orgSlug = ORG_A,
  serverUrl = SERVER,
) {
  return ['meetings', 'highlights', serverUrl, orgSlug, userId ?? '', meetingId] as const;
}

function makeTranscriptSegments(): MeetingTranscriptSegment[] {
  return [
    {
      id: SEG_1,
      startSeconds: 15,
      endSeconds: 30,
      speakerLabel: 'Anh Minh',
      text: 'Chốt tiến độ bàn giao sản phẩm trong tháng này.',
      stage: 'published',
      corrected: false,
      source: 'ludy',
    },
    {
      id: SEG_2,
      startSeconds: 75,
      endSeconds: 95,
      speakerLabel: 'Chị Lan',
      text: 'Ngân sách tiếp thị giữ nguyên mức đã duyệt.',
      stage: 'published',
      corrected: false,
      source: 'ludy',
    },
  ];
}

function makeHighlightsData(
  meetingId = MEETING_1,
  highlights?: MeetingHighlight[],
): MeetingHighlights {
  return {
    meetingId,
    highlights: highlights ?? [
      {
        id: HIGHLIGHT_1,
        startSeconds: 15,
        endSeconds: 15,
        mine: true,
        markedBy: 'Anh Minh',
      },
      {
        id: HIGHLIGHT_2,
        startSeconds: 75,
        endSeconds: 75,
        mine: false,
        markedBy: 'Chị Lan',
      },
    ],
  };
}

function makeSharePort(overrides: Partial<SharePort> = {}): SharePort {
  return {
    shareText: vi.fn(async () => 'shared' as const),
    copyText: vi.fn(async () => true),
    ...overrides,
  };
}

function makeProps(overrides: Partial<CardProps> = {}): CardProps {
  return {
    meetingId: MEETING_1,
    meetingTitle: 'Họp giao ban tuần 51',
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'owner',
    isRecorder: true,
    hasTranscript: true,
    transcriptSegments: makeTranscriptSegments(),
    transcriptHasError: false,
    isReadOnly: false,
    hasLiveDetail: true,
    sharePort: makeSharePort(),
    onJumpToHighlight: vi.fn(),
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

function findSecondaryButtonByA11y(
  node: ReactNode,
  accessibilityLabel: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.SecondaryButton).find(
    (el) => el.props['accessibilityLabel'] === accessibilityLabel,
  );
}

function findSecondaryButtonByLabel(
  node: ReactNode,
  label: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.SecondaryButton).find(
    (el) => el.props['label'] === label,
  );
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
    const tree = MeetingHighlightsCard(props);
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
      throw new Error('MeetingHighlightsCard exceeded render convergence limit');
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
      for (let tick = 0; tick < 24; tick += 1) {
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
  queryHarness.qc?.clear();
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
  runtimeHarness.clientFor.mockClear();

  alertHarness.calls = [];
  alertHarness.throwNext = false;
  alertHarness.alert.mockClear();

  const qc = new QueryClient();
  const initialData = makeHighlightsData();
  qc.setQueryData<MeetingHighlights>(highlightsKey(), initialData);

  queryHarness.qc = qc;
  queryHarness.registered = null;
  queryHarness.state = {
    data: initialData,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => undefined),
  };

  actionsMock.loadMeetingHighlights.mockReset();
  actionsMock.removeMeetingHighlight.mockReset();

  copyOrShareHarness.fn.mockReset();
  if (copyOrShareHarness.realImpl) {
    const impl = copyOrShareHarness.realImpl;
    copyOrShareHarness.fn.mockImplementation((text, sharePort, title) => impl(text, sharePort, title));
  }
}

const H1_TIME = formatHighlightRangeLabel({ startSeconds: 15, endSeconds: 15 });
const H2_TIME = formatHighlightRangeLabel({ startSeconds: 75, endSeconds: 75 });
const COPY_H1_A11Y = t('meetings.detail.highlights.copyA11y', { time: H1_TIME });
const COPY_H2_A11Y = t('meetings.detail.highlights.copyA11y', { time: H2_TIME });
const REMOVE_H1_A11Y = t('meetings.detail.highlights.removeA11y', { time: H1_TIME });
const REMOVE_H2_A11Y = t('meetings.detail.highlights.removeA11y', { time: H2_TIME });

describe('MeetingHighlightsCard hardening (#10147)', () => {
  let activeDriver: ReturnType<typeof createCardDriver> | null = null;

  beforeEach(() => {
    resetHarness();
  });

  afterEach(() => {
    activeDriver?.unmount();
    activeDriver = null;
    queryHarness.qc?.clear();
    vi.useRealTimers();
  });

  it('clears copiedId, timers, feedback, busy flags, and alert guard via session.subscribe on every invalidation transition', async () => {
    const scenarios: Array<{ name: string; mutate: () => void }> = [
      {
        name: 'signed-out',
        mutate: () => {
          runtimeHarness.sessionState = { status: 'signed-out', notice: null };
        },
      },
      {
        name: 'locked',
        mutate: () => {
          runtimeHarness.sessionState = { status: 'locked', serverUrl: SERVER };
        },
      },
      {
        name: 'readOnly offline',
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
        name: 'serverUrl switch',
        mutate: () => {
          runtimeHarness.sessionState = {
            status: 'active',
            serverUrl: OTHER_SERVER,
            orgSlug: ORG_A,
          };
        },
      },
      {
        name: 'orgSlug switch',
        mutate: () => {
          runtimeHarness.sessionState = {
            status: 'active',
            serverUrl: SERVER,
            orgSlug: ORG_B,
          };
        },
      },
      {
        name: 'boundUserId switch',
        mutate: () => {
          runtimeHarness.boundUserId = USER_2;
        },
      },
      {
        name: 'meetingsCache epoch bump',
        mutate: () => {
          runtimeHarness.epoch += 1;
        },
      },
    ];

    vi.useFakeTimers();

    for (const scenario of scenarios) {
      resetHarness();
      const setQueryDataSpy = vi.spyOn(queryHarness.qc, 'setQueryData');
      const invalidateQueriesSpy = vi.spyOn(queryHarness.qc, 'invalidateQueries');
      const onScopeRevoked = vi.fn();
      const onMeetingNotFound = vi.fn();
      const driver = createCardDriver();
      activeDriver = driver;
      const sharePort = makeSharePort();
      const props = makeProps({ sharePort, onScopeRevoked, onMeetingNotFound });
      let tree = driver.render(props);

      // Part 1: Copy H1 so copiedId + 2s timer + feedback are active; verify unrelated session ping keeps them
      (findSecondaryButtonByA11y(tree, COPY_H1_A11Y)!.props['onPress'] as () => void)();
      tree = await driver.settle();
      expect(
        findSecondaryButtonByA11y(tree, COPY_H1_A11Y)?.props['label'],
        `${scenario.name}: copied label shown`,
      ).toBe(t('meetings.detail.highlights.copied'));
      expect(
        findBodyText(tree, t('meetings.detail.highlights.copiedSuccess')),
        `${scenario.name}: copied feedback shown`,
      ).toBe(true);

      // Matching session notification must NOT wipe state
      runtimeHarness.emitSessionChange();
      tree = driver.flushDirty();
      expect(
        findSecondaryButtonByA11y(tree, COPY_H1_A11Y)?.props['label'],
        `${scenario.name}: matching ping preserves copiedId`,
      ).toBe(t('meetings.detail.highlights.copied'));

      // Open a Remove Alert so alertOpenRef is active right before the transition
      (findSecondaryButtonByA11y(tree, REMOVE_H1_A11Y)!.props['onPress'] as () => void)();
      const alertsBeforeTransition = alertHarness.calls.length;
      expect(alertsBeforeTransition, `${scenario.name}: alert opened`).toBe(1);

      // Now emit invalidation transition -> must immediately wipe copiedId, timer, feedback, and alertOpenRef
      // Non-epoch transitions also fail closed to null until an active bound session returns (#11049).
      scenario.mutate();
      runtimeHarness.emitSessionChange();
      tree = driver.flushDirty();
      if (scenario.name === 'meetingsCache epoch bump') {
        expect(
          findSecondaryButtonByA11y(tree, COPY_H1_A11Y)?.props['label'],
          `${scenario.name}: copiedId cleared`,
        ).toBe(t('meetings.detail.highlights.copy'));
        expect(
          findBodyText(tree, t('meetings.detail.highlights.copiedSuccess')),
          `${scenario.name}: feedback cleared`,
        ).toBe(false);
      } else {
        expect(tree, `${scenario.name}: fails closed to null`).toBeNull();
      }

      // Part 2: Restore active session, confirm copiedId/feedback stayed cleared and Remove opens a fresh Alert
      // (proving alertOpenRef was cleared), start an in-flight remove, then emit transition -> busy cleared & late result dropped
      runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
      runtimeHarness.boundUserId = USER_1;
      tree = driver.render(props);
      expect(
        findSecondaryButtonByA11y(tree, COPY_H1_A11Y)?.props['label'],
        `${scenario.name}: copiedId cleared after restore`,
      ).toBe(t('meetings.detail.highlights.copy'));
      expect(
        findBodyText(tree, t('meetings.detail.highlights.copiedSuccess')),
        `${scenario.name}: feedback cleared after restore`,
      ).toBe(false);

      const inFlightRemove = createDeferred<{
        ok: true;
        value: { meetingId: string; highlightId: string };
      }>();
      actionsMock.removeMeetingHighlight.mockReturnValueOnce(inFlightRemove.promise);

      (findSecondaryButtonByA11y(tree, REMOVE_H1_A11Y)!.props['onPress'] as () => void)();
      expect(alertHarness.calls.length, `${scenario.name}: fresh alert after reset`).toBe(
        alertsBeforeTransition + 1,
      );
      const openedAlert = alertHarness.calls[alertHarness.calls.length - 1]!;
      openedAlert.buttons.find((b) => b.style === 'destructive')!.onPress!();
      tree = driver.flushDirty();
      expect(
        findSecondaryButtonByA11y(tree, REMOVE_H1_A11Y)?.props['busy'],
        `${scenario.name}: removing busy before transition`,
      ).toBe(true);

      setQueryDataSpy.mockClear();
      invalidateQueriesSpy.mockClear();

      scenario.mutate();
      runtimeHarness.emitSessionChange();
      tree = driver.flushDirty();
      if (scenario.name === 'meetingsCache epoch bump') {
        expect(
          findSecondaryButtonByA11y(tree, REMOVE_H1_A11Y)?.props['busy'],
          `${scenario.name}: removing cleared immediately`,
        ).toBe(false);
        expect(
          findSecondaryButtonByA11y(tree, COPY_H1_A11Y)?.props['disabled'],
          `${scenario.name}: copy re-enabled after reset`,
        ).toBe(false);
      } else {
        expect(tree, `${scenario.name}: fails closed to null during in-flight remove`).toBeNull();
      }

      // Even if session becomes active again on same scope, late settlement of pre-reset remove is ignored
      runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
      runtimeHarness.boundUserId = USER_1;
      tree = driver.render(props);
      expect(
        findSecondaryButtonByA11y(tree, REMOVE_H1_A11Y)?.props['busy'],
        `${scenario.name}: removing cleared after restore`,
      ).toBe(false);
      expect(
        findSecondaryButtonByA11y(tree, COPY_H1_A11Y)?.props['disabled'],
        `${scenario.name}: copy re-enabled after restore`,
      ).toBe(false);
      inFlightRemove.resolve({
        ok: true,
        value: { meetingId: MEETING_1, highlightId: HIGHLIGHT_1 },
      });
      tree = await driver.settle();

      expect(
        findBodyText(tree, t('meetings.detail.highlights.removedSuccess')),
        `${scenario.name}: late remove feedback ignored`,
      ).toBe(false);
      expect(setQueryDataSpy, `${scenario.name}: late cache write ignored`).not.toHaveBeenCalled();
      expect(
        invalidateQueriesSpy,
        `${scenario.name}: late invalidation ignored`,
      ).not.toHaveBeenCalled();

      // Advance fake timers past 2s to verify cleared timer produces no stray state updates
      vi.advanceTimersByTime(2500);
      driver.flushDirty();
      expect(onScopeRevoked).not.toHaveBeenCalled();
      expect(onMeetingNotFound).not.toHaveBeenCalled();

      driver.unmount();
      activeDriver = null;
      queryHarness.qc.clear();
    }
  });

  it('prevents stacked duplicate remove Alerts, recovers from Cancel/onDismiss/throw, blocks stale alerts, and reads fresh latestRef props', async () => {
    const driver = createCardDriver();
    activeDriver = driver;
    const baseProps = makeProps({ isRecorder: true, role: 'member' });

    let tree = driver.render(baseProps);
    const removeBtn1 = findSecondaryButtonByA11y(tree, REMOVE_H1_A11Y);
    const removeBtn2 = findSecondaryButtonByA11y(tree, REMOVE_H2_A11Y);
    expect(removeBtn1).toBeDefined();
    expect(removeBtn2).toBeDefined();

    // 1. Rapid double-tap (same highlight AND another highlight) opens at most ONE Alert with cancelable onDismiss,
    // and Copy is blocked while the confirmation Alert is open
    (removeBtn1!.props['onPress'] as () => void)();
    (removeBtn1!.props['onPress'] as () => void)();
    (removeBtn2!.props['onPress'] as () => void)();
    expect(alertHarness.calls).toHaveLength(1);
    expect(alertHarness.calls[0]?.options?.cancelable).toBe(true);
    expect(alertHarness.calls[0]?.options?.onDismiss).toBeTypeOf('function');
    (findSecondaryButtonByA11y(tree, COPY_H1_A11Y)!.props['onPress'] as () => void)();
    expect(copyOrShareHarness.fn).not.toHaveBeenCalled();

    // 2. Cancel releases alertOpenRef -> next tap opens a new Alert
    alertHarness.calls[0]!.buttons.find((b) => b.style === 'cancel')!.onPress!();
    (removeBtn1!.props['onPress'] as () => void)();
    expect(alertHarness.calls).toHaveLength(2);

    // 3. Android options.onDismiss releases alertOpenRef -> next tap opens a new Alert
    alertHarness.calls[1]!.options?.onDismiss?.();
    (removeBtn1!.props['onPress'] as () => void)();
    expect(alertHarness.calls).toHaveLength(3);

    // 4. Synchronous Alert.alert throw releases alertOpenRef so subsequent tap still works
    alertHarness.calls[2]!.options?.onDismiss?.();
    alertHarness.throwNext = true;
    (removeBtn1!.props['onPress'] as () => void)();
    expect(alertHarness.calls).toHaveLength(3);
    (removeBtn1!.props['onPress'] as () => void)();
    expect(alertHarness.calls).toHaveLength(4);
    alertHarness.calls[3]!.options?.onDismiss?.();

    // 5a. Stale alert's onDismiss from prior scope cannot release a newer alert's guard
    (removeBtn1!.props['onPress'] as () => void)();
    const staleAlertForDismiss = alertHarness.calls[alertHarness.calls.length - 1]!;
    driver.render({ ...baseProps, meetingId: MEETING_2 });
    tree = driver.render(baseProps);
    (findSecondaryButtonByA11y(tree, REMOVE_H1_A11Y)!.props['onPress'] as () => void)();
    const countWithNewAlert = alertHarness.calls.length;
    const newScopeAlert = alertHarness.calls[countWithNewAlert - 1]!;

    staleAlertForDismiss.options?.onDismiss?.();
    (findSecondaryButtonByA11y(tree, REMOVE_H1_A11Y)!.props['onPress'] as () => void)();
    expect(alertHarness.calls).toHaveLength(countWithNewAlert);
    newScopeAlert.options?.onDismiss?.();

    // 5b. Stale alert's destructive confirm is blocked by alertSeqRef even after returning to same scope
    (findSecondaryButtonByA11y(tree, REMOVE_H1_A11Y)!.props['onPress'] as () => void)();
    const staleAlertForConfirm = alertHarness.calls[alertHarness.calls.length - 1]!;
    driver.render({ ...baseProps, meetingId: MEETING_2 });
    tree = driver.render(baseProps);
    staleAlertForConfirm.buttons.find((b) => b.style === 'destructive')!.onPress!();
    await driver.settle();
    expect(actionsMock.removeMeetingHighlight).not.toHaveBeenCalled();

    // 6. While Alert is open, invalidating live props or session blocks destructive confirm
    const invalidationCases: Array<{
      name: string;
      buttonA11y: string;
      mutate: () => void;
      restore: () => void;
    }> = [
      {
        name: 'isReadOnly flips true',
        buttonA11y: REMOVE_H1_A11Y,
        mutate: () => {
          driver.render({ ...baseProps, isReadOnly: true });
        },
        restore: () => {
          driver.render(baseProps);
        },
      },
      {
        name: 'role downgrades to viewer',
        buttonA11y: REMOVE_H1_A11Y,
        mutate: () => {
          driver.render({ ...baseProps, role: 'viewer' });
        },
        restore: () => {
          driver.render(baseProps);
        },
      },
      {
        name: 'isRecorder flips false for another member highlight',
        buttonA11y: REMOVE_H2_A11Y,
        mutate: () => {
          driver.render({ ...baseProps, isRecorder: false });
        },
        restore: () => {
          driver.render(baseProps);
        },
      },
      {
        name: 'hasLiveDetail flips false',
        buttonA11y: REMOVE_H1_A11Y,
        mutate: () => {
          driver.render({ ...baseProps, hasLiveDetail: false });
        },
        restore: () => {
          driver.render(baseProps);
        },
      },
      {
        name: 'hasTranscript flips false',
        buttonA11y: REMOVE_H1_A11Y,
        mutate: () => {
          driver.render({ ...baseProps, hasTranscript: false });
        },
        restore: () => {
          driver.render(baseProps);
        },
      },
      {
        name: 'session switches boundUserId mid-alert',
        buttonA11y: REMOVE_H1_A11Y,
        mutate: () => {
          runtimeHarness.boundUserId = USER_2;
          runtimeHarness.emitSessionChange();
        },
        restore: () => {
          runtimeHarness.boundUserId = USER_1;
        },
      },
    ];

    for (const tc of invalidationCases) {
      tree = driver.render(baseProps);
      (findSecondaryButtonByA11y(tree, tc.buttonA11y)!.props['onPress'] as () => void)();
      const opened = alertHarness.calls[alertHarness.calls.length - 1]!;
      tc.mutate();
      opened.buttons.find((b) => b.style === 'destructive')!.onPress!();
      await driver.settle();
      expect(actionsMock.removeMeetingHighlight, `${tc.name}: blocked remove`).not.toHaveBeenCalled();
      tc.restore();
    }

    // 7. While Alert is open on same scope, role updates -> confirm invokes LATEST handler with fresh role
    tree = driver.render({ ...baseProps, isRecorder: true, role: 'member' });
    (findSecondaryButtonByA11y(tree, REMOVE_H1_A11Y)!.props['onPress'] as () => void)();
    const liveAlert = alertHarness.calls[alertHarness.calls.length - 1]!;

    driver.render({ ...baseProps, isRecorder: true, role: 'admin' });
    actionsMock.removeMeetingHighlight.mockResolvedValueOnce({
      ok: true,
      value: { meetingId: MEETING_1, highlightId: HIGHLIGHT_1 },
    });
    liveAlert.buttons.find((b) => b.style === 'destructive')!.onPress!();
    await driver.settle();

    expect(actionsMock.removeMeetingHighlight).toHaveBeenCalledTimes(1);
    expect(actionsMock.removeMeetingHighlight.mock.calls[0]?.[1]).toEqual({
      meetingId: MEETING_1,
      highlightId: HIGHLIGHT_1,
      role: 'admin',
      isRecorder: true,
      mine: true,
    });
  });

  it('serializes Copy/Share taps, guards stale 2s timers and A->B->A copy races, and catches unexpected rejections', async () => {
    vi.useFakeTimers();

    const copy1Deferred = createDeferred<boolean>();
    const copyText = vi.fn<SharePort['copyText']>().mockReturnValueOnce(copy1Deferred.promise);
    const shareText = vi.fn<SharePort['shareText']>(async () => 'shared');
    const sharePort = makeSharePort({ copyText, shareText });

    const driver = createCardDriver();
    activeDriver = driver;
    const propsM1 = makeProps({ meetingId: MEETING_1, sharePort });
    const propsM2 = makeProps({ meetingId: MEETING_2, sharePort });

    let tree = driver.render(propsM1);

    // 1. Rapid double-tap on Copy (same highlight and second highlight) invokes sharePort once & disables Copy/Remove
    const copyBtn1 = findSecondaryButtonByA11y(tree, COPY_H1_A11Y)!;
    const copyBtn2 = findSecondaryButtonByA11y(tree, COPY_H2_A11Y)!;
    (copyBtn1.props['onPress'] as () => void)();
    (copyBtn1.props['onPress'] as () => void)();
    (copyBtn2.props['onPress'] as () => void)();
    tree = driver.flushDirty();

    expect(copyText).toHaveBeenCalledTimes(1);
    expect(findSecondaryButtonByA11y(tree, COPY_H1_A11Y)?.props['busy']).toBe(true);
    expect(findSecondaryButtonByA11y(tree, COPY_H1_A11Y)?.props['disabled']).toBe(true);
    expect(findSecondaryButtonByA11y(tree, COPY_H2_A11Y)?.props['disabled']).toBe(true);
    expect(findSecondaryButtonByA11y(tree, REMOVE_H1_A11Y)?.props['disabled']).toBe(true);

    // Resolve copy 1 -> sets copiedId, feedback, and 2s reset timer
    copy1Deferred.resolve(true);
    tree = await driver.settle();
    expect(findSecondaryButtonByA11y(tree, COPY_H1_A11Y)?.props['busy']).toBe(false);
    expect(findSecondaryButtonByA11y(tree, COPY_H1_A11Y)?.props['disabled']).toBe(false);
    expect(findSecondaryButtonByA11y(tree, COPY_H1_A11Y)?.props['label']).toBe(
      t('meetings.detail.highlights.copied'),
    );
    expect(findBodyText(tree, t('meetings.detail.highlights.copiedSuccess'))).toBe(true);

    // 2. At t=1000ms, copy H2 succeeds -> H1's old timer at t=2000ms MUST NOT clear H2's copiedId; H2 clears at t=3000ms
    vi.advanceTimersByTime(1000);
    copyText.mockResolvedValueOnce(true);
    (findSecondaryButtonByA11y(tree, COPY_H2_A11Y)!.props['onPress'] as () => void)();
    tree = await driver.settle();
    expect(findSecondaryButtonByA11y(tree, COPY_H1_A11Y)?.props['label']).toBe(
      t('meetings.detail.highlights.copy'),
    );
    expect(findSecondaryButtonByA11y(tree, COPY_H2_A11Y)?.props['label']).toBe(
      t('meetings.detail.highlights.copied'),
    );

    vi.advanceTimersByTime(1100);
    tree = driver.flushDirty();
    expect(findSecondaryButtonByA11y(tree, COPY_H2_A11Y)?.props['label']).toBe(
      t('meetings.detail.highlights.copied'),
    );

    vi.advanceTimersByTime(1000);
    tree = driver.flushDirty();
    expect(findSecondaryButtonByA11y(tree, COPY_H2_A11Y)?.props['label']).toBe(
      t('meetings.detail.highlights.copy'),
    );

    // 3. Starting a new copy that falls back to 'shared' clears prior copiedId cleanly (never stuck)
    copyText.mockResolvedValueOnce(true);
    (findSecondaryButtonByA11y(tree, COPY_H1_A11Y)!.props['onPress'] as () => void)();
    tree = await driver.settle();
    expect(findSecondaryButtonByA11y(tree, COPY_H1_A11Y)?.props['label']).toBe(
      t('meetings.detail.highlights.copied'),
    );

    copyText.mockResolvedValueOnce(false);
    shareText.mockResolvedValueOnce('shared');
    (findSecondaryButtonByA11y(tree, COPY_H2_A11Y)!.props['onPress'] as () => void)();
    tree = await driver.settle();
    expect(findSecondaryButtonByA11y(tree, COPY_H1_A11Y)?.props['label']).toBe(
      t('meetings.detail.highlights.copy'),
    );
    expect(findBodyText(tree, t('meetings.detail.highlights.sharedSuccess'))).toBe(true);

    // 4. Unexpected direct rejection from copyOrShareQuoteText is caught cleanly into danger feedback and releases lock
    copyOrShareHarness.fn.mockRejectedValueOnce(new Error('clipboard-crash'));
    (findSecondaryButtonByA11y(tree, COPY_H1_A11Y)!.props['onPress'] as () => void)();
    tree = await driver.settle();
    expect(findBodyText(tree, t('meetings.detail.transcript.quoteCopyFailed'))).toBe(true);
    expect(findSecondaryButtonByA11y(tree, COPY_H1_A11Y)?.props['busy']).toBe(false);
    expect(findSecondaryButtonByA11y(tree, COPY_H1_A11Y)?.props['disabled']).toBe(false);

    // 5. A -> B -> A same-scope return while copy A1 is in flight: stale A1 settling cannot unlock A2 or clobber state
    const copyA1 = createDeferred<CopyOrShareOutcome>();
    const copyA2 = createDeferred<CopyOrShareOutcome>();
    copyOrShareHarness.fn
      .mockReturnValueOnce(copyA1.promise)
      .mockReturnValueOnce(copyA2.promise);

    (findSecondaryButtonByA11y(tree, COPY_H1_A11Y)!.props['onPress'] as () => void)();
    tree = driver.flushDirty();
    expect(findSecondaryButtonByA11y(tree, COPY_H1_A11Y)?.props['busy']).toBe(true);

    driver.render(propsM2);
    tree = driver.render(propsM1);

    (findSecondaryButtonByA11y(tree, COPY_H2_A11Y)!.props['onPress'] as () => void)();
    tree = driver.flushDirty();
    expect(findSecondaryButtonByA11y(tree, COPY_H2_A11Y)?.props['busy']).toBe(true);

    // Resolve stale copyA1 -> must NOT unlock copyA2 or set H1 copiedId/feedback
    copyA1.resolve('copied');
    tree = await driver.settle();
    expect(findSecondaryButtonByA11y(tree, COPY_H2_A11Y)?.props['busy']).toBe(true);
    expect(findSecondaryButtonByA11y(tree, COPY_H2_A11Y)?.props['disabled']).toBe(true);
    expect(findSecondaryButtonByA11y(tree, COPY_H1_A11Y)?.props['label']).toBe(
      t('meetings.detail.highlights.copy'),
    );

    // Resolve copyA2 -> updates H2 cleanly and unlocks
    copyA2.resolve('copied');
    tree = await driver.settle();
    expect(findSecondaryButtonByA11y(tree, COPY_H2_A11Y)?.props['busy']).toBe(false);
    expect(findSecondaryButtonByA11y(tree, COPY_H2_A11Y)?.props['label']).toBe(
      t('meetings.detail.highlights.copied'),
    );
  });

  it('prevents stale A->B->A remove finally from unlocking newer removal and isolates invalidateQueries rejection', async () => {
    const driver = createCardDriver();
    activeDriver = driver;
    const propsM1 = makeProps({ meetingId: MEETING_1 });
    const propsM2 = makeProps({ meetingId: MEETING_2 });

    let tree = driver.render(propsM1);
    const remove1 = createDeferred<{
      ok: true;
      value: { meetingId: string; highlightId: string };
    }>();
    const remove2 = createDeferred<{
      ok: true;
      value: { meetingId: string; highlightId: string };
    }>();
    actionsMock.removeMeetingHighlight
      .mockReturnValueOnce(remove1.promise)
      .mockReturnValueOnce(remove2.promise);

    // Start remove 1 on M1
    (findSecondaryButtonByA11y(tree, REMOVE_H1_A11Y)!.props['onPress'] as () => void)();
    alertHarness.calls[alertHarness.calls.length - 1]!.buttons
      .find((b) => b.style === 'destructive')!
      .onPress!();
    tree = driver.flushDirty();
    expect(actionsMock.removeMeetingHighlight).toHaveBeenCalledTimes(1);
    expect(findSecondaryButtonByA11y(tree, REMOVE_H1_A11Y)?.props['busy']).toBe(true);

    // Switch scope M1 -> M2 -> M1 while remove 1 is still in flight
    driver.render(propsM2);
    tree = driver.render(propsM1);

    // Start remove 2 on M1
    (findSecondaryButtonByA11y(tree, REMOVE_H2_A11Y)!.props['onPress'] as () => void)();
    alertHarness.calls[alertHarness.calls.length - 1]!.buttons
      .find((b) => b.style === 'destructive')!
      .onPress!();
    tree = driver.flushDirty();
    expect(actionsMock.removeMeetingHighlight).toHaveBeenCalledTimes(2);
    expect(findSecondaryButtonByA11y(tree, REMOVE_H2_A11Y)?.props['busy']).toBe(true);

    const setQueryDataSpy = vi.spyOn(queryHarness.qc, 'setQueryData');
    const invalidateQueriesSpy = vi.spyOn(queryHarness.qc, 'invalidateQueries');

    // Resolve stale remove 1 -> MUST NOT mutate cache, invalidate, show feedback, or unlock remove 2
    remove1.resolve({ ok: true, value: { meetingId: MEETING_1, highlightId: HIGHLIGHT_1 } });
    tree = await driver.settle();

    expect(setQueryDataSpy).not.toHaveBeenCalled();
    expect(invalidateQueriesSpy).not.toHaveBeenCalled();
    expect(findBodyText(tree, t('meetings.detail.highlights.removedSuccess'))).toBe(false);
    expect(findSecondaryButtonByA11y(tree, REMOVE_H2_A11Y)?.props['busy']).toBe(true);
    expect(findSecondaryButtonByA11y(tree, REMOVE_H2_A11Y)?.props['disabled']).toBe(true);
    expect(findSecondaryButtonByA11y(tree, COPY_H1_A11Y)?.props['disabled']).toBe(true);

    // Attempting a 3rd remove while remove 2 is in flight must be blocked by actingRef
    (findSecondaryButtonByA11y(tree, REMOVE_H1_A11Y)!.props['onPress'] as () => void)();
    expect(alertHarness.calls).toHaveLength(2);

    // Resolve remove 2 (even when invalidateQueries rejects) -> updates cache, shows feedback, unlocks cleanly
    invalidateQueriesSpy.mockRejectedValueOnce(new Error('transient-invalidation-error'));
    remove2.resolve({ ok: true, value: { meetingId: MEETING_1, highlightId: HIGHLIGHT_2 } });
    tree = await driver.settle();

    expect(queryHarness.qc.getQueryData<MeetingHighlights>(highlightsKey())?.highlights.map((h) => h.id)).toEqual([
      HIGHLIGHT_1,
    ]);
    expect(invalidateQueriesSpy).toHaveBeenCalledWith({
      queryKey: highlightsKey(),
      exact: true,
    });
    expect(findBodyText(tree, t('meetings.detail.highlights.removedSuccess'))).toBe(true);
    expect(findSecondaryButtonByA11y(tree, REMOVE_H2_A11Y)?.props['busy']).toBe(false);
    expect(findSecondaryButtonByA11y(tree, REMOVE_H2_A11Y)?.props['disabled']).toBe(false);
  });

  it('guards Retry button with busy/disabled while highlightsQuery.isFetching is true and enforces stale-session queryFn', async () => {
    const onScopeRevoked = vi.fn();
    const onMeetingNotFound = vi.fn();
    const driver = createCardDriver();
    activeDriver = driver;
    const props = makeProps({ onScopeRevoked, onMeetingNotFound });

    // 1. queryFn rejects with stale-session when boundUserId switches mid-flight
    const loadDeferred = createDeferred<{ ok: true; value: MeetingHighlights }>();
    actionsMock.loadMeetingHighlights.mockReturnValueOnce(loadDeferred.promise);
    driver.render(props);
    expect(queryHarness.registered).not.toBeNull();

    const queryPromise = queryHarness.registered!.queryFn({ signal: new AbortController().signal });
    runtimeHarness.boundUserId = USER_2;
    loadDeferred.resolve({ ok: true, value: makeHighlightsData() });
    await expect(queryPromise).rejects.toThrow('stale-session');
    runtimeHarness.boundUserId = USER_1;

    // 2. Retry button is busy & disabled while isFetching === true and ignores programmatic presses
    const refetch = vi.fn(async () => undefined);
    queryHarness.state = {
      data: undefined,
      isPending: false,
      isFetching: true,
      isError: true,
      error: new Error('network-failure'),
      refetch,
    };
    let tree = driver.render(props);

    expect(findBodyText(tree, t('meetings.detail.highlights.loadError'))).toBe(true);
    const retryBusy = findSecondaryButtonByLabel(tree, t('meetings.prep.retry'));
    expect(retryBusy?.props['busy']).toBe(true);
    expect(retryBusy?.props['disabled']).toBe(true);
    (retryBusy!.props['onPress'] as () => void)();
    expect(refetch).not.toHaveBeenCalled();

    // 3. Once isFetching === false, Retry button is enabled and invokes refetch once
    queryHarness.state = {
      ...queryHarness.state,
      isFetching: false,
    };
    tree = driver.render(props);
    const retryReady = findSecondaryButtonByLabel(tree, t('meetings.prep.retry'));
    expect(retryReady?.props['busy']).toBe(false);
    expect(retryReady?.props['disabled']).toBe(false);
    (retryReady!.props['onPress'] as () => void)();
    expect(refetch).toHaveBeenCalledTimes(1);

    // 4. Auth and not-found errors invoke onScopeRevoked / onMeetingNotFound once (deduped) and hide card
    const authErr = Object.assign(new Error('auth'), { reason: 'auth' });
    queryHarness.state = {
      ...queryHarness.state,
      error: authErr,
    };
    tree = driver.render(props);
    expect(tree).toBeNull();
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);
    driver.render(props);
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);

    const notFoundErr = Object.assign(new Error('not-found'), { reason: 'not-found' });
    queryHarness.state = {
      ...queryHarness.state,
      error: notFoundErr,
    };
    tree = driver.render(props);
    expect(tree).toBeNull();
    expect(onMeetingNotFound).toHaveBeenCalledTimes(1);
    driver.render(props);
    expect(onMeetingNotFound).toHaveBeenCalledTimes(1);
  });
});
