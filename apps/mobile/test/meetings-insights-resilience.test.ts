// SPDX-License-Identifier: AGPL-3.0-only
// Resilience tests for mobile MeetingInsightsView (#10030):
// (1) synchronous double-tap locks across all five async handlers before React re-renders,
// (2) scope-change and session-invalidation lock resets without cross-scope unlocks,
// (3) auth scope revocation on addMeetingTrackerTerm and removeMeetingTrackerTerm,
// (4) native share / clipboard rejection and sync-throw recovery without unhandled rejections,
// (5) rate-limit wait hint (retryAfterSeconds) preservation and mobile source guardrails.

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import type { SharePort } from '../src/platform/share.ts';
import {
  sanitizeMeetingLoadWeek,
  sanitizeMeetingTrackerTerms,
  sanitizeMeetingTrackerWeek,
  type MeetingLoadWeek,
  type MeetingTrackerAlertState,
  type MeetingTrackerTermsResult,
  type MeetingTrackerWeek,
  type OrgMemberSummary,
} from '../src/screens/meetings/model.ts';
import { SERVER } from './helpers.ts';

interface EffectRecord {
  deps: readonly unknown[] | undefined;
  cleanup: (() => void) | void;
}

interface PendingEffect {
  idx: number;
  effect: () => void | (() => void);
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
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

const hookDriver = vi.hoisted(() => ({
  inTargetComponent: false,
  states: [] as unknown[],
  stateCursor: 0,
  refs: [] as Array<{ current: unknown }>,
  refCursor: 0,
  memos: [] as MemoRecord[],
  memoCursor: 0,
  effects: [] as EffectRecord[],
  effectCursor: 0,
  pendingEffects: [] as PendingEffect[],
}));

const queryState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  errors: new Map<string, Error & { reason?: string; retryAfterSeconds?: number | null }>(),
}));

const runtimeMock = vi.hoisted(() => ({
  cacheEpoch: 1,
  clearScope: vi.fn(
    async (_scope: { serverUrl: string; orgSlug: string; userId: string | null }) => undefined,
  ),
  reportKernelError: vi.fn(async (_err: unknown) => undefined),
  sessionListeners: new Set<() => void>(),
  sessionState: {
    status: 'active' as 'active' | 'signed-out',
    readOnly: false,
    serverUrl: 'https://api.example.test',
    orgSlug: 'org-alpha',
  },
  boundUserId: '00000000-0000-4000-8000-000000000101' as string | null,
  client: null as unknown as LudyClient,
}));

vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Pressable: 'Pressable',
  RefreshControl: 'RefreshControl',
  ScrollView: 'ScrollView',
  Share: { share: vi.fn(async () => ({ action: 'sharedAction' })) },
  StyleSheet: { create: <T,>(styles: T): T => styles },
  Text: 'Text',
  TextInput: 'TextInput',
  View: 'View',
  useColorScheme: () => 'light',
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: (<S,>(initialState?: S | (() => S)) => {
      if (!hookDriver.inTargetComponent) return actual.useState(initialState as S);
      const idx = hookDriver.stateCursor++;
      if (idx >= hookDriver.states.length) {
        hookDriver.states.push(
          typeof initialState === 'function' ? (initialState as () => S)() : initialState,
        );
      }
      const setState = (action: S | ((prev: S) => S)) => {
        const prev = hookDriver.states[idx] as S;
        hookDriver.states[idx] =
          typeof action === 'function' ? (action as (p: S) => S)(prev) : action;
      };
      return [hookDriver.states[idx] as S, setState];
    }) as typeof actual.useState,
    useRef: (<T,>(initialValue?: T) => {
      if (!hookDriver.inTargetComponent) return actual.useRef(initialValue as T);
      const idx = hookDriver.refCursor++;
      if (idx >= hookDriver.refs.length) {
        hookDriver.refs.push({ current: initialValue });
      }
      return hookDriver.refs[idx] as { current: T };
    }) as unknown as typeof actual.useRef,
    useMemo: (<T,>(factory: () => T, deps: readonly unknown[]) => {
      if (!hookDriver.inTargetComponent) return actual.useMemo(factory, deps);
      const idx = hookDriver.memoCursor++;
      const existing = hookDriver.memos[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        const value = factory();
        hookDriver.memos[idx] = { deps, value };
        return value;
      }
      return existing.value as T;
    }) as typeof actual.useMemo,
    useEffect: ((effect: () => void | (() => void), deps?: readonly unknown[]) => {
      if (!hookDriver.inTargetComponent) {
        actual.useEffect(effect, deps);
        return;
      }
      const idx = hookDriver.effectCursor++;
      hookDriver.pendingEffects.push({ idx, effect, deps });
    }) as typeof actual.useEffect,
  };
});

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useQueryClient: (() => queryState.qc) as typeof actual.useQueryClient,
    useQuery: ((options: { queryKey: readonly unknown[] }) => {
      if (!hookDriver.inTargetComponent) {
        return actual.useQuery(options as Parameters<typeof actual.useQuery>[0]);
      }
      const data = queryState.qc.getQueryData(options.queryKey);
      const error = queryState.errors.get(JSON.stringify(options.queryKey)) ?? null;
      return {
        data,
        error,
        isPending: false,
        isError: error !== null,
        isFetching: false,
        refetch: vi.fn(async () => ({ data })),
      };
    }) as unknown as typeof actual.useQuery,
  };
});

