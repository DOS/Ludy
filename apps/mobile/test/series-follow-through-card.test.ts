// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral and regression tests for Mobile SeriesFollowThroughCard (#10177):
// complete session.subscribe teardown across sign-out/org-switch/read-only/epoch transitions,
// monotonic actionSeqRef & pickerRequestRef lock isolation across same-scope returns and unmount,
// accessRevoked enforcement on canAppend and synchronous actingRef lock on handleOpenPicker,
// try/catch/finally resilience in loadPickerOptions/handleApplySeries/handleCarryToNotes,
// ref-stabilized seriesQuery.error callbacks with epoch gating and stale-session banner suppression,
// pickerOpenRef-based closed-modal error routing, and keyboardShouldPersistTaps="handled".

import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import {
  canAppendContextHistoryToNotes,
  type MeetingListItem,
  type MeetingSeriesOpenItems,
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

const { SeriesFollowThroughCard } = await import(
  '../src/screens/meetings/SeriesFollowThroughCard.tsx'
);

type CardProps = Parameters<typeof SeriesFollowThroughCard>[0];

const t = createTranslator('vi');
const MOBILE_ROOT = join(import.meta.dirname, '..');
const SERVER = 'https://api.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const MEETING_PREV = '00000000-0000-4000-8000-000000000201';
const MEETING_PREV_2 = '00000000-0000-4000-8000-000000000202';
const MEETING_CUR = '00000000-0000-4000-8000-000000000203';
const MEETING_OTHER = '00000000-0000-4000-8000-000000000204';
const ITEM_1 = '00000000-0000-4000-8000-000000000401';
const ITEM_2 = '00000000-0000-4000-8000-000000000402';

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
      {
        id: ITEM_2,
        title: 'Chốt báo giá quý 1',
        who: 'Lan',
        whoUserId: null,
        assigneeSeat: null,
        when: 'Tuần sau',
        whenDate: null,
        assigned: false,
        taskStatus: null,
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
  if (!el) {
    throw new Error('Expected interactive element to be present');
  }
  const onPress = el.props['onPress'];
  if (typeof onPress !== 'function') {
    throw new Error('Expected element to have an onPress function');
  }
  return onPress as () => void;
}

function pressElement(el: ReactElement<Record<string, unknown>> | undefined): void {
  getOnPress(el)();
}

function changeInputText(el: ReactElement<Record<string, unknown>> | undefined, value: string): void {
  if (!el) {
    throw new Error('Expected TextInput element to be present');
  }
  const onChangeText = el.props['onChangeText'];
  if (typeof onChangeText !== 'function') {
    throw new Error('Expected TextInput to have an onChangeText function');
  }
  (onChangeText as (next: string) => void)(value);
}

function findModal(node: ReactNode): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.Modal)[0];
}

function findBodyTexts(node: ReactNode): string[] {
  return findElementsByType(node, stubComponents.Body)
    .map((el) => el.props['children'])
    .filter((child): child is string => typeof child === 'string');
}

