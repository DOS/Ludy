// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral and regression tests for Mobile TodayMeetingsHubCard (#10515):
// 1. Fail-closed revocation teardown (viewer, offline, auth/module-disabled/viewer errors with or without stale today)
//    and stale-data transient error visibility (danger banner + guarded Retry).
// 2. Full state wipe (expandedBriefIds, joinFeedback, joiningEventId, epoch bump) on sessionScopeKey, role,
//    isOffline, today?.enabled, and revocation transitions, plus pruning removed event IDs when today.items changes.
// 3. Synchronous locks and epoch/sequence fencing for handleJoinMeeting, onRecordEvent, onOpenMeeting, and onRetry.
// 4. Case-insensitive pendingAgendaIds UUID normalization, whitespace title/deal.amount/meetingId guards,
//    finite counter guards (totalMinutes, briefsFor, invitees), and single-pass buildMeetingBriefLines computation.
// 5. Mobile accessibility polish (per-meeting brief toggle accessibilityLabel, header role on brief sub-sections,
//    polite live region on joinFeedback banner, 48px touch targets), AI-off deterministic flow, and source hygiene.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import type { MeetingActionFailureReason } from '../src/screens/meetings/actions.ts';
import type {
  MeetingBriefFacts,
  MeetingsTodayFacts,
  MeetingsTodayItem,
  UpcomingAgendaEvent,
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

const browserMock = vi.hoisted(() => ({
  openWeb: vi.fn(async (_url: string, _origin: string): Promise<boolean> => true),
}));

const briefLinesSpy = vi.hoisted(() => ({
  calls: 0,
}));

const stubComponents = vi.hoisted(() => {
  const View = (_props: Record<string, unknown>): ReactNode => null;
  const Text = (_props: Record<string, unknown>): ReactNode => null;
  const Pressable = (_props: Record<string, unknown>): ReactNode => null;
  const ActivityIndicator = (_props: Record<string, unknown>): ReactNode => null;
  const Badge = (_props: Record<string, unknown>): ReactNode => null;
  const Banner = (_props: Record<string, unknown>): ReactNode => null;
  const Body = (_props: Record<string, unknown>): ReactNode => null;
  const LinkButton = (_props: Record<string, unknown>): ReactNode => null;
  const PrimaryButton = (_props: Record<string, unknown>): ReactNode => null;
  const SecondaryButton = (_props: Record<string, unknown>): ReactNode => null;
  const SectionHeading = (_props: Record<string, unknown>): ReactNode => null;
  return {
    View,
    Text,
    Pressable,
    ActivityIndicator,
    Badge,
    Banner,
    Body,
    LinkButton,
    PrimaryButton,
    SecondaryButton,
    SectionHeading,
  };
});

const STUB_SET = new Set<unknown>(Object.values(stubComponents));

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

vi.mock('react-native', () => ({
  ActivityIndicator: stubComponents.ActivityIndicator,
  Pressable: stubComponents.Pressable,
  Text: stubComponents.Text,
  View: stubComponents.View,
}));

vi.mock('../src/platform/browser.ts', () => ({
  externalBrowser: {
    openWeb: (url: string, allowedOrigin: string) => browserMock.openWeb(url, allowedOrigin),
  },
}));

vi.mock('../src/runtime.ts', async () => {
  const { createTranslator: makeTranslator } = await import('../src/i18n.ts');
  const translate = makeTranslator('vi');
  return {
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

vi.mock('../src/screens/meetings/model.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/screens/meetings/model.ts')>();
  return {
    ...actual,
    buildMeetingBriefLines: (facts: Parameters<typeof actual.buildMeetingBriefLines>[0]) => {
      briefLinesSpy.calls += 1;
      return actual.buildMeetingBriefLines(facts);
    },
  };
});

const {
  TodayMeetingsHubCard,
  formatBriefToggleA11yLabel,
  hasNonBlankMoneyAmount,
  isTodayHubRevocationError,
  normalizeMeetingId,
  normalizePendingAgendaIds,
  pruneExpandedBriefIds,
  resolveMeetingDisplayTitle,
  shouldFailClosedTodayHub,
  toSafeNonNegativeInt,
  toSafePositiveIntOrNull,
} = await import('../src/screens/meetings/TodayMeetingsHubCard.tsx');

type CardProps = Parameters<typeof TodayMeetingsHubCard>[0];

const t = createTranslator('vi');
const MOBILE_ROOT = join(import.meta.dirname, '..');

const EVENT_A = '00000000-0000-4000-8000-000000000a01';
const EVENT_B = '00000000-0000-4000-8000-000000000a02';
const EVENT_C = '00000000-0000-4000-8000-000000000a03';
const MEETING_PREV = '00000000-0000-4000-8000-000000000b01';
const MEETING_RECORDED = '00000000-0000-4000-8000-000000000b02';
const ITEM_1 = '00000000-0000-4000-8000-000000000c01';
const DEAL_1 = '00000000-0000-4000-8000-000000000d01';
const DEAL_2 = '00000000-0000-4000-8000-000000000d02';
const PARTY_1 = '00000000-0000-4000-8000-000000000e01';

function makeEvent(overrides: Partial<UpcomingAgendaEvent> = {}): UpcomingAgendaEvent {
  return {
    id: EVENT_A,
    title: 'Họp chốt báo giá quý 4',
    startsAt: '2026-12-20T02:00:00.000Z',
    endsAt: '2026-12-20T02:45:00.000Z',
    timeZone: 'Asia/Ho_Chi_Minh',
    joinUrl: 'https://meet.google.com/abc-defg-hij',
    invitees: 4,
    meetingId: null,
    ...overrides,
  };
}

function makeBrief(overrides: Partial<MeetingBriefFacts> = {}): MeetingBriefFacts {
  return {
    previous: {
      meetingId: MEETING_PREV,
      title: 'Họp khảo sát tuần trước',
      startedAt: '2026-12-13T02:00:00.000Z',
    },
    decisions: ['Chốt chiết khấu 8% cho đơn hàng đầu tiên'],
    items: [
      {
        id: ITEM_1,
        title: 'Gửi phụ lục hợp đồng bản cuối',
        who: 'Minh An',
        whoUserId: null,
        assigneeSeat: null,
        when: 'thứ Sáu',
        whenDate: '2026-12-22',
        assigned: false,
        taskStatus: null,
        due: '2026-12-22',
      },
    ],
    customer: { partyId: PARTY_1, name: 'Công ty Minh Anh' },
    deals: [
      {
        id: DEAL_1,
        title: 'Gói triển khai ERP 2026',
        stage: 'Đàm phán',
        amount: '150000000',
        expectedClose: '2026-12-28',
      },
    ],
    supplier: null,
    receivable: null,
    sign: null,
    empty: false,
    ...overrides,
  };
}

function makeEmptyBrief(): MeetingBriefFacts {
  return {
    previous: null,
    decisions: [],
    items: [],
    customer: null,
    deals: [],
    supplier: null,
    receivable: null,
    sign: null,
    empty: true,
  };
}

function makeItem(
  eventOverrides: Partial<UpcomingAgendaEvent> = {},
  briefOverrides?: Partial<MeetingBriefFacts>,
): MeetingsTodayItem {
  return {
    event: makeEvent(eventOverrides),
    brief: briefOverrides ? makeBrief(briefOverrides) : makeBrief(),
  };
}

function makeToday(overrides: Partial<MeetingsTodayFacts> = {}): MeetingsTodayFacts {
  return {
    enabled: true,
    totalMinutes: 90,
    items: [
      makeItem(),
      makeItem(
        {
          id: EVENT_B,
          title: 'Họp bàn giao kỹ thuật',
          startsAt: '2026-12-20T07:00:00.000Z',
          endsAt: '2026-12-20T07:45:00.000Z',
          joinUrl: 'https://us05web.zoom.us/j/123456789',
          invitees: 2,
          meetingId: null,
        },
        {
          previous: {
            meetingId: MEETING_PREV,
            title: 'Họp kỹ thuật tuần trước',
            startedAt: '2026-12-12T07:00:00.000Z',
          },
          decisions: ['Thống nhất kiến trúc đồng bộ'],
          items: [],
          deals: [],
          customer: null,
        },
      ),
    ],
    moreEvents: false,
    briefsFor: null,
    ...overrides,
  };
}

function makeProps(overrides: Partial<CardProps> = {}): CardProps {
  return {
    today: makeToday(),
    isLoading: false,
    isError: false,
    errorReason: null,
    isOffline: false,
    role: 'member',
    locale: 'vi',
    isRecordingActive: false,
    sessionScopeKey: 'https://api.example.test:org-alpha:user-1',
    pendingAgendaIds: undefined,
    onOpenMeeting: vi.fn(),
    onRecordEvent: vi.fn(),
    onOpenPersonalSettings: vi.fn(),
    onRetry: vi.fn(),
    ...overrides,
  };
}

function materializeTree(node: ReactNode): ReactNode {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) {
    return node.map((child) => materializeTree(child));
  }
  if (!isValidElement(node)) return node;
  const props = node.props as Record<string, unknown>;
  if (typeof node.type === 'function' && !STUB_SET.has(node.type)) {
    const rendered = (node.type as (p: Record<string, unknown>) => ReactNode)(props);
    return materializeTree(rendered);
  }
  if ('children' in props) {
    return Object.assign({}, node, {
      props: {
        ...props,
        children: materializeTree(props['children'] as ReactNode),
      },
    });
  }
  return node;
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

function findTextContents(node: ReactNode): string[] {
  return findElementsByType(node, stubComponents.Text)
    .map((el) => el.props['children'])
    .filter((child): child is string => typeof child === 'string');
}

function findBodyTexts(node: ReactNode): string[] {
  return findElementsByType(node, stubComponents.Body)
    .map((el) => el.props['children'])
    .filter((child): child is string => typeof child === 'string');
}

function findBadgeLabels(node: ReactNode): string[] {
  return findElementsByType(node, stubComponents.Badge)
    .map((el) => el.props['label'])
    .filter((label): label is string => typeof label === 'string');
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

function findSecondaryButtons(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.SecondaryButton);
}

function findBriefToggleButton(
  node: ReactNode,
  title: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findSecondaryButtons(node).find(
    (btn) =>
      typeof btn.props['expanded'] === 'boolean' &&
      String(btn.props['accessibilityLabel'] ?? '').includes(title),
  );
}

function findPrimaryButtons(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.PrimaryButton);
}

function findLinkButtons(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.LinkButton);
}

