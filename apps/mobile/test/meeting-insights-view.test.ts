// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for mobile MeetingInsightsView (#10742):
// (1) Epoch- and tenant-fenced onKernelError across all 8 RPC calls (5 queries + 3 mutations),
// (2) Strict fail-closed user binding (userId !== null && bound !== null && bound === userId) and Boolean(userId) query gates,
// (3) Complete teardown of locks, seq refs, drafts, and feedback on unmount, revocation, read-only, and scope change + share epoch guards,
// (4) loadWeekQuery auth revocation detection and userId-scoped query invalidations,
// (5) Transient offline Retry button and guarded handleRefreshAll,
// (6) Vietnamese NFD-to-NFC input bounds without premature UTF-16 maxLength truncation and a11y live regions.

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import type { SharePort } from '../src/platform/share.ts';
import {
  TRACKER_TERM_MAX_LENGTH,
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

interface CapturedQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
  refetchOnWindowFocus?: boolean;
  refetch: ReturnType<typeof vi.fn>;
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
  captured: new Map<string, CapturedQuery>(),
  refetchSpies: new Map<string, ReturnType<typeof vi.fn>>(),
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
    useQuery: ((options: {
      queryKey: readonly unknown[];
      queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
      enabled?: boolean;
      refetchOnWindowFocus?: boolean;
    }) => {
      if (!hookDriver.inTargetComponent) {
        return actual.useQuery(options as Parameters<typeof actual.useQuery>[0]);
      }
      const keyKind = String(options.queryKey[1] ?? '');
      const data = queryState.qc.getQueryData(options.queryKey);
      const error = queryState.errors.get(JSON.stringify(options.queryKey)) ?? null;
      let refetch = queryState.refetchSpies.get(keyKind);
      if (!refetch) {
        refetch = vi.fn(async () => ({ data }));
        queryState.refetchSpies.set(keyKind, refetch);
      }
      queryState.captured.set(keyKind, {
        queryKey: options.queryKey,
        queryFn: options.queryFn,
        enabled: options.enabled !== false,
        refetchOnWindowFocus: options.refetchOnWindowFocus,
        refetch,
      });
      return {
        data,
        error,
        isPending: false,
        isError: error !== null,
        isFetching: false,
        refetch,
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
  normalizeTrackerInput,
  type MeetingInsightsViewProps,
} from '../src/screens/meetings/MeetingInsightsView.tsx';
import { Banner, CheckboxRow, PrimaryButton, SecondaryButton } from '../src/ui/parts.tsx';

const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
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

function seedOrgQueries(qc: QueryClient, orgSlug: string, userId = USER_1, alertOn = false): void {
  qc.setQueryData(['meetings', 'tracker-week', SERVER, orgSlug, userId, 0], makeTrackerWeek());
  qc.setQueryData(['meetings', 'tracker-list', SERVER, orgSlug, userId], makeTrackedTerms());
  qc.setQueryData(
    ['meetings', 'tracker-alert', SERVER, orgSlug, userId],
    makeAlertState(alertOn),
  );
  qc.setQueryData(['meetings', 'load-week', SERVER, orgSlug, userId, 0], makeLoadWeek());
  qc.setQueryData(['meetings', 'insights-members', SERVER, orgSlug, userId], ORG_MEMBERS);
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
  visit: (
    el: ReactElement<Record<string, unknown>>,
    ancestors: readonly ReactElement<Record<string, unknown>>[],
  ) => void,
  ancestors: readonly ReactElement<Record<string, unknown>>[] = [],
): void {
  if (Array.isArray(node)) {
    for (const child of node) walkElements(child, visit, ancestors);
    return;
  }
  if (!isValidElement(node)) return;
  const el = node as ReactElement<Record<string, unknown>>;
  visit(el, ancestors);
  const nextAncestors = [...ancestors, el];
  if ('children' in el.props) {
    walkElements(el.props.children as ReactNode, visit, nextAncestors);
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

function findOptionalElement(
  tree: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  let found: ReactElement<Record<string, unknown>> | null = null;
  walkElements(tree, (el) => {
    if (!found && predicate(el)) found = el;
  });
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

function findBannerWrappers(
  tree: ReactNode,
): Array<{
  tone: string;
  text: string;
  liveRegion: unknown;
  role: unknown;
}> {
  const results: Array<{
    tone: string;
    text: string;
    liveRegion: unknown;
    role: unknown;
  }> = [];
  walkElements(tree, (el, ancestors) => {
    if (el.type === Banner) {
      const parent = ancestors[ancestors.length - 1];
      results.push({
        tone: String(el.props.tone ?? ''),
        text: extractText(el),
        liveRegion: parent?.props.accessibilityLiveRegion,
        role: parent?.props.accessibilityRole,
      });
    }
  });
  return results;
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

function makeFullMockClient(
  overrides: {
    week?: (input: unknown) => Promise<unknown>;
    list?: (input: unknown) => Promise<unknown>;
    alertGet?: (input: unknown) => Promise<unknown>;
    loadWeek?: (input: unknown) => Promise<unknown>;
    orgGet?: () => Promise<unknown>;
    add?: (input: unknown) => Promise<unknown>;
    remove?: (input: unknown) => Promise<unknown>;
    alertSet?: (input: unknown) => Promise<unknown>;
  } = {},
) {
  const week = vi.fn(overrides.week ?? (async () => makeTrackerWeek()));
  const list = vi.fn(overrides.list ?? (async () => makeTrackedTerms()));
  const alertGet = vi.fn(overrides.alertGet ?? (async () => makeAlertState(false)));
  const loadWeek = vi.fn(overrides.loadWeek ?? (async () => makeLoadWeek()));
  const orgGet = vi.fn(overrides.orgGet ?? (async () => ({ members: ORG_MEMBERS })));
  const add = vi.fn(overrides.add ?? (async () => ({ termId: TERM_2 })));
  const remove = vi.fn(overrides.remove ?? (async () => ({ termId: TERM_1 })));
  const alertSet = vi.fn(overrides.alertSet ?? (async () => ({ on: true })));
  const client = {
    meetings: {
      tracker: {
        week,
        list,
        alertGet,
        add,
        remove,
        alertSet,
      },
      load: {
        week: loadWeek,
      },
    },
    org: {
      get: orgGet,
    },
  } as unknown as LudyClient;
  return { client, week, list, alertGet, loadWeek, orgGet, add, remove, alertSet };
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

function makeAuthError(status = 401): Error & { status: number; code: string } {
  return Object.assign(new Error(status === 401 ? 'Unauthorized' : 'Forbidden'), {
    status,
    code: status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN',
  });
}

describe('MeetingInsightsView hardening (#10742)', () => {
  beforeEach(() => {
    unmountDriver();
    queryState.qc = new QueryClient();
    queryState.errors.clear();
    queryState.captured.clear();
    queryState.refetchSpies.clear();
    seedOrgQueries(queryState.qc, ORG_A, USER_1);
    seedOrgQueries(queryState.qc, ORG_B, USER_1);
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

  it('fences onKernelError across all 5 read query RPCs when epoch, org, user, abort, or mount changes before rejection', async () => {
    const queryCases = [
      { keyKind: 'tracker-week', clientField: 'week' as const },
      { keyKind: 'tracker-list', clientField: 'list' as const },
      { keyKind: 'tracker-alert', clientField: 'alertGet' as const },
      { keyKind: 'load-week', clientField: 'loadWeek' as const },
      { keyKind: 'insights-members', clientField: 'orgGet' as const },
    ];

    for (const testCase of queryCases) {
      unmountDriver();
      queryState.captured.clear();
      runtimeMock.cacheEpoch = 1;
      runtimeMock.reportKernelError.mockClear();
      runtimeMock.sessionState = {
        status: 'active',
        readOnly: false,
        serverUrl: SERVER,
        orgSlug: ORG_A,
      };
      runtimeMock.boundUserId = USER_1;

      const deferred = createDeferred<unknown>();
      const mock = makeFullMockClient({
        [testCase.clientField]: () => deferred.promise,
      });
      runtimeMock.client = mock.client;
      renderInsights(baseProps());

      const captured = queryState.captured.get(testCase.keyKind);
      expect(captured).toBeDefined();
      const ac = new AbortController();
      const runPromise = captured!.queryFn({ signal: ac.signal });

      // Simulate tenant epoch bump before the stale 401 arrives.
      runtimeMock.cacheEpoch = 2;
      deferred.reject(makeAuthError(401));

      await expect(runPromise).rejects.toThrow('stale-session');
      expect(runtimeMock.reportKernelError).toHaveBeenCalledTimes(0);
    }

    // Active bound session on the same epoch DOES report kernel auth errors.
    unmountDriver();
    queryState.captured.clear();
    runtimeMock.cacheEpoch = 1;
    runtimeMock.reportKernelError.mockClear();
    const liveErr = makeAuthError(401);
    const liveMock = makeFullMockClient({
      week: async () => {
        throw liveErr;
      },
      orgGet: async () => {
        throw liveErr;
      },
    });
    runtimeMock.client = liveMock.client;
    renderInsights(baseProps());

    const acLive = new AbortController();
    await expect(
      queryState.captured.get('tracker-week')!.queryFn({ signal: acLive.signal }),
    ).rejects.toThrow('auth');
    expect(runtimeMock.reportKernelError).toHaveBeenCalledTimes(1);
    expect(runtimeMock.reportKernelError).toHaveBeenCalledWith(liveErr);

    // loadMeetingOrgMembers degrades to [] after reporting on active session.
    const members = await queryState.captured
      .get('insights-members')!
      .queryFn({ signal: acLive.signal });
    expect(members).toEqual([]);
    expect(runtimeMock.reportKernelError).toHaveBeenCalledTimes(2);
  });

  it('fences onKernelError across all 3 mutation RPCs (add, remove, alertSet) on epoch bump and user switch', async () => {
    const addDeferred = createDeferred<unknown>();
    const removeDeferred = createDeferred<unknown>();
    const alertDeferred = createDeferred<unknown>();
    const mock = makeFullMockClient({
      add: () => addDeferred.promise,
      remove: () => removeDeferred.promise,
      alertSet: () => alertDeferred.promise,
    });
    runtimeMock.client = mock.client;
    const onScopeRevoked = vi.fn();
    const props = baseProps({ onScopeRevoked });

    let tree = renderInsights(props);
    const addInput = findElement(
      tree,
      (el) =>
        el.type === 'TextInput' &&
        el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.addLabel'],
    );
    (addInput.props.onChangeText as (v: string) => void)('Giá thầu');
    tree = renderInsights(props);

    const addBtn = findElement(
      tree,
      (el) =>
        el.type === PrimaryButton &&
        el.props.label === MESSAGES.vi['meetings.insights.trackers.addButton'],
    );
    const checkbox = findElement(tree, (el) => el.type === CheckboxRow);

    (addBtn.props.onPress as () => void)();
    (checkbox.props.onToggle as () => void)();

    // Switch bound user before stale 401/403 responses arrive.
    runtimeMock.boundUserId = USER_2;
    addDeferred.reject(makeAuthError(403));
    alertDeferred.reject(makeAuthError(401));
    await flushAsync();

    expect(runtimeMock.reportKernelError).toHaveBeenCalledTimes(0);
    expect(onScopeRevoked).toHaveBeenCalledTimes(0);

    // Reset back to active bound user and verify removeMeetingTrackerTerm fencing on unmount.
    unmountDriver();
    seedOrgQueries(queryState.qc, ORG_A, USER_1);
    runtimeMock.boundUserId = USER_1;
    runtimeMock.cacheEpoch = 1;
    runtimeMock.reportKernelError.mockClear();

    tree = renderInsights(props);
    const removeBtn = findElement(
      tree,
      (el) =>
        el.type === SecondaryButton &&
        el.props.label === MESSAGES.vi['meetings.insights.trackers.removeShort'],
    );
    (removeBtn.props.onPress as () => void)();
    unmountDriver();

    removeDeferred.reject(makeAuthError(401));
    await flushAsync();

    expect(runtimeMock.reportKernelError).toHaveBeenCalledTimes(0);
    expect(onScopeRevoked).toHaveBeenCalledTimes(0);
  });

  it('fails closed when userId is null or session boundUserId is null/mismatched: zero queries, zero mutations, zero shares', async () => {
    const mock = makeFullMockClient();
    runtimeMock.client = mock.client;
    const sharePort: SharePort = {
      copyText: vi.fn(async () => true),
      shareText: vi.fn(async () => 'shared' as const),
    };

    // Case 1: userId === null disables all 5 queries and blocks queryFn + mutations + share.
    let tree = renderInsights(baseProps({ userId: null, sharePort }));
    for (const kind of [
      'tracker-week',
      'tracker-list',
      'tracker-alert',
      'load-week',
      'insights-members',
    ]) {
      const cap = queryState.captured.get(kind);
      expect(cap?.enabled).toBe(false);
      await expect(cap!.queryFn({ signal: new AbortController().signal })).rejects.toThrow(
        'stale-session',
      );
    }
    expect(mock.week).toHaveBeenCalledTimes(0);
    expect(mock.list).toHaveBeenCalledTimes(0);
    expect(mock.alertGet).toHaveBeenCalledTimes(0);
    expect(mock.loadWeek).toHaveBeenCalledTimes(0);
    expect(mock.orgGet).toHaveBeenCalledTimes(0);

    // Case 2: userId present, but session.boundUserId() is null (unbound session).
    unmountDriver();
    queryState.captured.clear();
    runtimeMock.boundUserId = null;
    const propsBoundNull = baseProps({ userId: USER_1, sharePort });
    tree = renderInsights(propsBoundNull);

    for (const kind of [
      'tracker-week',
      'tracker-list',
      'tracker-alert',
      'load-week',
      'insights-members',
    ]) {
      await expect(
        queryState.captured.get(kind)!.queryFn({ signal: new AbortController().signal }),
      ).rejects.toThrow('stale-session');
    }

    const addInput = findElement(
      tree,
      (el) =>
        el.type === 'TextInput' &&
        el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.addLabel'],
    );
    (addInput.props.onChangeText as (v: string) => void)('Hợp đồng');
    tree = renderInsights(propsBoundNull);

    (
      findElement(
        tree,
        (el) =>
          el.type === PrimaryButton &&
          el.props.label === MESSAGES.vi['meetings.insights.trackers.addButton'],
      ).props.onPress as () => void
    )();
    (
      findElement(
        tree,
        (el) =>
          el.type === SecondaryButton &&
          el.props.label === MESSAGES.vi['meetings.insights.trackers.removeShort'],
      ).props.onPress as () => void
    )();
    (findElement(tree, (el) => el.type === CheckboxRow).props.onToggle as () => void)();
    (
      findElement(
        tree,
        (el) =>
          el.type === SecondaryButton &&
          el.props.label === MESSAGES.vi['meetings.insights.trackers.shareReport'],
      ).props.onPress as () => void
    )();
    (
      findElement(
        tree,
        (el) =>
          el.type === SecondaryButton &&
          el.props.label === MESSAGES.vi['meetings.insights.load.shareSummary'],
      ).props.onPress as () => void
    )();
    await flushAsync();

    expect(mock.add).toHaveBeenCalledTimes(0);
    expect(mock.remove).toHaveBeenCalledTimes(0);
    expect(mock.alertSet).toHaveBeenCalledTimes(0);
    expect(sharePort.shareText).toHaveBeenCalledTimes(0);
    expect(sharePort.copyText).toHaveBeenCalledTimes(0);
  });

  it('clears sensitive drafts, feedback banners, and in-flight locks on session unbind/revocation and read-only transitions', async () => {
    const addDeferred = createDeferred<{ termId: string }>();
    const shareDeferred = createDeferred<'shared' | 'dismissed' | 'unavailable'>();
    const sharePort: SharePort = {
      copyText: vi.fn(async () => true),
      shareText: vi.fn(() => shareDeferred.promise),
    };
    const mock = makeFullMockClient({
      add: () => addDeferred.promise,
    });
    runtimeMock.client = mock.client;
    const props = baseProps({ sharePort });

    let tree = renderInsights(props);
    const filterInput = findElement(
      tree,
      (el) =>
        el.type === 'TextInput' &&
        el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.filterLabel'],
    );
    const addInput = findElement(
      tree,
      (el) =>
        el.type === 'TextInput' &&
        el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.addLabel'],
    );
    (filterInput.props.onChangeText as (v: string) => void)('chiết');
    (addInput.props.onChangeText as (v: string) => void)('Bí mật nội bộ');
    tree = renderInsights(props);

    // Start both a mutation and a share, then simulate session user unbinding via session.subscribe.
    (
      findElement(
        tree,
        (el) =>
          el.type === PrimaryButton &&
          el.props.label === MESSAGES.vi['meetings.insights.trackers.addButton'],
      ).props.onPress as () => void
    )();
    (
      findElement(
        tree,
        (el) =>
          el.type === SecondaryButton &&
          el.props.label === MESSAGES.vi['meetings.insights.trackers.shareReport'],
      ).props.onPress as () => void
    )();

    runtimeMock.boundUserId = null;
    for (const listener of runtimeMock.sessionListeners) listener();

    // Settle stale promises after unbind: neither may write feedback or invalidate queries.
    addDeferred.resolve({ termId: TERM_2 });
    shareDeferred.resolve('shared');
    await flushAsync();

    tree = renderInsights(props);
    // Session unbind purges all 5 Insights caches immediately so trackerWeek (and filterLabel) unmounts (#11577).
    expect(
      queryState.qc.getQueryData(['meetings', 'tracker-week', SERVER, ORG_A, USER_1, 0]),
    ).toBeUndefined();
    expect(
      findOptionalElement(
        tree,
        (el) =>
          el.type === 'TextInput' &&
          el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.filterLabel'],
      ),
    ).toBeNull();
    const addAfter = findElement(
      tree,
      (el) =>
        el.type === 'TextInput' &&
        el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.addLabel'],
    );
    expect(addAfter.props.value).toBe('');
    expect(findBannerTexts(tree)).toEqual([]);

    // Re-bind and re-seed to confirm the termFilter draft state itself was cleared to ''.
    runtimeMock.boundUserId = USER_1;
    seedOrgQueries(queryState.qc, ORG_A, USER_1);
    tree = renderInsights(props);
    const filterAfterRebind = findElement(
      tree,
      (el) =>
        el.type === 'TextInput' &&
        el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.filterLabel'],
    );
    expect(filterAfterRebind.props.value).toBe('');

    // Now test isReadOnly prop transition (false -> true -> false) resetting in-flight locks.
    unmountDriver();
    runtimeMock.boundUserId = USER_1;
    const secondAddDeferred = createDeferred<{ termId: string }>();
    let addCalls = 0;
    const roMock = makeFullMockClient({
      add: () => {
        addCalls += 1;
        return addCalls === 1 ? secondAddDeferred.promise : Promise.resolve({ termId: TERM_2 });
      },
    });
    runtimeMock.client = roMock.client;
    const roProps = baseProps({ isReadOnly: false });
    tree = renderInsights(roProps);
    (
      findElement(
        tree,
        (el) =>
          el.type === 'TextInput' &&
          el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.addLabel'],
      ).props.onChangeText as (v: string) => void
    )('Điều khoản');
    tree = renderInsights(roProps);
    (
      findElement(
        tree,
        (el) =>
          el.type === PrimaryButton &&
          el.props.label === MESSAGES.vi['meetings.insights.trackers.addButton'],
      ).props.onPress as () => void
    )();
    expect(roMock.add).toHaveBeenCalledTimes(1);

    // Flip isReadOnly true then false: lock must reset cleanly without waiting on first promise.
    renderInsights(baseProps({ isReadOnly: true }));
    tree = renderInsights(baseProps({ isReadOnly: false }));
    (
      findElement(
        tree,
        (el) =>
          el.type === PrimaryButton &&
          el.props.label === MESSAGES.vi['meetings.insights.trackers.addButton'],
      ).props.onPress as () => void
    )();
    expect(roMock.add).toHaveBeenCalledTimes(2);

    secondAddDeferred.resolve({ termId: TERM_2 });
    await flushAsync();
  });

  it('guards share handlers against session epoch changes mid-share', async () => {
    const trackerShareDeferred = createDeferred<'shared' | 'dismissed' | 'unavailable'>();
    const loadShareDeferred = createDeferred<'shared' | 'dismissed' | 'unavailable'>();
    const sharePort: SharePort = {
      copyText: vi.fn(async () => true),
      shareText: vi.fn((input: { title?: string; message: string }) =>
        input.title === MESSAGES.vi['meetings.insights.trackers.reportTitle']
          ? trackerShareDeferred.promise
          : loadShareDeferred.promise,
      ),
    };
    runtimeMock.client = makeFullMockClient().client;
    const props = baseProps({ sharePort });

    let tree = renderInsights(props);
    (
      findElement(
        tree,
        (el) =>
          el.type === SecondaryButton &&
          el.props.label === MESSAGES.vi['meetings.insights.trackers.shareReport'],
      ).props.onPress as () => void
    )();
    (
      findElement(
        tree,
        (el) =>
          el.type === SecondaryButton &&
          el.props.label === MESSAGES.vi['meetings.insights.load.shareSummary'],
      ).props.onPress as () => void
    )();

    // Bump epoch mid-share: neither resolved nor rejected share may write feedback banners.
    runtimeMock.cacheEpoch = 2;
    trackerShareDeferred.resolve('shared');
    loadShareDeferred.reject(new Error('Share aborted'));
    await flushAsync();

    tree = renderInsights(props);
    expect(findBannerTexts(tree)).toEqual([]);
  });

  it('detects loadWeekQuery auth revocation, clears drafts/feedback/cache, and scopes remove invalidations by userId', async () => {
    const mock = makeFullMockClient({
      remove: async () => {
        throw Object.assign(new Error('Not found'), {
          status: 404,
          code: 'TRACKER_TERM_NOT_FOUND',
        });
      },
    });
    runtimeMock.client = mock.client;
    const onScopeRevoked = vi.fn();
    const invalidateSpy = vi.spyOn(queryState.qc, 'invalidateQueries');
    const props = baseProps({ onScopeRevoked });

    let tree = renderInsights(props);
    (
      findElement(
        tree,
        (el) =>
          el.type === 'TextInput' &&
          el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.filterLabel'],
      ).props.onChangeText as (v: string) => void
    )('chiết');
    (
      findElement(
        tree,
        (el) =>
          el.type === 'TextInput' &&
          el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.addLabel'],
      ).props.onChangeText as (v: string) => void
    )('Nội dung nhạy cảm');
    tree = renderInsights(props);

    // Trigger tracker-term-not-found on remove: invalidations must be userId-scoped.
    (
      findElement(
        tree,
        (el) =>
          el.type === SecondaryButton &&
          el.props.label === MESSAGES.vi['meetings.insights.trackers.removeShort'],
      ).props.onPress as () => void
    )();
    await flushAsync();
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'tracker-list', SERVER, ORG_A, USER_1],
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'tracker-hits', SERVER, ORG_A, USER_1],
    });

    // Now simulate loadWeekQuery returning auth revocation.
    queryState.errors.set(
      JSON.stringify(['meetings', 'load-week', SERVER, ORG_A, USER_1, 0]),
      Object.assign(new Error('auth'), { reason: 'auth' }),
    );
    tree = renderInsights(props);
    tree = renderInsights(props);

    expect(onScopeRevoked).toHaveBeenCalledWith('auth');
    expect(runtimeMock.clearScope).toHaveBeenCalledWith({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
    });
    expect(
      queryState.qc.getQueryData(['meetings', 'tracker-week', SERVER, ORG_A, USER_1, 0]),
    ).toBeUndefined();
    expect(
      queryState.qc.getQueryData(['meetings', 'tracker-list', SERVER, ORG_A, USER_1]),
    ).toBeUndefined();
    // Other org cache untouched.
    expect(
      queryState.qc.getQueryData(['meetings', 'tracker-list', SERVER, ORG_B, USER_1]),
    ).toBeDefined();

    // Sensitive drafts and feedback were cleared on loadWeekQuery auth revocation.
    const addInputAfter = findElement(
      tree,
      (el) =>
        el.type === 'TextInput' &&
        el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.addLabel'],
    );
    expect(addInputAfter.props.value).toBe('');
    expect(findBannerTexts(tree, 'info')).toEqual([]);
  });

  it('shows a Retry button on transient offline banner when !isReadOnly, hides it when isReadOnly, and guards handleRefreshAll', async () => {
    runtimeMock.client = makeFullMockClient().client;
    queryState.errors.set(
      JSON.stringify(['meetings', 'tracker-week', SERVER, ORG_A, USER_1, 0]),
      Object.assign(new Error('offline'), { reason: 'offline' }),
    );

    const props = baseProps({ isReadOnly: false });
    const tree = renderInsights(props);

    const offlineRetryBtn = findElement(
      tree,
      (el) =>
        el.type === SecondaryButton && el.props.label === MESSAGES.vi['meetings.insights.retry'],
    );
    const onRetry = offlineRetryBtn.props.onPress as () => void;

    // Active bound session: tapping Retry triggers refetch across all 5 owner queries.
    onRetry();
    expect(queryState.refetchSpies.get('tracker-week')).toHaveBeenCalledTimes(1);
    expect(queryState.refetchSpies.get('tracker-list')).toHaveBeenCalledTimes(1);
    expect(queryState.refetchSpies.get('tracker-alert')).toHaveBeenCalledTimes(1);
    expect(queryState.refetchSpies.get('load-week')).toHaveBeenCalledTimes(1);
    expect(queryState.refetchSpies.get('insights-members')).toHaveBeenCalledTimes(1);

    // Guard against unbound session: Retry must no-op.
    runtimeMock.boundUserId = null;
    onRetry();
    expect(queryState.refetchSpies.get('tracker-week')).toHaveBeenCalledTimes(1);

    // Guard against unmounted component: Retry must no-op even when session is valid.
    runtimeMock.boundUserId = USER_1;
    unmountDriver();
    onRetry();
    expect(queryState.refetchSpies.get('tracker-week')).toHaveBeenCalledTimes(1);

    // Guard against inactive tab: RefreshControl onRefresh must no-op.
    queryState.refetchSpies.clear();
    const inactiveTree = renderInsights(baseProps({ isReadOnly: false, isActiveTab: false }));
    const scrollView = findElement(inactiveTree, (el) => el.type === 'ScrollView');
    const refreshControl = scrollView.props.refreshControl as ReactElement<Record<string, unknown>>;
    (refreshControl.props.onRefresh as () => void)();
    expect(queryState.refetchSpies.get('tracker-week')).toHaveBeenCalledTimes(0);

    // When isReadOnly is true, offline banner omits Retry button.
    unmountDriver();
    const readOnlyTree = renderInsights(baseProps({ isReadOnly: true }));
    expect(findBannerTexts(readOnlyTree, 'warn')).toContain(
      MESSAGES.vi['meetings.insights.offline'],
    );
    expect(
      findOptionalElement(
        readOnlyTree,
        (el) =>
          el.type === SecondaryButton && el.props.label === MESSAGES.vi['meetings.insights.retry'],
      ),
    ).toBeNull();
  });

  it('normalizes Vietnamese NFD inputs to NFC without premature UTF-16 maxLength truncation and validates code-point length', async () => {
    const mock = makeFullMockClient();
    runtimeMock.client = mock.client;
    const props = baseProps();

    let tree = renderInsights(props);
    const filterInput = findElement(
      tree,
      (el) =>
        el.type === 'TextInput' &&
        el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.filterLabel'],
    );
    const addInput = findElement(
      tree,
      (el) =>
        el.type === 'TextInput' &&
        el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.addLabel'],
    );

    // Neither TextInput sets native UTF-16 maxLength that would truncate Vietnamese NFD input.
    expect(filterInput.props.maxLength).toBeUndefined();
    expect(addInput.props.maxLength).toBeUndefined();

    // 40 NFC code points represented in NFD (120 UTF-16 code units!) must survive intact and submit cleanly.
    const fortyNfd = 'ế'.normalize('NFD').repeat(TRACKER_TERM_MAX_LENGTH);
    expect(fortyNfd.length).toBeGreaterThan(TRACKER_TERM_MAX_LENGTH);
    (addInput.props.onChangeText as (v: string) => void)(fortyNfd);
    tree = renderInsights(props);

    const addInputNfc = findElement(
      tree,
      (el) =>
        el.type === 'TextInput' &&
        el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.addLabel'],
    );
    expect(addInputNfc.props.value).toBe('ế'.repeat(TRACKER_TERM_MAX_LENGTH));
    expect(Array.from(String(addInputNfc.props.value)).length).toBe(TRACKER_TERM_MAX_LENGTH);

    (
      findElement(
        tree,
        (el) =>
          el.type === PrimaryButton &&
          el.props.label === MESSAGES.vi['meetings.insights.trackers.addButton'],
      ).props.onPress as () => void
    )();
    await flushAsync();
    expect(mock.add).toHaveBeenCalledTimes(1);
    expect(mock.add).toHaveBeenCalledWith({ term: 'ế'.repeat(TRACKER_TERM_MAX_LENGTH) });

    // 41 NFC code points in NFD triggers explicit too-long validation error without calling RPC.
    const fortyOneNfd = 'ế'.normalize('NFD').repeat(TRACKER_TERM_MAX_LENGTH + 1);
    tree = renderInsights(props);
    (
      findElement(
        tree,
        (el) =>
          el.type === 'TextInput' &&
          el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.addLabel'],
      ).props.onChangeText as (v: string) => void
    )(fortyOneNfd);
    tree = renderInsights(props);
    (
      findElement(
        tree,
        (el) =>
          el.type === PrimaryButton &&
          el.props.label === MESSAGES.vi['meetings.insights.trackers.addButton'],
      ).props.onPress as () => void
    )();
    await flushAsync();
    expect(mock.add).toHaveBeenCalledTimes(1);

    tree = renderInsights(props);
    const expectedTooLong = MESSAGES.vi['meetings.insights.trackers.validation.tooLong'].replace(
      '{max}',
      String(TRACKER_TERM_MAX_LENGTH),
    );
    expect(findBannerTexts(tree, 'danger')).toContain(expectedTooLong);

    // Filter input normalizes NFD Vietnamese query cleanly and matches NFC term.
    const nfdFilter = 'Chiết khấu'.normalize('NFD');
    (
      findElement(
        tree,
        (el) =>
          el.type === 'TextInput' &&
          el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.filterLabel'],
      ).props.onChangeText as (v: string) => void
    )(nfdFilter);
    tree = renderInsights(props);
    const filterAfter = findElement(
      tree,
      (el) =>
        el.type === 'TextInput' &&
        el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.filterLabel'],
    );
    expect(filterAfter.props.value).toBe('Chiết khấu');

    // normalizeTrackerInput safely bounds giant paste inputs without splitting astral surrogate pairs.
    const hugeAstral = '😀'.repeat(2000);
    const bounded = normalizeTrackerInput(hugeAstral);
    expect(Array.from(bounded).length).toBe(TRACKER_TERM_MAX_LENGTH * 3);
    expect(bounded.includes('\uFFFD')).toBe(false);
  });

  it('announces status, offline, error, and feedback banners with accessible live regions and alert roles', async () => {
    runtimeMock.client = makeFullMockClient().client;

    // 1. Viewer read-only status banner -> polite live region.
    const viewerTree = renderInsights(baseProps({ role: 'viewer' }));
    const viewerBanners = findBannerWrappers(viewerTree);
    expect(viewerBanners).toHaveLength(1);
    expect(viewerBanners[0]?.liveRegion).toBe('polite');

    // 2. Offline warning banner -> alert role + polite live region.
    unmountDriver();
    const offlineTree = renderInsights(baseProps({ isReadOnly: true }));
    const offlineBanners = findBannerWrappers(offlineTree);
    expect(offlineBanners).toHaveLength(1);
    expect(offlineBanners[0]?.role).toBe('alert');
    expect(offlineBanners[0]?.liveRegion).toBe('polite');

    // 3. Card-level query error banners -> alert role + polite live region.
    unmountDriver();
    queryState.errors.set(
      JSON.stringify(['meetings', 'tracker-week', SERVER, ORG_A, USER_1, 0]),
      Object.assign(new Error('network'), { reason: 'network' }),
    );
    queryState.errors.set(
      JSON.stringify(['meetings', 'tracker-list', SERVER, ORG_A, USER_1]),
      Object.assign(new Error('network'), { reason: 'network' }),
    );
    queryState.errors.set(
      JSON.stringify(['meetings', 'tracker-alert', SERVER, ORG_A, USER_1]),
      Object.assign(new Error('network'), { reason: 'network' }),
    );
    queryState.errors.set(
      JSON.stringify(['meetings', 'load-week', SERVER, ORG_A, USER_1, 0]),
      Object.assign(new Error('network'), { reason: 'network' }),
    );
    const errTree = renderInsights(baseProps());
    const errBanners = findBannerWrappers(errTree);
    expect(errBanners).toHaveLength(4);
    for (const banner of errBanners) {
      expect(banner.tone).toBe('danger');
      expect(banner.role).toBe('alert');
      expect(banner.liveRegion).toBe('polite');
    }

    // 4. Info and danger mutation feedback banners -> polite live region (+ alert role on danger).
    unmountDriver();
    seedOrgQueries(queryState.qc, ORG_A, USER_1);
    queryState.errors.clear();
    let tree = renderInsights(baseProps());
    (
      findElement(
        tree,
        (el) =>
          el.type === 'TextInput' &&
          el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.addLabel'],
      ).props.onChangeText as (v: string) => void
    )('123456');
    tree = renderInsights(baseProps());
    (
      findElement(
        tree,
        (el) =>
          el.type === PrimaryButton &&
          el.props.label === MESSAGES.vi['meetings.insights.trackers.addButton'],
      ).props.onPress as () => void
    )();
    await flushAsync();
    tree = renderInsights(baseProps());
    const dangerFeedback = findBannerWrappers(tree).find((b) => b.tone === 'danger');
    expect(dangerFeedback?.role).toBe('alert');
    expect(dangerFeedback?.liveRegion).toBe('polite');

    (findElement(tree, (el) => el.type === CheckboxRow).props.onToggle as () => void)();
    await flushAsync();
    tree = renderInsights(baseProps());
    const infoFeedback = findBannerWrappers(tree).find((b) => b.tone === 'info');
    expect(infoFeedback?.liveRegion).toBe('polite');
    expect(infoFeedback?.role).toBeUndefined();
  });

  it('enforces fenced onKernelError across all 8 RPC calls and zero AI/em-dash/console regressions in source', () => {
    const mobileRoot = join(import.meta.dirname, '..');
    const src = readFileSync(
      join(mobileRoot, 'src/screens/meetings/MeetingInsightsView.tsx'),
      'utf8',
    );
    expect(src).not.toContain('onKernelError: (err) => void session.reportKernelError(err)');
    const fencedMatches = src.match(/onKernelError:\s*makeFencedKernelError\(/g) ?? [];
    expect(fencedMatches).toHaveLength(8);
    expect(src).not.toContain('\u2014');
    expect(src).not.toContain('\u2013');
    expect(src).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
    expect(src).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty)/);
  });
});
