// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for Mobile TodayMeetingsHubCard (#11305):
// 1. Hermes-safe Unicode sanitization (BiDi, C0/C1 controls, lone UTF-16 surrogates, zero-width fillers,
//    NFD -> NFC Vietnamese normalization) across event titles, previous titles, customer names, decisions,
//    action items, deals, stages, money amounts, and extra brief lines.
// 2. Date and money guards: malformed/empty due dates never render "(Hạn: )", non-decimal/invisible
//    deal amounts are omitted cleanly, and empty detailParts are never appended.
// 3. Promise-aware synchronous double-tap locks with epoch fencing for handleOpenMeeting,
//    handleOpenPersonalSettings, handleRecordEvent, and handleRetry, plus strict global single-in-flight
//    handleJoinMeeting lock across meetings.
// 4. Event deduplication by normalized lowercase event key, malformed/blank ID filtering, aligned
//    expandedBriefIds/pruneExpandedBriefIds/joiningEventId state, and bounded brief section caps.
// 5. Assertive screen-reader alert announcements on transient error banners and Hermes static regex hygiene.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import {
  hasLoneSurrogate,
  hasStrippedDisplayChar,
} from '../src/screens/meetings/hermes-unicode.ts';
import type {
  MeetingBriefFacts,
  MeetingBriefLine,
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

const {
  TODAY_BRIEF_DEALS_MAX,
  TODAY_BRIEF_DECISIONS_MAX,
  TODAY_BRIEF_EXTRA_LINES_MAX,
  TODAY_BRIEF_ITEMS_MAX,
  TODAY_HUB_ITEMS_MAX,
  TodayMeetingsHubCard,
  deduplicateTodayItems,
  formatBriefToggleA11yLabel,
  hasNonBlankMoneyAmount,
  normalizeMeetingId,
  normalizeTodayEventKey,
  pruneExpandedBriefIds,
  resolveMeetingDisplayTitle,
  sanitizeBriefExtraLines,
  sanitizeDecimalMoneyAmount,
} = await import('../src/screens/meetings/TodayMeetingsHubCard.tsx');

type CardProps = Parameters<typeof TodayMeetingsHubCard>[0];

const t = createTranslator('vi');
const MOBILE_ROOT = join(import.meta.dirname, '..');

const EVENT_A = '00000000-0000-4000-8000-000000000a01';
const EVENT_B = '00000000-0000-4000-8000-000000000a02';
const MEETING_PREV = '00000000-0000-4000-8000-000000000b01';
const MEETING_RECORDED = '00000000-0000-4000-8000-000000000b02';
const ITEM_1 = '00000000-0000-4000-8000-000000000c01';
const DEAL_1 = '00000000-0000-4000-8000-000000000d01';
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
    decisions: ['Chốt chiết khấu 8%'],
    items: [
      {
        id: ITEM_1,
        title: 'Gửi phụ lục hợp đồng',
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

function findPrimaryButtons(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.PrimaryButton);
}

function findLinkButtons(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.LinkButton);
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
}

describe('TodayMeetingsHubCard hardening helpers (#11305)', () => {
  it('scrubs BiDi, C0/C1 controls, lone surrogates, zero-width fillers, and normalizes NFD Vietnamese in titles and labels', () => {
    const nfdTitle = 'Ho\u0323p\u202E \u0007cho\u0302\u0301t\u200B \uD800ba\u0301o\u009F\ngia\u0301\uFEFF';
    expect(resolveMeetingDisplayTitle(nfdTitle, 'Chưa đặt tên')).toBe('Họp chốt báo giá');

    // Invisible / control / lone-surrogate-only titles fall back cleanly (low before high = two lone surrogates)
    expect(resolveMeetingDisplayTitle('\u202E\u200B\u200C\uDC00\uD800\u0000\uFEFF', 'Chưa đặt tên')).toBe(
      'Chưa đặt tên',
    );
    expect(resolveMeetingDisplayTitle('\u3164\u2800\u2060', 'Untitled')).toBe('Untitled');

    expect(normalizeMeetingId(`\u202E  ${MEETING_PREV}\u200B  `)).toBe(MEETING_PREV);
    expect(normalizeMeetingId('\u200B\u202E\u0000')).toBeNull();

    expect(
      formatBriefToggleA11yLabel('Xem to\u0301m ta\u0306\u0301t\u200B (2)', '\u202EHo\u0323p sa\u0301ng\u0007'),
    ).toBe('Xem tóm tắt (2): Họp sáng');
  });

  it('strictly validates decimal money strings after Hermes sanitization and rejects malformed/invisible inputs', () => {
    expect(sanitizeDecimalMoneyAmount('150000000')).toBe('150000000');
    expect(sanitizeDecimalMoneyAmount(' 50000.50 ')).toBe('50000.50');
    expect(sanitizeDecimalMoneyAmount('-125000.75')).toBe('-125000.75');
    expect(sanitizeDecimalMoneyAmount('0')).toBe('0');
    expect(sanitizeDecimalMoneyAmount('0.00')).toBe('0.00');
    expect(sanitizeDecimalMoneyAmount('\u202E\u200B150000\uFEFF')).toBe('150000');

    expect(hasNonBlankMoneyAmount('150000000')).toBe(true);
    expect(hasNonBlankMoneyAmount('-42000.25')).toBe(true);

    const invalidAmounts: unknown[] = [
      '',
      '   ',
      '\u200B\u200C\u202E\uFEFF',
      '\uD800',
      'NaN',
      'Infinity',
      '-Infinity',
      '1e5',
      '1E+6',
      '150,000',
      '150 000',
      '150000 VND',
      '+150000',
      '--100',
      '150.',
      '.50',
      '1.2.3',
      '-',
      null,
      undefined,
      150000,
      Number.NaN,
      {},
    ];
    for (const bad of invalidAmounts) {
      expect(sanitizeDecimalMoneyAmount(bad)).toBeNull();
      expect(hasNonBlankMoneyAmount(bad)).toBe(false);
    }
  });

  it('normalizes event keys, deduplicates today.items cleanly, skips blank/malformed entries, and bounds list length', () => {
    expect(normalizeTodayEventKey(`  ${EVENT_A.toUpperCase()}\u200B  `)).toBe(EVENT_A);
    expect(normalizeTodayEventKey('')).toBeNull();
    expect(normalizeTodayEventKey('   \t\n ')).toBeNull();
    expect(normalizeTodayEventKey('\u202E\u200B\uD800')).toBeNull();
    expect(normalizeTodayEventKey(null)).toBeNull();
    expect(normalizeTodayEventKey(42)).toBeNull();

    const firstA = makeItem({ id: ` ${EVENT_A.toUpperCase()} `, title: 'First A' });
    const dupA = makeItem({ id: EVENT_A.toLowerCase(), title: 'Duplicate A' });
    const blankId = makeItem({ id: '   \u200B  ', title: 'Blank ID' });
    const validB = makeItem({ id: EVENT_B, title: 'Valid B' });

    const deduped = deduplicateTodayItems([
      null as unknown as MeetingsTodayItem,
      { event: null, brief: null } as unknown as MeetingsTodayItem,
      blankId,
      firstA,
      dupA,
      validB,
    ]);
    expect(deduped).toHaveLength(2);
    expect(deduped[0]?.key).toBe(EVENT_A);
    expect(deduped[0]?.item.event.title).toBe('First A');
    expect(deduped[1]?.key).toBe(EVENT_B);

    // Oversized array is bounded to TODAY_HUB_ITEMS_MAX
    const oversized: MeetingsTodayItem[] = [];
    for (let i = 0; i < TODAY_HUB_ITEMS_MAX + 15; i += 1) {
      oversized.push(makeItem({ id: `evt-${i}`, title: `Meeting ${i}` }));
    }
    expect(deduplicateTodayItems(oversized)).toHaveLength(TODAY_HUB_ITEMS_MAX);
  });

  it('aligns pruneExpandedBriefIds on normalized event keys while preserving reference when already clean', () => {
    const clean = new Set([EVENT_A, EVENT_B]);
    const mixedCaseItems = [
      makeItem({ id: `  ${EVENT_A.toUpperCase()}  ` }),
      makeItem({ id: EVENT_B }),
    ];
    expect(pruneExpandedBriefIds(clean, mixedCaseItems)).toBe(clean);

    // Mixed-case or duplicate entries in expanded set are canonicalized to lowercase
    const dirty = new Set([EVENT_A.toUpperCase(), ` ${EVENT_A} `, '   ']);
    const pruned = pruneExpandedBriefIds(dirty, mixedCaseItems);
    expect(pruned).not.toBe(dirty);
    expect(Array.from(pruned)).toEqual([EVENT_A]);
  });
});

describe('TodayMeetingsHubCard component hardening (#11305)', () => {
  let driver: ReturnType<typeof createCardDriver>;

  beforeEach(() => {
    resetHarness();
    driver = createCardDriver();
  });

  afterEach(() => {
    driver.unmount();
  });

  it('sanitizes BiDi, controls, surrogates, zero-width fillers, and NFD Vietnamese across all rendered schedule and brief fields', () => {
    const poisonedToday = makeToday({
      items: [
        makeItem(
          {
            id: EVENT_A,
            title: 'Ho\u0323p\u202E \u0007Kinh\u200B Doanh\uD800',
          },
          {
            previous: {
              meetingId: MEETING_PREV,
              title: '\u202EBuo\u0302\u0309i\u200B tru\u031Bo\u031B\u0301c\u0000',
              startedAt: '2026-12-13T02:00:00.000Z',
            },
            customer: {
              partyId: PARTY_1,
              name: '\u202ECo\u0302ng\u200B ty\u001F An\uD800 Pha\u0301t',
            },
            decisions: [
              '\u202ECho\u0302\u0301t\u200B gia\u0301\u0007 8%',
              '\u200B\u202E\uD800',
            ],
            items: [
              {
                id: ITEM_1,
                title: '\u202EGu\u031B\u0309i\u200B ba\u0301o\u0000 gia\u0301',
                who: 'An',
                whoUserId: null,
                assigneeSeat: null,
                when: '',
                whenDate: null,
                assigned: false,
                taskStatus: null,
                due: '\u200B2026-12-22\u202E',
              },
              {
                id: '00000000-0000-4000-8000-000000000c02',
                title: '\u200B\u202E\u0000',
                who: '',
                whoUserId: null,
                assigneeSeat: null,
                when: '',
                whenDate: null,
                assigned: false,
                taskStatus: null,
                due: '2026-12-22',
              },
            ],
            deals: [
              {
                id: DEAL_1,
                title: '\u202EGo\u0301i\u200B ERP\uD800',
                stage: '\u202EĐa\u0300m\u200B pha\u0301n\u0007',
                amount: '\u202E150000000\u200B',
                expectedClose: null,
              },
            ],
            supplier: {
              partyId: PARTY_1,
              payableCount: 1,
              payableTotals: [{ amount: '2500000', currency: 'VND' }],
              omittedCurrencyCount: 0,
              oldestPayableDate: '2026-12-01',
              recentBills: [
                {
                  id: 'bill-1',
                  number: '\u202EHD-001\u200B',
                  date: '2026-12-10',
                  total: '2500000',
                  currency: 'VND',
                  paid: false,
                },
              ],
            },
          },
        ),
      ],
    });

    let tree = driver.render(makeProps({ today: poisonedToday }));
    expect(findTextContents(tree)).toContain('Họp Kinh Doanh');

    const toggle = findBriefToggleButton(tree, 'Họp Kinh Doanh');
    pressElement(toggle);
    tree = driver.flushDirty();

    const texts = findTextContents(tree);
    const bodies = findBodyTexts(tree);

    expect(texts).toContain(t('meetings.today.briefFromPrevious', { title: 'Buổi trước' }));
    expect(texts).toContain(t('meetings.detail.brief.deals', { name: 'Công ty An Phát' }));
    expect(bodies).toContain('- Chốt giá 8%');
    expect(bodies).toContain(
      `- Gửi báo giá (${t('meetings.detail.brief.dueOn', { date: '22/12/2026' })})`,
    );
    expect(bodies).toContain('- Gói ERP (Đàm phán · 150.000.000 VND)');
    // Invisible-only decision and action item must not produce empty bullets
    expect(bodies).not.toContain('- ');
    expect(bodies.some((b) => b.startsWith('-  ('))).toBe(false);

    // Extra line (supplier bill) has BiDi/zero-width scrubbed
    const billBody = bodies.find((b) => b.includes('HD-001'));
    expect(billBody).toBeDefined();

    // Zero control/BiDi/zero-width/lone-surrogate characters anywhere in rendered output
    for (const rendered of [...texts, ...bodies]) {
      expect(hasStrippedDisplayChar(rendered)).toBe(false);
      expect(hasLoneSurrogate(rendered)).toBe(false);
    }
  });

  it('omits dueSuffix on malformed due dates and omits non-decimal or invisible deal amounts without empty detailParts', () => {
    const today = makeToday({
      items: [
        makeItem(
          { id: EVENT_A, title: 'Họp kiểm tra dữ liệu' },
          {
            items: [
              {
                id: 'item-bad-date',
                title: 'Việc ngày lỗi',
                who: '',
                whoUserId: null,
                assigneeSeat: null,
                when: '',
                whenDate: 'not-a-date',
                assigned: false,
                taskStatus: null,
                due: '2026-02-30',
              },
              {
                id: 'item-invisible-date',
                title: 'Việc ngày rỗng',
                who: '',
                whoUserId: null,
                assigneeSeat: null,
                when: '',
                whenDate: null,
                assigned: false,
                taskStatus: null,
                due: '  \u200B\u202E  ',
              },
              {
                id: 'item-good-date',
                title: 'Việc ngày chuẩn',
                who: '',
                whoUserId: null,
                assigneeSeat: null,
                when: '',
                whenDate: null,
                assigned: false,
                taskStatus: null,
                due: '2026-12-25',
              },
            ],
            deals: [
              {
                id: 'deal-nan',
                title: 'Deal NaN',
                stage: 'Báo giá',
                amount: 'NaN',
                expectedClose: null,
              },
              {
                id: 'deal-sci',
                title: 'Deal khoa học',
                stage: '\u200B\u202E',
                amount: '1e6',
                expectedClose: null,
              },
              {
                id: 'deal-invisible-amt',
                title: 'Deal ẩn tiền',
                stage: '   ',
                amount: '\u200B\uFEFF',
                expectedClose: null,
              },
              {
                id: 'deal-neg-decimal',
                title: 'Deal hoàn tiền',
                stage: 'Điều chỉnh',
                amount: '-2500000.50',
                expectedClose: null,
              },
            ],
          },
        ),
      ],
    });

    let tree = driver.render(makeProps({ today, locale: 'vi' }));
    pressElement(findBriefToggleButton(tree, 'Họp kiểm tra dữ liệu'));
    tree = driver.flushDirty();

    const bodies = findBodyTexts(tree);
    expect(bodies).toContain('- Việc ngày lỗi');
    expect(bodies).toContain('- Việc ngày rỗng');
    expect(bodies).toContain(
      `- Việc ngày chuẩn (${t('meetings.detail.brief.dueOn', { date: '25/12/2026' })})`,
    );
    expect(
      bodies.some(
        (b) =>
          b.includes(`(${t('meetings.detail.brief.dueOn', { date: '' })})`) ||
          b.includes('(Hạn: )'),
      ),
    ).toBe(false);

    expect(bodies).toContain('- Deal NaN (Báo giá)');
    expect(bodies).toContain('- Deal khoa học');
    expect(bodies).toContain('- Deal ẩn tiền');
    expect(bodies).toContain('- Deal hoàn tiền (Điều chỉnh · -2.500.000,50 VND)');
    expect(bodies.some((b) => b.includes('()') || b.includes(' · )') || b.includes('( · '))).toBe(
      false,
    );
  });

  it('enforces Promise-aware double-tap locks with epoch fencing on Open Meeting, Open Previous, Settings, Record, and Retry', async () => {
    // 1. handleOpenMeeting: Promise-aware lock across recorded Open + brief Open Previous + epoch fencing
    const openDeferred1 = createDeferred<void>();
    const openDeferred2 = createDeferred<void>();
    const onOpenMeeting = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(() => openDeferred1.promise)
      .mockImplementationOnce(() => openDeferred2.promise);

    let tree = driver.render(
      makeProps({
        today: makeToday({
          items: [makeItem({ id: EVENT_A, meetingId: MEETING_RECORDED })],
        }),
        onOpenMeeting,
      }),
    );
    pressElement(findBriefToggleButton(tree, 'Họp chốt báo giá quý 4'));
    tree = driver.flushDirty();

    const openRecordedBtn = findElementsByType(tree, stubComponents.Pressable)[0];
    const openPreviousBtn = findLinkButtons(tree).find(
      (btn) => btn.props['label'] === t('meetings.today.openPrevious'),
    );
    pressElement(openRecordedBtn);
    pressElement(openRecordedBtn);
    pressElement(openPreviousBtn);
    expect(onOpenMeeting).toHaveBeenCalledTimes(1);

    // Still locked across microtasks while Promise is pending
    await driver.settle();
    pressElement(openPreviousBtn);
    expect(onOpenMeeting).toHaveBeenCalledTimes(1);

    // Scope transition bumps epoch and resets lock; late settlement of old Promise cannot unlock new tap
    tree = driver.render(
      makeProps({
        sessionScopeKey: 'https://api.example.test:org-beta:user-2',
        today: makeToday({
          items: [makeItem({ id: EVENT_A, meetingId: MEETING_RECORDED })],
        }),
        onOpenMeeting,
      }),
    );
    const openRecordedBtnNewScope = findElementsByType(tree, stubComponents.Pressable)[0];
    pressElement(openRecordedBtnNewScope);
    expect(onOpenMeeting).toHaveBeenCalledTimes(2);

    // Old epoch promise resolves while new epoch promise is still pending -> new epoch stays locked
    openDeferred1.resolve(undefined);
    await driver.settle();
    pressElement(openRecordedBtnNewScope);
    expect(onOpenMeeting).toHaveBeenCalledTimes(2);

    // Rejecting new epoch promise unlocks cleanly without unhandled rejection
    openDeferred2.reject(new Error('navigation failed'));
    await driver.settle();
    pressElement(openRecordedBtnNewScope);
    expect(onOpenMeeting).toHaveBeenCalledTimes(3);

    // 2. handleOpenPersonalSettings: Promise-aware lock across enabled, disabled, and error-without-today buttons
    const settingsDeferred = createDeferred<void>();
    const onOpenPersonalSettings = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(() => settingsDeferred.promise);

    tree = driver.render(makeProps({ onOpenPersonalSettings }));
    const settingsLink = findLinkButtons(tree).find(
      (btn) => btn.props['label'] === t('meetings.today.settingsShort'),
    );
    pressElement(settingsLink);
    pressElement(settingsLink);
    await driver.settle();
    pressElement(settingsLink);
    expect(onOpenPersonalSettings).toHaveBeenCalledTimes(1);

    settingsDeferred.resolve(undefined);
    await driver.settle();
    pressElement(settingsLink);
    expect(onOpenPersonalSettings).toHaveBeenCalledTimes(2);

    // Also verify disabled-calendar settings button is locked
    await driver.settle();
    onOpenPersonalSettings.mockClear();
    const disabledTree = driver.render(
      makeProps({
        today: makeToday({ enabled: false, items: [] }),
        onOpenPersonalSettings,
      }),
    );
    const disabledSettingsBtn = findSecondaryButtons(disabledTree).find(
      (btn) => btn.props['label'] === t('meetings.today.openSettingsButton'),
    );
    pressElement(disabledSettingsBtn);
    pressElement(disabledSettingsBtn);
    expect(onOpenPersonalSettings).toHaveBeenCalledTimes(1);

    // 3. handleRecordEvent: Promise-aware lock holds across async start + unlocks after reject
    const recordDeferred = createDeferred<void>();
    const onRecordEvent = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(() => recordDeferred.promise);

    tree = driver.render(makeProps({ onRecordEvent }));
    const recordBtn = findPrimaryButtons(tree)[0];
    pressElement(recordBtn);
    pressElement(recordBtn);
    await driver.settle();
    pressElement(recordBtn);
    expect(onRecordEvent).toHaveBeenCalledTimes(1);

    recordDeferred.reject(new Error('mic denied'));
    await driver.settle();
    pressElement(recordBtn);
    expect(onRecordEvent).toHaveBeenCalledTimes(2);

    // 4. handleRetry: Promise-aware lock holds across async refetch + unlocks after settle
    const retryDeferred = createDeferred<void>();
    const onRetry = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(() => retryDeferred.promise);

    tree = driver.render(
      makeProps({
        today: null,
        isError: true,
        errorReason: 'rate-limited',
        onRetry,
      }),
    );
    const retryBtn = findSecondaryButtons(tree).find(
      (btn) => btn.props['label'] === t('meetings.today.retry'),
    );
    pressElement(retryBtn);
    pressElement(retryBtn);
    await driver.settle();
    pressElement(retryBtn);
    expect(onRetry).toHaveBeenCalledTimes(1);

    retryDeferred.resolve(undefined);
    await driver.settle();
    pressElement(retryBtn);
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it('blocks any concurrent cross-meeting handleJoinMeeting while a join is in flight and aligns state on normalized keys', async () => {
    const deferredA = createDeferred<boolean>();
    const deferredB = createDeferred<boolean>();
    browserMock.openWeb
      .mockImplementationOnce(() => deferredA.promise)
      .mockImplementationOnce(() => deferredB.promise);

    let tree = driver.render(
      makeProps({
        today: makeToday({
          items: [
            makeItem({ id: ` ${EVENT_A.toUpperCase()} `, title: 'Cuộc họp A' }),
            makeItem({
              id: EVENT_B,
              title: 'Cuộc họp B',
              joinUrl: 'https://us05web.zoom.us/j/999888777',
            }),
          ],
        }),
      }),
    );

    const joinButtons = findSecondaryButtons(tree).filter(
      (btn) => btn.props['label'] === t('meetings.today.joinButton'),
    );
    expect(joinButtons).toHaveLength(2);

    // Start join on A -> both buttons disable, only A shows busy, and tapping B is blocked
    pressElement(joinButtons[0]);
    pressElement(joinButtons[1]);
    expect(browserMock.openWeb).toHaveBeenCalledTimes(1);

    tree = driver.flushDirty();
    const joinButtonsBusy = findSecondaryButtons(tree).filter(
      (btn) => btn.props['label'] === t('meetings.today.joinButton'),
    );
    expect(joinButtonsBusy[0]?.props['disabled']).toBe(true);
    expect(joinButtonsBusy[0]?.props['busy']).toBe(true);
    expect(joinButtonsBusy[1]?.props['disabled']).toBe(true);
    expect(joinButtonsBusy[1]?.props['busy']).toBe(false);

    // Re-render with lowercase EVENT_A while join is still in flight -> busy state stays aligned on A
    tree = driver.render(
      makeProps({
        today: makeToday({
          items: [
            makeItem({ id: EVENT_A.toLowerCase(), title: 'Cuộc họp A' }),
            makeItem({
              id: EVENT_B,
              title: 'Cuộc họp B',
              joinUrl: 'https://us05web.zoom.us/j/999888777',
            }),
          ],
        }),
      }),
    );
    const joinButtonsRecased = findSecondaryButtons(tree).filter(
      (btn) => btn.props['label'] === t('meetings.today.joinButton'),
    );
    expect(joinButtonsRecased[0]?.props['busy']).toBe(true);
    expect(joinButtonsRecased[1]?.props['disabled']).toBe(true);

    // Settle A with failure -> error shown and lock released so B can join
    deferredA.resolve(false);
    tree = await driver.settle();
    expect(findDangerBannerTexts(tree)).toContain(t('meetings.today.joinError'));

    const joinButtonsReady = findSecondaryButtons(tree).filter(
      (btn) => btn.props['label'] === t('meetings.today.joinButton'),
    );
    expect(joinButtonsReady[1]?.props['disabled']).toBe(false);
    pressElement(joinButtonsReady[1]);
    expect(browserMock.openWeb).toHaveBeenCalledTimes(2);
    deferredB.resolve(true);
    tree = await driver.settle();
    expect(findDangerBannerTexts(tree)).toEqual([]);
  });

  it('deduplicates mixed-case/blank today.items, keeps expandedBriefIds aligned across recasing, and bounds brief sections', () => {
    const manyDecisions = Array.from({ length: TODAY_BRIEF_DECISIONS_MAX + 5 }, (_, i) => `QĐ ${i + 1}`);
    const manyItems = Array.from({ length: TODAY_BRIEF_ITEMS_MAX + 5 }, (_, i) => ({
      id: `item-${i + 1}`,
      title: `Việc ${i + 1}`,
      who: '',
      whoUserId: null,
      assigneeSeat: null,
      when: '',
      whenDate: null,
      assigned: false,
      taskStatus: null,
      due: null,
    }));
    const manyDeals = Array.from({ length: TODAY_BRIEF_DEALS_MAX + 4 }, (_, i) => ({
      id: `deal-${i + 1}`,
      title: `Cơ hội ${i + 1}`,
      stage: 'Báo giá',
      amount: '1000000',
      expectedClose: null,
    }));

    const todayWithDupes = makeToday({
      items: [
        makeItem({ id: '   ', title: 'Should skip blank' }),
        makeItem(
          { id: ` ${EVENT_A.toUpperCase()} `, title: 'Cuộc họp chuẩn' },
          {
            decisions: manyDecisions,
            items: manyItems,
            deals: manyDeals,
          },
        ),
        makeItem({ id: EVENT_A.toLowerCase(), title: 'Bản trùng phải bỏ' }),
      ],
    });

    let tree = driver.render(makeProps({ today: todayWithDupes }));
    const titles = findTextContents(tree);
    expect(titles).toContain('Cuộc họp chuẩn');
    expect(titles).not.toContain('Should skip blank');
    expect(titles).not.toContain('Bản trùng phải bỏ');
    // Badge reflects deduplicated count (1), not raw array length (3)
    expect(findBadgeLabels(tree)).toContain(
      t('meetings.today.summaryBadge', { count: '1', duration: '1g 30p' }),
    );

    // Expand brief using uppercase EVENT_A, then re-render with lowercase EVENT_A -> stays expanded
    pressElement(findBriefToggleButton(tree, 'Cuộc họp chuẩn'));
    tree = driver.flushDirty();
    tree = driver.render(
      makeProps({
        today: makeToday({
          items: [
            makeItem(
              { id: EVENT_A.toLowerCase(), title: 'Cuộc họp chuẩn' },
              {
                decisions: manyDecisions,
                items: manyItems,
                deals: manyDeals,
              },
            ),
          ],
        }),
      }),
    );

    const bodies = findBodyTexts(tree);
    const renderedDecisions = bodies.filter((b) => b.startsWith('- QĐ '));
    const renderedItems = bodies.filter((b) => b.startsWith('- Việc '));
    const renderedDeals = bodies.filter((b) => b.startsWith('- Cơ hội '));
    expect(renderedDecisions).toHaveLength(TODAY_BRIEF_DECISIONS_MAX);
    expect(renderedItems).toHaveLength(TODAY_BRIEF_ITEMS_MAX);
    expect(renderedDeals).toHaveLength(TODAY_BRIEF_DEALS_MAX);

    // Extra brief lines sanitize Hermes characters, skip empty/core kinds, and cap at TODAY_BRIEF_EXTRA_LINES_MAX
    const oversizedExtras: MeetingBriefLine[] = [
      {
        n: 1,
        kind: 'decision',
        text: 'Core decision skipped',
        source: { type: 'meeting', id: MEETING_PREV },
      },
      {
        n: 2,
        kind: 'supplier_bill',
        text: '\u200B\u202E\uD800',
        source: { type: 'supplier', id: PARTY_1 },
      },
      ...Array.from({ length: TODAY_BRIEF_EXTRA_LINES_MAX + 6 }, (_, i): MeetingBriefLine => ({
        n: i + 3,
        kind: 'supplier_bill',
        text: `\u202EHo\u0301a đo\u031Bn ${i + 1}\u200B`,
        source: { type: 'supplier', id: PARTY_1 },
      })),
    ];
    const boundedExtras = sanitizeBriefExtraLines(oversizedExtras);
    expect(boundedExtras).toHaveLength(TODAY_BRIEF_EXTRA_LINES_MAX);
    expect(boundedExtras[0]?.text).toBe('- Hóa đơn 1');
    for (const extra of boundedExtras) {
      expect(hasStrippedDisplayChar(extra.text)).toBe(false);
      expect(hasLoneSurrogate(extra.text)).toBe(false);
    }

    // When all items have blank/invisible IDs, render empty state
    const allBlankTree = driver.render(
      makeProps({
        today: makeToday({
          items: [makeItem({ id: '  \u200B  ', title: 'Hidden' })],
        }),
      }),
    );
    expect(findBodyTexts(allBlankTree)).toContain(t('meetings.today.empty'));
  });

  it('announces transient error banners assertively with role="alert" across all error states and obeys Hermes static regex hygiene', () => {
    const errorStates: Array<Partial<CardProps>> = [
      { today: null, isError: true, errorReason: 'rate-limited' },
      { today: makeToday({ enabled: false, items: [] }), isError: true, errorReason: 'refused' },
      { today: makeToday(), isError: true, errorReason: 'kernel-step-up' },
    ];

    for (const override of errorStates) {
      const tree = driver.render(makeProps(override));
      const alertViews = findElementsByType(tree, stubComponents.View).filter(
        (el) =>
          el.props['accessibilityRole'] === 'alert' &&
          el.props['accessibilityLiveRegion'] === 'assertive',
      );
      expect(alertViews.length).toBeGreaterThanOrEqual(1);
      const alertBannerTexts = alertViews.flatMap((v) => findDangerBannerTexts(v));
      expect(alertBannerTexts.length).toBeGreaterThanOrEqual(1);
    }

    // Static Hermes regex & hygiene verification on TodayMeetingsHubCard.tsx
    const source = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/TodayMeetingsHubCard.tsx'),
      'utf8',
    );
    expect(source.split('\n')[0]).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
    expect(source).toContain("from './hermes-unicode.ts'");
    expect(source).not.toContain('\\p{');
    expect(source).not.toContain('\\P{');
    expect(source).not.toContain('(?<=');
    expect(source).not.toContain('(?<!');
    expect(source).not.toContain('\u2014');
    expect(source).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/);
    expect(source).toContain('accessibilityRole="alert"');
    expect(source).toContain('accessibilityLiveRegion="assertive"');
  });
});
