// SPDX-License-Identifier: AGPL-3.0-only
// Regression & hardening tests for mobile MeetingInsightsView (#11577, Wave 106):
// (1) Strict trimmed userId binding (isInsightsBoundUser) & NUL (\0) scope delimiter,
// (2) Immediate cancel + remove of all 5 Insights React Query keys on sign-out, switch, revocation, epoch bump, unmount, and role downgrade,
// (3) Stale-session error stamping & danger-banner suppression, scoped revocation gate, and immediate return after triggerScopeRevocation in all 3 mutations,
// (4) Synchronous refreshInFlightRef lock, locked/disabled section Retry buttons, and fenced double-tap-protected onOpenMeeting,
// (5) Hermes-safe text scrubbing, numeric count clamping, and zero forbidden regexes / kernel-contract / console.* / em-dash regressions.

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
  errors: new Map<
    string,
    Error & {
      reason?: string;
      retryAfterSeconds?: number | null;
      isStaleSession?: boolean;
      epoch?: number;
      scope?: string;
    }
  >(),
  fetching: new Set<string>(),
  captured: new Map<string, CapturedQuery>(),
  refetchSpies: new Map<string, ReturnType<typeof vi.fn>>(),
}));

const runtimeMock = vi.hoisted(() => ({
  cacheEpoch: 1,
  clearScope: vi.fn(
    async (_scope: { serverUrl: string; orgSlug: string; userId: string | null }) => {
      runtimeMock.cacheEpoch += 1;
    },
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
        isFetching: queryState.fetching.has(keyKind),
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
  clampInsightsNonNegativeInt,
  clampInsightsRetryAfterSeconds,
  isInsightsBoundUser,
  isStaleInsightsSessionError,
  normalizeTrackerInput,
  sanitizeInsightsShareText,
  type MeetingInsightsViewProps,
} from '../src/screens/meetings/MeetingInsightsView.tsx';
import { Banner, CheckboxRow, PrimaryButton, SecondaryButton } from '../src/ui/parts.tsx';

const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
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
        moreMeetings: 1,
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
        latestMeetingId: MEETING_2,
        title: 'Giao ban tuần',
        meetings: 4,
        averageMinutes: 45,
        soloMeetings: 2,
        withMinutes: 1,
        openItems: [4, 2],
        signals: ['few_people', 'no_minutes', 'items_piling'],
      },
    ],
    seriesCut: false,
  });
}

function makeAlertState(on = false): MeetingTrackerAlertState {
  return { on };
}

