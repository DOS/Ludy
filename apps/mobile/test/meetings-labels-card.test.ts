// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral and regression tests for Mobile MeetingLabelsCard (#10131):
// session.subscribe cleanup on sign-out/read-only/tenant/epoch transitions, monotonic requestSeqRef
// lock isolation across same-scope returns, Alert.alert double-tap deduplication and fresh latestRef
// closure reads, quick-pick draft preservation, latest-cache optimistic merge, user-scoped list
// invalidation with isolated onRefreshMeeting errors, and stale-session error banner suppression.

import { QueryClient } from '@tanstack/react-query';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { MeetingLabelItem, MeetingListItem } from '../src/screens/meetings/model.ts';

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

interface RegisteredLabelsQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
}

interface MockLabelsQueryState {
  data: MeetingLabelItem[] | undefined;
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
  registered: null as RegisteredLabelsQuery | null,
  state: {
    data: [] as MeetingLabelItem[] | undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => undefined),
  } as MockLabelsQueryState,
}));

const actionsMock = vi.hoisted(() => ({
  loadMeetingLabels: vi.fn(),
  addMeetingLabel: vi.fn(),
  removeMeetingLabel: vi.fn(),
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
  ActivityIndicator: stubComponents.ActivityIndicator,
  Alert: {
    alert: (...args: [string, string, AlertButtonArg[]?, AlertOptionsArg?]) =>
      alertHarness.alert(...args),
  },
  Pressable: stubComponents.Pressable,
  Text: stubComponents.Text,
  TextInput: stubComponents.TextInput,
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
  loadMeetingLabels: (...args: unknown[]) => actionsMock.loadMeetingLabels(...args),
  addMeetingLabel: (...args: unknown[]) => actionsMock.addMeetingLabel(...args),
  removeMeetingLabel: (...args: unknown[]) => actionsMock.removeMeetingLabel(...args),
}));

const { MeetingLabelsCard } = await import('../src/screens/meetings/MeetingLabelsCard.tsx');

type CardProps = Parameters<typeof MeetingLabelsCard>[0];

const t = createTranslator('vi');
const SERVER = 'https://api.example.test';
const OTHER_SERVER = 'https://other.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const LABEL_1 = '00000000-0000-4000-8000-000000000801';
const LABEL_2 = '00000000-0000-4000-8000-000000000802';
const LABEL_3 = '00000000-0000-4000-8000-000000000803';

function labelsKey(
  meetingId = MEETING_1,
  userId: string | null = USER_1,
  orgSlug = ORG_A,
  serverUrl = SERVER,
) {
  return ['meetings', 'labels', serverUrl, orgSlug, userId ?? '', meetingId] as const;
}

function makeMeetingListItem(id: string, title: string, labels: string[] = []): MeetingListItem {
  return {
    id,
    title,
    language: 'vi',
    visibility: 'attendees',
    status: 'completed',
    recorderUserId: USER_1,
    startedAt: '2026-12-18T08:00:00.000Z',
    endedAt: '2026-12-18T08:30:00.000Z',
    lengthSeconds: 1800,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: null,
    audioRetentionDate: '2027-01-18',
    textRetentionDate: null,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: true,
    platform: null,
    readersCount: 1,
    createdAt: '2026-12-18T07:55:00.000Z',
    updatedAt: '2026-12-18T08:35:00.000Z',
    labels,
  };
}

function makeProps(overrides: Partial<CardProps> = {}): CardProps {
  return {
    meetingId: MEETING_1,
    initialLabels: [],
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'owner',
    isRecorder: true,
    isReadOnly: false,
    isDetailPending: false,
    hasLiveDetail: true,
    onRefreshMeeting: vi.fn(async () => true),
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

function findPressableByA11yLabel(
  node: ReactNode,
  accessibilityLabel: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.Pressable).find(
    (el) => el.props['accessibilityLabel'] === accessibilityLabel,
  );
}

function findTextInput(node: ReactNode): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.TextInput)[0];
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
    const tree = MeetingLabelsCard(props);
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
      throw new Error('MeetingLabelsCard exceeded render convergence limit');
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
  const initialLive: MeetingLabelItem[] = [{ id: LABEL_1, label: 'Khách VIP' }];
  qc.setQueryData<MeetingLabelItem[]>(labelsKey(), initialLive);

  queryHarness.qc = qc;
  queryHarness.registered = null;
  queryHarness.state = {
    data: initialLive,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => undefined),
  };

  actionsMock.loadMeetingLabels.mockReset();
  actionsMock.addMeetingLabel.mockReset();
  actionsMock.removeMeetingLabel.mockReset();
}