vi.mock('../src/runtime.ts', async () => {
  const { createTranslator } = await import('../src/i18n.ts');
  const translator = createTranslator('vi');
  return {
    clientFor: () => runtimeMock.client,
    meetingsCache: {
      epoch: () => runtimeMock.cacheEpoch,
      clearScope: (scope: { serverUrl: string; orgSlug: string; userId: string | null }) =>
        runtimeMock.clearScope(scope),
    },
    session: {
      subscribe: (listener: () => void) => {
        runtimeMock.sessionListeners.add(listener);
        return () => {
          runtimeMock.sessionListeners.delete(listener);
        };
      },
      state: () => runtimeMock.sessionState,
      boundUserId: () => runtimeMock.boundUserId,
      reportKernelError: (err: unknown) => runtimeMock.reportKernelError(err),
    },
    t: translator,
  };
});

import {
  MeetingInsightsView,
  type MeetingInsightsViewProps,
} from '../src/screens/meetings/MeetingInsightsView.tsx';
import { Banner, CheckboxRow, PrimaryButton, SecondaryButton } from '../src/ui/parts.tsx';

const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const TERM_1 = '00000000-0000-4000-8000-000000000401';
const TERM_2 = '00000000-0000-4000-8000-000000000402';
const SERIES_1 = '00000000-0000-4000-8000-000000000501';

const ORG_MEMBERS: OrgMemberSummary[] = [
  { userId: USER_1, displayName: 'Minh An', email: 'an@example.com', role: 'owner' },
];

function makeTrackerWeek(): MeetingTrackerWeek {
  return sanitizeMeetingTrackerWeek({
    weekStart: '2026-12-14',
    weekEnd: '2026-12-20',
    tracked: 1,
    meetings: 2,
    cut: false,
    terms: [
      {
        id: TERM_1,
        term: 'Chiết khấu',
        count: 3,
        meetings: [{ meetingId: MEETING_1, title: 'Họp báo giá Q4', count: 3 }],
        moreMeetings: 0,
      },
    ],
  });
}

function makeTrackedTerms(): MeetingTrackerTermsResult {
  return sanitizeMeetingTrackerTerms({
    terms: [{ id: TERM_1, term: 'Chiết khấu' }],
  });
}

function makeLoadWeek(): MeetingLoadWeek {
  return sanitizeMeetingLoadWeek({
    weeksBack: 0,
    weekStart: '2026-12-14',
    weekEnd: '2026-12-20',
    meetings: 4,
    personMinutes: 180,
    members: [{ userId: USER_1, meetings: 4, minutes: 180 }],
    series: [
      {
        seriesId: SERIES_1,
        latestMeetingId: MEETING_1,
        title: 'Giao ban tuần',
        meetings: 4,
        averageMinutes: 45,
        soloMeetings: 2,
        withMinutes: 1,
        openItems: [4, 2],
        signals: ['few_people'],
      },
    ],
    seriesCut: false,
  });
}

function makeAlertState(on = false): MeetingTrackerAlertState {
  return { on };
}

function seedOrgQueries(qc: QueryClient, orgSlug: string, alertOn = false): void {
  qc.setQueryData(['meetings', 'tracker-week', SERVER, orgSlug, USER_1, 0], makeTrackerWeek());
  qc.setQueryData(['meetings', 'tracker-list', SERVER, orgSlug, USER_1], makeTrackedTerms());
  qc.setQueryData(
    ['meetings', 'tracker-alert', SERVER, orgSlug, USER_1],
    makeAlertState(alertOn),
  );
  qc.setQueryData(['meetings', 'load-week', SERVER, orgSlug, USER_1, 0], makeLoadWeek());
  qc.setQueryData(['meetings', 'insights-members', SERVER, orgSlug, USER_1], ORG_MEMBERS);
}

