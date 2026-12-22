// SPDX-License-Identifier: AGPL-3.0-only
// Wave 88-91 hardening regression tests for Mobile SeriesFollowThroughCard (#11341):
// 1. Strict fail-closed user binding (non-empty trimmed userId + exact bound === userId, never bound === null)
// 2. Fenced onKernelError across all 4 RPC calls (openItems, list, set, appendToNotes)
// 3. TanStack Query cache purge on accessRevoked, session invalidation, and auth/module-disabled/not-found
// 4. Synchronous retry locks (card Retry & picker Retry) and navigation tap fencing
// 5. Hermes-safe Unicode display hygiene, retryAfterSeconds clamping, polite live regions, and >= 48dp targets

import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type {
  MeetingListItem,
  MeetingSeriesOpenItems,
} from '../src/screens/meetings/model.ts';
import {
  hasLoneSurrogate,
  hasStrippedDisplayChar,
} from '../src/screens/meetings/hermes-unicode.ts';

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

interface RegisteredSeriesQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
}

interface MockSeriesQueryState {
  data: MeetingSeriesOpenItems | undefined;
  isPending: boolean;
  isFetching: boolean;
  isError: boolean;
  error:
    | (Error & {
        reason?: string;
        retryAfterSeconds?: number | null;
        epoch?: number;
        scope?: string;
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

const queryHarness = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  registered: null as RegisteredSeriesQuery | null,
  state: {
    data: undefined as MeetingSeriesOpenItems | undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => undefined),
  } as MockSeriesQueryState,
}));

const actionsMock = vi.hoisted(() => ({
  loadMeetingSeriesOpenItems: vi.fn(),
  loadEligibleSeriesPreviousMeetings: vi.fn(),
  setMeetingSeries: vi.fn(),
  appendContextHistoryItemToNotes: vi.fn(),
}));

const stubComponents = vi.hoisted(() => {
  const View = (props: Record<string, unknown>) => props;
  const Text = (props: Record<string, unknown>) => props;
  const TextInput = (props: Record<string, unknown>) => props;
  const Pressable = (props: Record<string, unknown>) => props;
  const ActivityIndicator = (props: Record<string, unknown>) => props;
  const Modal = (props: Record<string, unknown>) => props;
  const ScrollView = (props: Record<string, unknown>) => props;
  const Badge = (props: Record<string, unknown>) => props;
  const Banner = (props: Record<string, unknown>) => props;
  const Body = (props: Record<string, unknown>) => props;
  const LinkButton = (props: Record<string, unknown>) => props;
  const PrimaryButton = (props: Record<string, unknown>) => props;
  const SecondaryButton = (props: Record<string, unknown>) => props;
  const SectionHeading = (props: Record<string, unknown>) => props;
  const Title = (props: Record<string, unknown>) => props;
  return {
    View,
    Text,
    TextInput,
    Pressable,
    ActivityIndicator,
    Modal,
    ScrollView,
    Badge,
    Banner,
    Body,
    LinkButton,
    PrimaryButton,
    SecondaryButton,
    SectionHeading,
    Title,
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
  Modal: stubComponents.Modal,
  Pressable: stubComponents.Pressable,
  ScrollView: stubComponents.ScrollView,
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
  LinkButton: stubComponents.LinkButton,
  PrimaryButton: stubComponents.PrimaryButton,
  SecondaryButton: stubComponents.SecondaryButton,
  SectionHeading: stubComponents.SectionHeading,
  Title: stubComponents.Title,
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
  loadMeetingSeriesOpenItems: (...args: unknown[]) =>
    actionsMock.loadMeetingSeriesOpenItems(...args),
  loadEligibleSeriesPreviousMeetings: (...args: unknown[]) =>
    actionsMock.loadEligibleSeriesPreviousMeetings(...args),
  setMeetingSeries: (...args: unknown[]) => actionsMock.setMeetingSeries(...args),
  appendContextHistoryItemToNotes: (...args: unknown[]) =>
    actionsMock.appendContextHistoryItemToNotes(...args),
}));

const {
  SeriesFollowThroughCard,
  clampRetryAfterSeconds,
  formatSeriesOutcomeError,
  isStrictlyBoundSeriesUser,
} = await import('../src/screens/meetings/SeriesFollowThroughCard.tsx');

type CardProps = Parameters<typeof SeriesFollowThroughCard>[0];

const t = createTranslator('vi');
const MOBILE_ROOT = join(import.meta.dirname, '..');
const SERVER = 'https://api.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_PREV = '00000000-0000-4000-8000-000000000201';
const MEETING_PREV_2 = '00000000-0000-4000-8000-000000000202';
const MEETING_CUR = '00000000-0000-4000-8000-000000000203';
const MEETING_OTHER = '00000000-0000-4000-8000-000000000204';
const ITEM_1 = '00000000-0000-4000-8000-000000000401';

const SERIES_KEY = ['meetings', 'series-open-items', SERVER, ORG_A, USER_1, MEETING_CUR] as const;
const OTHER_SERIES_KEY = [
  'meetings',
  'series-open-items',
  SERVER,
  ORG_A,
  USER_1,
  MEETING_OTHER,
] as const;

function makeCandidate(overrides: Partial<MeetingListItem> = {}): MeetingListItem {
  return {
    id: MEETING_PREV,
    title: 'Họp giao ban tuần 49',
    language: 'vi',
    visibility: 'attendees',
    status: 'ready',
    recorderUserId: USER_1,
    startedAt: '2026-12-10T02:00:00.000Z',
    endedAt: '2026-12-10T03:00:00.000Z',
    lengthSeconds: 3600,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: null,
    audioRetentionDate: '2027-01-10',
    textRetentionDate: null,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: true,
    platform: null,
    readersCount: 2,
    createdAt: '2026-12-10T02:00:00.000Z',
    updatedAt: '2026-12-10T03:00:00.000Z',
    labels: [],
    ...overrides,
  };
}