describe('MeetingLabelsCard hardening (#10131)', () => {
  let activeDriver: ReturnType<typeof createCardDriver> | null = null;

  beforeEach(() => {
    resetHarness();
  });

  afterEach(() => {
    activeDriver?.unmount();
    activeDriver = null;
    queryHarness.qc?.clear();
  });

  it('clears draftText, feedback, and busy state via session.subscribe and invalidates in-flight mutations on every transition', async () => {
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

    for (const scenario of scenarios) {
      resetHarness();
      // Seed meetings.list so quick-pick chip 'Họp tuần' renders (lets us keep draftText + feedback simultaneously)
      queryHarness.qc.setQueryData(['meetings', 'list', SERVER, ORG_A, USER_1, ''], {
        pages: [
          [
            makeMeetingListItem(MEETING_1, 'M1', ['Khách VIP']),
            makeMeetingListItem(MEETING_2, 'M2', ['Họp tuần']),
          ],
        ],
        pageParams: [null],
      });
      const setQueryDataSpy = vi.spyOn(queryHarness.qc, 'setQueryData');
      const invalidateQueriesSpy = vi.spyOn(queryHarness.qc, 'invalidateQueries');

      const driver = createCardDriver();
      activeDriver = driver;
      const props = makeProps();
      let tree = driver.render(props);

      // Part 1: Have BOTH draftText AND feedback visibly rendered simultaneously before session transition
      (findTextInput(tree)!.props['onChangeText'] as (v: string) => void)('Nhãn nháp');
      tree = driver.flushDirty();
      actionsMock.addMeetingLabel.mockResolvedValueOnce({
        ok: true,
        value: { meetingId: MEETING_1, labelId: LABEL_2, label: 'Họp tuần', created: true },
      });
      const chip = findPressableByA11yLabel(
        tree,
        t('meetings.detail.labels.quickPickA11y', { label: 'Họp tuần' }),
      );
      expect(chip, `${scenario.name}: quick-pick chip present`).toBeDefined();
      (chip!.props['onPress'] as () => void)();
      tree = await driver.settle();

      expect(findTextInput(tree)?.props['value'], `${scenario.name}: draft present`).toBe('Nhãn nháp');
      expect(
        findBodyText(tree, t('meetings.detail.labels.addedSuccess', { label: 'Họp tuần' })),
        `${scenario.name}: feedback present`,
      ).toBe(true);

      // Emit session transition -> must immediately clear BOTH draftText and feedback
      scenario.mutate();
      runtimeHarness.emitSessionChange();
      tree = driver.flushDirty();

      expect(findTextInput(tree)?.props['value'], `${scenario.name}: draft cleared`).toBe('');
      expect(
        findBodyText(tree, t('meetings.detail.labels.addedSuccess', { label: 'Họp tuần' })),
        `${scenario.name}: feedback cleared`,
      ).toBe(false);

      // Part 2: Restore active session, start an in-flight add, emit transition -> busy cleared & late result dropped
      runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
      runtimeHarness.boundUserId = USER_1;
      const inFlightAdd = createDeferred<{
        ok: true;
        value: { meetingId: string; labelId: string; label: string; created: boolean };
      }>();
      actionsMock.addMeetingLabel.mockReturnValueOnce(inFlightAdd.promise);
      (findTextInput(tree)!.props['onChangeText'] as (v: string) => void)('Nhãn đang gửi');
      tree = driver.flushDirty();
      (
        findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.labels.addButton'))!
          .props['onPress'] as () => void
      )();
      tree = driver.flushDirty();
      expect(
        findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.labels.adding'))
          ?.props['busy'],
        `${scenario.name}: adding busy before transition`,
      ).toBe(true);

      setQueryDataSpy.mockClear();
      invalidateQueriesSpy.mockClear();

      scenario.mutate();
      runtimeHarness.emitSessionChange();
      tree = driver.flushDirty();

      expect(findTextInput(tree)?.props['value'], `${scenario.name}: in-flight draft cleared`).toBe('');
      expect(
        findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.labels.addButton'))
          ?.props['busy'],
        `${scenario.name}: adding cleared`,
      ).toBe(false);

      // Even if session becomes active again on same scope, late resolution of pre-reset request is ignored
      runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
      runtimeHarness.boundUserId = USER_1;
      inFlightAdd.resolve({
        ok: true,
        value: { meetingId: MEETING_1, labelId: LABEL_3, label: 'Nhãn đang gửi', created: true },
      });
      tree = await driver.settle();

      expect(
        findBodyText(tree, t('meetings.detail.labels.addedSuccess', { label: 'Nhãn đang gửi' })),
        `${scenario.name}: late feedback ignored`,
      ).toBe(false);
      expect(setQueryDataSpy, `${scenario.name}: late cache write ignored`).not.toHaveBeenCalled();
      expect(
        invalidateQueriesSpy,
        `${scenario.name}: late invalidation ignored`,
      ).not.toHaveBeenCalled();

      driver.unmount();
      activeDriver = null;
      queryHarness.qc.clear();
    }
  });

  it('prevents stale add and remove finally blocks from unlocking newer mutations after same-scope return', async () => {
    const driver = createCardDriver();
    activeDriver = driver;
    const propsM1 = makeProps({ meetingId: MEETING_1 });
    const propsM2 = makeProps({ meetingId: MEETING_2 });

    // --- Part A: Add same-scope return ---
    let tree = driver.render(propsM1);
    const add1 = createDeferred<{
      ok: true;
      value: { meetingId: string; labelId: string; label: string; created: boolean };
    }>();
    const add2 = createDeferred<{
      ok: true;
      value: { meetingId: string; labelId: string; label: string; created: boolean };
    }>();
    actionsMock.addMeetingLabel
      .mockReturnValueOnce(add1.promise)
      .mockReturnValueOnce(add2.promise);

    (findTextInput(tree)!.props['onChangeText'] as (v: string) => void)('Nhãn một');
    tree = driver.flushDirty();
    (
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.labels.addButton'))!
        .props['onPress'] as () => void
    )();
    tree = driver.flushDirty();
    expect(actionsMock.addMeetingLabel).toHaveBeenCalledTimes(1);

    // Switch scope M1 -> M2 -> M1 while add1 is still in flight
    driver.render(propsM2);
    tree = driver.render(propsM1);

    // Start add2 on M1
    (findTextInput(tree)!.props['onChangeText'] as (v: string) => void)('Nhãn hai');
    tree = driver.flushDirty();
    const addBtnM1 = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.detail.labels.addButton'),
    );
    expect(addBtnM1?.props['disabled']).toBe(false);
    (addBtnM1!.props['onPress'] as () => void)();
    tree = driver.flushDirty();
    expect(actionsMock.addMeetingLabel).toHaveBeenCalledTimes(2);

    // Resolve stale add1 -> must NOT clear draftText, write feedback, or unlock add2
    add1.resolve({
      ok: true,
      value: { meetingId: MEETING_1, labelId: LABEL_2, label: 'Nhãn một', created: true },
    });
    tree = await driver.settle();
    expect(findTextInput(tree)?.props['value']).toBe('Nhãn hai');
    expect(
      findBodyText(tree, t('meetings.detail.labels.addedSuccess', { label: 'Nhãn một' })),
    ).toBe(false);
    const stillAddingBtn = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.detail.labels.adding'),
    );
    expect(stillAddingBtn?.props['busy']).toBe(true);
    expect(stillAddingBtn?.props['disabled']).toBe(true);

    // Attempting a 3rd add while add2 is still in flight must be blocked by actingRef
    (stillAddingBtn!.props['onPress'] as () => void)();
    expect(actionsMock.addMeetingLabel).toHaveBeenCalledTimes(2);

    // Resolve add2 -> clears draftText, shows feedback, and unlocks cleanly
    add2.resolve({
      ok: true,
      value: { meetingId: MEETING_1, labelId: LABEL_3, label: 'Nhãn hai', created: true },
    });
    tree = await driver.settle();
    expect(findTextInput(tree)?.props['value']).toBe('');
    expect(
      findBodyText(tree, t('meetings.detail.labels.addedSuccess', { label: 'Nhãn hai' })),
    ).toBe(true);
    expect(
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.labels.addButton'))
        ?.props['busy'],
    ).toBe(false);

    // --- Part B: Remove same-scope return ---
    const remove1 = createDeferred<{ ok: true; value: { meetingId: string; labelId: string } }>();
    const remove2 = createDeferred<{ ok: true; value: { meetingId: string; labelId: string } }>();
    actionsMock.removeMeetingLabel
      .mockReturnValueOnce(remove1.promise)
      .mockReturnValueOnce(remove2.promise);

    const removeA11y = t('meetings.detail.labels.removeA11y', { label: 'Khách VIP' });
    (findPressableByA11yLabel(tree, removeA11y)!.props['onPress'] as () => void)();
    alertHarness.calls[alertHarness.calls.length - 1]!.buttons
      .find((b) => b.style === 'destructive')!
      .onPress!();
    tree = driver.flushDirty();
    expect(actionsMock.removeMeetingLabel).toHaveBeenCalledTimes(1);

    // Switch scope M1 -> M2 -> M1 while remove1 is still in flight
    driver.render(propsM2);
    tree = driver.render(propsM1);

    // Start remove2 on M1
    (findPressableByA11yLabel(tree, removeA11y)!.props['onPress'] as () => void)();
    alertHarness.calls[alertHarness.calls.length - 1]!.buttons
      .find((b) => b.style === 'destructive')!
      .onPress!();
    tree = driver.flushDirty();
    expect(actionsMock.removeMeetingLabel).toHaveBeenCalledTimes(2);

    // Resolve stale remove1 -> must NOT show removedSuccess or unlock remove2
    remove1.resolve({ ok: true, value: { meetingId: MEETING_1, labelId: LABEL_1 } });
    tree = await driver.settle();
    expect(
      findBodyText(tree, t('meetings.detail.labels.removedSuccess', { label: 'Khách VIP' })),
    ).toBe(false);
    const stillRemovingBtn = findPressableByA11yLabel(tree, removeA11y);
    expect(stillRemovingBtn?.props['disabled']).toBe(true);
    expect(
      (stillRemovingBtn?.props['accessibilityState'] as { busy?: boolean } | undefined)?.busy,
    ).toBe(true);

    // Resolve remove2 -> shows removedSuccess and unlocks cleanly
    remove2.resolve({ ok: true, value: { meetingId: MEETING_1, labelId: LABEL_1 } });
    tree = await driver.settle();
    expect(
      findBodyText(tree, t('meetings.detail.labels.removedSuccess', { label: 'Khách VIP' })),
    ).toBe(true);
    expect(findPressableByA11yLabel(tree, removeA11y)?.props['disabled']).toBe(false);
  });

  it('prevents stacked duplicate remove Alerts, recovers from dismiss/cancel/throw, and reads fresh latestRef state on confirm', async () => {
    const driver = createCardDriver();
    activeDriver = driver;
    const baseProps = makeProps({ isRecorder: true, role: 'member' });
    const removeA11y = t('meetings.detail.labels.removeA11y', { label: 'Khách VIP' });

    let tree = driver.render(baseProps);
    const removeBtn = findPressableByA11yLabel(tree, removeA11y);
    expect(removeBtn).toBeDefined();

    // 1. Rapid double-tap opens at most one Alert
    (removeBtn!.props['onPress'] as () => void)();
    (removeBtn!.props['onPress'] as () => void)();
    expect(alertHarness.calls).toHaveLength(1);

    // 2. Cancel releases alertOpenRef -> next tap opens a new Alert
    alertHarness.calls[0]!.buttons.find((b) => b.style === 'cancel')!.onPress!();
    (removeBtn!.props['onPress'] as () => void)();
    expect(alertHarness.calls).toHaveLength(2);

    // 3. options.onDismiss releases alertOpenRef -> next tap opens a new Alert
    alertHarness.calls[1]!.options?.onDismiss?.();
    (removeBtn!.props['onPress'] as () => void)();
    expect(alertHarness.calls).toHaveLength(3);

    // Dismiss the 3rd alert, then simulate Alert.alert throwing synchronously
    alertHarness.calls[2]!.options?.onDismiss?.();
    alertHarness.throwNext = true;
    (removeBtn!.props['onPress'] as () => void)();
    expect(alertHarness.calls).toHaveLength(3);
    // Guard must be released after throw so the next tap succeeds
    (removeBtn!.props['onPress'] as () => void)();
    expect(alertHarness.calls).toHaveLength(4);
    alertHarness.calls[3]!.options?.onDismiss?.();

    // 4a. Stale alert's onDismiss from prior scope cannot release a newer alert's guard
    (removeBtn!.props['onPress'] as () => void)();
    const staleAlertForDismiss = alertHarness.calls[alertHarness.calls.length - 1]!;
    driver.render({ ...baseProps, meetingId: MEETING_2 });
    tree = driver.render(baseProps);
    (findPressableByA11yLabel(tree, removeA11y)!.props['onPress'] as () => void)();
    const countAfterNewAlert = alertHarness.calls.length;
    const newScopeAlert = alertHarness.calls[countAfterNewAlert - 1]!;

    staleAlertForDismiss.options?.onDismiss?.();
    (findPressableByA11yLabel(tree, removeA11y)!.props['onPress'] as () => void)();
    expect(alertHarness.calls).toHaveLength(countAfterNewAlert);
    newScopeAlert.options?.onDismiss?.();

    // 4b. Un-dismissed stale alert's destructive confirm is blocked by alertSeqRef even after returning to same scope
    (findPressableByA11yLabel(tree, removeA11y)!.props['onPress'] as () => void)();
    const staleAlertForConfirm = alertHarness.calls[alertHarness.calls.length - 1]!;
    driver.render({ ...baseProps, meetingId: MEETING_2 });
    tree = driver.render(baseProps);
    staleAlertForConfirm.buttons.find((b) => b.style === 'destructive')!.onPress!();
    await driver.settle();
    expect(actionsMock.removeMeetingLabel).not.toHaveBeenCalled();

    // 5. While Alert is open, invalidating live props/session blocks destructive confirm
    const invalidationCases: Array<{ name: string; mutate: () => void; restore: () => void }> = [
      {
        name: 'isReadOnly flips true',
        mutate: () => {
          driver.render({ ...baseProps, isReadOnly: true });
        },
        restore: () => {
          driver.render(baseProps);
        },
      },
      {
        name: 'canManage drops (isRecorder false)',
        mutate: () => {
          driver.render({ ...baseProps, isRecorder: false });
        },
        restore: () => {
          driver.render(baseProps);
        },
      },
      {
        name: 'hasLiveDetail flips false',
        mutate: () => {
          driver.render({ ...baseProps, hasLiveDetail: false });
        },
        restore: () => {
          driver.render(baseProps);
        },
      },
      {
        name: 'session switches boundUserId mid-alert',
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
      (findPressableByA11yLabel(tree, removeA11y)!.props['onPress'] as () => void)();
      const opened = alertHarness.calls[alertHarness.calls.length - 1]!;
      tc.mutate();
      opened.buttons.find((b) => b.style === 'destructive')!.onPress!();
      await driver.settle();
      expect(actionsMock.removeMeetingLabel, `${tc.name}: blocked remove`).not.toHaveBeenCalled();
      tc.restore();
    }

    // 6. While Alert is open on same scope, role updates -> confirm invokes LATEST handler with fresh role
    tree = driver.render({ ...baseProps, isRecorder: true, role: 'member' });
    (findPressableByA11yLabel(tree, removeA11y)!.props['onPress'] as () => void)();
    const liveAlert = alertHarness.calls[alertHarness.calls.length - 1]!;

    driver.render({ ...baseProps, isRecorder: true, role: 'admin' });
    actionsMock.removeMeetingLabel.mockResolvedValueOnce({
      ok: true,
      value: { meetingId: MEETING_1, labelId: LABEL_1 },
    });
    liveAlert.buttons.find((b) => b.style === 'destructive')!.onPress!();
    await driver.settle();

    expect(actionsMock.removeMeetingLabel).toHaveBeenCalledTimes(1);
    expect(actionsMock.removeMeetingLabel.mock.calls[0]?.[1]).toEqual({
      meetingId: MEETING_1,
      labelId: LABEL_1,
      isRecorder: true,
      role: 'admin',
      confirmed: true,
    });
  });

  it('preserves typed draftText on quick-pick add, merges against latest cache, and clears draftText on input submit/Add', async () => {
    // Seed meetings.list cache for USER_1 so org quick-pick chip 'Họp tuần' renders
    const listQueryKey = ['meetings', 'list', SERVER, ORG_A, USER_1, ''] as const;
    queryHarness.qc.setQueryData(listQueryKey, {
      pages: [
        [
          makeMeetingListItem(MEETING_1, 'M1', ['Khách VIP']),
          makeMeetingListItem(MEETING_2, 'M2', ['Họp tuần']),
        ],
      ],
      pageParams: [null],
    });

    const driver = createCardDriver();
    activeDriver = driver;
    const props = makeProps();
    let tree = driver.render(props);

    // User types a custom draft into the TextInput
    (findTextInput(tree)!.props['onChangeText'] as (v: string) => void)('Dự án Q4');
    tree = driver.flushDirty();
    expect(findTextInput(tree)?.props['value']).toBe('Dự án Q4');

    // Tap quick-pick chip '+ Họp tuần'
    const quickPickDeferred = createDeferred<{
      ok: true;
      value: { meetingId: string; labelId: string; label: string; created: boolean };
    }>();
    actionsMock.addMeetingLabel.mockReturnValueOnce(quickPickDeferred.promise);

    const quickPickChip = findPressableByA11yLabel(
      tree,
      t('meetings.detail.labels.quickPickA11y', { label: 'Họp tuần' }),
    );
    expect(quickPickChip).toBeDefined();
    (quickPickChip!.props['onPress'] as () => void)();
    tree = driver.flushDirty();
    expect(actionsMock.addMeetingLabel).toHaveBeenCalledTimes(1);

    // While addMeetingLabel is in flight, simulate a background cache update adding LABEL_2
    queryHarness.qc.setQueryData<MeetingLabelItem[]>(labelsKey(), [
      { id: LABEL_1, label: 'Khách VIP' },
      { id: LABEL_2, label: 'Ưu tiên' },
    ]);

    // Resolve quick-pick add with LABEL_3
    quickPickDeferred.resolve({
      ok: true,
      value: { meetingId: MEETING_1, labelId: LABEL_3, label: 'Họp tuần', created: true },
    });
    tree = await driver.settle();

    // 1. Typed draftText MUST still be preserved after quick-pick add
    expect(findTextInput(tree)?.props['value']).toBe('Dự án Q4');

    // 2. Cache MUST merge LABEL_3 onto latest [LABEL_1, LABEL_2], NOT stale pre-await [LABEL_1]
    expect(queryHarness.qc.getQueryData<MeetingLabelItem[]>(labelsKey())).toEqual([
      { id: LABEL_1, label: 'Khách VIP' },
      { id: LABEL_2, label: 'Ưu tiên' },
      { id: LABEL_3, label: 'Họp tuần' },
    ]);
    const listAfterQuickPick = queryHarness.qc.getQueryData<{ pages: MeetingListItem[][] }>(
      listQueryKey,
    );
    expect(listAfterQuickPick?.pages[0]?.[0]?.labels).toEqual([
      'Khách VIP',
      'Ưu tiên',
      'Họp tuần',
    ]);

    // 3. Submitting from the Add button clears draftText
    actionsMock.addMeetingLabel.mockResolvedValueOnce({
      ok: true,
      value: {
        meetingId: MEETING_1,
        labelId: '00000000-0000-4000-8000-000000000804',
        label: 'Dự án Q4',
        created: true,
      },
    });
    (
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.labels.addButton'))!
        .props['onPress'] as () => void
    )();
    tree = await driver.settle();
    expect(findTextInput(tree)?.props['value']).toBe('');

    // 4. Submitting via TextInput onSubmitEditing also clears draftText
    (findTextInput(tree)!.props['onChangeText'] as (v: string) => void)('Khách mới');
    tree = driver.flushDirty();
    actionsMock.addMeetingLabel.mockResolvedValueOnce({
      ok: true,
      value: {
        meetingId: MEETING_1,
        labelId: '00000000-0000-4000-8000-000000000805',
        label: 'Khách mới',
        created: true,
      },
    });
    (findTextInput(tree)!.props['onSubmitEditing'] as () => void)();
    tree = await driver.settle();
    expect(findTextInput(tree)?.props['value']).toBe('');
  });

  it('scopes list cache invalidation to userId and isolates onRefreshMeeting rejections and throws', async () => {
    const invalidateQueriesSpy = vi.spyOn(queryHarness.qc, 'invalidateQueries');
    const onRefreshMeeting = vi.fn<() => Promise<boolean>>();
    const driver = createCardDriver();
    activeDriver = driver;
    const props = makeProps({ onRefreshMeeting });
    let tree = driver.render(props);

    // 1. Async rejection from onRefreshMeeting after succeeded add must not reject or leave busy stuck
    onRefreshMeeting.mockRejectedValueOnce(new Error('transient detail refresh failure'));
    actionsMock.addMeetingLabel.mockResolvedValueOnce({
      ok: true,
      value: { meetingId: MEETING_1, labelId: LABEL_2, label: 'Họp tuần', created: true },
    });

    (findTextInput(tree)!.props['onChangeText'] as (v: string) => void)('Họp tuần');
    tree = driver.flushDirty();
    (
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.labels.addButton'))!
        .props['onPress'] as () => void
    )();
    tree = await driver.settle();

    expect(findTextInput(tree)?.props['value']).toBe('');
    expect(
      findBodyText(tree, t('meetings.detail.labels.addedSuccess', { label: 'Họp tuần' })),
    ).toBe(true);
    expect(
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.labels.addButton'))
        ?.props['busy'],
    ).toBe(false);
    expect(onRefreshMeeting).toHaveBeenCalledTimes(1);

    // Verify list invalidation includes userId ('USER_1'), NOT unscoped [serverUrl, orgSlug]
    expect(invalidateQueriesSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'labels', SERVER, ORG_A, USER_1, MEETING_1],
      exact: true,
    });
    expect(invalidateQueriesSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'list', SERVER, ORG_A, USER_1],
    });
    expect(invalidateQueriesSpy).not.toHaveBeenCalledWith({
      queryKey: ['meetings', 'list', SERVER, ORG_A],
    });

    // 2. Synchronous throw from onRefreshMeeting after succeeded remove is also isolated
    onRefreshMeeting.mockImplementationOnce(() => {
      throw new Error('sync refresh error');
    });
    actionsMock.removeMeetingLabel.mockResolvedValueOnce({
      ok: true,
      value: { meetingId: MEETING_1, labelId: LABEL_1 },
    });

    const removeA11y = t('meetings.detail.labels.removeA11y', { label: 'Khách VIP' });
    (findPressableByA11yLabel(tree, removeA11y)!.props['onPress'] as () => void)();
    alertHarness.calls[alertHarness.calls.length - 1]!.buttons
      .find((b) => b.style === 'destructive')!
      .onPress!();
    tree = await driver.settle();

    expect(
      findBodyText(tree, t('meetings.detail.labels.removedSuccess', { label: 'Khách VIP' })),
    ).toBe(true);
    expect(findPressableByA11yLabel(tree, removeA11y)?.props['disabled']).toBe(false);
  });

  it('suppresses false error banner on stale-session query abort while keeping real load errors and Retry busy guard', async () => {
    const onScopeRevoked = vi.fn();
    const onMeetingNotFound = vi.fn();
    const driver = createCardDriver();
    activeDriver = driver;
    const props = makeProps({ onScopeRevoked, onMeetingNotFound });

    // 1. queryFn throws stale-session when boundUserId switches mid-flight
    const loadDeferred = createDeferred<{ ok: true; value: MeetingLabelItem[] }>();
    actionsMock.loadMeetingLabels.mockReturnValueOnce(loadDeferred.promise);
    driver.render(props);
    const registered = queryHarness.registered;
    expect(registered).not.toBeNull();

    const queryPromise = registered!.queryFn({ signal: new AbortController().signal });
    runtimeHarness.boundUserId = USER_2;
    loadDeferred.resolve({ ok: true, value: [{ id: LABEL_1, label: 'Khách VIP' }] });
    await expect(queryPromise).rejects.toThrow('stale-session');

    // 2a. Rendering with stale-session while tenant switched away MUST NOT show banner or refetch
    const staleRefetch = vi.fn(async () => undefined);
    const staleErr = new Error('stale-session');
    queryHarness.state = {
      ...queryHarness.state,
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: staleErr,
      refetch: staleRefetch,
    };
    let tree = driver.render(props);

    expect(findBodyText(tree, t('meetings.detail.labels.loadError'))).toBe(false);
    expect(findBodyText(tree, t('meetings.detail.labels.empty'))).toBe(false);
    expect(
      findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.labels.retry')),
    ).toBeUndefined();
    expect(staleRefetch).not.toHaveBeenCalled();
    expect(onScopeRevoked).not.toHaveBeenCalled();
    expect(onMeetingNotFound).not.toHaveBeenCalled();

    // 2b. When stale-session lands while scope is still active (e.g. same-scope epoch bump),
    // card stays banner-free and auto-refetches once (deduped across re-renders) to recover
    runtimeHarness.boundUserId = USER_1;
    const sameScopeStaleErr = new Error('stale-session');
    queryHarness.state = {
      ...queryHarness.state,
      error: sameScopeStaleErr,
    };
    tree = driver.render(props);
    expect(findBodyText(tree, t('meetings.detail.labels.loadError'))).toBe(false);
    expect(staleRefetch).toHaveBeenCalledTimes(1);

    // Re-rendering with the same stale-session error does not loop refetch
    driver.render(props);
    expect(staleRefetch).toHaveBeenCalledTimes(1);

    // 3. A genuine non-stale error DOES render the danger banner and Retry button with busy guard
    const refetch = vi.fn(async () => undefined);
    queryHarness.state = {
      ...queryHarness.state,
      data: undefined,
      isPending: false,
      isFetching: true,
      isError: true,
      error: new Error('unexpected-failure'),
      refetch,
    };
    tree = driver.render(props);

    expect(findBodyText(tree, t('meetings.detail.labels.loadError'))).toBe(true);
    const retryBusy = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.labels.retry'),
    );
    expect(retryBusy?.props['busy']).toBe(true);
    expect(retryBusy?.props['disabled']).toBe(true);
    (retryBusy!.props['onPress'] as () => void)();
    expect(refetch).not.toHaveBeenCalled();

    queryHarness.state = {
      ...queryHarness.state,
      isFetching: false,
    };
    tree = driver.render(props);
    const retryReady = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.labels.retry'),
    );
    expect(retryReady?.props['busy']).toBe(false);
    expect(retryReady?.props['disabled']).toBe(false);
    (retryReady!.props['onPress'] as () => void)();
    expect(refetch).toHaveBeenCalledTimes(1);
  });
});