function unmountDriver(): void {
  for (const rec of hookDriver.effects) {
    if (typeof rec.cleanup === 'function') rec.cleanup();
  }
  hookDriver.states = [];
  hookDriver.stateCursor = 0;
  hookDriver.refs = [];
  hookDriver.refCursor = 0;
  hookDriver.memos = [];
  hookDriver.memoCursor = 0;
  hookDriver.effects = [];
  hookDriver.effectCursor = 0;
  hookDriver.pendingEffects = [];
  hookDriver.inTargetComponent = false;
}

function renderInsights(props: MeetingInsightsViewProps): ReactNode {
  hookDriver.stateCursor = 0;
  hookDriver.refCursor = 0;
  hookDriver.memoCursor = 0;
  hookDriver.effectCursor = 0;
  hookDriver.pendingEffects = [];
  hookDriver.inTargetComponent = true;
  let tree: ReactNode;
  try {
    tree = MeetingInsightsView(props);
  } finally {
    hookDriver.inTargetComponent = false;
  }
  for (const item of hookDriver.pendingEffects) {
    const prev = hookDriver.effects[item.idx];
    if (!prev || depsChanged(prev.deps, item.deps)) {
      if (typeof prev?.cleanup === 'function') prev.cleanup();
      const cleanup = item.effect();
      hookDriver.effects[item.idx] = { deps: item.deps, cleanup };
    }
  }
  return tree;
}

function walkElements(
  node: ReactNode,
  visit: (el: ReactElement<Record<string, unknown>>) => void,
): void {
  if (Array.isArray(node)) {
    for (const child of node) walkElements(child, visit);
    return;
  }
  if (!isValidElement(node)) return;
  const el = node as ReactElement<Record<string, unknown>>;
  visit(el);
  if ('children' in el.props) {
    walkElements(el.props.children as ReactNode, visit);
  }
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement(node)) {
    const props = node.props as Record<string, unknown>;
    return 'children' in props ? extractText(props.children as ReactNode) : '';
  }
  return '';
}

