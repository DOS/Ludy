// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for Mobile MeetingLabelsCard (#11023): fail-closed userId binding, fenced
// onKernelError reports, synchronous Retry lock, in-handler limit/duplicate guards, sanitized
// display labels, deduplicated initialLabels, bounded quick-pick scan and accessibility props.
// The hook/runtime harness mirrors meetings-labels-card.test.ts so the card runs without a renderer.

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
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const LABEL_1 = '00000000-0000-4000-8000-000000000801';
const LABEL_2 = '00000000-0000-4000-8000-000000000802';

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

const {
  sanitizeDisplayMeetingLabel,
  dedupeInitialMeetingLabels,
  isBoundToMeetingUser,
  MEETING_LABELS_QUICK_PICK_SCAN_MAX,
  MEETING_LABEL_DISPLAY_CODE_POINTS_MAX,
} = await import('../src/screens/meetings/MeetingLabelsCard.tsx');

function findTextByChild(node: ReactNode, text: string) {
  return findElementsByType(node, stubComponents.Text).find((el) => el.props['children'] === text);
}

describe('MeetingLabelsCard pure helpers (#11023)', () => {
  it('sanitizeDisplayMeetingLabel strips controls, bidi, zero-width and lone surrogates, NFC-normalizes and collapses whitespace', () => {
    expect(sanitizeDisplayMeetingLabel('‮gnp.exe')).toBe('gnp.exe');
    expect(sanitizeDisplayMeetingLabel('Kh​ách⁦ VIP⁩')).toBe('Khách VIP');
    expect(sanitizeDisplayMeetingLabel('A\u0000B\u0085C\u009FD')).toBe('AB CD');
    expect(sanitizeDisplayMeetingLabel('x\uD800y\uDC00z')).toBe('xyz');
    expect(sanitizeDisplayMeetingLabel('😀 ok')).toBe('😀 ok');
    expect(sanitizeDisplayMeetingLabel('Café')).toBe('Café');
    expect(sanitizeDisplayMeetingLabel('  Họp \n\t tuần  ')).toBe('Họp tuần');
    expect(sanitizeDisplayMeetingLabel('﻿‎')).toBe('');
    expect(sanitizeDisplayMeetingLabel(null)).toBe('');
    expect(sanitizeDisplayMeetingLabel(42)).toBe('');
    const long = '😀'.repeat(MEETING_LABEL_DISPLAY_CODE_POINTS_MAX + 10);
    const capped = sanitizeDisplayMeetingLabel(long);
    expect(Array.from(capped)).toHaveLength(MEETING_LABEL_DISPLAY_CODE_POINTS_MAX);
    expect(/[\uD800-\uDBFF]$/.test(capped)).toBe(false);
  });

  it('dedupeInitialMeetingLabels dedupes case-insensitively after NFC, drops empties and caps at the contract max', () => {
    expect(
      dedupeInitialMeetingLabels(['Café', 'CAFÉ', ' ', 'Khách VIP', 'khách vip', 'A', 'B', 'C', 'D']),
    ).toEqual(['Café', 'Khách VIP', 'A', 'B', 'C']);
    expect(dedupeInitialMeetingLabels(undefined)).toEqual([]);
    expect(dedupeInitialMeetingLabels([1, null, '‮'] as unknown[])).toEqual([]);
  });

  it('isBoundToMeetingUser fails closed on missing userId or unbound session', () => {
    expect(isBoundToMeetingUser(USER_1, USER_1)).toBe(true);
    expect(isBoundToMeetingUser(USER_1, null)).toBe(false);
    expect(isBoundToMeetingUser(null, null)).toBe(false);
    expect(isBoundToMeetingUser(null, USER_1)).toBe(false);
    expect(isBoundToMeetingUser('   ', '   ')).toBe(false);
    expect(isBoundToMeetingUser(USER_1, USER_2)).toBe(false);
  });
});