function makeSeriesData(overrides: Partial<MeetingSeriesOpenItems> = {}): MeetingSeriesOpenItems {
  return {
    meetingId: MEETING_CUR,
    inSeries: true,
    previous: {
      meetingId: MEETING_PREV,
      title: 'Họp giao ban tuần 49',
      startedAt: '2026-12-10T02:00:00.000Z',
    },
    items: [
      {
        id: ITEM_1,
        title: 'Gửi hợp đồng cho khách hàng',
        who: 'Minh',
        whoUserId: USER_1,
        assigneeSeat: null,
        when: 'Thứ 6',
        whenDate: null,
        assigned: true,
        taskStatus: 'in_progress',
        due: null,
      },
    ],
    ...overrides,
  };
}

function makeProps(overrides: Partial<CardProps> = {}): CardProps {
  return {
    meetingId: MEETING_CUR,
    startedAt: '2026-12-17T02:00:00.000Z',
    createdAt: '2026-12-17T02:00:00.000Z',
    recorderUserId: USER_1,
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'owner',
    locale: 'vi',
    isRecorder: true,
    orgMembers: [],
    isReadOnly: false,
    accessRevoked: false,
    hasLiveDetail: true,
    onOpenMeeting: vi.fn(),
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

function findButtonByA11yLabel(
  node: ReactNode,
  component: unknown,
  accessibilityLabel: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, component).find(
    (el) => el.props['accessibilityLabel'] === accessibilityLabel,
  );
}

function getOnPress(el: ReactElement<Record<string, unknown>> | undefined): () => void {
  if (!el) throw new Error('Expected interactive element to be present');
  const onPress = el.props['onPress'];
  if (typeof onPress !== 'function') throw new Error('Expected element to have onPress');
  return onPress as () => void;
}

function pressElement(el: ReactElement<Record<string, unknown>> | undefined): void {
  getOnPress(el)();
}

function findModal(node: ReactNode): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.Modal)[0];
}

function findCardBodyWithoutModal(node: ReactNode): ReactNode {
  if (!isValidElement(node)) return node;
  const props = node.props as Record<string, unknown>;
  const children = props['children'];
  if (!Array.isArray(children)) return node;
  return children.filter(
    (child) => !(isValidElement(child) && Object.is(child.type, stubComponents.Modal)),
  );
}

function findTextStrings(node: ReactNode): string[] {
  return findElementsByType(node, stubComponents.Text)
    .map((el) => el.props['children'])
    .filter((child): child is string => typeof child === 'string');
}

function findBodyTexts(node: ReactNode): string[] {
  return findElementsByType(node, stubComponents.Body)
    .map((el) => el.props['children'])
    .filter((child): child is string => typeof child === 'string');
}

function findPoliteLiveRegionBanners(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  const politeViews = findElementsByType(node, stubComponents.View).filter(
    (el) => el.props['accessibilityLiveRegion'] === 'polite',
  );
  const banners: Array<ReactElement<Record<string, unknown>>> = [];
  for (const view of politeViews) {
    banners.push(...findElementsByType(view, stubComponents.Banner));
  }
  return banners;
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
    const tree = SeriesFollowThroughCard(props);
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
      throw new Error('SeriesFollowThroughCard exceeded render convergence limit');
    }
    return tree;
  }

  function flushDirty(): ReactNode {
    if (!latestProps) throw new Error('Cannot flush before initial render');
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
  queryHarness.qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryHarness.registered = null;
  queryHarness.state = {
    data: makeSeriesData(),
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => undefined),
  };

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

  actionsMock.loadMeetingSeriesOpenItems.mockReset();
  actionsMock.loadEligibleSeriesPreviousMeetings.mockReset();
  actionsMock.setMeetingSeries.mockReset();
  actionsMock.appendContextHistoryItemToNotes.mockReset();
}