function findElement(
  tree: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> {
  let found: ReactElement<Record<string, unknown>> | null = null;
  walkElements(tree, (el) => {
    if (!found && predicate(el)) found = el;
  });
  if (!found) {
    throw new Error('Expected matching React element in MeetingInsightsView tree');
  }
  return found;
}

function findBannerTexts(tree: ReactNode, tone?: 'info' | 'warn' | 'danger'): string[] {
  const texts: string[] = [];
  walkElements(tree, (el) => {
    if (el.type === Banner && (tone === undefined || el.props.tone === tone)) {
      texts.push(extractText(el));
    }
  });
  return texts;
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

function makeMockClient(overrides: {
  add?: (input: unknown) => Promise<unknown>;
  remove?: (input: unknown) => Promise<unknown>;
  alertSet?: (input: unknown) => Promise<unknown>;
} = {}) {
  const add = vi.fn(overrides.add ?? (async () => ({ termId: TERM_2 })));
  const remove = vi.fn(overrides.remove ?? (async () => ({ termId: TERM_1 })));
  const alertSet = vi.fn(overrides.alertSet ?? (async () => ({ on: true })));
  const client = {
    meetings: {
      tracker: {
        add,
        remove,
        alertSet,
      },
    },
  } as unknown as LudyClient;
  return { client, add, remove, alertSet };
}

function baseProps(overrides: Partial<MeetingInsightsViewProps> = {}): MeetingInsightsViewProps {
  return {
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'owner',
    locale: 'vi',
    isReadOnly: false,
    isActiveTab: true,
    headerContent: null,
    onOpenMeeting: vi.fn(),
    onScopeRevoked: vi.fn(),
    ...overrides,
  };
}

describe('MeetingInsightsView resilience (#10030)', () => {
  beforeEach(() => {
    unmountDriver();
    queryState.qc = new QueryClient();
    queryState.errors.clear();
    seedOrgQueries(queryState.qc, ORG_A);
    seedOrgQueries(queryState.qc, ORG_B);
    runtimeMock.cacheEpoch = 1;
    runtimeMock.clearScope.mockClear();
    runtimeMock.reportKernelError.mockClear();
    runtimeMock.sessionListeners.clear();
    runtimeMock.sessionState = {
      status: 'active',
      readOnly: false,
      serverUrl: SERVER,
      orgSlug: ORG_A,
    };
    runtimeMock.boundUserId = USER_1;
  });

  afterEach(() => {
    unmountDriver();
  });

  it('guards handleAddTerm against rapid double-taps before re-render and releases the lock after completion', async () => {
    const firstCall = createDeferred<{ termId: string }>();
    let calls = 0;
    const mock = makeMockClient({
      add: () => {
        calls += 1;
        return calls === 1 ? firstCall.promise : Promise.resolve({ termId: TERM_2 });
      },
    });
    runtimeMock.client = mock.client;
    const invalidateSpy = vi.spyOn(queryState.qc, 'invalidateQueries');
    const props = baseProps();

    let tree = renderInsights(props);
    const input = findElement(
      tree,
      (el) =>
        el.type === 'TextInput' &&
        el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.addLabel'],
    );
    (input.props.onChangeText as (v: string) => void)('Đối thủ X');
    tree = renderInsights(props);

    const addBtn = findElement(
      tree,
      (el) =>
        el.type === PrimaryButton &&
        el.props.label === MESSAGES.vi['meetings.insights.trackers.addButton'],
    );
    const onPress = addBtn.props.onPress as () => void;

    // Rapid double-tap on the same pre-rerender closure: only one RPC must fire.
    onPress();
    onPress();
    expect(mock.add).toHaveBeenCalledTimes(1);

    firstCall.resolve({ termId: TERM_2 });
    await flushAsync();

    tree = renderInsights(props);
    expect(findBannerTexts(tree, 'info')).toContain(
      MESSAGES.vi['meetings.insights.trackers.added'].replace('{term}', 'Đối thủ X'),
    );
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'tracker-list', SERVER, ORG_A, USER_1],
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'tracker-week', SERVER, ORG_A, USER_1],
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'tracker-hits', SERVER, ORG_A, USER_1],
    });

    // Lock is released in finally: a subsequent submission works normally.
    const inputAfter = findElement(
      tree,
      (el) =>
        el.type === 'TextInput' &&
        el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.addLabel'],
    );
    (inputAfter.props.onChangeText as (v: string) => void)('Đối thủ Y');
    tree = renderInsights(props);
    const addBtnAfter = findElement(
      tree,
      (el) =>
        el.type === PrimaryButton &&
        el.props.label === MESSAGES.vi['meetings.insights.trackers.addButton'],
    );
    (addBtnAfter.props.onPress as () => void)();
    await flushAsync();
    expect(mock.add).toHaveBeenCalledTimes(2);
  });

  it('guards handleRemoveTerm against rapid double-taps and blocks simultaneous add + remove before re-render', async () => {
    const removeDeferred = createDeferred<{ termId: string }>();
    const mock = makeMockClient({
      remove: () => removeDeferred.promise,
    });
    runtimeMock.client = mock.client;
    const props = baseProps();

    let tree = renderInsights(props);
    const input = findElement(
      tree,
      (el) =>
        el.type === 'TextInput' &&
        el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.addLabel'],
    );
    (input.props.onChangeText as (v: string) => void)('Hợp đồng mới');
    tree = renderInsights(props);

    const removeBtn = findElement(
      tree,
      (el) =>
        el.type === SecondaryButton &&
        el.props.label === MESSAGES.vi['meetings.insights.trackers.removeShort'],
    );
    const addBtn = findElement(
      tree,
      (el) =>
        el.type === PrimaryButton &&
        el.props.label === MESSAGES.vi['meetings.insights.trackers.addButton'],
    );

    const pressRemove = removeBtn.props.onPress as () => void;
    const pressAdd = addBtn.props.onPress as () => void;

    // Rapid double-tap on remove plus concurrent tap on add share termActionInFlightRef.
    pressRemove();
    pressRemove();
    pressAdd();
    expect(mock.remove).toHaveBeenCalledTimes(1);
    expect(mock.add).toHaveBeenCalledTimes(0);

    removeDeferred.resolve({ termId: TERM_1 });
    await flushAsync();

    tree = renderInsights(props);
    expect(findBannerTexts(tree, 'info')).toContain(
      MESSAGES.vi['meetings.insights.trackers.removed'].replace('{term}', 'Chiết khấu'),
    );
  });

  it('guards handleToggleAlert against rapid double-taps before re-render', async () => {
    const alertDeferred = createDeferred<{ on: boolean }>();
    const mock = makeMockClient({
      alertSet: () => alertDeferred.promise,
    });
    runtimeMock.client = mock.client;
    const props = baseProps();

    let tree = renderInsights(props);
    const checkbox = findElement(tree, (el) => el.type === CheckboxRow);
    const onToggle = checkbox.props.onToggle as () => void;

    onToggle();
    onToggle();
    expect(mock.alertSet).toHaveBeenCalledTimes(1);
    expect(mock.alertSet).toHaveBeenCalledWith({ on: true, language: 'vi' });

    alertDeferred.resolve({ on: true });
    await flushAsync();

    tree = renderInsights(props);
    expect(findBannerTexts(tree, 'info')).toContain(MESSAGES.vi['meetings.insights.alert.savedOn']);
    expect(
      queryState.qc.getQueryData<MeetingTrackerAlertState>([
        'meetings',
        'tracker-alert',
        SERVER,
        ORG_A,
        USER_1,
      ]),
    ).toEqual({ on: true });
  });

  it('guards handleCopyOrShareTrackerReport and handleCopyOrShareLoadSummary against rapid double-taps', async () => {
    const trackerShareDeferred = createDeferred<'shared' | 'dismissed' | 'unavailable'>();
    const loadShareDeferred = createDeferred<'shared' | 'dismissed' | 'unavailable'>();
    const shareText = vi.fn((input: { title?: string; message: string }) =>
      input.title === MESSAGES.vi['meetings.insights.trackers.reportTitle']
        ? trackerShareDeferred.promise
        : loadShareDeferred.promise,
    );
    const sharePort: SharePort = {
      copyText: vi.fn(async () => true),
      shareText,
    };
    const mock = makeMockClient();
    runtimeMock.client = mock.client;
    const props = baseProps({ sharePort });

    let tree = renderInsights(props);
    const shareTrackerBtn = findElement(
      tree,
      (el) =>
        el.type === SecondaryButton &&
        el.props.label === MESSAGES.vi['meetings.insights.trackers.shareReport'],
    );
    const shareLoadBtn = findElement(
      tree,
      (el) =>
        el.type === SecondaryButton &&
        el.props.label === MESSAGES.vi['meetings.insights.load.shareSummary'],
    );

    const pressTrackerShare = shareTrackerBtn.props.onPress as () => void;
    const pressLoadShare = shareLoadBtn.props.onPress as () => void;

    // Double-tap both share buttons before re-render: each fires only once independently.
    pressTrackerShare();
    pressTrackerShare();
    pressLoadShare();
    pressLoadShare();
    expect(shareText).toHaveBeenCalledTimes(2);

    trackerShareDeferred.resolve('shared');
    loadShareDeferred.resolve('shared');
    await flushAsync();

    tree = renderInsights(props);
    const infoBanners = findBannerTexts(tree, 'info');
    expect(infoBanners).toContain(MESSAGES.vi['meetings.insights.trackers.reportShared']);
    expect(infoBanners).toContain(MESSAGES.vi['meetings.insights.load.summaryShared']);
  });

  it('resets locks on scope switch and session invalidation without allowing stale completions to unlock new operations', async () => {
    const orgADeferred = createDeferred<{ termId: string }>();
    const orgBDeferred = createDeferred<{ termId: string }>();
    let callCount = 0;
    const mock = makeMockClient({
      add: () => {
        callCount += 1;
        return callCount === 1 ? orgADeferred.promise : orgBDeferred.promise;
      },
    });
    runtimeMock.client = mock.client;

    const propsA = baseProps({ orgSlug: ORG_A });
    let tree = renderInsights(propsA);
    const inputA = findElement(
      tree,
      (el) =>
        el.type === 'TextInput' &&
        el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.addLabel'],
    );
    (inputA.props.onChangeText as (v: string) => void)('Từ khóa A');
    tree = renderInsights(propsA);
    const addBtnA = findElement(
      tree,
      (el) =>
        el.type === PrimaryButton &&
        el.props.label === MESSAGES.vi['meetings.insights.trackers.addButton'],
    );
    (addBtnA.props.onPress as () => void)();
    expect(mock.add).toHaveBeenCalledTimes(1);

    // Switch scope to ORG_B while ORG_A's request is still pending.
    runtimeMock.sessionState = {
      status: 'active',
      readOnly: false,
      serverUrl: SERVER,
      orgSlug: ORG_B,
    };
    const propsB = baseProps({ orgSlug: ORG_B });
    renderInsights(propsB);
    tree = renderInsights(propsB);

    const inputB = findElement(
      tree,
      (el) =>
        el.type === 'TextInput' &&
        el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.addLabel'],
    );
    (inputB.props.onChangeText as (v: string) => void)('Từ khóa B');
    tree = renderInsights(propsB);
    const addBtnB = findElement(
      tree,
      (el) =>
        el.type === PrimaryButton &&
        el.props.label === MESSAGES.vi['meetings.insights.trackers.addButton'],
    );
    const pressAddB = addBtnB.props.onPress as () => void;
    pressAddB();
    expect(mock.add).toHaveBeenCalledTimes(2);

    // Stale ORG_A completion must NOT clear ORG_B's active lock or leak ORG_A feedback.
    orgADeferred.resolve({ termId: TERM_2 });
    await flushAsync();
    pressAddB();
    expect(mock.add).toHaveBeenCalledTimes(2);

    // Session invalidation (e.g. offline transition) clears active locks cleanly.
    runtimeMock.sessionState = {
      status: 'active',
      readOnly: true,
      serverUrl: SERVER,
      orgSlug: ORG_B,
    };
    for (const listener of runtimeMock.sessionListeners) listener();
    runtimeMock.sessionState = {
      status: 'active',
      readOnly: false,
      serverUrl: SERVER,
      orgSlug: ORG_B,
    };
    pressAddB();
    expect(mock.add).toHaveBeenCalledTimes(3);

    orgBDeferred.resolve({ termId: TERM_2 });
    await flushAsync();
  });

  it('triggers auth scope revocation and clears tenant queries on addMeetingTrackerTerm auth error', async () => {
    const authErr = Object.assign(new Error('Forbidden'), { status: 403, code: 'FORBIDDEN' });
    const mock = makeMockClient({
      add: async () => {
        throw authErr;
      },
    });
    runtimeMock.client = mock.client;
    const onScopeRevoked = vi.fn();
    const props = baseProps({ onScopeRevoked });

    let tree = renderInsights(props);
    const input = findElement(
      tree,
      (el) =>
        el.type === 'TextInput' &&
        el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.addLabel'],
    );
    (input.props.onChangeText as (v: string) => void)('Báo giá mới');
    tree = renderInsights(props);

    const addBtn = findElement(
      tree,
      (el) =>
        el.type === PrimaryButton &&
        el.props.label === MESSAGES.vi['meetings.insights.trackers.addButton'],
    );
    (addBtn.props.onPress as () => void)();
    await flushAsync();

    expect(onScopeRevoked).toHaveBeenCalledWith('auth');
    expect(runtimeMock.clearScope).toHaveBeenCalledWith({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
    });
    expect(
      queryState.qc.getQueryData(['meetings', 'tracker-list', SERVER, ORG_A, USER_1]),
    ).toBeUndefined();
    expect(
      queryState.qc.getQueryData(['meetings', 'tracker-week', SERVER, ORG_A, USER_1, 0]),
    ).toBeUndefined();
    // Other org's cache remains untouched.
    expect(
      queryState.qc.getQueryData(['meetings', 'tracker-list', SERVER, ORG_B, USER_1]),
    ).toBeDefined();

    tree = renderInsights(props);
    // Returning immediately after triggerScopeRevocation avoids re-setting danger feedback after clearing (#11577).
    expect(findBannerTexts(tree, 'danger')).toEqual([]);
  });

  it('triggers auth scope revocation and clears tenant queries on removeMeetingTrackerTerm auth error', async () => {
    const authErr = Object.assign(new Error('Unauthorized'), {
      status: 401,
      code: 'UNAUTHORIZED',
    });
    const mock = makeMockClient({
      remove: async () => {
        throw authErr;
      },
    });
    runtimeMock.client = mock.client;
    const onScopeRevoked = vi.fn();
    const props = baseProps({ onScopeRevoked });

    let tree = renderInsights(props);
    const removeBtn = findElement(
      tree,
      (el) =>
        el.type === SecondaryButton &&
        el.props.label === MESSAGES.vi['meetings.insights.trackers.removeShort'],
    );
    (removeBtn.props.onPress as () => void)();
    await flushAsync();

    expect(onScopeRevoked).toHaveBeenCalledWith('auth');
    expect(runtimeMock.clearScope).toHaveBeenCalledWith({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
    });
    expect(
      queryState.qc.getQueryData(['meetings', 'tracker-list', SERVER, ORG_A, USER_1]),
    ).toBeUndefined();
    expect(
      queryState.qc.getQueryData(['meetings', 'load-week', SERVER, ORG_A, USER_1, 0]),
    ).toBeUndefined();
    expect(
      queryState.qc.getQueryData(['meetings', 'tracker-list', SERVER, ORG_B, USER_1]),
    ).toBeDefined();

    tree = renderInsights(props);
    // Returning immediately after triggerScopeRevocation avoids re-setting danger feedback after clearing (#11577).
    expect(findBannerTexts(tree, 'danger')).toEqual([]);
  });

  it('recovers from rejected and synchronously thrown native share errors without unhandled rejections', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      let shouldThrow = true;
      let syncThrow = false;
      const sharePort: SharePort = {
        copyText: vi.fn(async (_text: string) => {
          throw new Error('Clipboard crashed');
        }),
        shareText: vi.fn(
          (_input: { title?: string; message: string }): Promise<'shared' | 'dismissed' | 'unavailable'> => {
            if (syncThrow) {
              throw new Error('Sync share crash');
            }
            if (shouldThrow) {
              return Promise.reject(new Error('Native share sheet failed'));
            }
            return Promise.resolve('shared' as const);
          },
        ),
      };
      const mock = makeMockClient();
      runtimeMock.client = mock.client;
      const props = baseProps({ sharePort });

      let tree = renderInsights(props);
      const shareTrackerBtn = findElement(
        tree,
        (el) =>
          el.type === SecondaryButton &&
          el.props.label === MESSAGES.vi['meetings.insights.trackers.shareReport'],
      );
      const shareLoadBtn = findElement(
        tree,
        (el) =>
          el.type === SecondaryButton &&
          el.props.label === MESSAGES.vi['meetings.insights.load.shareSummary'],
      );

      // Async rejection path on both share handlers.
      (shareTrackerBtn.props.onPress as () => void)();
      (shareLoadBtn.props.onPress as () => void)();
      await flushAsync();

      expect(unhandled).toEqual([]);
      tree = renderInsights(props);
      const dangerBanners = findBannerTexts(tree, 'danger');
      expect(dangerBanners).toContain(MESSAGES.vi['meetings.insights.trackers.reportUnavailable']);
      expect(dangerBanners).toContain(MESSAGES.vi['meetings.insights.load.summaryUnavailable']);

      // Sync throw path on share and copy fallback path also recover cleanly and release locks.
      syncThrow = true;
      const syncShareTrackerBtn = findElement(
        tree,
        (el) =>
          el.type === SecondaryButton &&
          el.props.label === MESSAGES.vi['meetings.insights.trackers.shareReport'],
      );
      (syncShareTrackerBtn.props.onPress as () => void)();
      await flushAsync();
      expect(unhandled).toEqual([]);

      const copyTrackerBtn = findElement(
        tree,
        (el) =>
          el.type === SecondaryButton &&
          el.props.label === MESSAGES.vi['meetings.insights.trackers.copyReport'],
      );
      (copyTrackerBtn.props.onPress as () => void)();
      await flushAsync();
      expect(unhandled).toEqual([]);

      // Retry succeeds once sharePort recovers (proving both busy flags and ref locks reset).
      syncThrow = false;
      shouldThrow = false;
      tree = renderInsights(props);
      const retryTrackerBtn = findElement(
        tree,
        (el) =>
          el.type === SecondaryButton &&
          el.props.label === MESSAGES.vi['meetings.insights.trackers.shareReport'],
      );
      const retryLoadBtn = findElement(
        tree,
        (el) =>
          el.type === SecondaryButton &&
          el.props.label === MESSAGES.vi['meetings.insights.load.shareSummary'],
      );
      (retryTrackerBtn.props.onPress as () => void)();
      (retryLoadBtn.props.onPress as () => void)();
      await flushAsync();

      tree = renderInsights(props);
      const infoBanners = findBannerTexts(tree, 'info');
      expect(infoBanners).toContain(MESSAGES.vi['meetings.insights.trackers.reportShared']);
      expect(infoBanners).toContain(MESSAGES.vi['meetings.insights.load.summaryShared']);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('preserves retryAfterSeconds wait hints when tracker mutations or alert toggle are rate-limited', async () => {
    const mock = makeMockClient({
      add: async () => {
        throw Object.assign(new Error('Too many requests'), {
          status: 429,
          code: 'RATE_LIMITED',
          retryAfterSeconds: 45,
        });
      },
      remove: async () => {
        throw Object.assign(new Error('Too many requests'), {
          status: 429,
          code: 'RATE_LIMITED',
          data: { retryAfterSeconds: 18 },
        });
      },
      alertSet: async () => {
        throw Object.assign(new Error('Too many requests'), {
          status: 429,
          code: 'RATE_LIMITED',
          retryAfterSeconds: 12,
        });
      },
    });
    runtimeMock.client = mock.client;
    const props = baseProps();

    let tree = renderInsights(props);
    const input = findElement(
      tree,
      (el) =>
        el.type === 'TextInput' &&
        el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.addLabel'],
    );
    (input.props.onChangeText as (v: string) => void)('Giá thầu');
    tree = renderInsights(props);

    const addBtn = findElement(
      tree,
      (el) =>
        el.type === PrimaryButton &&
        el.props.label === MESSAGES.vi['meetings.insights.trackers.addButton'],
    );
    (addBtn.props.onPress as () => void)();
    await flushAsync();

    tree = renderInsights(props);
    expect(findBannerTexts(tree, 'danger')).toContain(
      MESSAGES.vi['meetings.detail.error.rateLimitedWait'].replace('{seconds}', '45'),
    );

    const removeBtn = findElement(
      tree,
      (el) =>
        el.type === SecondaryButton &&
        el.props.label === MESSAGES.vi['meetings.insights.trackers.removeShort'],
    );
    (removeBtn.props.onPress as () => void)();
    await flushAsync();

    tree = renderInsights(props);
    expect(findBannerTexts(tree, 'danger')).toContain(
      MESSAGES.vi['meetings.detail.error.rateLimitedWait'].replace('{seconds}', '18'),
    );

    const checkbox = findElement(tree, (el) => el.type === CheckboxRow);
    (checkbox.props.onToggle as () => void)();
    await flushAsync();

    tree = renderInsights(props);
    expect(findBannerTexts(tree, 'danger')).toContain(
      MESSAGES.vi['meetings.detail.error.rateLimitedWait'].replace('{seconds}', '12'),
    );

    // Falls back to generic rate-limited copy when retryAfterSeconds is absent.
    mock.add.mockImplementationOnce(async () => {
      throw Object.assign(new Error('Too many requests'), {
        status: 429,
        code: 'RATE_LIMITED',
      });
    });
    const addBtnFallback = findElement(
      tree,
      (el) =>
        el.type === PrimaryButton &&
        el.props.label === MESSAGES.vi['meetings.insights.trackers.addButton'],
    );
    (addBtnFallback.props.onPress as () => void)();
    await flushAsync();

    tree = renderInsights(props);
    expect(findBannerTexts(tree, 'danger')).toContain(
      MESSAGES.vi['meetings.detail.error.rateLimited'],
    );

    // Query-level rate-limited banners also preserve retryAfterSeconds wait hints.
    queryState.errors.set(
      JSON.stringify(['meetings', 'tracker-week', SERVER, ORG_A, USER_1, 0]),
      Object.assign(new Error('rate-limited'), {
        reason: 'rate-limited',
        retryAfterSeconds: 27,
      }),
    );
    queryState.errors.set(
      JSON.stringify(['meetings', 'load-week', SERVER, ORG_A, USER_1, 0]),
      Object.assign(new Error('rate-limited'), {
        reason: 'rate-limited',
        retryAfterSeconds: 33,
      }),
    );
    tree = renderInsights(props);
    const queryDangerBanners = findBannerTexts(tree, 'danger');
    expect(queryDangerBanners).toContain(
      MESSAGES.vi['meetings.detail.error.rateLimitedWait'].replace('{seconds}', '27'),
    );
    expect(queryDangerBanners).toContain(
      MESSAGES.vi['meetings.detail.error.rateLimitedWait'].replace('{seconds}', '33'),
    );
  });

  it('preserves mobile guardrails in MeetingInsightsView (zero kernel-contract refs, zero em dashes, zero console logs)', () => {
    const mobileRoot = join(import.meta.dirname, '..');
    const src = readFileSync(
      join(mobileRoot, 'src/screens/meetings/MeetingInsightsView.tsx'),
      'utf8',
    );
    const forbiddenContract = ['@ludy', 'kernel-contract'].join('/');
    expect(src).not.toContain(forbiddenContract);
    expect(src).not.toContain('\u2014');
    expect(src).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
  });
});