describe('MeetingLabelsCard hardening (#11023)', () => {
  let activeDriver: ReturnType<typeof createCardDriver> | null = null;

  beforeEach(() => {
    resetHarness();
  });

  afterEach(() => {
    activeDriver?.unmount();
    activeDriver = null;
    queryHarness.qc?.clear();
  });

  function seedQuickPick(labels: string[], userId: string = USER_1) {
    queryHarness.qc.setQueryData(['meetings', 'list', SERVER, ORG_A, userId, ''], {
      pages: [[makeMeetingListItem(MEETING_2, 'M2', labels)]],
      pageParams: [null],
    });
  }

  it('disables the labels query, spinner, and quick-pick reads when userId is missing or blank even if boundUserId is also null', () => {
    seedQuickPick(['Họp tuần'], '');
    runtimeHarness.boundUserId = null;
    queryHarness.state = { ...queryHarness.state, data: undefined, isPending: true };
    const driver = createCardDriver();
    activeDriver = driver;
    let tree = driver.render(makeProps({ userId: null }));
    expect(queryHarness.registered?.enabled).toBe(false);
    expect(findElementsByType(tree, stubComponents.ActivityIndicator)).toHaveLength(0);
    expect(
      findPressableByA11yLabel(tree, t('meetings.detail.labels.quickPickA11y', { label: 'Họp tuần' })),
    ).toBeUndefined();

    // Whitespace-only userId must also fail closed even if session boundUserId matches whitespace.
    runtimeHarness.boundUserId = '   ';
    tree = driver.render(makeProps({ userId: '   ' }));
    expect(queryHarness.registered?.enabled).toBe(false);
    expect(findElementsByType(tree, stubComponents.ActivityIndicator)).toHaveLength(0);
  });

  it('hides quick-picks and refuses to add a label when the session has no bound user (fail closed)', async () => {
    seedQuickPick(['Họp tuần']);
    const driver = createCardDriver();
    activeDriver = driver;

    // 1. Render while bound to capture a live chip handler, then drop boundUserId before pressing.
    let tree = driver.render(makeProps());
    const chip = findPressableByA11yLabel(
      tree,
      t('meetings.detail.labels.quickPickA11y', { label: 'Họp tuần' }),
    );
    expect(chip).toBeDefined();
    runtimeHarness.boundUserId = null;
    (chip!.props['onPress'] as () => void)();
    await driver.settle();
    expect(actionsMock.addMeetingLabel).not.toHaveBeenCalled();

    // 2. Re-rendering without a bound user hides quick-pick chips and disables the query.
    tree = driver.render(makeProps());
    expect(queryHarness.registered?.enabled).toBe(false);
    expect(
      findPressableByA11yLabel(tree, t('meetings.detail.labels.quickPickA11y', { label: 'Họp tuần' })),
    ).toBeUndefined();
  });

  it('reports kernel errors only while the same tenant scope, epoch and request are current', async () => {
    seedQuickPick(['Họp tuần', 'Ưu tiên']);
    const deferred = createDeferred<unknown>();
    let reporter: ((err: unknown) => void) | undefined;
    actionsMock.addMeetingLabel.mockImplementationOnce((deps: { onKernelError: (e: unknown) => void }) => {
      reporter = deps.onKernelError;
      return deferred.promise;
    });
    const driver = createCardDriver();
    activeDriver = driver;
    const tree = driver.render(makeProps());
    (
      findPressableByA11yLabel(tree, t('meetings.detail.labels.quickPickA11y', { label: 'Họp tuần' }))!
        .props['onPress'] as () => void
    )();
    expect(reporter).toBeDefined();

    reporter!(new Error('same-scope'));
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    runtimeHarness.boundUserId = USER_2;
    reporter!(new Error('other-user'));
    runtimeHarness.boundUserId = USER_1;
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    reporter!(new Error('other-org'));
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    runtimeHarness.epoch += 1;
    reporter!(new Error('new-epoch'));
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    deferred.resolve({ ok: false, reason: 'network' });
    await driver.settle();
  });

  it('fences the labels query kernel error reporter to the scope and AbortSignal that started it', async () => {
    let reporter: ((err: unknown) => void) | undefined;
    actionsMock.loadMeetingLabels.mockImplementationOnce(async (deps: { onKernelError: (e: unknown) => void }) => {
      reporter = deps.onKernelError;
      return { ok: true, value: [] };
    });
    const driver = createCardDriver();
    activeDriver = driver;
    driver.render(makeProps());
    const controller = new AbortController();
    await queryHarness.registered!.queryFn({ signal: controller.signal });
    runtimeHarness.boundUserId = USER_2;
    reporter!(new Error('late'));
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
    runtimeHarness.boundUserId = USER_1;
    reporter!(new Error('current'));
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
    controller.abort();
    reporter!(new Error('aborted'));
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
  });

  it('locks Retry synchronously so rapid taps start one refetch', async () => {
    const pending = createDeferred<undefined>();
    const refetch = vi.fn(() => pending.promise);
    queryHarness.state = {
      ...queryHarness.state,
      data: undefined,
      isError: true,
      isFetching: false,
      error: new Error('unexpected-failure'),
      refetch,
    };
    const driver = createCardDriver();
    activeDriver = driver;
    const tree = driver.render(makeProps());
    const retry = findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.labels.retry'));
    const press = retry!.props['onPress'] as () => void;
    press();
    press();
    press();
    expect(refetch).toHaveBeenCalledTimes(1);
    pending.resolve(undefined);
    await driver.settle();
    press();
    expect(refetch).toHaveBeenCalledTimes(2);
  });

  it('enforces the label limit and duplicate check inside handleAddLabel against the latest cache', async () => {
    seedQuickPick(['Họp tuần', 'Ưu tiên']);
    const driver = createCardDriver();
    activeDriver = driver;
    let tree = driver.render(makeProps());

    // Cache moved on after render: 'Họp tuần' was added elsewhere.
    queryHarness.qc.setQueryData<MeetingLabelItem[]>(labelsKey(), [
      { id: LABEL_1, label: 'Khách VIP' },
      { id: LABEL_2, label: 'HỌP TUẦN' },
    ]);
    (
      findPressableByA11yLabel(tree, t('meetings.detail.labels.quickPickA11y', { label: 'Họp tuần' }))!
        .props['onPress'] as () => void
    )();
    tree = await driver.settle();
    expect(actionsMock.addMeetingLabel).not.toHaveBeenCalled();
    expect(findBodyText(tree, t('meetings.detail.labels.duplicateNotice', { label: 'Họp tuần' }))).toBe(
      true,
    );

    // Cache filled to the max after render.
    queryHarness.qc.setQueryData<MeetingLabelItem[]>(
      labelsKey(),
      ['a', 'b', 'c', 'd', 'e'].map((label, idx) => ({ id: `id-${idx}`, label })),
    );
    (
      findPressableByA11yLabel(tree, t('meetings.detail.labels.quickPickA11y', { label: 'Ưu tiên' }))!
        .props['onPress'] as () => void
    )();
    tree = await driver.settle();
    expect(actionsMock.addMeetingLabel).not.toHaveBeenCalled();
    expect(findBodyText(tree, t('meetings.detail.labels.fullHint', { max: '5' }))).toBe(true);
  });

  it('skips cache writes and invalidations when the scope changes before the mutation settles', async () => {
    seedQuickPick(['Họp tuần']);
    const deferred = createDeferred<unknown>();
    actionsMock.addMeetingLabel.mockReturnValueOnce(deferred.promise);
    const driver = createCardDriver();
    activeDriver = driver;
    const tree = driver.render(makeProps());
    (
      findPressableByA11yLabel(tree, t('meetings.detail.labels.quickPickA11y', { label: 'Họp tuần' }))!
        .props['onPress'] as () => void
    )();
    const invalidate = vi.spyOn(queryHarness.qc, 'invalidateQueries');
    runtimeHarness.epoch += 1;
    deferred.resolve({
      ok: true,
      value: { meetingId: MEETING_1, labelId: LABEL_2, label: 'Họp tuần', created: true },
    });
    await driver.settle();
    expect(invalidate).not.toHaveBeenCalled();
    expect(queryHarness.qc.getQueryData<MeetingLabelItem[]>(labelsKey())).toEqual([
      { id: LABEL_1, label: 'Khách VIP' },
    ]);
  });

  it('renders sanitized chips, deduplicated cached labels, sanitized alert bodies and a11y props', () => {
    queryHarness.state = {
      ...queryHarness.state,
      data: [{ id: LABEL_1, label: '‮Khách​ VIP' }],
    };
    const driver = createCardDriver();
    activeDriver = driver;
    let tree = driver.render(makeProps());
    expect(findTextByChild(tree, 'Khách VIP')).toBeDefined();

    const removeBtn = findPressableByA11yLabel(
      tree,
      t('meetings.detail.labels.removeA11y', { label: 'Khách VIP' }),
    );
    expect(removeBtn).toBeDefined();
    expect(removeBtn!.props['style']).toMatchObject({ minHeight: 44, minWidth: 44 });
    const glyph = findTextByChild(tree, '×');
    expect(glyph?.props['accessible']).toBe(false);
    expect(glyph?.props['importantForAccessibility']).toBe('no');

    (removeBtn!.props['onPress'] as () => void)();
    expect(alertHarness.calls[0]?.message).toBe(
      t('meetings.detail.labels.removeConfirmBody', { label: 'Khách VIP' }),
    );

    const input = findTextInput(tree);
    expect(typeof input?.props['accessibilityHint']).toBe('string');
    expect(input?.props['accessibilityState']).toEqual({ disabled: false });

    // Offline cached labels: deduplicated after NFC, case-insensitively.
    resetHarness();
    queryHarness.state = { ...queryHarness.state, data: undefined, isPending: true };
    const driver2 = createCardDriver();
    activeDriver = driver2;
    tree = driver2.render(
      makeProps({ isReadOnly: true, initialLabels: ['Café', 'CAFÉ', 'Khách VIP'] }),
    );
    const badges = findElementsByType(tree, stubComponents.Badge).map((el) => el.props['label']);
    expect(badges.filter((label) => label === 'Café')).toHaveLength(1);
    expect(badges).toContain('Khách VIP');
  });

  it('caps the quick-pick scan at MEETING_LABELS_QUICK_PICK_SCAN_MAX cached meetings', () => {
    const items: MeetingListItem[] = [];
    for (let i = 0; i < MEETING_LABELS_QUICK_PICK_SCAN_MAX + 50; i += 1) {
      const id = `00000000-0000-4000-8000-${String(100000000000 + i)}`;
      items.push(makeMeetingListItem(id, `M${i}`, i >= MEETING_LABELS_QUICK_PICK_SCAN_MAX ? ['Ngoài tầm'] : []));
    }
    queryHarness.qc.setQueryData(['meetings', 'list', SERVER, ORG_A, USER_1, ''], {
      pages: [items],
      pageParams: [null],
    });
    const driver = createCardDriver();
    activeDriver = driver;
    const tree = driver.render(makeProps());
    expect(
      findPressableByA11yLabel(tree, t('meetings.detail.labels.quickPickA11y', { label: 'Ngoài tầm' })),
    ).toBeUndefined();
  });

  it('preserves raw contract-valid label values on quick-pick submit while sanitizing display text', async () => {
    // (#11635) cleanMeetingLabelText now collapses Unicode space separators like U+202F to ASCII
    // space (matching contract cleanLabelText), while emoji variation selectors (U+FE0F) remain
    // valid in labels and are stripped only by sanitizeMeetingLabelDisplay.
    const rawVariationLabel = 'Dự án \u2764\ufe0f A';
    const sanitizedDisplay = 'Dự án \u2764 A';
    seedQuickPick([rawVariationLabel]);
    actionsMock.addMeetingLabel.mockResolvedValueOnce({
      ok: true,
      value: { meetingId: MEETING_1, labelId: LABEL_2, label: rawVariationLabel, created: true },
    });
    const driver = createCardDriver();
    activeDriver = driver;
    const tree = driver.render(makeProps());

    const chip = findPressableByA11yLabel(
      tree,
      t('meetings.detail.labels.quickPickA11y', { label: sanitizedDisplay }),
    );
    expect(chip).toBeDefined();
    expect(findTextByChild(tree, `+ ${sanitizedDisplay}`)).toBeDefined();

    (chip!.props['onPress'] as () => void)();
    await driver.settle();
    expect(actionsMock.addMeetingLabel).toHaveBeenCalledTimes(1);
    expect(actionsMock.addMeetingLabel.mock.calls[0]?.[1]).toMatchObject({
      meetingId: MEETING_1,
      label: rawVariationLabel,
    });
  });
});