function seedOrgQueries(
  qc: QueryClient,
  orgSlug: string,
  userId = USER_1,
  serverUrl = SERVER,
): void {
  qc.setQueryData(['meetings', 'tracker-week', serverUrl, orgSlug, userId, 0], makeTrackerWeek());
  qc.setQueryData(['meetings', 'tracker-list', serverUrl, orgSlug, userId], makeTrackedTerms());
  qc.setQueryData(
    ['meetings', 'tracker-alert', serverUrl, orgSlug, userId],
    makeAlertState(false),
  );
  qc.setQueryData(['meetings', 'load-week', serverUrl, orgSlug, userId, 0], makeLoadWeek());
  qc.setQueryData(['meetings', 'insights-members', serverUrl, orgSlug, userId], ORG_MEMBERS);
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

function findElements(
  tree: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): Array<ReactElement<Record<string, unknown>>> {
  const found: Array<ReactElement<Record<string, unknown>>> = [];
  walkElements(tree, (el) => {
    if (predicate(el)) found.push(el);
  });
  return found;
}

function findElement(
  tree: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> {
  const matches = findElements(tree, predicate);
  if (matches.length === 0) {
    throw new Error('Expected matching React element in MeetingInsightsView tree');
  }
  return matches[0]!;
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
      tracker: { week, list, alertGet, add, remove, alertSet },
      load: { week: loadWeek },
    },
    org: { get: orgGet },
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

describe('MeetingInsightsView hardening (#11577, Wave 106)', () => {
  beforeEach(() => {
    unmountDriver();
    queryState.qc = new QueryClient();
    queryState.errors.clear();
    queryState.fetching.clear();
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
    runtimeMock.client = makeFullMockClient().client;
  });

  afterEach(() => {
    unmountDriver();
  });

  it('rejects null, empty, whitespace-only, and mismatched userId via isInsightsBoundUser and fails closed across queries, mutations, shares, and openMeeting', async () => {
    expect(isInsightsBoundUser(USER_1, USER_1)).toBe(true);
    expect(isInsightsBoundUser(`  ${USER_1}  `, ` ${USER_1}\t`)).toBe(true);
    expect(isInsightsBoundUser(null, USER_1)).toBe(false);
    expect(isInsightsBoundUser(USER_1, null)).toBe(false);
    expect(isInsightsBoundUser('   ', '   ')).toBe(false);
    expect(isInsightsBoundUser('\t\n', '\t\n')).toBe(false);
    expect(isInsightsBoundUser(USER_1, USER_2)).toBe(false);
    expect(isInsightsBoundUser(undefined, USER_1)).toBe(false);

    const mock = makeFullMockClient();
    runtimeMock.client = mock.client;
    runtimeMock.boundUserId = '   ';
    const onOpenMeeting = vi.fn();
    const sharePort: SharePort = {
      copyText: vi.fn(async () => true),
      shareText: vi.fn(async () => 'shared' as const),
    };
    seedOrgQueries(queryState.qc, ORG_A, '');
    const props = baseProps({ userId: '   \t ', sharePort, onOpenMeeting });
    const tree = renderInsights(props);

    for (const kind of [
      'tracker-week',
      'tracker-list',
      'tracker-alert',
      'load-week',
      'insights-members',
    ]) {
      const cap = queryState.captured.get(kind);
      expect(cap?.enabled).toBe(false);
      let caught: unknown;
      try {
        await cap!.queryFn({ signal: new AbortController().signal });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toBe('stale-session');
      expect((caught as { isStaleSession?: boolean }).isStaleSession).toBe(true);
    }

    // Attempt all UI triggers while whitespace userId is passed: zero RPCs, zero shares, zero opens.
    // Re-seed empty-user cache temporarily before invoking handlers from tree to verify every guard fails closed.
    seedOrgQueries(queryState.qc, ORG_A, '');
    const withDataTree = renderInsights(props);
    const addInput = findElement(
      withDataTree,
      (el) =>
        el.type === 'TextInput' &&
        el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.addLabel'],
    );
    (addInput.props.onChangeText as (v: string) => void)('Giá mới');
    seedOrgQueries(queryState.qc, ORG_A, '');
    const rerendered = renderInsights(props);
    (
      findElement(
        rerendered,
        (el) =>
          el.type === PrimaryButton &&
          el.props.label === MESSAGES.vi['meetings.insights.trackers.addButton'],
      ).props.onPress as () => void
    )();
    (
      findElement(
        rerendered,
        (el) =>
          el.type === SecondaryButton &&
          el.props.label === MESSAGES.vi['meetings.insights.trackers.removeShort'],
      ).props.onPress as () => void
    )();
    (findElement(rerendered, (el) => el.type === CheckboxRow).props.onToggle as () => void)();
    (
      findElement(
        rerendered,
        (el) =>
          el.type === SecondaryButton &&
          el.props.label === MESSAGES.vi['meetings.insights.trackers.shareReport'],
      ).props.onPress as () => void
    )();
    (
      findElement(
        rerendered,
        (el) =>
          el.type === SecondaryButton &&
          el.props.label === MESSAGES.vi['meetings.insights.load.shareSummary'],
      ).props.onPress as () => void
    )();
    (
      findElement(
        rerendered,
        (el) =>
          el.type === 'Pressable' &&
          String(el.props.accessibilityLabel ?? '').includes('Họp báo giá Q4'),
      ).props.onPress as () => void
    )();
    await flushAsync();

    expect(mock.week).toHaveBeenCalledTimes(0);
    expect(mock.list).toHaveBeenCalledTimes(0);
    expect(mock.alertGet).toHaveBeenCalledTimes(0);
    expect(mock.loadWeek).toHaveBeenCalledTimes(0);
    expect(mock.orgGet).toHaveBeenCalledTimes(0);
    expect(mock.add).toHaveBeenCalledTimes(0);
    expect(mock.remove).toHaveBeenCalledTimes(0);
    expect(mock.alertSet).toHaveBeenCalledTimes(0);
    expect(sharePort.copyText).toHaveBeenCalledTimes(0);
    expect(sharePort.shareText).toHaveBeenCalledTimes(0);
    expect(onOpenMeeting).toHaveBeenCalledTimes(0);
    expect(tree).toBeDefined();
  });

  it('uses NUL (\\0) scope delimiter so serverUrl/orgSlug containing colons cannot collide', () => {
    const server1 = 'https://a:b';
    const org1 = 'c';
    const server2 = 'https://a';
    const org2 = 'b:c';
    seedOrgQueries(queryState.qc, org1, USER_1, server1);
    seedOrgQueries(queryState.qc, org2, USER_1, server2);

    runtimeMock.sessionState = {
      status: 'active',
      readOnly: false,
      serverUrl: server1,
      orgSlug: org1,
    };
    renderInsights(baseProps({ serverUrl: server1, orgSlug: org1 }));

    // Switching from (https://a:b, c) to (https://a, b:c) MUST detect a scope change and purge old scope.
    runtimeMock.sessionState = {
      status: 'active',
      readOnly: false,
      serverUrl: server2,
      orgSlug: org2,
    };
    renderInsights(baseProps({ serverUrl: server2, orgSlug: org2 }));

    expect(
      queryState.qc.getQueryData(['meetings', 'tracker-week', server1, org1, USER_1, 0]),
    ).toBeUndefined();
    expect(
      queryState.qc.getQueryData(['meetings', 'tracker-list', server1, org1, USER_1]),
    ).toBeUndefined();
    expect(
      queryState.qc.getQueryData(['meetings', 'tracker-alert', server1, org1, USER_1]),
    ).toBeUndefined();
    expect(
      queryState.qc.getQueryData(['meetings', 'load-week', server1, org1, USER_1, 0]),
    ).toBeUndefined();
    expect(
      queryState.qc.getQueryData(['meetings', 'insights-members', server1, org1, USER_1]),
    ).toBeUndefined();

    // New scope's queries stay intact.
    expect(
      queryState.qc.getQueryData(['meetings', 'tracker-week', server2, org2, USER_1, 0]),
    ).toBeDefined();
    expect(
      queryState.qc.getQueryData(['meetings', 'load-week', server2, org2, USER_1, 0]),
    ).toBeDefined();
  });

  it('immediately cancels and removes all 5 Insights React Query keys on sign-out, epoch bump, org/user switch, unmount, and role downgrade', () => {
    const cancelSpy = vi.spyOn(queryState.qc, 'cancelQueries');
    const removeSpy = vi.spyOn(queryState.qc, 'removeQueries');

    const assertAll5Purged = (orgSlug: string, userId = USER_1) => {
      expect(
        queryState.qc.getQueryData(['meetings', 'tracker-week', SERVER, orgSlug, userId, 0]),
      ).toBeUndefined();
      expect(
        queryState.qc.getQueryData(['meetings', 'tracker-list', SERVER, orgSlug, userId]),
      ).toBeUndefined();
      expect(
        queryState.qc.getQueryData(['meetings', 'tracker-alert', SERVER, orgSlug, userId]),
      ).toBeUndefined();
      expect(
        queryState.qc.getQueryData(['meetings', 'load-week', SERVER, orgSlug, userId, 0]),
      ).toBeUndefined();
      expect(
        queryState.qc.getQueryData(['meetings', 'insights-members', SERVER, orgSlug, userId]),
      ).toBeUndefined();
    };

    // 1. Sign-out via session.subscribe purges all 5 keys for ORG_A while keeping ORG_B intact.
    renderInsights(baseProps());
    cancelSpy.mockClear();
    removeSpy.mockClear();

    runtimeMock.sessionState = {
      status: 'signed-out',
      readOnly: false,
      serverUrl: SERVER,
      orgSlug: ORG_A,
    };
    for (const listener of runtimeMock.sessionListeners) listener();

    assertAll5Purged(ORG_A, USER_1);
    expect(cancelSpy).toHaveBeenCalledTimes(5);
    expect(removeSpy).toHaveBeenCalledTimes(5);
    expect(
      queryState.qc.getQueryData(['meetings', 'tracker-week', SERVER, ORG_B, USER_1, 0]),
    ).toBeDefined();

    // 2. meetingsCache.epoch() bump via session.subscribe purges all 5 keys immediately.
    unmountDriver();
    seedOrgQueries(queryState.qc, ORG_A, USER_1);
    runtimeMock.sessionState = {
      status: 'active',
      readOnly: false,
      serverUrl: SERVER,
      orgSlug: ORG_A,
    };
    runtimeMock.cacheEpoch = 1;
    renderInsights(baseProps());
    cancelSpy.mockClear();
    removeSpy.mockClear();

    runtimeMock.cacheEpoch = 2;
    for (const listener of runtimeMock.sessionListeners) listener();
    assertAll5Purged(ORG_A, USER_1);
    expect(cancelSpy).toHaveBeenCalledTimes(5);
    expect(removeSpy).toHaveBeenCalledTimes(5);

    // 3. Epoch bump observed on render also purges all 5 keys.
    unmountDriver();
    seedOrgQueries(queryState.qc, ORG_A, USER_1);
    runtimeMock.cacheEpoch = 3;
    renderInsights(baseProps());
    runtimeMock.cacheEpoch = 4;
    renderInsights(baseProps());
    assertAll5Purged(ORG_A, USER_1);

    // 4. User switch (USER_1 -> USER_2) purges USER_1's 5 keys while keeping USER_2 intact.
    unmountDriver();
    seedOrgQueries(queryState.qc, ORG_A, USER_1);
    seedOrgQueries(queryState.qc, ORG_A, USER_2);
    runtimeMock.cacheEpoch = 5;
    runtimeMock.boundUserId = USER_1;
    renderInsights(baseProps({ userId: USER_1 }));

    runtimeMock.boundUserId = USER_2;
    renderInsights(baseProps({ userId: USER_2 }));
    assertAll5Purged(ORG_A, USER_1);
    expect(
      queryState.qc.getQueryData(['meetings', 'tracker-week', SERVER, ORG_A, USER_2, 0]),
    ).toBeDefined();

    // 5. Role downgrade (owner -> member) cancels + removes load-week and insights-members only.
    renderInsights(baseProps({ userId: USER_2, role: 'member' }));
    expect(
      queryState.qc.getQueryData(['meetings', 'load-week', SERVER, ORG_A, USER_2, 0]),
    ).toBeUndefined();
    expect(
      queryState.qc.getQueryData(['meetings', 'insights-members', SERVER, ORG_A, USER_2]),
    ).toBeUndefined();
    expect(
      queryState.qc.getQueryData(['meetings', 'tracker-week', SERVER, ORG_A, USER_2, 0]),
    ).toBeDefined();

    // 6. Unmount purges all 5 keys for the active scope.
    unmountDriver();
    assertAll5Purged(ORG_A, USER_2);
  });

  it('stamps query errors with scope/epoch/isStaleSession, suppresses stale-session danger banners, and gates revocation useEffect on active scope/epoch', async () => {
    expect(isStaleInsightsSessionError({ isStaleSession: true })).toBe(true);
    expect(isStaleInsightsSessionError({ message: 'stale-session' })).toBe(true);
    expect(isStaleInsightsSessionError({ message: 'stale-session', reason: 'offline' })).toBe(false);
    expect(isStaleInsightsSessionError({ message: 'auth', reason: 'auth' })).toBe(false);
    expect(isStaleInsightsSessionError(null)).toBe(false);

    // Real failure from queryFn carries scope + epoch + reason without isStaleSession.
    const mock = makeFullMockClient({
      week: async () => {
        throw Object.assign(new Error('Too many requests'), {
          status: 429,
          code: 'RATE_LIMITED',
          retryAfterSeconds: 15,
        });
      },
    });
    runtimeMock.client = mock.client;
    renderInsights(baseProps());
    let thrown: unknown;
    try {
      await queryState.captured.get('tracker-week')!.queryFn({
        signal: new AbortController().signal,
      });
    } catch (err) {
      thrown = err;
    }
    expect((thrown as { reason?: string }).reason).toBe('rate-limited');
    expect((thrown as { epoch?: number }).epoch).toBe(1);
    expect((thrown as { scope?: string }).scope).toBe(`${SERVER}\0${ORG_A}\0${USER_1}`);
    expect((thrown as { isStaleSession?: boolean }).isStaleSession).toBeUndefined();

    // Stale-session errors on all 4 rendered queries suppress danger banners and Retry buttons completely.
    unmountDriver();
    seedOrgQueries(queryState.qc, ORG_A, USER_1);
    const staleErr = Object.assign(new Error('stale-session'), {
      isStaleSession: true as const,
      epoch: 1,
      scope: `${SERVER}\0${ORG_A}\0${USER_1}`,
    });
    queryState.errors.set(
      JSON.stringify(['meetings', 'tracker-week', SERVER, ORG_A, USER_1, 0]),
      staleErr,
    );
    queryState.errors.set(
      JSON.stringify(['meetings', 'tracker-list', SERVER, ORG_A, USER_1]),
      staleErr,
    );
    queryState.errors.set(
      JSON.stringify(['meetings', 'tracker-alert', SERVER, ORG_A, USER_1]),
      staleErr,
    );
    queryState.errors.set(
      JSON.stringify(['meetings', 'load-week', SERVER, ORG_A, USER_1, 0]),
      staleErr,
    );
    const onScopeRevoked = vi.fn();
    const staleTree = renderInsights(baseProps({ onScopeRevoked }));
    expect(findBannerTexts(staleTree, 'danger')).toEqual([]);
    expect(findBannerTexts(staleTree, 'warn')).toEqual([]);
    expect(
      findElements(
        staleTree,
        (el) =>
          el.type === SecondaryButton && el.props.label === MESSAGES.vi['meetings.insights.retry'],
      ),
    ).toHaveLength(0);
    expect(onScopeRevoked).toHaveBeenCalledTimes(0);

    // Revocation error stamped with stale scope or stale epoch MUST NOT trigger revocation.
    unmountDriver();
    seedOrgQueries(queryState.qc, ORG_A, USER_1);
    queryState.errors.clear();
    runtimeMock.cacheEpoch = 2;
    queryState.errors.set(
      JSON.stringify(['meetings', 'tracker-week', SERVER, ORG_A, USER_1, 0]),
      Object.assign(new Error('auth'), {
        reason: 'auth',
        epoch: 1,
        scope: `${SERVER}\0${ORG_A}\0${USER_1}`,
      }),
    );
    queryState.errors.set(
      JSON.stringify(['meetings', 'load-week', SERVER, ORG_A, USER_1, 0]),
      Object.assign(new Error('module-disabled'), {
        reason: 'module-disabled',
        epoch: 2,
        scope: `${SERVER}\0${ORG_B}\0${USER_1}`,
      }),
    );
    renderInsights(baseProps({ onScopeRevoked }));
    expect(onScopeRevoked).toHaveBeenCalledTimes(0);
    expect(runtimeMock.clearScope).toHaveBeenCalledTimes(0);
    expect(
      queryState.qc.getQueryData(['meetings', 'tracker-list', SERVER, ORG_A, USER_1]),
    ).toBeDefined();

    // A stale-epoch error on an earlier query MUST NOT shadow a live revocation on a later query,
    // and re-rendering after clearScope synchronously bumps cacheEpoch MUST NOT re-trigger or purge the preserved query.
    unmountDriver();
    seedOrgQueries(queryState.qc, ORG_A, USER_1);
    queryState.errors.clear();
    runtimeMock.clearScope.mockClear();
    onScopeRevoked.mockClear();
    runtimeMock.cacheEpoch = 2;
    queryState.errors.set(
      JSON.stringify(['meetings', 'tracker-week', SERVER, ORG_A, USER_1, 0]),
      Object.assign(new Error('auth'), {
        reason: 'auth',
        epoch: 1,
        scope: `${SERVER}\0${ORG_A}\0${USER_1}`,
      }),
    );
    const liveLoadRevokeErr = Object.assign(new Error('module-disabled'), {
      reason: 'module-disabled',
      epoch: 2,
      scope: `${SERVER}\0${ORG_A}\0${USER_1}`,
    });
    queryState.errors.set(
      JSON.stringify(['meetings', 'load-week', SERVER, ORG_A, USER_1, 0]),
      liveLoadRevokeErr,
    );
    renderInsights(baseProps({ onScopeRevoked }));
    // Re-render after clearScope synchronously bumped cacheEpoch (2 -> 3): preserved load-week stays, no duplicate callbacks.
    renderInsights(baseProps({ onScopeRevoked }));
    expect(runtimeMock.cacheEpoch).toBe(3);
    expect(runtimeMock.clearScope).toHaveBeenCalledTimes(1);
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);
    expect(onScopeRevoked).toHaveBeenCalledWith('module-disabled');
    expect(
      queryState.qc.getQueryData(['meetings', 'tracker-list', SERVER, ORG_A, USER_1]),
    ).toBeUndefined();
    expect(
      queryState.qc.getQueryData(['meetings', 'load-week', SERVER, ORG_A, USER_1, 0]),
    ).toBeDefined();

    // External cache epoch bump (without session change) does NOT deadlock brand-new queryFn or live-read actions.
    unmountDriver();
    seedOrgQueries(queryState.qc, ORG_A, USER_1);
    queryState.errors.clear();
    runtimeMock.cacheEpoch = 10;
    const liveMock = makeFullMockClient();
    runtimeMock.client = liveMock.client;
    renderInsights(baseProps());
    runtimeMock.cacheEpoch = 11;
    const freshWeek = await queryState.captured
      .get('tracker-week')!
      .queryFn({ signal: new AbortController().signal });
    expect(freshWeek).toBeDefined();
    expect(liveMock.week).toHaveBeenCalledTimes(1);
  });

  it('returns immediately after triggerScopeRevocation in handleAddTerm, handleRemoveTerm, and handleToggleAlert without re-setting danger banners', async () => {
    const moduleDisabledErr = Object.assign(new Error('Module disabled'), {
      status: 403,
      code: 'MODULE_DISABLED',
    });
    const mock = makeFullMockClient({
      add: async () => {
        throw moduleDisabledErr;
      },
      remove: async () => {
        throw moduleDisabledErr;
      },
      alertSet: async () => {
        throw moduleDisabledErr;
      },
    });
    runtimeMock.client = mock.client;

    // 1. handleAddTerm
    const onRevokedAdd = vi.fn();
    let tree = renderInsights(baseProps({ onScopeRevoked: onRevokedAdd }));
    (
      findElement(
        tree,
        (el) =>
          el.type === 'TextInput' &&
          el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.addLabel'],
      ).props.onChangeText as (v: string) => void
    )('Báo giá');
    tree = renderInsights(baseProps({ onScopeRevoked: onRevokedAdd }));
    (
      findElement(
        tree,
        (el) =>
          el.type === PrimaryButton &&
          el.props.label === MESSAGES.vi['meetings.insights.trackers.addButton'],
      ).props.onPress as () => void
    )();
    await flushAsync();
    tree = renderInsights(baseProps({ onScopeRevoked: onRevokedAdd }));
    expect(onRevokedAdd).toHaveBeenCalledWith('module-disabled');
    expect(findBannerTexts(tree, 'danger')).toEqual([]);

    // 2. handleRemoveTerm
    unmountDriver();
    seedOrgQueries(queryState.qc, ORG_A, USER_1);
    const onRevokedRemove = vi.fn();
    tree = renderInsights(baseProps({ onScopeRevoked: onRevokedRemove }));
    (
      findElement(
        tree,
        (el) =>
          el.type === SecondaryButton &&
          el.props.label === MESSAGES.vi['meetings.insights.trackers.removeShort'],
      ).props.onPress as () => void
    )();
    await flushAsync();
    tree = renderInsights(baseProps({ onScopeRevoked: onRevokedRemove }));
    expect(onRevokedRemove).toHaveBeenCalledWith('module-disabled');
    expect(findBannerTexts(tree, 'danger')).toEqual([]);

    // 3. handleToggleAlert
    unmountDriver();
    seedOrgQueries(queryState.qc, ORG_A, USER_1);
    const onRevokedAlert = vi.fn();
    tree = renderInsights(baseProps({ onScopeRevoked: onRevokedAlert }));
    (findElement(tree, (el) => el.type === CheckboxRow).props.onToggle as () => void)();
    await flushAsync();
    tree = renderInsights(baseProps({ onScopeRevoked: onRevokedAlert }));
    expect(onRevokedAlert).toHaveBeenCalledWith('module-disabled');
    expect(findBannerTexts(tree, 'danger')).toEqual([]);
  });

  it('guards handleRefreshAll with synchronous refreshInFlightRef lock and locks/disables all 4 section Retry buttons while fetching or retrying', async () => {
    // 1. Synchronous lock on handleRefreshAll
    const refreshDeferred = createDeferred<unknown>();
    queryState.refetchSpies.set(
      'tracker-week',
      vi.fn(() => refreshDeferred.promise),
    );
    queryState.refetchSpies.set(
      'tracker-list',
      vi.fn(async () => ({})),
    );
    queryState.refetchSpies.set(
      'tracker-alert',
      vi.fn(async () => ({})),
    );
    queryState.refetchSpies.set(
      'load-week',
      vi.fn(async () => ({})),
    );
    queryState.refetchSpies.set(
      'insights-members',
      vi.fn(async () => ({})),
    );
    queryState.errors.set(
      JSON.stringify(['meetings', 'tracker-week', SERVER, ORG_A, USER_1, 0]),
      Object.assign(new Error('offline'), { reason: 'offline' }),
    );

    const props = baseProps();
    let tree = renderInsights(props);
    const offlineRetryBtn = findElement(
      tree,
      (el) =>
        el.type === SecondaryButton && el.props.label === MESSAGES.vi['meetings.insights.retry'],
    );
    const pressOfflineRetry = offlineRetryBtn.props.onPress as () => void;

    // Rapid double-tap before re-render fires refetch only ONCE.
    pressOfflineRetry();
    pressOfflineRetry();
    expect(queryState.refetchSpies.get('tracker-week')).toHaveBeenCalledTimes(1);
    expect(queryState.refetchSpies.get('load-week')).toHaveBeenCalledTimes(1);

    // While in-flight, Retry button is disabled and busy.
    tree = renderInsights(props);
    const busyRetryBtn = findElement(
      tree,
      (el) =>
        el.type === SecondaryButton && el.props.label === MESSAGES.vi['meetings.insights.retry'],
    );
    expect(busyRetryBtn.props.disabled).toBe(true);
    expect(busyRetryBtn.props.busy).toBe(true);

    // Release lock after promise settles and confirm subsequent refresh works.
    refreshDeferred.resolve({});
    await flushAsync();
    tree = renderInsights(props);
    const unlockedRetryBtn = findElement(
      tree,
      (el) =>
        el.type === SecondaryButton && el.props.label === MESSAGES.vi['meetings.insights.retry'],
    );
    expect(unlockedRetryBtn.props.disabled).toBe(false);
    (unlockedRetryBtn.props.onPress as () => void)();
    expect(queryState.refetchSpies.get('tracker-week')).toHaveBeenCalledTimes(2);

    // 2. Per-section Retry buttons: disabled while isFetching AND synchronously locked against double-taps.
    unmountDriver();
    seedOrgQueries(queryState.qc, ORG_A, USER_1);
    queryState.errors.clear();
    queryState.refetchSpies.clear();
    const sectionDeferreds = {
      'tracker-week': createDeferred<unknown>(),
      'tracker-list': createDeferred<unknown>(),
      'tracker-alert': createDeferred<unknown>(),
      'load-week': createDeferred<unknown>(),
    };
    for (const [kind, def] of Object.entries(sectionDeferreds)) {
      queryState.refetchSpies.set(
        kind,
        vi.fn(() => def.promise),
      );
    }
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

    // While fetching: all 4 Retry buttons are disabled & busy, and onPress is a no-op.
    queryState.fetching.add('tracker-week');
    queryState.fetching.add('tracker-list');
    queryState.fetching.add('tracker-alert');
    queryState.fetching.add('load-week');
    tree = renderInsights(baseProps());
    const fetchingButtons = findElements(
      tree,
      (el) =>
        el.type === SecondaryButton && el.props.label === MESSAGES.vi['meetings.insights.retry'],
    );
    expect(fetchingButtons).toHaveLength(4);
    for (const btn of fetchingButtons) {
      expect(btn.props.disabled).toBe(true);
      expect(btn.props.busy).toBe(true);
      (btn.props.onPress as () => void)();
    }
    expect(queryState.refetchSpies.get('tracker-week')).toHaveBeenCalledTimes(0);
    expect(queryState.refetchSpies.get('tracker-list')).toHaveBeenCalledTimes(0);
    expect(queryState.refetchSpies.get('tracker-alert')).toHaveBeenCalledTimes(0);
    expect(queryState.refetchSpies.get('load-week')).toHaveBeenCalledTimes(0);

    // When not fetching: rapid double-tap on each of the 4 Retry buttons fires only once.
    queryState.fetching.clear();
    tree = renderInsights(baseProps());
    const readyButtons = findElements(
      tree,
      (el) =>
        el.type === SecondaryButton && el.props.label === MESSAGES.vi['meetings.insights.retry'],
    );
    expect(readyButtons).toHaveLength(4);
    for (const btn of readyButtons) {
      const press = btn.props.onPress as () => void;
      press();
      press();
    }
    expect(queryState.refetchSpies.get('tracker-week')).toHaveBeenCalledTimes(1);
    expect(queryState.refetchSpies.get('tracker-list')).toHaveBeenCalledTimes(1);
    expect(queryState.refetchSpies.get('tracker-alert')).toHaveBeenCalledTimes(1);
    expect(queryState.refetchSpies.get('load-week')).toHaveBeenCalledTimes(1);

    for (const def of Object.values(sectionDeferreds)) def.resolve({});
    await flushAsync();
  });

  it('fences onOpenMeeting on active bound session, non-blank meetingId, and synchronous double-tap lock for both tracker and series rows', async () => {
    const openDeferred = createDeferred<void>();
    const onOpenMeeting = vi.fn(() => openDeferred.promise);
    const props = baseProps({ onOpenMeeting });
    let tree = renderInsights(props);

    const trackerMeetingBtn = findElement(
      tree,
      (el) =>
        el.type === 'Pressable' &&
        String(el.props.accessibilityLabel ?? '').includes('Họp báo giá Q4'),
    );
    const seriesMeetingBtn = findElement(
      tree,
      (el) =>
        el.type === 'Pressable' &&
        String(el.props.accessibilityLabel ?? '').includes('Giao ban tuần'),
    );

    // Rapid double-tap on tracker row + cross-tap on series row while promise is pending: only 1 open fires.
    (trackerMeetingBtn.props.onPress as () => void)();
    (trackerMeetingBtn.props.onPress as () => void)();
    (seriesMeetingBtn.props.onPress as () => void)();
    expect(onOpenMeeting).toHaveBeenCalledTimes(1);
    expect(onOpenMeeting).toHaveBeenCalledWith(MEETING_1);

    // Once promise settles, tapping the series row opens MEETING_2.
    openDeferred.resolve();
    await flushAsync();
    (seriesMeetingBtn.props.onPress as () => void)();
    expect(onOpenMeeting).toHaveBeenCalledTimes(2);
    expect(onOpenMeeting).toHaveBeenLastCalledWith(MEETING_2);
    // Flush microtask/promise lock release so the next tap exercises the unbound-session gate directly.
    await flushAsync();

    // Unbound session blocks onOpenMeeting completely.
    runtimeMock.boundUserId = null;
    (trackerMeetingBtn.props.onPress as () => void)();
    expect(onOpenMeeting).toHaveBeenCalledTimes(2);

    // Blank / invisible-only meetingId is disabled and blocked.
    unmountDriver();
    runtimeMock.boundUserId = USER_1;
    const blankIdWeek: MeetingTrackerWeek = {
      ...makeTrackerWeek(),
      terms: [
        {
          id: TERM_1,
          term: 'Chiết khấu',
          count: 1,
          meetings: [{ meetingId: '   \u200b\u202e  ', title: 'Họp rỗng ID', count: 1 }],
          moreMeetings: 0,
        },
      ],
    };
    queryState.qc.setQueryData(['meetings', 'tracker-week', SERVER, ORG_A, USER_1, 0], blankIdWeek);
    onOpenMeeting.mockClear();
    tree = renderInsights(props);
    const blankRow = findElement(
      tree,
      (el) =>
        el.type === 'Pressable' &&
        String(el.props.accessibilityLabel ?? '').includes('Họp rỗng ID'),
    );
    expect(blankRow.props.disabled).toBe(true);
    (blankRow.props.onPress as () => void)();
    expect(onOpenMeeting).toHaveBeenCalledTimes(0);
  });

  it('scrubs Hermes-unsafe Unicode chars across inputs, displayed strings, and share text, and clamps untrusted numeric counts', async () => {
    // 1. normalizeTrackerInput strips control/bidi/ZWSP/tag/lone-surrogate while preserving NFC & trailing spaces.
    expect(
      normalizeTrackerInput('\u202eChiết\u200b khấu\ud800\n\u{e0041}Q4\u0000 '),
    ).toBe('Chiết khấu Q4 ');
    expect(normalizeTrackerInput('\udc00\ud800\u200c\ufeff')).toBe('');

    // 2. Numeric clamping helpers reject NaN, Infinity, negative, and non-numbers.
    expect(clampInsightsNonNegativeInt(Number.NaN)).toBe(0);
    expect(clampInsightsNonNegativeInt(Number.POSITIVE_INFINITY)).toBe(0);
    expect(clampInsightsNonNegativeInt(-7)).toBe(0);
    expect(clampInsightsNonNegativeInt(4.9)).toBe(4);
    expect(clampInsightsNonNegativeInt('99')).toBe(0);
    expect(clampInsightsRetryAfterSeconds(Number.NaN)).toBeNull();
    expect(clampInsightsRetryAfterSeconds(Number.POSITIVE_INFINITY)).toBeNull();
    expect(clampInsightsRetryAfterSeconds(0)).toBeNull();
    expect(clampInsightsRetryAfterSeconds(-3)).toBeNull();
    expect(clampInsightsRetryAfterSeconds(2.1)).toBe(3);

    // 3. Multiline share sanitizer preserves sub-bullets while removing invisible/bidi/lone surrogates.
    expect(
      sanitizeInsightsShareText('Header\u202e\r\n\r\n\r\n  * Bullet\u200b\ud800 (2)\n\u0000Line'),
    ).toBe('Header\n\n  * Bullet (2)\nLine');

    // 4. Rendered UI scrubs dirty terms, titles, filter echo, member names, series titles, and clamps NaN/Infinity/-ve counts.
    const dirtyWeek = {
      weekStart: '2026-12-14',
      weekEnd: '2026-12-20',
      tracked: 3.9,
      meetings: Number.NaN,
      cut: false,
      terms: [
        {
          id: TERM_1,
          term: '\u202eChiết\u200b khấu\ud800\u{e0041}',
          count: Number.POSITIVE_INFINITY,
          meetings: [
            {
              meetingId: MEETING_1,
              title: '\u202eHọp\u200c báo giá\udc00\nQ4',
              count: -5,
            },
          ],
          moreMeetings: Number.NaN,
        },
      ],
    } as unknown as MeetingTrackerWeek;
    const dirtyTerms = {
      terms: [{ id: TERM_1, term: '\u202eChiết\u200b khấu\ud800' }],
    } as unknown as MeetingTrackerTermsResult;
    const dirtyLoad = {
      weeksBack: 0,
      weekStart: '2026-12-14',
      weekEnd: '2026-12-20',
      meetings: Number.NaN,
      personMinutes: -120,
      members: [{ userId: USER_1, meetings: Number.POSITIVE_INFINITY, minutes: Number.NaN }],
      series: [
        {
          seriesId: SERIES_1,
          latestMeetingId: MEETING_2,
          title: '\u202eGiao\u200b ban\ud800 tuần',
          meetings: -4,
          averageMinutes: Number.NaN,
          soloMeetings: Number.POSITIVE_INFINITY,
          withMinutes: -1,
          openItems: [Number.NaN, -3],
          signals: ['few_people', 'no_minutes', 'items_piling'],
        },
      ],
      seriesCut: false,
    } as unknown as MeetingLoadWeek;
    const dirtyMembers: OrgMemberSummary[] = [
      { userId: USER_1, displayName: '\u202eMinh\u200b An\ud800', email: 'an@example.com', role: 'owner' },
    ];

    queryState.qc.setQueryData(['meetings', 'tracker-week', SERVER, ORG_A, USER_1, 0], dirtyWeek);
    queryState.qc.setQueryData(['meetings', 'tracker-list', SERVER, ORG_A, USER_1], dirtyTerms);
    queryState.qc.setQueryData(['meetings', 'load-week', SERVER, ORG_A, USER_1, 0], dirtyLoad);
    queryState.qc.setQueryData(['meetings', 'insights-members', SERVER, ORG_A, USER_1], dirtyMembers);

    const sharedPayloads: string[] = [];
    const sharePort: SharePort = {
      copyText: vi.fn(async (text: string) => {
        sharedPayloads.push(text);
        return true;
      }),
      shareText: vi.fn(async (input: { message: string }) => {
        sharedPayloads.push(input.message);
        return 'shared' as const;
      }),
    };

    let tree = renderInsights(baseProps({ sharePort }));
    const renderedText = extractText(tree);
    expect(renderedText).toContain('Chiết khấu');
    expect(renderedText).toContain('Họp báo giá Q4');
    expect(renderedText).toContain('Minh An');
    expect(renderedText).toContain('Giao ban tuần');
    expect(renderedText).not.toContain('\u202e');
    expect(renderedText).not.toContain('\u200b');
    expect(renderedText).not.toContain('\u200c');
    expect(renderedText).not.toContain('\ud800');
    expect(renderedText).not.toContain('\udc00');
    expect(renderedText).not.toContain('NaN');
    expect(renderedText).not.toContain('Infinity');
    expect(renderedText).not.toContain('-5');
    expect(renderedText).not.toContain('-4');
    expect(renderedText).not.toContain('-3');

    // Share outputs for dirty trackerWeek and dirtyLoad also clamp NaN/Infinity/-ve counts and scrub bidi/surrogates.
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
    expect(sharedPayloads).toHaveLength(2);
    await flushAsync();
    for (const payload of sharedPayloads) {
      expect(payload).not.toContain('NaN');
      expect(payload).not.toContain('Infinity');
      expect(payload).not.toContain('\u202e');
      expect(payload).not.toContain('\u200b');
      expect(payload).not.toContain('\ud800');
      expect(payload).not.toContain('\udc00');
      expect(payload).not.toContain('-5');
      expect(payload).not.toContain('-4');
    }

    // Filter echo text also scrubs dirty chars.
    const filterInput = findElement(
      tree,
      (el) =>
        el.type === 'TextInput' &&
        el.props.accessibilityLabel === MESSAGES.vi['meetings.insights.trackers.filterLabel'],
    );
    (filterInput.props.onChangeText as (v: string) => void)('\u202ekhông\u200b khớp\ud800');
    tree = renderInsights(baseProps({ sharePort }));
    const emptyFilterText = extractText(tree);
    expect(emptyFilterText).toContain('không khớp');
    expect(emptyFilterText).not.toContain('\u202e');
    expect(emptyFilterText).not.toContain('\u200b');
    expect(emptyFilterText).not.toContain('\ud800');
  });

  it('enforces mobile source guardrails on MeetingInsightsView (zero Hermes-forbidden regexes, zero kernel-contract, zero console.*, zero em/en dashes, NUL scope delimiter)', () => {
    const mobileRoot = join(import.meta.dirname, '..');
    const src = readFileSync(
      join(mobileRoot, 'src/screens/meetings/MeetingInsightsView.tsx'),
      'utf8',
    );
    expect(src.split('\n')[0]).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
    expect(src).not.toMatch(/\\[pP]\{/);
    expect(src).not.toContain('(?<=');
    expect(src).not.toContain('(?<!');
    const forbiddenContract = ['@ludy', 'kernel-contract'].join('/');
    expect(src).not.toContain(forbiddenContract);
    expect(src).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
    expect(src).not.toContain('\u2014');
    expect(src).not.toContain('\u2013');
    expect(src).toContain('`${serverUrl}\\0${orgSlug}\\0${normalizedUserId}`');
    expect(src).toContain('enabled: canViewLoad && !isReadOnly && isActiveTab');
    const fencedMatches = src.match(/onKernelError:\s*makeFencedKernelError\(/g) ?? [];
    expect(fencedMatches).toHaveLength(8);
  });
});