function pressElement(el: ReactElement<Record<string, unknown>> | undefined): void {
  if (!el) {
    throw new Error('Expected interactive element to be present');
  }
  const onPress = el.props['onPress'];
  if (typeof onPress !== 'function') {
    throw new Error('Expected element to have an onPress function');
  }
  (onPress as () => void)();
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
    const rawTree = TodayMeetingsHubCard(props);
    const tree = materializeTree(rawTree);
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
      throw new Error('TodayMeetingsHubCard exceeded render convergence limit');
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

  function unmount(): void {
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

function resetHarness(): void {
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
  browserMock.openWeb.mockReset();
  browserMock.openWeb.mockResolvedValue(true);
  briefLinesSpy.calls = 0;
}

describe('TodayMeetingsHubCard pure helpers (#10515)', () => {
  it('classifies revocation errors and fail-closed states accurately', () => {
    expect(isTodayHubRevocationError('auth')).toBe(true);
    expect(isTodayHubRevocationError('module-disabled')).toBe(true);
    expect(isTodayHubRevocationError('viewer')).toBe(true);
    expect(isTodayHubRevocationError('rate-limited')).toBe(false);
    expect(isTodayHubRevocationError('kernel-step-up')).toBe(false);
    expect(isTodayHubRevocationError('refused')).toBe(false);
    expect(isTodayHubRevocationError('offline')).toBe(false);
    expect(isTodayHubRevocationError(null)).toBe(false);

    expect(
      shouldFailClosedTodayHub({ role: 'viewer', isOffline: false, isError: false, errorReason: null }),
    ).toBe(true);
    expect(
      shouldFailClosedTodayHub({ role: 'member', isOffline: true, isError: false, errorReason: null }),
    ).toBe(true);
    expect(
      shouldFailClosedTodayHub({ role: 'member', isOffline: false, isError: true, errorReason: 'auth' }),
    ).toBe(true);
    expect(
      shouldFailClosedTodayHub({
        role: 'member',
        isOffline: false,
        isError: true,
        errorReason: 'module-disabled',
      }),
    ).toBe(true);
    expect(
      shouldFailClosedTodayHub({ role: 'member', isOffline: false, isError: true, errorReason: 'viewer' }),
    ).toBe(true);
    expect(
      shouldFailClosedTodayHub({ role: 'member', isOffline: false, isError: false, errorReason: 'auth' }),
    ).toBe(false);
    expect(
      shouldFailClosedTodayHub({
        role: 'member',
        isOffline: false,
        isError: true,
        errorReason: 'rate-limited',
      }),
    ).toBe(false);
  });

  it('normalizes pending agenda UUIDs, display titles, meeting IDs, money amounts, and finite counters', () => {
    const normalized = normalizePendingAgendaIds(
      new Set([`  ${EVENT_A.toUpperCase()}  `, 'AbCdEf', '   ', '']),
    );
    expect(normalized.has(EVENT_A)).toBe(true);
    expect(normalized.has('abcdef')).toBe(true);
    expect(normalized.size).toBe(2);
    expect(normalizePendingAgendaIds(undefined).size).toBe(0);

    expect(resolveMeetingDisplayTitle('  Họp sáng  ', 'Untitled')).toBe('Họp sáng');
    expect(resolveMeetingDisplayTitle('   \t\n  ', 'Untitled')).toBe('Untitled');
    expect(resolveMeetingDisplayTitle('', 'Untitled')).toBe('Untitled');
    expect(resolveMeetingDisplayTitle(null, 'Untitled')).toBe('Untitled');

    expect(normalizeMeetingId(`  ${MEETING_PREV}  `)).toBe(MEETING_PREV);
    expect(normalizeMeetingId('   ')).toBeNull();
    expect(normalizeMeetingId('')).toBeNull();
    expect(normalizeMeetingId(null)).toBeNull();

    expect(hasNonBlankMoneyAmount('150000000')).toBe(true);
    expect(hasNonBlankMoneyAmount(' 50000.50 ')).toBe(true);
    expect(hasNonBlankMoneyAmount('')).toBe(false);
    expect(hasNonBlankMoneyAmount('   ')).toBe(false);
    expect(hasNonBlankMoneyAmount(null)).toBe(false);
    expect(hasNonBlankMoneyAmount(12345)).toBe(false);

    expect(toSafeNonNegativeInt(45.9)).toBe(45);
    expect(toSafeNonNegativeInt(0)).toBe(0);
    expect(toSafeNonNegativeInt(-10)).toBe(0);
    expect(toSafeNonNegativeInt(Number.NaN)).toBe(0);
    expect(toSafeNonNegativeInt(Number.POSITIVE_INFINITY)).toBe(0);
    expect(toSafeNonNegativeInt('45')).toBe(0);

    expect(toSafePositiveIntOrNull(20.7)).toBe(20);
    expect(toSafePositiveIntOrNull(0)).toBeNull();
    expect(toSafePositiveIntOrNull(0.4)).toBeNull();
    expect(toSafePositiveIntOrNull(-3)).toBeNull();
    expect(toSafePositiveIntOrNull(Number.NaN)).toBeNull();
    expect(toSafePositiveIntOrNull(Number.POSITIVE_INFINITY)).toBeNull();
    expect(toSafePositiveIntOrNull(null)).toBeNull();

    expect(formatBriefToggleA11yLabel('Xem tóm tắt trước họp (3)', 'Họp giao ban')).toBe(
      'Xem tóm tắt trước họp (3): Họp giao ban',
    );
  });

  it('prunes expanded brief IDs when items change and preserves reference when unchanged', () => {
    const initial = new Set([EVENT_A, EVENT_B]);
    const itemsBoth = [makeItem({ id: EVENT_A }), makeItem({ id: EVENT_B })];
    expect(pruneExpandedBriefIds(initial, itemsBoth)).toBe(initial);

    const itemsOnlyB = [makeItem({ id: EVENT_B })];
    const pruned = pruneExpandedBriefIds(initial, itemsOnlyB);
    expect(pruned.has(EVENT_A)).toBe(false);
    expect(pruned.has(EVENT_B)).toBe(true);
    expect(pruned.size).toBe(1);

    expect(pruneExpandedBriefIds(initial, null).size).toBe(0);
    expect(pruneExpandedBriefIds(initial, []).size).toBe(0);
  });
});

describe('TodayMeetingsHubCard behavior & hardening (#10515)', () => {
  let driver: ReturnType<typeof createCardDriver>;

  beforeEach(() => {
    resetHarness();
    driver = createCardDriver();
  });

  afterEach(() => {
    driver.unmount();
  });

  it('fails closed immediately (returns null) for viewer, offline, and revocation errors with or without stale today data', () => {
    const staleToday = makeToday();

    expect(driver.render(makeProps({ role: 'viewer', today: staleToday }))).toBeNull();
    expect(driver.render(makeProps({ isOffline: true, today: staleToday }))).toBeNull();

    const revocationReasons: MeetingActionFailureReason[] = [
      'auth',
      'module-disabled',
      'viewer',
    ];
    for (const reason of revocationReasons) {
      expect(
        driver.render(makeProps({ isError: true, errorReason: reason, today: null })),
      ).toBeNull();
      expect(
        driver.render(makeProps({ isError: true, errorReason: reason, today: staleToday })),
      ).toBeNull();
    }
  });

  it('wipes expandedBriefIds and joinFeedback upon revocation so stale UI state never survives re-entry', async () => {
    browserMock.openWeb.mockResolvedValueOnce(false);
    const props = makeProps();
    let tree = driver.render(props);

    const briefToggle = findBriefToggleButton(tree, 'Họp chốt báo giá quý 4');
    pressElement(briefToggle);
    tree = driver.flushDirty();
    expect(findBodyTexts(tree)).toContain('- Chốt chiết khấu 8% cho đơn hàng đầu tiên');

    const joinBtn = findSecondaryButtons(tree).find(
      (btn) => btn.props['label'] === t('meetings.today.joinButton'),
    );
    pressElement(joinBtn);
    tree = await driver.settle();
    expect(findDangerBannerTexts(tree)).toContain(t('meetings.today.joinError'));

    // Revocation error arrives while stale today is still in memory -> immediate null + wipe
    expect(
      driver.render(makeProps({ isError: true, errorReason: 'auth', today: props.today })),
    ).toBeNull();

    // Access later restored -> brief starts collapsed and joinFeedback is gone
    tree = driver.render(props);
    expect(findBodyTexts(tree)).not.toContain('- Chốt chiết khấu 8% cho đơn hàng đầu tiên');
    expect(findDangerBannerTexts(tree)).toEqual([]);
  });

  it('shows a visible danger banner and guarded Retry action for transient errors while stale today is displayed', async () => {
    const onRetry = vi.fn();
    const transientReasons: Array<MeetingActionFailureReason | null> = [
      'rate-limited',
      'kernel-step-up',
      'refused',
      null,
    ];

    for (const reason of transientReasons) {
      onRetry.mockClear();
      const tree = driver.render(
        makeProps({
          today: makeToday(),
          isError: true,
          errorReason: reason,
          onRetry,
        }),
      );
      expect(tree).not.toBeNull();
      expect(findDangerBannerTexts(tree).length).toBeGreaterThan(0);
      expect(findTextContents(tree)).toContain('Họp chốt báo giá quý 4');

      const retryBtn = findSecondaryButtons(tree).find(
        (btn) => btn.props['label'] === t('meetings.today.retry'),
      );
      expect(retryBtn).toBeDefined();
      expect(retryBtn?.props['disabled']).toBe(false);
      pressElement(retryBtn);
      expect(onRetry).toHaveBeenCalledTimes(1);
      await driver.settle();
    }

    // Also renders danger banner + Retry when stale today has enabled: false
    onRetry.mockClear();
    const disabledTree = driver.render(
      makeProps({
        today: makeToday({ enabled: false, items: [] }),
        isError: true,
        errorReason: 'rate-limited',
        onRetry,
      }),
    );
    expect(findDangerBannerTexts(disabledTree).length).toBeGreaterThan(0);
    const disabledRetryBtn = findSecondaryButtons(disabledTree).find(
      (btn) => btn.props['label'] === t('meetings.today.retry'),
    );
    expect(disabledRetryBtn).toBeDefined();
    pressElement(disabledRetryBtn);
    expect(onRetry).toHaveBeenCalledTimes(1);
    await driver.settle();
  });

  it('guards onRetry when isLoading is true and prevents synchronous double-tap retries', async () => {
    const onRetry = vi.fn();
    const loadingTree = driver.render(
      makeProps({
        today: makeToday(),
        isError: true,
        errorReason: 'rate-limited',
        isLoading: true,
        onRetry,
      }),
    );
    const loadingRetryBtn = findSecondaryButtons(loadingTree).find(
      (btn) => btn.props['label'] === t('meetings.today.retry'),
    );
    expect(loadingRetryBtn?.props['disabled']).toBe(true);
    expect(loadingRetryBtn?.props['busy']).toBe(true);
    pressElement(loadingRetryBtn);
    expect(onRetry).not.toHaveBeenCalled();

    const readyTree = driver.render(
      makeProps({
        today: null,
        isError: true,
        errorReason: 'rate-limited',
        isLoading: false,
        onRetry,
      }),
    );
    const readyRetryBtn = findSecondaryButtons(readyTree).find(
      (btn) => btn.props['label'] === t('meetings.today.retry'),
    );
    pressElement(readyRetryBtn);
    pressElement(readyRetryBtn);
    expect(onRetry).toHaveBeenCalledTimes(1);

    await driver.settle();
    pressElement(readyRetryBtn);
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it('wipes expandedBriefIds and joinFeedback on sessionScopeKey, role, isOffline, and today.enabled transitions and prunes removed items', async () => {
    browserMock.openWeb.mockResolvedValue(false);
    const baseProps = makeProps();
    let tree = driver.render(baseProps);

    // Expand both items and trigger joinFeedback
    const toggleA = findBriefToggleButton(tree, 'Họp chốt báo giá quý 4');
    const toggleB = findBriefToggleButton(tree, 'Họp bàn giao kỹ thuật');
    pressElement(toggleA);
    pressElement(toggleB);
    tree = driver.flushDirty();
    expect(findBodyTexts(tree)).toContain('- Chốt chiết khấu 8% cho đơn hàng đầu tiên');
    expect(findBodyTexts(tree)).toContain('- Thống nhất kiến trúc đồng bộ');

    // Prune EVENT_A when today.items changes without changing sessionScopeKey
    const onlyB = makeToday({
      items: [makeToday().items[1]!],
    });
    tree = driver.render(makeProps({ today: onlyB }));
    expect(findBodyTexts(tree)).toContain('- Thống nhất kiến trúc đồng bộ');
    // Re-add EVENT_A -> EVENT_A must stay collapsed because it was pruned, while EVENT_B stays expanded
    tree = driver.render(makeProps({ today: makeToday() }));
    expect(findBodyTexts(tree)).not.toContain('- Chốt chiết khấu 8% cho đơn hàng đầu tiên');
    expect(findBodyTexts(tree)).toContain('- Thống nhất kiến trúc đồng bộ');

    // Trigger join error
    const joinBtn = findSecondaryButtons(tree).find(
      (btn) => btn.props['label'] === t('meetings.today.joinButton'),
    );
    pressElement(joinBtn);
    tree = await driver.settle();
    expect(findDangerBannerTexts(tree)).toContain(t('meetings.today.joinError'));

    // Change sessionScopeKey -> wipes both expandedBriefIds and joinFeedback
    tree = driver.render(
      makeProps({
        sessionScopeKey: 'https://api.example.test:org-beta:user-2',
      }),
    );
    expect(findBodyTexts(tree)).not.toContain('- Thống nhất kiến trúc đồng bộ');
    expect(findDangerBannerTexts(tree)).toEqual([]);

    // Expand again, then change role -> wipes state
    const toggleAfterScope = findBriefToggleButton(tree, 'Họp chốt báo giá quý 4');
    pressElement(toggleAfterScope);
    tree = driver.flushDirty();
    expect(findBodyTexts(tree)).toContain('- Chốt chiết khấu 8% cho đơn hàng đầu tiên');

    tree = driver.render(
      makeProps({
        sessionScopeKey: 'https://api.example.test:org-beta:user-2',
        role: 'admin',
      }),
    );
    expect(findBodyTexts(tree)).not.toContain('- Chốt chiết khấu 8% cho đơn hàng đầu tiên');

    // Expand again, then flip today.enabled false -> true -> wipes state
    const toggleAfterRole = findBriefToggleButton(tree, 'Họp chốt báo giá quý 4');
    pressElement(toggleAfterRole);
    tree = driver.flushDirty();
    expect(findBodyTexts(tree)).toContain('- Chốt chiết khấu 8% cho đơn hàng đầu tiên');

    driver.render(
      makeProps({
        sessionScopeKey: 'https://api.example.test:org-beta:user-2',
        role: 'admin',
        today: makeToday({ enabled: false, items: [] }),
      }),
    );
    tree = driver.render(
      makeProps({
        sessionScopeKey: 'https://api.example.test:org-beta:user-2',
        role: 'admin',
        today: makeToday({ enabled: true }),
      }),
    );
    expect(findBodyTexts(tree)).not.toContain('- Chốt chiết khấu 8% cho đơn hàng đầu tiên');

    // Expand again and set joinFeedback, then toggle isOffline true -> false -> wipes state
    const toggleBeforeOffline = findBriefToggleButton(tree, 'Họp chốt báo giá quý 4');
    pressElement(toggleBeforeOffline);
    tree = driver.flushDirty();
    expect(findBodyTexts(tree)).toContain('- Chốt chiết khấu 8% cho đơn hàng đầu tiên');

    const joinBeforeOffline = findSecondaryButtons(tree).find(
      (btn) => btn.props['label'] === t('meetings.today.joinButton'),
    );
    pressElement(joinBeforeOffline);
    tree = await driver.settle();
    expect(findDangerBannerTexts(tree)).toContain(t('meetings.today.joinError'));

    expect(
      driver.render(
        makeProps({
          sessionScopeKey: 'https://api.example.test:org-beta:user-2',
          role: 'admin',
          isOffline: true,
        }),
      ),
    ).toBeNull();

    tree = driver.render(
      makeProps({
        sessionScopeKey: 'https://api.example.test:org-beta:user-2',
        role: 'admin',
        isOffline: false,
      }),
    );
    expect(findBodyTexts(tree)).not.toContain('- Chốt chiết khấu 8% cho đơn hàng đầu tiên');
    expect(findDangerBannerTexts(tree)).toEqual([]);
  });

  it('synchronously locks handleJoinMeeting against double-taps, disables active Join button, and fences stale rejections', async () => {
    const deferredA = createDeferred<boolean>();
    const deferredB = createDeferred<boolean>();
    browserMock.openWeb
      .mockImplementationOnce(() => deferredA.promise)
      .mockImplementationOnce(() => deferredB.promise);

    let tree = driver.render(makeProps());
    const joinButtons = findSecondaryButtons(tree).filter(
      (btn) => btn.props['label'] === t('meetings.today.joinButton'),
    );
    expect(joinButtons).toHaveLength(2);
    const joinA = joinButtons[0]!;
    const joinB = joinButtons[1]!;

    // Rapid double-tap on meeting A -> only 1 externalBrowser.openWeb call
    pressElement(joinA);
    pressElement(joinA);
    expect(browserMock.openWeb).toHaveBeenCalledTimes(1);

    // Active Join button A is disabled + busy while opening; Join button B is also disabled (not busy) per #11305
    tree = driver.flushDirty();
    const joinButtonsMid = findSecondaryButtons(tree).filter(
      (btn) => btn.props['label'] === t('meetings.today.joinButton'),
    );
    expect(joinButtonsMid[0]?.props['disabled']).toBe(true);
    expect(joinButtonsMid[0]?.props['busy']).toBe(true);
    expect(joinButtonsMid[1]?.props['disabled']).toBe(true);
    expect(joinButtonsMid[1]?.props['busy']).toBe(false);

    // Cross-meeting tap on B while A is still in flight is blocked per #11305
    pressElement(joinB);
    expect(browserMock.openWeb).toHaveBeenCalledTimes(1);

    // Once A settles, Join button B is re-enabled and succeeds cleanly
    deferredA.resolve(true);
    tree = await driver.settle();
    expect(findDangerBannerTexts(tree)).toEqual([]);

    const joinButtonsAfterA = findSecondaryButtons(tree).filter(
      (btn) => btn.props['label'] === t('meetings.today.joinButton'),
    );
    expect(joinButtonsAfterA[1]?.props['disabled']).toBe(false);
    pressElement(joinButtonsAfterA[1]);
    expect(browserMock.openWeb).toHaveBeenCalledTimes(2);
    deferredB.resolve(true);
    tree = await driver.settle();
    expect(findDangerBannerTexts(tree)).toEqual([]);

    // Now test epoch fencing on org switch (sessionScopeKey change)
    const deferredOrgSwitch = createDeferred<boolean>();
    browserMock.openWeb.mockImplementationOnce(() => deferredOrgSwitch.promise);
    const freshJoinA = findSecondaryButtons(tree).find(
      (btn) => btn.props['label'] === t('meetings.today.joinButton'),
    );
    pressElement(freshJoinA);
    tree = driver.flushDirty();

    // Switch org before openWeb settles -> late rejection is fenced by epochRef
    tree = driver.render(
      makeProps({
        sessionScopeKey: 'https://api.example.test:org-beta:user-2',
      }),
    );
    deferredOrgSwitch.reject(new Error('late browser rejection'));
    tree = await driver.settle();
    expect(findDangerBannerTexts(tree)).toEqual([]);
  });

  it('guards onRecordEvent with a synchronous tap guard and refuses when recording is active, pending upload, or already recorded', async () => {
    const onRecordEvent = vi.fn();
    const tree = driver.render(makeProps({ onRecordEvent }));
    const recordBtn = findPrimaryButtons(tree)[0];
    expect(recordBtn).toBeDefined();

    // Rapid double-tap invokes onRecordEvent only once synchronously
    pressElement(recordBtn);
    pressElement(recordBtn);
    expect(onRecordEvent).toHaveBeenCalledTimes(1);

    // After microtask settles (if parent did not activate recording), user can tap again
    await driver.settle();
    pressElement(recordBtn);
    expect(onRecordEvent).toHaveBeenCalledTimes(2);

    // When isRecordingActive becomes true, even calling captured or fresh onPress is refused
    const activeTree = driver.render(makeProps({ isRecordingActive: true, onRecordEvent }));
    const disabledRecordBtn = findPrimaryButtons(activeTree)[0];
    expect(disabledRecordBtn?.props['disabled']).toBe(true);
    pressElement(disabledRecordBtn);
    pressElement(recordBtn);
    expect(onRecordEvent).toHaveBeenCalledTimes(2);

    // When event is recorded or pending upload, Record button is not rendered
    const recordedAndPendingTree = driver.render(
      makeProps({
        today: makeToday({
          items: [
            makeItem({ id: EVENT_A, meetingId: MEETING_RECORDED }),
            makeItem({ id: EVENT_B, meetingId: null }),
          ],
        }),
        pendingAgendaIds: new Set([EVENT_B.toUpperCase()]),
        onRecordEvent,
      }),
    );
    expect(findPrimaryButtons(recordedAndPendingTree)).toHaveLength(0);
  });

  it('guards onOpenMeeting against blank or whitespace-only meetingId for both recorded events and brief.previous', async () => {
    const onOpenMeeting = vi.fn();
    let tree = driver.render(
      makeProps({
        today: makeToday({
          items: [
            makeItem(
              { id: EVENT_A, title: 'Event blank meetingId', meetingId: '   ' },
              {
                previous: {
                  meetingId: '   \t  ',
                  title: '   ',
                  startedAt: '2026-12-13T02:00:00.000Z',
                },
              },
            ),
            makeItem(
              { id: EVENT_B, title: 'Event padded meetingId', meetingId: `  ${MEETING_RECORDED}  ` },
              {
                previous: {
                  meetingId: `  ${MEETING_PREV}  `,
                  title: 'Buổi trước hợp lệ',
                  startedAt: '2026-12-12T02:00:00.000Z',
                },
              },
            ),
          ],
        }),
        onOpenMeeting,
      }),
    );

    // EVENT_A with whitespace-only meetingId shows Record CTA instead of Open button
    expect(findPrimaryButtons(tree)).toHaveLength(1);
    // EVENT_B with padded meetingId shows Open Pressable and passes trimmed ID
    const openPressables = findElementsByType(tree, stubComponents.Pressable);
    expect(openPressables).toHaveLength(1);
    pressElement(openPressables[0]);
    expect(onOpenMeeting).toHaveBeenCalledWith(MEETING_RECORDED);

    // Release synchronous handleOpenMeeting double-tap lock before the next distinct navigation (#11305)
    await driver.settle();

    // Expand both briefs
    const toggles = findSecondaryButtons(tree).filter((btn) =>
      String(btn.props['label'] ?? '').startsWith('Xem tóm tắt'),
    );
    pressElement(toggles[0]);
    pressElement(toggles[1]);
    tree = driver.flushDirty();

    // Only EVENT_B's brief.previous has a non-blank meetingId -> only 1 openPrevious LinkButton
    const openPrevButtons = findLinkButtons(tree).filter(
      (btn) => btn.props['label'] === t('meetings.today.openPrevious'),
    );
    expect(openPrevButtons).toHaveLength(1);
    pressElement(openPrevButtons[0]);
    expect(onOpenMeeting).toHaveBeenLastCalledWith(MEETING_PREV);

    // Whitespace-only previous title falls back to meetings.upcoming.untitled
    expect(findTextContents(tree)).toContain(
      t('meetings.today.briefFromPrevious', { title: t('meetings.upcoming.untitled') }),
    );
  });

  it('normalizes mixed-case pendingAgendaIds, blank titles/amounts, finite counters, and calls buildMeetingBriefLines once per item', () => {
    const today = makeToday({
      totalMinutes: Number.NaN,
      briefsFor: Number.NaN,
      items: [
        makeItem(
          {
            id: EVENT_A.toLowerCase(),
            title: '   ',
            invitees: Number.NaN,
            meetingId: null,
          },
          {
            previous: {
              meetingId: MEETING_PREV,
              title: '   ',
              startedAt: '2026-12-13T02:00:00.000Z',
            },
            deals: [
              {
                id: DEAL_1,
                title: 'Cơ hội hợp lệ',
                stage: '  Báo giá  ',
                amount: '150000000',
                expectedClose: null,
              },
              {
                id: DEAL_2,
                title: 'Cơ hội trống tiền',
                stage: '   ',
                amount: '   ',
                expectedClose: null,
              },
            ],
          },
        ),
        makeItem(
          {
            id: EVENT_C,
            title: 'Họp có invitees vô hạn',
            invitees: Number.POSITIVE_INFINITY,
            meetingId: null,
          },
          makeEmptyBrief(),
        ),
      ],
    });

    briefLinesSpy.calls = 0;
    let tree = driver.render(
      makeProps({
        today,
        // Uppercase + mixed-case pendingAgendaIds matches lowercase EVENT_A
        pendingAgendaIds: new Set([EVENT_A.toUpperCase()]),
      }),
    );

    // Mixed-case pendingAgendaIds detected -> uploading badge shown & Record CTA hidden for EVENT_A
    const badges = findBadgeLabels(tree);
    expect(badges).toContain(t('meetings.upcoming.uploadingBadge'));
    // Summary badge uses safe 0p duration (never NaN)
    expect(badges).toContain(
      t('meetings.today.summaryBadge', { count: '2', duration: '0p' }),
    );
    // Neither NaN nor Infinity rendered anywhere in texts, bodies, or badges
    const allStrings = [...findTextContents(tree), ...findBodyTexts(tree), ...badges];
    for (const text of allStrings) {
      expect(text).not.toContain('NaN');
      expect(text).not.toContain('Infinity');
    }
    // Whitespace-only event title falls back to untitled
    expect(findTextContents(tree)).toContain(t('meetings.upcoming.untitled'));

    // Single-pass buildMeetingBriefLines: called once on initial render (only item 0 has !brief.empty)
    expect(briefLinesSpy.calls).toBe(1);

    // Expand brief panel and verify buildMeetingBriefLines is still called only ONCE per expanded item
    briefLinesSpy.calls = 0;
    const briefToggle = findBriefToggleButton(tree, t('meetings.upcoming.untitled'));
    pressElement(briefToggle);
    tree = driver.flushDirty();
    expect(briefLinesSpy.calls).toBe(1);

    // Verify deal amount formatting: blank amount omitted, valid amount formatted cleanly
    const bodies = findBodyTexts(tree);
    expect(bodies).toContain('- Cơ hội hợp lệ (Báo giá · 150.000.000 VND)');
    expect(bodies).toContain('- Cơ hội trống tiền');
    expect(bodies.some((b) => b.includes('Cơ hội trống tiền') && b.includes('VND'))).toBe(false);
  });

  it('meets mobile accessibility requirements: per-meeting brief toggle labels, header roles, polite live region, and 48px touch targets', async () => {
    browserMock.openWeb.mockResolvedValueOnce(false);
    let tree = driver.render(
      makeProps({
        today: makeToday({
          items: [
            makeItem({ id: EVENT_A, title: 'Họp kinh doanh', meetingId: MEETING_RECORDED }),
            makeItem({ id: EVENT_B, title: 'Họp kỹ thuật', meetingId: null }),
          ],
        }),
      }),
    );

    // Per-meeting accessibilityLabel on briefShow buttons distinguishes both meetings
    const briefButtons = findSecondaryButtons(tree).filter((btn) =>
      String(btn.props['label'] ?? '').startsWith('Xem tóm tắt'),
    );
    expect(briefButtons).toHaveLength(2);
    const labelA = String(briefButtons[0]?.props['accessibilityLabel'] ?? '');
    const labelB = String(briefButtons[1]?.props['accessibilityLabel'] ?? '');
    expect(labelA).toContain('Họp kinh doanh');
    expect(labelB).toContain('Họp kỹ thuật');
    expect(labelA).not.toBe(labelB);
    expect(briefButtons[0]?.props['expanded']).toBe(false);

    // Recorded meeting Pressable preserves >= 48px touch target
    const recordedPressable = findElementsByType(tree, stubComponents.Pressable)[0];
    const pressableStyle = recordedPressable?.props['style'] as Record<string, unknown>;
    expect(pressableStyle['minHeight']).toBe(48);
    expect(pressableStyle['minWidth']).toBe(48);

    // Expand meeting A brief -> button label updates to briefHide naming displayTitle,
    // and sub-section headings carry accessibilityRole="header"
    pressElement(briefButtons[0]);
    tree = driver.flushDirty();
    const hideBtn = findSecondaryButtons(tree).find(
      (btn) => btn.props['label'] === t('meetings.today.briefHide'),
    );
    expect(hideBtn?.props['expanded']).toBe(true);
    expect(hideBtn?.props['accessibilityLabel']).toBe(
      formatBriefToggleA11yLabel(t('meetings.today.briefHide'), 'Họp kinh doanh'),
    );

    const headerTexts = findElementsByType(tree, stubComponents.Text)
      .filter((el) => el.props['accessibilityRole'] === 'header')
      .map((el) => el.props['children']);
    expect(headerTexts).toContain(t('meetings.detail.brief.decisions'));
    expect(headerTexts).toContain(t('meetings.detail.brief.items'));
    expect(headerTexts).toContain(
      t('meetings.detail.brief.deals', { name: 'Công ty Minh Anh' }),
    );

    // Trigger join error -> joinFeedback banner wrapped in View with accessibilityLiveRegion="polite"
    const joinBtn = findSecondaryButtons(tree).find(
      (btn) => btn.props['label'] === t('meetings.today.joinButton'),
    );
    pressElement(joinBtn);
    tree = await driver.settle();
    const liveViews = findElementsByType(tree, stubComponents.View).filter(
      (el) => el.props['accessibilityLiveRegion'] === 'polite',
    );
    expect(liveViews.length).toBeGreaterThanOrEqual(1);
    const liveBannerTexts = liveViews.flatMap((view) => findDangerBannerTexts(view));
    expect(liveBannerTexts).toContain(t('meetings.today.joinError'));
  });

  it('works 100% deterministically with AI off, remains backwards-compatible without sessionScopeKey, and obeys source hygiene', () => {
    // Render without optional sessionScopeKey (backwards compatibility with MeetingsListScreen.tsx)
    const propsWithoutScope: CardProps = {
      today: makeToday(),
      isLoading: false,
      isError: false,
      errorReason: null,
      isOffline: false,
      role: 'member',
      locale: 'vi',
      isRecordingActive: false,
      onOpenMeeting: vi.fn(),
      onRecordEvent: vi.fn(),
      onOpenPersonalSettings: vi.fn(),
      onRetry: vi.fn(),
    };
    let tree = driver.render(propsWithoutScope);
    const firstBriefToggle = findBriefToggleButton(tree, 'Họp chốt báo giá quý 4');
    pressElement(firstBriefToggle);
    tree = driver.flushDirty();
    expect(findTextContents(tree)).toContain(t('meetings.today.briefDeterministicNote'));

    // Source hygiene checks
    const source = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/TodayMeetingsHubCard.tsx'),
      'utf8',
    );
    expect(source).not.toContain('\u2014');
    expect(source).not.toContain('brief.previous!.meetingId');
    expect(source).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/);
    expect(source).toContain('accessibilityLiveRegion="polite"');
    expect(source).toContain('accessibilityRole="header"');
  });
});