describe('SeriesFollowThroughCard hardening (#11341)', () => {
  beforeEach(() => {
    resetHarness();
  });

  afterEach(() => {
    resetHarness();
  });

  describe('1. Strict fail-closed user binding', () => {
    it('isStrictlyBoundSeriesUser fails closed on null, blank, or mismatched user IDs', () => {
      expect(isStrictlyBoundSeriesUser(USER_1, USER_1)).toBe(true);
      expect(isStrictlyBoundSeriesUser(null, USER_1)).toBe(false);
      expect(isStrictlyBoundSeriesUser(null, null)).toBe(false);
      expect(isStrictlyBoundSeriesUser(USER_1, null)).toBe(false);
      expect(isStrictlyBoundSeriesUser('', '')).toBe(false);
      expect(isStrictlyBoundSeriesUser('   ', '   ')).toBe(false);
      expect(isStrictlyBoundSeriesUser(USER_1, '')).toBe(false);
      expect(isStrictlyBoundSeriesUser(USER_1, '   ')).toBe(false);
      expect(isStrictlyBoundSeriesUser(USER_2, USER_1)).toBe(false);
      expect(isStrictlyBoundSeriesUser(` ${USER_1} `, USER_1)).toBe(false);
    });

    it('disables seriesQuery and rejects queryFn entry without RPC when bound === null or userId is blank', async () => {
      runtimeHarness.boundUserId = null;
      const driver = createCardDriver();
      driver.render(makeProps({ userId: USER_1 }));

      expect(queryHarness.registered?.enabled).toBe(false);
      const controller = new AbortController();
      await expect(
        queryHarness.registered!.queryFn({ signal: controller.signal }),
      ).rejects.toThrow('stale-session');
      expect(actionsMock.loadMeetingSeriesOpenItems).not.toHaveBeenCalled();

      // Mutations, picker open, and navigation must all fail closed when bound === null
      const onOpenMeeting = vi.fn();
      driver.render(makeProps({ userId: USER_1, onOpenMeeting }));
      pressElement(
        findButtonByLabel(
          findCardBodyWithoutModal(driver.tree()),
          stubComponents.SecondaryButton,
          t('meetings.detail.series.changeButton'),
        ),
      );
      pressElement(
        findButtonByLabel(
          findCardBodyWithoutModal(driver.tree()),
          stubComponents.SecondaryButton,
          t('meetings.detail.series.unlinkButton'),
        ),
      );
      pressElement(
        findButtonByA11yLabel(
          driver.tree(),
          stubComponents.SecondaryButton,
          t('meetings.detail.contextHistory.addOpenItemA11y', {
            title: 'Gửi hợp đồng cho khách hàng',
          }),
        ),
      );
      pressElement(
        findButtonByA11yLabel(
          driver.tree(),
          stubComponents.Pressable,
          t('meetings.detail.series.openPreviousA11y', {
            title: 'Họp giao ban tuần 49',
          }),
        ),
      );
      expect(actionsMock.loadEligibleSeriesPreviousMeetings).not.toHaveBeenCalled();
      expect(actionsMock.setMeetingSeries).not.toHaveBeenCalled();
      expect(actionsMock.appendContextHistoryItemToNotes).not.toHaveBeenCalled();
      expect(onOpenMeeting).not.toHaveBeenCalled();

      // Blank userId fails closed even if boundUserId were set to whitespace
      runtimeHarness.boundUserId = '   ';
      driver.render(makeProps({ userId: '   ' }));
      expect(queryHarness.registered?.enabled).toBe(false);
      await expect(
        queryHarness.registered!.queryFn({ signal: controller.signal }),
      ).rejects.toThrow('stale-session');
      expect(actionsMock.loadMeetingSeriesOpenItems).not.toHaveBeenCalled();
    });

    it('re-enables seriesQuery when session.subscribe binds matching userId and tears down when unbound', () => {
      runtimeHarness.boundUserId = null;
      const driver = createCardDriver();
      driver.render(makeProps({ userId: USER_1 }));
      expect(queryHarness.registered?.enabled).toBe(false);

      // Session binds to USER_1 -> subscribe triggers revision bump and enables query
      runtimeHarness.boundUserId = USER_1;
      runtimeHarness.emitSessionChange();
      driver.flushDirty();
      expect(queryHarness.registered?.enabled).toBe(true);

      // Seed cache, then unbind user -> subscribe purges cache and disables query
      queryHarness.qc.setQueryData(SERIES_KEY, makeSeriesData());
      runtimeHarness.boundUserId = null;
      runtimeHarness.emitSessionChange();
      driver.flushDirty();
      expect(queryHarness.registered?.enabled).toBe(false);
      expect(queryHarness.qc.getQueryData(SERIES_KEY)).toBeUndefined();
    });
  });

  describe('2. Fenced onKernelError across all 4 RPC calls', () => {
    it('fences seriesQuery onKernelError on abort, epoch, scope, revocation, user binding, and unmount', async () => {
      const driver = createCardDriver();
      driver.render(makeProps());
      const registered = queryHarness.registered!;
      const kernelErr = new Error('HTTP 401');

      // Active matching session -> reports, and queryFn does NOT prematurely removeQueries before throwing
      const removeSpy = vi.spyOn(queryHarness.qc, 'removeQueries');
      const cancelSpy = vi.spyOn(queryHarness.qc, 'cancelQueries');
      actionsMock.loadMeetingSeriesOpenItems.mockImplementationOnce(
        async (deps: { onKernelError?: (err: unknown) => void }) => {
          deps.onKernelError?.(kernelErr);
          return { ok: false, reason: 'auth' };
        },
      );
      await expect(
        registered.queryFn({ signal: new AbortController().signal }),
      ).rejects.toMatchObject({ reason: 'auth' });
      expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
      expect(removeSpy).not.toHaveBeenCalled();
      expect(cancelSpy).not.toHaveBeenCalled();
      runtimeHarness.reportKernelError.mockClear();

      // Scope changed mid-flight -> suppressed
      actionsMock.loadMeetingSeriesOpenItems.mockImplementationOnce(
        async (deps: { onKernelError?: (err: unknown) => void }) => {
          driver.render(makeProps({ meetingId: MEETING_OTHER }));
          deps.onKernelError?.(kernelErr);
          return { ok: false, reason: 'auth' };
        },
      );
      await expect(
        registered.queryFn({ signal: new AbortController().signal }),
      ).rejects.toThrow('stale-session');
      expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

      // Restore scope and verify boundUserId becoming null mid-flight -> suppressed
      driver.render(makeProps());
      const registeredForBind = queryHarness.registered!;
      actionsMock.loadMeetingSeriesOpenItems.mockImplementationOnce(
        async (deps: { onKernelError?: (err: unknown) => void }) => {
          runtimeHarness.boundUserId = null;
          deps.onKernelError?.(kernelErr);
          return { ok: false, reason: 'auth' };
        },
      );
      await expect(
        registeredForBind.queryFn({ signal: new AbortController().signal }),
      ).rejects.toThrow('stale-session');
      expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
      runtimeHarness.boundUserId = USER_1;
      driver.render(makeProps());
      const registeredActive = queryHarness.registered!;

      // Aborted mid-flight -> suppressed
      const abortCtrl = new AbortController();
      actionsMock.loadMeetingSeriesOpenItems.mockImplementationOnce(
        async (deps: { onKernelError?: (err: unknown) => void }) => {
          abortCtrl.abort();
          deps.onKernelError?.(kernelErr);
          return { ok: false, reason: 'auth' };
        },
      );
      await expect(registeredActive.queryFn({ signal: abortCtrl.signal })).rejects.toThrow(
        'stale-session',
      );
      expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

      // Epoch changed mid-flight -> suppressed
      actionsMock.loadMeetingSeriesOpenItems.mockImplementationOnce(
        async (deps: { onKernelError?: (err: unknown) => void }) => {
          runtimeHarness.epoch = 2;
          deps.onKernelError?.(kernelErr);
          return { ok: false, reason: 'auth' };
        },
      );
      await expect(
        registeredActive.queryFn({ signal: new AbortController().signal }),
      ).rejects.toThrow('stale-session');
      expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

      // accessRevoked flipped mid-flight -> suppressed
      actionsMock.loadMeetingSeriesOpenItems.mockImplementationOnce(
        async (deps: { onKernelError?: (err: unknown) => void }) => {
          driver.render(makeProps({ accessRevoked: true }));
          deps.onKernelError?.(kernelErr);
          return { ok: false, reason: 'auth' };
        },
      );
      await expect(
        registeredActive.queryFn({ signal: new AbortController().signal }),
      ).rejects.toThrow('stale-session');
      expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

      // Unmounted mid-flight -> suppressed
      driver.render(makeProps({ accessRevoked: false }));
      const registered2 = queryHarness.registered!;
      actionsMock.loadMeetingSeriesOpenItems.mockImplementationOnce(
        async (deps: { onKernelError?: (err: unknown) => void }) => {
          driver.unmount();
          deps.onKernelError?.(kernelErr);
          return { ok: false, reason: 'auth' };
        },
      );
      await expect(
        registered2.queryFn({ signal: new AbortController().signal }),
      ).rejects.toThrow('stale-session');
      expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
    });

    it('fences loadPickerOptions, handleApplySeries, and handleCarryToNotes onKernelError on sequence, epoch, and unmount', async () => {
      const driver = createCardDriver();
      driver.render(makeProps());
      const kernelErr = new Error('STEP_UP_REQUIRED');

      // 1) loadPickerOptions: stale after picker closes -> suppressed
      const pickerDeferred = createDeferred<{ ok: false; reason: 'auth' }>();
      let capturedPickerOnKernelError: ((err: unknown) => void) | undefined;
      actionsMock.loadEligibleSeriesPreviousMeetings.mockImplementationOnce(
        (deps: { onKernelError?: (err: unknown) => void }) => {
          capturedPickerOnKernelError = deps.onKernelError;
          return pickerDeferred.promise;
        },
      );
      pressElement(
        findButtonByLabel(
          findCardBodyWithoutModal(driver.tree()),
          stubComponents.SecondaryButton,
          t('meetings.detail.series.changeButton'),
        ),
      );
      driver.flushDirty();
      // Close picker -> increments pickerRequestRef
      pressElement(
        findButtonByLabel(
          findModal(driver.tree()),
          stubComponents.SecondaryButton,
          t('meetings.detail.series.pickerClose'),
        ),
      );
      driver.flushDirty();
      capturedPickerOnKernelError?.(kernelErr);
      pickerDeferred.resolve({ ok: false, reason: 'auth' });
      await driver.settle();
      expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

      // 2) handleApplySeries: active -> reports; superseded by epoch bump -> suppressed
      actionsMock.setMeetingSeries.mockImplementationOnce(
        async (deps: { onKernelError?: (err: unknown) => void }) => {
          deps.onKernelError?.(kernelErr);
          return { ok: false, reason: 'kernel-step-up' };
        },
      );
      pressElement(
        findButtonByLabel(
          findCardBodyWithoutModal(driver.tree()),
          stubComponents.SecondaryButton,
          t('meetings.detail.series.unlinkButton'),
        ),
      );
      await driver.settle();
      expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
      runtimeHarness.reportKernelError.mockClear();

      const applyDeferred = createDeferred<{ ok: false; reason: 'auth' }>();
      let capturedApplyOnKernelError: ((err: unknown) => void) | undefined;
      actionsMock.setMeetingSeries.mockImplementationOnce(
        (deps: { onKernelError?: (err: unknown) => void }) => {
          capturedApplyOnKernelError = deps.onKernelError;
          return applyDeferred.promise;
        },
      );
      pressElement(
        findButtonByLabel(
          findCardBodyWithoutModal(driver.tree()),
          stubComponents.SecondaryButton,
          t('meetings.detail.series.unlinkButton'),
        ),
      );
      driver.flushDirty();
      runtimeHarness.epoch = 2;
      runtimeHarness.emitSessionChange();
      driver.flushDirty();
      capturedApplyOnKernelError?.(kernelErr);
      applyDeferred.resolve({ ok: false, reason: 'auth' });
      await driver.settle();
      expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

      // 3) handleCarryToNotes: stale after org switch or unmount -> suppressed
      const carryDeferred = createDeferred<{ ok: false; reason: 'auth' }>();
      let capturedCarryOnKernelError: ((err: unknown) => void) | undefined;
      actionsMock.appendContextHistoryItemToNotes.mockImplementationOnce(
        (deps: { onKernelError?: (err: unknown) => void }) => {
          capturedCarryOnKernelError = deps.onKernelError;
          return carryDeferred.promise;
        },
      );
      pressElement(
        findButtonByA11yLabel(
          driver.tree(),
          stubComponents.SecondaryButton,
          t('meetings.detail.contextHistory.addOpenItemA11y', {
            title: 'Gửi hợp đồng cho khách hàng',
          }),
        ),
      );
      driver.flushDirty();
      driver.unmount();
      capturedCarryOnKernelError?.(kernelErr);
      carryDeferred.resolve({ ok: false, reason: 'auth' });
      await Promise.resolve();
      await Promise.resolve();
      expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
    });
  });

  describe('3. TanStack Query cache purge on revocation and teardown', () => {
    it('purges exact seriesQueryKey on accessRevoked flip and session invalidation without touching other meetings', () => {
      const driver = createCardDriver();
      const props = makeProps();
      driver.render(props);

      queryHarness.qc.setQueryData(SERIES_KEY, makeSeriesData());
      queryHarness.qc.setQueryData(OTHER_SERIES_KEY, makeSeriesData({ meetingId: MEETING_OTHER }));
      const removeSpy = vi.spyOn(queryHarness.qc, 'removeQueries');

      // accessRevoked flips true -> exact purge
      driver.render({ ...props, accessRevoked: true });
      expect(removeSpy).toHaveBeenCalledWith({ queryKey: SERIES_KEY, exact: true });
      expect(queryHarness.qc.getQueryData(SERIES_KEY)).toBeUndefined();
      expect(queryHarness.qc.getQueryData(OTHER_SERIES_KEY)).toBeDefined();

      // Restore and test session.subscribe org switch
      removeSpy.mockClear();
      driver.render({ ...props, accessRevoked: false });
      queryHarness.qc.setQueryData(SERIES_KEY, makeSeriesData());
      runtimeHarness.sessionState = {
        status: 'active',
        serverUrl: SERVER,
        orgSlug: ORG_B,
      };
      runtimeHarness.epoch = 2;
      runtimeHarness.emitSessionChange();
      expect(removeSpy).toHaveBeenCalledWith({ queryKey: SERIES_KEY, exact: true });
      expect(queryHarness.qc.getQueryData(SERIES_KEY)).toBeUndefined();
      expect(queryHarness.qc.getQueryData(OTHER_SERIES_KEY)).toBeDefined();
    });

    it('purges exact seriesQueryKey when query error, picker, setSeries, or carryToNotes returns auth, module-disabled, or not-found', async () => {
      for (const reason of ['auth', 'module-disabled', 'not-found'] as const) {
        resetHarness();
        const onScopeRevoked = vi.fn();
        const onMeetingNotFound = vi.fn();
        const driver = createCardDriver();

        // A) seriesQuery.error effect
        queryHarness.qc.setQueryData(SERIES_KEY, makeSeriesData());
        queryHarness.state = {
          data: undefined,
          isPending: false,
          isFetching: false,
          isError: true,
          error: Object.assign(new Error(reason), { reason, epoch: 1 }),
          refetch: vi.fn(async () => undefined),
        };
        driver.render(makeProps({ onScopeRevoked, onMeetingNotFound }));
        expect(queryHarness.qc.getQueryData(SERIES_KEY)).toBeUndefined();
        if (reason === 'not-found') {
          expect(onMeetingNotFound).toHaveBeenCalledTimes(1);
        } else {
          expect(onScopeRevoked).toHaveBeenCalledTimes(1);
        }

        // B) loadPickerOptions
        queryHarness.state = {
          data: makeSeriesData(),
          isPending: false,
          isFetching: false,
          isError: false,
          error: null,
          refetch: vi.fn(async () => undefined),
        };
        driver.render(makeProps({ onScopeRevoked, onMeetingNotFound }));
        queryHarness.qc.setQueryData(SERIES_KEY, makeSeriesData());
        actionsMock.loadEligibleSeriesPreviousMeetings.mockResolvedValueOnce({ ok: false, reason });
        pressElement(
          findButtonByLabel(
            findCardBodyWithoutModal(driver.tree()),
            stubComponents.SecondaryButton,
            t('meetings.detail.series.changeButton'),
          ),
        );
        await driver.settle();
        expect(queryHarness.qc.getQueryData(SERIES_KEY)).toBeUndefined();

        // C) handleApplySeries switch to non-null previousMeetingId while inSeries === true
        // (exercises !isTerminalScopeFailure guard: must purge and NOT invalidateQueries)
        const invalidateSpy = vi.spyOn(queryHarness.qc, 'invalidateQueries');
        queryHarness.qc.setQueryData(SERIES_KEY, makeSeriesData());
        actionsMock.loadEligibleSeriesPreviousMeetings.mockResolvedValueOnce({
          ok: true,
          value: { items: [makeCandidate({ id: MEETING_PREV_2, title: 'Tuần 48' })], truncated: false },
        });
        actionsMock.setMeetingSeries.mockResolvedValueOnce({ ok: false, reason });
        pressElement(
          findButtonByLabel(
            findCardBodyWithoutModal(driver.tree()),
            stubComponents.SecondaryButton,
            t('meetings.detail.series.changeButton'),
          ),
        );
        await driver.settle();
        pressElement(
          findButtonByA11yLabel(
            findModal(driver.tree()),
            stubComponents.Pressable,
            t('meetings.detail.series.pickerSelectA11y', { title: 'Tuần 48' }),
          ),
        );
        driver.flushDirty();
        pressElement(
          findButtonByLabel(
            findModal(driver.tree()),
            stubComponents.PrimaryButton,
            t('meetings.detail.series.pickerApply'),
          ),
        );
        await driver.settle();
        expect(queryHarness.qc.getQueryData(SERIES_KEY)).toBeUndefined();
        expect(invalidateSpy).not.toHaveBeenCalled();

        // D) handleCarryToNotes
        queryHarness.qc.setQueryData(SERIES_KEY, makeSeriesData());
        actionsMock.appendContextHistoryItemToNotes.mockResolvedValueOnce({ ok: false, reason });
        pressElement(
          findButtonByA11yLabel(
            driver.tree(),
            stubComponents.SecondaryButton,
            t('meetings.detail.contextHistory.addOpenItemA11y', {
              title: 'Gửi hợp đồng cho khách hàng',
            }),
          ),
        );
        await driver.settle();
        expect(queryHarness.qc.getQueryData(SERIES_KEY)).toBeUndefined();
      }
    });

    it('does not write notes cache if accessRevoked flips true while handleCarryToNotes is in flight', async () => {
      const notesKey = ['meetings', 'notes', SERVER, ORG_A, USER_1, MEETING_CUR] as const;
      const carryDeferred = createDeferred<{
        ok: true;
        value: { meetingId: string; body: string; updatedAt: string; alreadyPresent: boolean };
      }>();
      actionsMock.appendContextHistoryItemToNotes.mockReturnValueOnce(carryDeferred.promise);

      const driver = createCardDriver();
      driver.render(makeProps());
      pressElement(
        findButtonByA11yLabel(
          driver.tree(),
          stubComponents.SecondaryButton,
          t('meetings.detail.contextHistory.addOpenItemA11y', {
            title: 'Gửi hợp đồng cho khách hàng',
          }),
        ),
      );
      driver.flushDirty();

      // Flip accessRevoked mid-flight while tenant session remains active
      driver.render(makeProps({ accessRevoked: true }));
      carryDeferred.resolve({
        ok: true,
        value: {
          meetingId: MEETING_CUR,
          body: '- revoked leak',
          updatedAt: '2026-12-17T03:00:00.000Z',
          alreadyPresent: false,
        },
      });
      await driver.settle();
      expect(queryHarness.qc.getQueryData(notesKey)).toBeUndefined();
    });
  });

  describe('4. Synchronous retry and navigation tap locks', () => {
    it('enforces synchronous retryingRef lock and tenant epoch check on card Retry and releases in finally', async () => {
      const refetchDeferred = createDeferred<unknown>();
      const refetchMock = vi
        .fn()
        .mockReturnValueOnce(refetchDeferred.promise)
        .mockRejectedValueOnce(new Error('network-down'))
        .mockResolvedValueOnce(undefined);

      queryHarness.state = {
        data: undefined,
        isPending: false,
        isFetching: false,
        isError: true,
        error: Object.assign(new Error('refused'), { reason: 'refused', epoch: 1 }),
        refetch: refetchMock,
      };

      const driver = createCardDriver();
      driver.render(makeProps());

      const retryBtn = findButtonByLabel(
        findCardBodyWithoutModal(driver.tree()),
        stubComponents.SecondaryButton,
        t('meetings.detail.series.retry'),
      );
      const retryOnPress = getOnPress(retryBtn);

      // Rapid double-tap in the same tick fires refetch ONLY once
      retryOnPress();
      retryOnPress();
      expect(refetchMock).toHaveBeenCalledTimes(1);

      driver.flushDirty();
      const busyRetryBtn = findButtonByLabel(
        findCardBodyWithoutModal(driver.tree()),
        stubComponents.SecondaryButton,
        t('meetings.detail.series.retry'),
      );
      expect(busyRetryBtn?.props['busy']).toBe(true);
      expect(busyRetryBtn?.props['disabled']).toBe(true);

      // Resolve #1 -> lock releases
      refetchDeferred.resolve(undefined);
      await driver.settle();

      // #2 rejects unexpectedly -> caught cleanly and lock still releases in finally
      pressElement(
        findButtonByLabel(
          findCardBodyWithoutModal(driver.tree()),
          stubComponents.SecondaryButton,
          t('meetings.detail.series.retry'),
        ),
      );
      await driver.settle();
      expect(refetchMock).toHaveBeenCalledTimes(2);

      // Stale session (unbound user) blocks retry #3
      runtimeHarness.boundUserId = null;
      pressElement(
        findButtonByLabel(
          findCardBodyWithoutModal(driver.tree()),
          stubComponents.SecondaryButton,
          t('meetings.detail.series.retry'),
        ),
      );
      expect(refetchMock).toHaveBeenCalledTimes(2);

      // Restored session allows retry #3
      runtimeHarness.boundUserId = USER_1;
      pressElement(
        findButtonByLabel(
          findCardBodyWithoutModal(driver.tree()),
          stubComponents.SecondaryButton,
          t('meetings.detail.series.retry'),
        ),
      );
      await driver.settle();
      expect(refetchMock).toHaveBeenCalledTimes(3);
    });

    it('enforces synchronous pickerLoadingRef lock on modal Retry so rapid taps cannot fire concurrent meetings.list calls', async () => {
      const retryDeferred = createDeferred<{
        ok: true;
        value: { items: MeetingListItem[]; truncated: boolean };
      }>();
      actionsMock.loadEligibleSeriesPreviousMeetings
        .mockResolvedValueOnce({ ok: false, reason: 'refused' })
        .mockReturnValueOnce(retryDeferred.promise);

      const driver = createCardDriver();
      driver.render(makeProps());

      pressElement(
        findButtonByLabel(
          findCardBodyWithoutModal(driver.tree()),
          stubComponents.SecondaryButton,
          t('meetings.detail.series.changeButton'),
        ),
      );
      await driver.settle();
      expect(actionsMock.loadEligibleSeriesPreviousMeetings).toHaveBeenCalledTimes(1);

      const modalRetryOnPress = getOnPress(
        findButtonByLabel(
          findModal(driver.tree()),
          stubComponents.SecondaryButton,
          t('meetings.detail.series.retry'),
        ),
      );

      // Rapid double-tap in the same tick fires meetings.list ONLY once more
      modalRetryOnPress();
      modalRetryOnPress();
      expect(actionsMock.loadEligibleSeriesPreviousMeetings).toHaveBeenCalledTimes(2);

      retryDeferred.resolve({ ok: true, value: { items: [makeCandidate()], truncated: false } });
      await driver.settle();
      expect(
        findButtonByA11yLabel(
          findModal(driver.tree()),
          stubComponents.Pressable,
          t('meetings.detail.series.pickerSelectA11y', { title: 'Họp giao ban tuần 49' }),
        ),
      ).toBeDefined();
    });

    it('fences onOpenMeeting taps against savingSeries, appendingKey, and stale tenant epoch', async () => {
      const onOpenMeeting = vi.fn();
      const applyDeferred = createDeferred<{
        ok: true;
        value: { meetingId: string; inSeries: boolean };
      }>();
      const carryDeferred = createDeferred<{
        ok: true;
        value: { meetingId: string; body: string; updatedAt: string; alreadyPresent: boolean };
      }>();
      actionsMock.setMeetingSeries.mockReturnValueOnce(applyDeferred.promise);
      actionsMock.appendContextHistoryItemToNotes.mockReturnValueOnce(carryDeferred.promise);

      const driver = createCardDriver();
      driver.render(makeProps({ onOpenMeeting }));

      const prevHeaderA11y = t('meetings.detail.series.openPreviousA11y', {
        title: 'Họp giao ban tuần 49',
      });
      const itemSourceA11y = t('meetings.detail.series.openSourceItemA11y', {
        title: 'Họp giao ban tuần 49',
        item: 'Gửi hợp đồng cho khách hàng',
      });

      // Idle active session -> opens meeting
      pressElement(findButtonByA11yLabel(driver.tree(), stubComponents.Pressable, prevHeaderA11y));
      expect(onOpenMeeting).toHaveBeenCalledTimes(1);
      expect(onOpenMeeting).toHaveBeenLastCalledWith(MEETING_PREV);
      onOpenMeeting.mockClear();

      // Start unlink mutation (savingSeries) -> blocks both previous header and item pressables
      const headerPressBeforeFlush = getOnPress(
        findButtonByA11yLabel(driver.tree(), stubComponents.Pressable, prevHeaderA11y),
      );
      pressElement(
        findButtonByLabel(
          findCardBodyWithoutModal(driver.tree()),
          stubComponents.SecondaryButton,
          t('meetings.detail.series.unlinkButton'),
        ),
      );
      // Same-tick synchronous lock
      headerPressBeforeFlush();
      expect(onOpenMeeting).not.toHaveBeenCalled();

      driver.flushDirty();
      const headerWhileSaving = findButtonByA11yLabel(
        driver.tree(),
        stubComponents.Pressable,
        prevHeaderA11y,
      );
      const itemWhileSaving = findButtonByA11yLabel(
        driver.tree(),
        stubComponents.Pressable,
        itemSourceA11y,
      );
      expect(headerWhileSaving?.props['disabled']).toBe(true);
      expect(itemWhileSaving?.props['disabled']).toBe(true);
      pressElement(itemWhileSaving);
      expect(onOpenMeeting).not.toHaveBeenCalled();

      applyDeferred.resolve({ ok: true, value: { meetingId: MEETING_CUR, inSeries: false } });
      await driver.settle();

      // Start carry mutation (appendingKey !== null) -> blocks navigation
      pressElement(
        findButtonByA11yLabel(
          driver.tree(),
          stubComponents.SecondaryButton,
          t('meetings.detail.contextHistory.addOpenItemA11y', {
            title: 'Gửi hợp đồng cho khách hàng',
          }),
        ),
      );
      driver.flushDirty();
      const itemWhileAppending = findButtonByA11yLabel(
        driver.tree(),
        stubComponents.Pressable,
        itemSourceA11y,
      );
      expect(itemWhileAppending?.props['disabled']).toBe(true);
      pressElement(itemWhileAppending);
      expect(onOpenMeeting).not.toHaveBeenCalled();

      carryDeferred.resolve({
        ok: true,
        value: {
          meetingId: MEETING_CUR,
          body: '- item',
          updatedAt: '2026-12-17T03:00:00.000Z',
          alreadyPresent: false,
        },
      });
      await driver.settle();

      // Stale tenant epoch blocks navigation on captured press handler
      const staleItemPress = getOnPress(
        findButtonByA11yLabel(driver.tree(), stubComponents.Pressable, itemSourceA11y),
      );
      runtimeHarness.epoch = 2;
      staleItemPress();
      expect(onOpenMeeting).not.toHaveBeenCalled();
    });
  });

  describe('5. Hermes display hygiene, retryAfterSeconds clamping, and a11y', () => {
    it('clamps retryAfterSeconds strictly with Math.ceil in formatSeriesOutcomeError and error banner', () => {
      expect(clampRetryAfterSeconds(2.1)).toBe(3);
      expect(clampRetryAfterSeconds(0.05)).toBe(1);
      expect(clampRetryAfterSeconds(0)).toBeNull();
      expect(clampRetryAfterSeconds(-3)).toBeNull();
      expect(clampRetryAfterSeconds(Number.NaN)).toBeNull();
      expect(clampRetryAfterSeconds(Number.POSITIVE_INFINITY)).toBeNull();
      expect(clampRetryAfterSeconds(Number.NEGATIVE_INFINITY)).toBeNull();
      expect(clampRetryAfterSeconds(null)).toBeNull();
      expect(clampRetryAfterSeconds('12' as unknown as number)).toBeNull();

      expect(
        formatSeriesOutcomeError({ reason: 'rate-limited', retryAfterSeconds: 4.2 }),
      ).toBe(t('meetings.detail.error.rateLimitedWait', { seconds: '5' }));
      expect(
        formatSeriesOutcomeError({ reason: 'rate-limited', retryAfterSeconds: -10 }),
      ).toBe(t('meetings.detail.error.rateLimited'));
      expect(
        formatSeriesOutcomeError({ reason: 'rate-limited', retryAfterSeconds: Number.NaN }),
      ).toBe(t('meetings.detail.error.rateLimited'));

      // Banner renders ceiled positive value and falls back on non-finite/non-positive values
      const driver = createCardDriver();
      queryHarness.state = {
        data: undefined,
        isPending: false,
        isFetching: false,
        isError: true,
        error: Object.assign(new Error('rate-limited'), {
          reason: 'rate-limited',
          retryAfterSeconds: 2.3,
          epoch: 1,
        }),
        refetch: vi.fn(async () => undefined),
      };
      driver.render(makeProps());
      expect(findBodyTexts(driver.tree())).toContain(
        t('meetings.detail.error.rateLimitedWait', { seconds: '3' }),
      );
      expect(findPoliteLiveRegionBanners(driver.tree()).length).toBeGreaterThan(0);

      queryHarness.state = {
        ...queryHarness.state,
        error: Object.assign(new Error('rate-limited'), {
          reason: 'rate-limited',
          retryAfterSeconds: Number.POSITIVE_INFINITY,
          epoch: 1,
        }),
      };
      driver.render(makeProps());
      expect(findBodyTexts(driver.tree())).toContain(t('meetings.detail.error.rateLimited'));
    });

    it('sanitizes previous.title, item.title, who, and candidate.title in Text, accessibilityLabel, and carry line', async () => {
      const dirtyPrevTitle = '\u202eHọp\u0007 tuần\u200b 49\ud800';
      const dirtyItemTitle = 'Ho\u0323p \u2066chốt\u0000 hợp đồng\ufeff\udc00';
      const dirtyWho = '\u202eMinh\u001b\u2069 Nguyễn';
      const dirtyWhen = '\u202eThứ\u0007 6\u200b';
      const dirtyCandidateTitle = '\u202aTuần\u0008 48\u200f';

      queryHarness.state = {
        data: makeSeriesData({
          previous: {
            meetingId: MEETING_PREV,
            title: dirtyPrevTitle,
            startedAt: '2026-12-10T02:00:00.000Z',
          },
          items: [
            {
              id: ITEM_1,
              title: dirtyItemTitle,
              who: dirtyWho,
              whoUserId: null,
              assigneeSeat: null,
              when: dirtyWhen,
              whenDate: null,
              assigned: false,
              taskStatus: null,
              due: null,
            },
          ],
        }),
        isPending: false,
        isFetching: false,
        isError: false,
        error: null,
        refetch: vi.fn(async () => undefined),
      };
      actionsMock.loadEligibleSeriesPreviousMeetings.mockResolvedValueOnce({
        ok: true,
        value: {
          items: [makeCandidate({ id: MEETING_PREV_2, title: dirtyCandidateTitle })],
          truncated: false,
        },
      });
      actionsMock.appendContextHistoryItemToNotes.mockResolvedValueOnce({
        ok: true,
        value: {
          meetingId: MEETING_CUR,
          body: '- Họp chốt hợp đồng (Minh Nguyễn)',
          updatedAt: '2026-12-17T03:00:00.000Z',
          alreadyPresent: false,
        },
      });

      const driver = createCardDriver();
      driver.render(makeProps());

      const cardTexts = findTextStrings(findCardBodyWithoutModal(driver.tree()));
      expect(cardTexts.some((txt) => txt.includes('Họp tuần 49'))).toBe(true);
      expect(cardTexts).toContain('Họp chốt hợp đồng');
      expect(cardTexts).toContain('Minh Nguyễn');
      for (const txt of cardTexts) {
        expect(hasStrippedDisplayChar(txt)).toBe(false);
        expect(hasLoneSurrogate(txt)).toBe(false);
      }
      const badgeLabels = findElementsByType(
        findCardBodyWithoutModal(driver.tree()),
        stubComponents.Badge,
      )
        .map((el) => el.props['label'])
        .filter((lbl): lbl is string => typeof lbl === 'string');
      expect(badgeLabels).toContain(
        t('meetings.detail.contextHistory.dueLabel', { date: 'Thứ 6' }),
      );
      for (const lbl of badgeLabels) {
        expect(hasStrippedDisplayChar(lbl)).toBe(false);
        expect(hasLoneSurrogate(lbl)).toBe(false);
      }

      // Check sanitized accessibilityLabels and >= 48dp touch targets
      const prevPressable = findButtonByA11yLabel(
        driver.tree(),
        stubComponents.Pressable,
        t('meetings.detail.series.openPreviousA11y', { title: 'Họp tuần 49' }),
      );
      expect(prevPressable).toBeDefined();
      const prevStyle = prevPressable?.props['style'] as Record<string, unknown> | undefined;
      expect(prevStyle?.['minHeight']).toBeGreaterThanOrEqual(48);
      expect(prevStyle?.['minWidth']).toBeGreaterThanOrEqual(48);

      const itemPressable = findButtonByA11yLabel(
        driver.tree(),
        stubComponents.Pressable,
        t('meetings.detail.series.openSourceItemA11y', {
          title: 'Họp tuần 49',
          item: 'Họp chốt hợp đồng',
        }),
      );
      expect(itemPressable).toBeDefined();
      const itemStyle = itemPressable?.props['style'] as Record<string, unknown> | undefined;
      expect(itemStyle?.['minHeight']).toBeGreaterThanOrEqual(48);
      expect(itemStyle?.['minWidth']).toBeGreaterThanOrEqual(48);

      // Carrying to notes passes sanitized line and renders feedback inside polite live region
      const addBtn = findButtonByA11yLabel(
        driver.tree(),
        stubComponents.SecondaryButton,
        t('meetings.detail.contextHistory.addOpenItemA11y', { title: 'Họp chốt hợp đồng' }),
      );
      expect(addBtn).toBeDefined();
      pressElement(addBtn);
      await driver.settle();
      expect(actionsMock.appendContextHistoryItemToNotes).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ line: '- Họp chốt hợp đồng (Minh Nguyễn)' }),
      );
      expect(findPoliteLiveRegionBanners(findCardBodyWithoutModal(driver.tree())).length).toBe(1);

      // Open picker -> candidate title sanitized in both Text and accessibilityLabel, >= 48dp target
      pressElement(
        findButtonByLabel(
          findCardBodyWithoutModal(driver.tree()),
          stubComponents.SecondaryButton,
          t('meetings.detail.series.changeButton'),
        ),
      );
      await driver.settle();
      const modal = findModal(driver.tree());
      expect(findTextStrings(modal)).toContain('Tuần 48');
      const candidatePressable = findButtonByA11yLabel(
        modal,
        stubComponents.Pressable,
        t('meetings.detail.series.pickerSelectA11y', { title: 'Tuần 48' }),
      );
      expect(candidatePressable).toBeDefined();
      const candidateStyle = candidatePressable?.props['style'] as
        | Record<string, unknown>
        | undefined;
      expect(candidateStyle?.['minHeight']).toBeGreaterThanOrEqual(48);
      expect(candidateStyle?.['minWidth']).toBeGreaterThanOrEqual(48);
    });

    it('passes static Hermes regex safety and source hygiene checks on SeriesFollowThroughCard.tsx', () => {
      const cardPath = join(MOBILE_ROOT, 'src/screens/meetings/SeriesFollowThroughCard.tsx');
      const cardSrc = readFileSync(cardPath, 'utf8');
      const testSrc = readFileSync(
        join(MOBILE_ROOT, 'test/series-follow-through-card-hardening.test.ts'),
        'utf8',
      );

      const forbiddenHermesPatterns = [
        ['\\', 'p{'].join(''),
        ['\\', 'P{'].join(''),
        ['(?<', '='].join(''),
        ['(?<', '!'].join(''),
      ];

      for (const pattern of forbiddenHermesPatterns) {
        expect(cardSrc).not.toContain(pattern);
        expect(testSrc).not.toContain(pattern);
      }

      expect(cardSrc.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
      expect(testSrc.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
      expect(cardSrc).not.toMatch(/[\u2014\u2013]/);
      expect(testSrc).not.toMatch(/[\u2014\u2013]/);
      expect(cardSrc).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/);
      expect(cardSrc).toContain('sanitizeHermesDisplayLine');
      expect(cardSrc).toContain('accessibilityLiveRegion="polite"');
      expect(cardSrc).not.toMatch(/^\s{2}[a-zA-Z0-9_]+Ref\.current\s*=/m);
    });
  });
});