function findDangerBannerTexts(node: ReactNode): string[] {
  const banners = findElementsByType(node, stubComponents.Banner).filter(
    (el) => el.props['tone'] === 'danger',
  );
  const texts: string[] = [];
  for (const banner of banners) {
    texts.push(...findBodyTexts(banner));
  }
  return texts;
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

describe('SeriesFollowThroughCard (#10177)', () => {
  beforeEach(() => {
    resetHarness();
  });

  afterEach(() => {
    resetHarness();
  });

  it('wipes all private picker, feedback, addedKeys, and appendingKey state in session.subscribe on org switch and sign-out', async () => {
    const candidate2 = makeCandidate({
      id: MEETING_PREV_2,
      title: 'Họp giao ban tuần 48',
      startedAt: '2026-12-03T02:00:00.000Z',
    });
    actionsMock.loadEligibleSeriesPreviousMeetings.mockResolvedValue({
      ok: true,
      value: { items: [makeCandidate(), candidate2], truncated: true },
    });
    actionsMock.appendContextHistoryItemToNotes.mockResolvedValueOnce({
      ok: true,
      value: {
        meetingId: MEETING_CUR,
        body: '- Gửi hợp đồng',
        updatedAt: '2026-12-17T03:00:00.000Z',
        alreadyPresent: false,
      },
    });
    const carryPending = createDeferred<{
      ok: true;
      value: { meetingId: string; body: string; updatedAt: string; alreadyPresent: boolean };
    }>();
    actionsMock.appendContextHistoryItemToNotes.mockReturnValueOnce(carryPending.promise);

    const driver = createCardDriver();
    const props = makeProps();
    driver.render(props);

    // 1) Populate addedKeys + itemFeedback on item 1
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
    expect(findBodyTexts(driver.tree())).toContain(t('meetings.detail.contextHistory.addedToNotes'));

    // 2) Open picker and populate candidates, truncated flag, search text, selection, and save error
    pressElement(
      findButtonByLabel(
        driver.tree(),
        stubComponents.SecondaryButton,
        t('meetings.detail.series.changeButton'),
      ),
    );
    await driver.settle();

    expect(findModal(driver.tree())?.props['visible']).toBe(true);
    changeInputText(findElementsByType(driver.tree(), stubComponents.TextInput)[0], 'tuần 48');
    driver.flushDirty();

    pressElement(
      findButtonByA11yLabel(
        driver.tree(),
        stubComponents.Pressable,
        t('meetings.detail.series.pickerSelectA11y', { title: 'Họp giao ban tuần 48' }),
      ),
    );
    driver.flushDirty();

    actionsMock.setMeetingSeries.mockResolvedValueOnce({
      ok: false,
      reason: 'series-conflict',
    });
    pressElement(
      findButtonByLabel(
        driver.tree(),
        stubComponents.PrimaryButton,
        t('meetings.detail.series.pickerApply'),
      ),
    );
    await driver.settle();
    expect(findDangerBannerTexts(findModal(driver.tree()))).toContain(
      t('meetings.detail.series.error.conflict'),
    );

    // Close picker and trigger card-level seriesFeedback too
    pressElement(
      findButtonByLabel(
        driver.tree(),
        stubComponents.SecondaryButton,
        t('meetings.detail.series.pickerClose'),
      ),
    );
    driver.flushDirty();

    actionsMock.setMeetingSeries.mockResolvedValueOnce({ ok: false, reason: 'series-order' });
    pressElement(
      findButtonByLabel(
        findCardBodyWithoutModal(driver.tree()),
        stubComponents.SecondaryButton,
        t('meetings.detail.series.unlinkButton'),
      ),
    );
    await driver.settle();
    expect(findDangerBannerTexts(findCardBodyWithoutModal(driver.tree()))).toContain(
      t('meetings.detail.series.error.order'),
    );

    // Start in-flight append on item 2 so appendingKey !== null
    pressElement(
      findButtonByA11yLabel(
        driver.tree(),
        stubComponents.SecondaryButton,
        t('meetings.detail.contextHistory.addOpenItemA11y', { title: 'Chốt báo giá quý 1' }),
      ),
    );
    driver.flushDirty();
    expect(
      findButtonByA11yLabel(
        driver.tree(),
        stubComponents.SecondaryButton,
        t('meetings.detail.contextHistory.addOpenItemA11y', { title: 'Chốt báo giá quý 1' }),
      )?.props['busy'],
    ).toBe(true);

    // 3) Switch org via session.subscribe -> ALL private state must wipe immediately
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: ORG_B,
    };
    runtimeHarness.epoch = 2;
    runtimeHarness.emitSessionChange();
    driver.flushDirty();

    expect(findModal(driver.tree())?.props['visible']).toBe(false);
    expect(findDangerBannerTexts(driver.tree())).toEqual([]);
    expect(findBodyTexts(driver.tree())).not.toContain(
      t('meetings.detail.contextHistory.addedToNotes'),
    );
    // Item 1's Add to Notes button reappears because addedKeys was wiped
    const item1AfterSwitch = findButtonByA11yLabel(
      driver.tree(),
      stubComponents.SecondaryButton,
      t('meetings.detail.contextHistory.addOpenItemA11y', {
        title: 'Gửi hợp đồng cho khách hàng',
      }),
    );
    expect(item1AfterSwitch).toBeDefined();
    expect(item1AfterSwitch?.props['disabled']).toBe(false);
    // Item 2 is no longer busy because appendingKey was reset
    const item2AfterSwitch = findButtonByA11yLabel(
      driver.tree(),
      stubComponents.SecondaryButton,
      t('meetings.detail.contextHistory.addOpenItemA11y', { title: 'Chốt báo giá quý 1' }),
    );
    expect(item2AfterSwitch?.props['busy']).toBe(false);
    expect(item2AfterSwitch?.props['disabled']).toBe(false);
    // Picker candidates/search/truncated/selection are all cleared
    const modal = findModal(driver.tree());
    expect(findElementsByType(modal, stubComponents.TextInput)[0]?.props['value']).toBe('');
    expect(findBodyTexts(modal)).toContain(t('meetings.detail.series.pickerEmpty'));
    expect(findDangerBannerTexts(modal)).toEqual([]);

    // Sign-out also triggers teardown cleanly without throwing
    runtimeHarness.sessionState = { status: 'signed-out', notice: null };
    runtimeHarness.emitSessionChange();
    driver.flushDirty();
    expect(findModal(driver.tree())?.props['visible']).toBe(false);

    // Late resolution of old carry request after teardown must be ignored
    carryPending.resolve({
      ok: true,
      value: {
        meetingId: MEETING_CUR,
        body: '- leaked',
        updatedAt: '2026-12-17T03:05:00.000Z',
        alreadyPresent: false,
      },
    });
    await driver.settle();
    expect(findBodyTexts(driver.tree())).not.toContain(
      t('meetings.detail.contextHistory.addedToNotes'),
    );
  });

  it('isolates actingRef, savingSeries, and appendingKey via monotonic actionSeqRef across same-scope teardown and return', async () => {
    const firstApply = createDeferred<{
      ok: true;
      value: { meetingId: string; inSeries: boolean };
    }>();
    const secondApply = createDeferred<{
      ok: true;
      value: { meetingId: string; inSeries: boolean };
    }>();
    actionsMock.setMeetingSeries
      .mockReturnValueOnce(firstApply.promise)
      .mockReturnValueOnce(secondApply.promise);

    const driver = createCardDriver();
    const props = makeProps();
    driver.render(props);

    // Start unlink request #1
    pressElement(
      findButtonByLabel(
        findCardBodyWithoutModal(driver.tree()),
        stubComponents.SecondaryButton,
        t('meetings.detail.series.unlinkButton'),
      ),
    );
    driver.flushDirty();
    expect(
      findButtonByLabel(
        findCardBodyWithoutModal(driver.tree()),
        stubComponents.SecondaryButton,
        t('meetings.detail.series.unlinking'),
      )?.props['busy'],
    ).toBe(true);

    // Session briefly transitions readOnly (teardown bumps actionSeqRef & resets lock) then returns to same scope
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: ORG_A,
      readOnly: true,
    };
    runtimeHarness.epoch = 2;
    runtimeHarness.emitSessionChange();
    driver.flushDirty();

    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: ORG_A,
    };
    runtimeHarness.emitSessionChange();
    driver.flushDirty();

    // Start unlink request #2 in the exact same scope
    pressElement(
      findButtonByLabel(
        findCardBodyWithoutModal(driver.tree()),
        stubComponents.SecondaryButton,
        t('meetings.detail.series.unlinkButton'),
      ),
    );
    driver.flushDirty();
    expect(actionsMock.setMeetingSeries).toHaveBeenCalledTimes(2);
    expect(
      findButtonByLabel(
        findCardBodyWithoutModal(driver.tree()),
        stubComponents.SecondaryButton,
        t('meetings.detail.series.unlinking'),
      )?.props['busy'],
    ).toBe(true);

    // Late resolution of request #1 MUST NOT clobber request #2's savingSeries or actingRef
    firstApply.resolve({ ok: true, value: { meetingId: MEETING_CUR, inSeries: false } });
    await driver.settle();

    expect(
      findButtonByLabel(
        findCardBodyWithoutModal(driver.tree()),
        stubComponents.SecondaryButton,
        t('meetings.detail.series.unlinking'),
      )?.props['busy'],
    ).toBe(true);
    // Because actingRef is still held by request #2, attempting to open picker is blocked
    pressElement(
      findButtonByLabel(
        findCardBodyWithoutModal(driver.tree()),
        stubComponents.SecondaryButton,
        t('meetings.detail.series.changeButton'),
      ),
    );
    driver.flushDirty();
    expect(findModal(driver.tree())?.props['visible']).toBe(false);

    // Now request #2 resolves -> unlocks cleanly and shows success feedback
    secondApply.resolve({ ok: true, value: { meetingId: MEETING_CUR, inSeries: false } });
    await driver.settle();
    expect(findBodyTexts(driver.tree())).toContain(t('meetings.detail.series.unlinkedSuccess'));
    expect(
      findButtonByLabel(
        findCardBodyWithoutModal(driver.tree()),
        stubComponents.SecondaryButton,
        t('meetings.detail.series.unlinkButton'),
      )?.props['disabled'],
    ).toBe(false);
  });

  it('isolates handleCarryToNotes appendingKey and actingRef across same-scope return', async () => {
    const firstCarry = createDeferred<{
      ok: true;
      value: { meetingId: string; body: string; updatedAt: string; alreadyPresent: boolean };
    }>();
    const secondCarry = createDeferred<{
      ok: true;
      value: { meetingId: string; body: string; updatedAt: string; alreadyPresent: boolean };
    }>();
    actionsMock.appendContextHistoryItemToNotes
      .mockReturnValueOnce(firstCarry.promise)
      .mockReturnValueOnce(secondCarry.promise);

    const driver = createCardDriver();
    driver.render(makeProps());

    const item1A11y = t('meetings.detail.contextHistory.addOpenItemA11y', {
      title: 'Gửi hợp đồng cho khách hàng',
    });
    const item2A11y = t('meetings.detail.contextHistory.addOpenItemA11y', {
      title: 'Chốt báo giá quý 1',
    });

    pressElement(findButtonByA11yLabel(driver.tree(), stubComponents.SecondaryButton, item1A11y));
    driver.flushDirty();

    // Epoch bump tears down and unlocks, then return to same scope
    runtimeHarness.epoch = 2;
    runtimeHarness.emitSessionChange();
    driver.flushDirty();

    // Start carry #2 on item 2
    pressElement(findButtonByA11yLabel(driver.tree(), stubComponents.SecondaryButton, item2A11y));
    driver.flushDirty();
    expect(
      findButtonByA11yLabel(driver.tree(), stubComponents.SecondaryButton, item2A11y)?.props[
        'busy'
      ],
    ).toBe(true);

    // Late settle of carry #1 MUST NOT clear item 2's busy state or actingRef
    firstCarry.reject(new Error('stale network failure'));
    await driver.settle();
    expect(
      findButtonByA11yLabel(driver.tree(), stubComponents.SecondaryButton, item2A11y)?.props[
        'busy'
      ],
    ).toBe(true);
    // Attempting a third carry while #2 is still in flight must be blocked by actingRef
    pressElement(findButtonByA11yLabel(driver.tree(), stubComponents.SecondaryButton, item1A11y));
    expect(actionsMock.appendContextHistoryItemToNotes).toHaveBeenCalledTimes(2);

    // Carry #2 settles -> unlocks cleanly
    secondCarry.resolve({
      ok: true,
      value: {
        meetingId: MEETING_CUR,
        body: '- Chốt báo giá quý 1',
        updatedAt: '2026-12-17T03:10:00.000Z',
        alreadyPresent: false,
      },
    });
    await driver.settle();
    expect(findBodyTexts(driver.tree())).toContain(t('meetings.detail.contextHistory.addedToNotes'));
  });

  it('enforces !accessRevoked on canAppend and synchronous actingRef lock on handleOpenPicker', async () => {
    expect(
      canAppendContextHistoryToNotes({
        isRecorder: true,
        role: 'owner',
        isReadOnly: false,
        accessRevoked: true,
      }),
    ).toBe(false);

    const pendingCarry = createDeferred<{
      ok: true;
      value: { meetingId: string; body: string; updatedAt: string; alreadyPresent: boolean };
    }>();
    actionsMock.appendContextHistoryItemToNotes.mockReturnValue(pendingCarry.promise);
    actionsMock.loadEligibleSeriesPreviousMeetings.mockResolvedValue({
      ok: true,
      value: { items: [makeCandidate()], truncated: false },
    });

    const driver = createCardDriver();
    const baseProps = makeProps();
    driver.render(baseProps);

    const item1A11y = t('meetings.detail.contextHistory.addOpenItemA11y', {
      title: 'Gửi hợp đồng cho khách hàng',
    });
    const addBtn = findButtonByA11yLabel(driver.tree(), stubComponents.SecondaryButton, item1A11y);
    const changeBtn = findButtonByLabel(
      findCardBodyWithoutModal(driver.tree()),
      stubComponents.SecondaryButton,
      t('meetings.detail.series.changeButton'),
    );

    // Synchronous test BEFORE flushDirty: starting carry sets actingRef.current = true immediately,
    // so invoking handleOpenPicker in the same tick MUST be rejected without opening modal or calling RPC.
    pressElement(addBtn);
    pressElement(changeBtn);
    driver.flushDirty();

    expect(findModal(driver.tree())?.props['visible']).toBe(false);
    expect(actionsMock.loadEligibleSeriesPreviousMeetings).not.toHaveBeenCalled();

    // Resolve carry and verify revocation blocks even a stale captured onPress closure
    pendingCarry.resolve({
      ok: true,
      value: {
        meetingId: MEETING_CUR,
        body: '- item',
        updatedAt: '2026-12-17T03:00:00.000Z',
        alreadyPresent: false,
      },
    });
    await driver.settle();

    const item2A11y = t('meetings.detail.contextHistory.addOpenItemA11y', {
      title: 'Chốt báo giá quý 1',
    });
    const staleCarryOnPress = getOnPress(
      findButtonByA11yLabel(driver.tree(), stubComponents.SecondaryButton, item2A11y),
    );

    // Flip accessRevoked = true -> card renders null AND stale closure cannot append
    driver.render({ ...baseProps, accessRevoked: true });
    expect(driver.tree()).toBeNull();
    staleCarryOnPress();
    await driver.settle();
    expect(actionsMock.appendContextHistoryItemToNotes).toHaveBeenCalledTimes(1);
  });

  it('catches unexpected rejections in loadPickerOptions, handleApplySeries, and handleCarryToNotes with localized feedback and always clears busy state', async () => {
    actionsMock.loadEligibleSeriesPreviousMeetings
      .mockRejectedValueOnce(new Error('boom-load'))
      .mockResolvedValueOnce({
        ok: true,
        value: { items: [makeCandidate({ id: MEETING_PREV_2, title: 'Tuần 48' })], truncated: false },
      });
    actionsMock.setMeetingSeries.mockRejectedValueOnce(new Error('boom-apply'));
    actionsMock.appendContextHistoryItemToNotes.mockRejectedValueOnce(new Error('boom-carry'));

    const driver = createCardDriver();
    driver.render(makeProps());

    // 1) loadPickerOptions unexpected rejection -> surfaces localized loadError, clears pickerLoading
    pressElement(
      findButtonByLabel(
        findCardBodyWithoutModal(driver.tree()),
        stubComponents.SecondaryButton,
        t('meetings.detail.series.changeButton'),
      ),
    );
    await driver.settle();

    const modalAfterErr = findModal(driver.tree());
    expect(modalAfterErr?.props['visible']).toBe(true);
    expect(findElementsByType(modalAfterErr, stubComponents.ActivityIndicator)).toHaveLength(0);
    expect(findDangerBannerTexts(modalAfterErr)).toContain(t('meetings.detail.series.loadError'));

    // Retry inside modal works and loads candidate
    pressElement(
      findButtonByLabel(
        modalAfterErr,
        stubComponents.SecondaryButton,
        t('meetings.detail.series.retry'),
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

    // 2) handleApplySeries unexpected rejection -> surfaces localized refused error in modal, clears savingSeries
    pressElement(
      findButtonByLabel(
        findModal(driver.tree()),
        stubComponents.PrimaryButton,
        t('meetings.detail.series.pickerApply'),
      ),
    );
    await driver.settle();

    expect(findDangerBannerTexts(findModal(driver.tree()))).toContain(
      t('meetings.detail.error.refused'),
    );
    expect(
      findButtonByLabel(
        findModal(driver.tree()),
        stubComponents.PrimaryButton,
        t('meetings.detail.series.pickerApply'),
      )?.props['busy'],
    ).toBe(false);

    // Close modal
    pressElement(
      findButtonByLabel(
        findModal(driver.tree()),
        stubComponents.SecondaryButton,
        t('meetings.detail.series.pickerClose'),
      ),
    );
    driver.flushDirty();

    // 3) handleCarryToNotes unexpected rejection -> surfaces localized refused error on item, clears appendingKey
    const item1A11y = t('meetings.detail.contextHistory.addOpenItemA11y', {
      title: 'Gửi hợp đồng cho khách hàng',
    });
    pressElement(findButtonByA11yLabel(driver.tree(), stubComponents.SecondaryButton, item1A11y));
    await driver.settle();

    expect(findDangerBannerTexts(findCardBodyWithoutModal(driver.tree()))).toContain(
      t('meetings.detail.error.refused'),
    );
    const addBtnAfter = findButtonByA11yLabel(
      driver.tree(),
      stubComponents.SecondaryButton,
      item1A11y,
    );
    expect(addBtnAfter?.props['busy']).toBe(false);
    expect(addBtnAfter?.props['disabled']).toBe(false);
  });

  it('keeps pickerLoading intact when a superseded loadPickerOptions settles late', async () => {
    const firstLoad = createDeferred<{
      ok: true;
      value: { items: MeetingListItem[]; truncated: boolean };
    }>();
    const secondLoad = createDeferred<{
      ok: true;
      value: { items: MeetingListItem[]; truncated: boolean };
    }>();
    actionsMock.loadEligibleSeriesPreviousMeetings
      .mockReturnValueOnce(firstLoad.promise)
      .mockReturnValueOnce(secondLoad.promise);

    const driver = createCardDriver();
    driver.render(makeProps());

    // Open #1 -> starts load #1
    pressElement(
      findButtonByLabel(
        findCardBodyWithoutModal(driver.tree()),
        stubComponents.SecondaryButton,
        t('meetings.detail.series.changeButton'),
      ),
    );
    driver.flushDirty();

    // Close picker -> bumps pickerRequestRef
    pressElement(
      findButtonByLabel(
        findModal(driver.tree()),
        stubComponents.SecondaryButton,
        t('meetings.detail.series.pickerClose'),
      ),
    );
    driver.flushDirty();

    // Open #2 -> starts load #2
    pressElement(
      findButtonByLabel(
        findCardBodyWithoutModal(driver.tree()),
        stubComponents.SecondaryButton,
        t('meetings.detail.series.changeButton'),
      ),
    );
    driver.flushDirty();
    expect(findElementsByType(findModal(driver.tree()), stubComponents.ActivityIndicator)).toHaveLength(
      1,
    );

    // Load #1 rejects late -> MUST NOT clear load #2's loading spinner or show stale error
    firstLoad.reject(new Error('stale-load-error'));
    await driver.settle();
    expect(findElementsByType(findModal(driver.tree()), stubComponents.ActivityIndicator)).toHaveLength(
      1,
    );
    expect(findDangerBannerTexts(findModal(driver.tree()))).toEqual([]);

    // Load #2 succeeds -> clears loading spinner and displays fresh candidate
    secondLoad.resolve({
      ok: true,
      value: { items: [makeCandidate({ id: MEETING_PREV_2, title: 'Buổi mới nhất' })], truncated: false },
    });
    await driver.settle();
    expect(findElementsByType(findModal(driver.tree()), stubComponents.ActivityIndicator)).toHaveLength(
      0,
    );
    expect(
      findButtonByA11yLabel(
        findModal(driver.tree()),
        stubComponents.Pressable,
        t('meetings.detail.series.pickerSelectA11y', { title: 'Buổi mới nhất' }),
      ),
    ).toBeDefined();
  });

  it('stabilizes onScopeRevoked/onMeetingNotFound via refs, gates by mountedRef/epoch, and suppresses stale-session red banner', async () => {
    const onScopeRevoked1 = vi.fn();
    const onScopeRevoked2 = vi.fn();
    const onMeetingNotFound1 = vi.fn();
    const onMeetingNotFound2 = vi.fn();

    const driver = createCardDriver();
    const authErr1 = Object.assign(new Error('auth'), { reason: 'auth', epoch: 1 });
    queryHarness.state = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: authErr1,
      refetch: vi.fn(async () => undefined),
    };

    driver.render(
      makeProps({
        onScopeRevoked: onScopeRevoked1,
        onMeetingNotFound: onMeetingNotFound1,
      }),
    );
    expect(onScopeRevoked1).toHaveBeenCalledTimes(1);

    // Re-rendering with new callback references on the SAME error must NOT double-fire
    driver.render(
      makeProps({
        onScopeRevoked: onScopeRevoked2,
        onMeetingNotFound: onMeetingNotFound2,
      }),
    );
    expect(onScopeRevoked1).toHaveBeenCalledTimes(1);
    expect(onScopeRevoked2).toHaveBeenCalledTimes(0);

    // New not-found error at current epoch invokes the LATEST ref callback (onMeetingNotFound2)
    queryHarness.state = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: Object.assign(new Error('not-found'), { reason: 'not-found', epoch: 1 }),
      refetch: vi.fn(async () => undefined),
    };
    driver.render(
      makeProps({
        onScopeRevoked: onScopeRevoked2,
        onMeetingNotFound: onMeetingNotFound2,
      }),
    );
    expect(onMeetingNotFound1).toHaveBeenCalledTimes(0);
    expect(onMeetingNotFound2).toHaveBeenCalledTimes(1);

    // Error from a stale epoch (epoch: 1 when current epoch is 2) must NOT fire callback
    runtimeHarness.epoch = 2;
    queryHarness.state = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: Object.assign(new Error('module-disabled'), {
        reason: 'module-disabled',
        epoch: 1,
      }),
      refetch: vi.fn(async () => undefined),
    };
    driver.render(
      makeProps({
        onScopeRevoked: onScopeRevoked2,
        onMeetingNotFound: onMeetingNotFound2,
      }),
    );
    expect(onScopeRevoked2).toHaveBeenCalledTimes(0);

    // stale-session error MUST suppress red error banner and callbacks
    queryHarness.state = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: new Error('stale-session'),
      refetch: vi.fn(async () => undefined),
    };
    driver.render(
      makeProps({
        onScopeRevoked: onScopeRevoked2,
        onMeetingNotFound: onMeetingNotFound2,
      }),
    );
    expect(findDangerBannerTexts(findCardBodyWithoutModal(driver.tree()))).toEqual([]);
    expect(onScopeRevoked2).toHaveBeenCalledTimes(0);
    expect(onMeetingNotFound2).toHaveBeenCalledTimes(1);

    // queryFn itself throws stale-session when epoch changes mid-flight and attaches epoch on failures
    actionsMock.loadMeetingSeriesOpenItems.mockImplementationOnce(async () => {
      runtimeHarness.epoch = 3;
      return { ok: true, value: makeSeriesData() };
    });
    const controller = new AbortController();
    const registered = queryHarness.registered;
    expect(registered).not.toBeNull();
    if (!registered) return;
    await expect(registered.queryFn({ signal: controller.signal })).rejects.toThrow(
      'stale-session',
    );

    actionsMock.loadMeetingSeriesOpenItems.mockResolvedValueOnce({
      ok: false,
      reason: 'auth',
    });
    await expect(registered.queryFn({ signal: controller.signal })).rejects.toMatchObject({
      reason: 'auth',
      epoch: 3,
    });

    // Unmount prevents late async completions from firing revocation callbacks
    const lateApply = createDeferred<{ ok: false; reason: 'auth' }>();
    actionsMock.setMeetingSeries.mockReturnValueOnce(lateApply.promise);
    queryHarness.state = {
      data: makeSeriesData(),
      isPending: false,
      isFetching: false,
      isError: false,
      error: null,
      refetch: vi.fn(async () => undefined),
    };
    driver.render(
      makeProps({
        onScopeRevoked: onScopeRevoked2,
        onMeetingNotFound: onMeetingNotFound2,
      }),
    );
    pressElement(
      findButtonByLabel(
        findCardBodyWithoutModal(driver.tree()),
        stubComponents.SecondaryButton,
        t('meetings.detail.series.unlinkButton'),
      ),
    );
    driver.unmount();
    lateApply.resolve({ ok: false, reason: 'auth' });
    await Promise.resolve();
    await Promise.resolve();
    expect(onScopeRevoked2).toHaveBeenCalledTimes(0);
  });

  it('routes handleApplySeries failures to seriesFeedback via pickerOpenRef when modal closes mid-flight, and sets keyboardShouldPersistTaps="handled"', async () => {
    const candidate2 = makeCandidate({
      id: MEETING_PREV_2,
      title: 'Họp giao ban tuần 48',
      startedAt: '2026-12-03T02:00:00.000Z',
    });
    actionsMock.loadEligibleSeriesPreviousMeetings.mockResolvedValue({
      ok: true,
      value: { items: [makeCandidate(), candidate2], truncated: false },
    });

    const applyDeferred = createDeferred<{ ok: false; reason: 'series-conflict' }>();
    actionsMock.setMeetingSeries.mockReturnValueOnce(applyDeferred.promise);

    const driver = createCardDriver();
    const props = makeProps();
    driver.render(props);

    // Verify picker modal ScrollView has keyboardShouldPersistTaps="handled"
    const modalScrollView = findElementsByType(findModal(driver.tree()), stubComponents.ScrollView)[0];
    expect(modalScrollView).toBeDefined();
    expect(modalScrollView?.props['keyboardShouldPersistTaps']).toBe('handled');

    // Open picker and select candidate2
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
        t('meetings.detail.series.pickerSelectA11y', { title: 'Họp giao ban tuần 48' }),
      ),
    );
    driver.flushDirty();

    // Capture Confirm Link and Close handlers from the same render (before savingSeries re-renders)
    const applyOnPress = getOnPress(
      findButtonByLabel(
        findModal(driver.tree()),
        stubComponents.PrimaryButton,
        t('meetings.detail.series.pickerApply'),
      ),
    );
    const closeOnPress = getOnPress(
      findButtonByLabel(
        findModal(driver.tree()),
        stubComponents.SecondaryButton,
        t('meetings.detail.series.pickerClose'),
      ),
    );

    // Trigger apply, then close modal in the same tick before savingSeries commits -> pickerOpenRef becomes false
    applyOnPress();
    closeOnPress();
    driver.flushDirty();
    expect(findModal(driver.tree())?.props['visible']).toBe(false);

    // Now setMeetingSeries returns failure -> MUST route to visible card seriesFeedback, NOT hidden pickerSaveError
    applyDeferred.resolve({ ok: false, reason: 'series-conflict' });
    await driver.settle();

    expect(findDangerBannerTexts(findCardBodyWithoutModal(driver.tree()))).toContain(
      t('meetings.detail.series.error.conflict'),
    );
    expect(findDangerBannerTexts(findModal(driver.tree()))).toEqual([]);

    // Also verify unexpected throw after modal closes via !canManage routes to card seriesFeedback
    driver.render(makeProps());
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
        t('meetings.detail.series.pickerSelectA11y', { title: 'Họp giao ban tuần 48' }),
      ),
    );
    driver.flushDirty();

    const applyRejectDeferred = createDeferred<{
      ok: true;
      value: { meetingId: string; inSeries: boolean };
    }>();
    actionsMock.setMeetingSeries.mockReturnValueOnce(applyRejectDeferred.promise);
    pressElement(
      findButtonByLabel(
        findModal(driver.tree()),
        stubComponents.PrimaryButton,
        t('meetings.detail.series.pickerApply'),
      ),
    );
    driver.flushDirty();

    // Flip isRecorder to false so !canManage closes modal while saving (card stays visible because inSeries && previous)
    driver.render(makeProps({ isRecorder: false }));
    expect(findModal(driver.tree())?.props['visible']).toBe(false);

    applyRejectDeferred.reject(new Error('unexpected-disconnect'));
    await driver.settle();
    expect(findDangerBannerTexts(findCardBodyWithoutModal(driver.tree()))).toContain(
      t('meetings.detail.error.refused'),
    );
    expect(findDangerBannerTexts(findModal(driver.tree()))).toEqual([]);
  });

  it('clears state cleanly on meeting change and upholds static source hygiene', () => {
    const driver = createCardDriver();
    const baseProps = makeProps();
    driver.render(baseProps);

    // Open picker on MEETING_CUR
    actionsMock.loadEligibleSeriesPreviousMeetings.mockResolvedValue({
      ok: true,
      value: { items: [makeCandidate()], truncated: false },
    });
    pressElement(
      findButtonByLabel(
        findCardBodyWithoutModal(driver.tree()),
        stubComponents.SecondaryButton,
        t('meetings.detail.series.changeButton'),
      ),
    );
    driver.flushDirty();
    expect(findModal(driver.tree())?.props['visible']).toBe(true);

    // Switch meetingId -> resets picker state immediately
    driver.render(makeProps({ meetingId: MEETING_OTHER }));
    expect(findModal(driver.tree())?.props['visible']).toBe(false);

    // Static hygiene assertions on SeriesFollowThroughCard.tsx
    const cardSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/SeriesFollowThroughCard.tsx'),
      'utf8',
    );
    expect(cardSrc.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    const forbiddenContractRef = ['@ludy', 'kernel-contract'].join('/');
    expect(cardSrc).not.toContain(forbiddenContractRef);
    expect(cardSrc).not.toMatch(/[\u2014\u2013]/);
    expect(cardSrc).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/);
    expect(cardSrc).toContain('keyboardShouldPersistTaps="handled"');
    // Ensure zero top-level render-phase ref writes (`  xxxRef.current =` at 2-space component body indent)
    expect(cardSrc).not.toMatch(/^\s{2}[a-zA-Z0-9_]+Ref\.current\s*=/m);
  });
});
