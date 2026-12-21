// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral and regression tests for Mobile PreMeetingPrepCard (#10533):
// 1. Prototype-free expansion state (toString/constructor/__proto__), sessionKey isolation,
//    offline/error/revocation reset, and stale agenda ID pruning.
// 2. Conditional count badge suppression during offline/loading/error states and safe
//    MeetingActionFailureReason mapping with fallback to meetings.prep.error.
// 3. Synchronous tap locks on onRetry and onOpenMeeting, disabled={isLoading}, and non-empty
//    previousMeetingId validation.
// 4. Control/bidi text sanitization, title fallback chain, strict ISO date validation (never
//    rendering "Invalid Date"), agendaId deduplication, blank item filtering, and list caps.
// 5. Screen-reader accessibility (polite alert error container, hidden decorative +/- badge,
//    descriptive previous-meeting CTA label, >= 44px touch targets) and AI-off/Vy guardrails.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import type { LoadedAgendaPrep, MeetingActionFailureReason } from '../src/screens/meetings/actions.ts';
import type { UpcomingPrepCard } from '../src/screens/meetings/model.ts';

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

const stubComponents = vi.hoisted(() => {
  const View = (_props: Record<string, unknown>): ReactNode => null;
  const Text = (_props: Record<string, unknown>): ReactNode => null;
  const Pressable = (_props: Record<string, unknown>): ReactNode => null;
  const ActivityIndicator = (_props: Record<string, unknown>): ReactNode => null;
  const Badge = (_props: Record<string, unknown>): ReactNode => null;
  const Banner = (_props: Record<string, unknown>): ReactNode => null;
  const Body = (_props: Record<string, unknown>): ReactNode => null;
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
  MAX_PREP_ACTIONS_PER_CARD,
  MAX_PREP_CARDS,
  MAX_PREP_DECISIONS_PER_CARD,
  PREP_TAP_LOCK_MS,
  PreMeetingPrepCard,
  formatPrepDate,
  formatPrepDateTime,
  formatPreviousMeetingCtaA11yLabel,
  isAgendaExpanded,
  isPrepSuppressedError,
  isValidPrepDateString,
  normalizePrepId,
  pruneExpandedAgendaIds,
  resolvePrepCardTitle,
  resolvePrepErrorKey,
  sanitizePrepCards,
  sanitizePrepText,
  shouldShowPrepCount,
  toggleAgendaExpanded,
} = await import('../src/screens/meetings/PreMeetingPrepCard.tsx');

type CardProps = Parameters<typeof PreMeetingPrepCard>[0];

const t = createTranslator('vi');
const MOBILE_ROOT = join(import.meta.dirname, '..');

const AGENDA_1 = '00000000-0000-4000-8000-000000000601';
const AGENDA_2 = '00000000-0000-4000-8000-000000000602';
const AGENDA_3 = '00000000-0000-4000-8000-000000000603';
const MEETING_1 = '00000000-0000-4000-8000-000000000701';
const MEETING_2 = '00000000-0000-4000-8000-000000000702';

function makePrepCard(overrides: Partial<UpcomingPrepCard> = {}): UpcomingPrepCard {
  return {
    agendaId: AGENDA_1,
    upcomingTitle: 'Họp giao ban tuần 51',
    upcomingStartsAt: '2026-12-20T09:00:00.000Z',
    upcomingEndsAt: '2026-12-20T09:30:00.000Z',
    upcomingPlatform: 'Google Meet',
    previousMeetingId: MEETING_1,
    previousMeetingTitle: 'Họp giao ban tuần 50',
    previousMeetingDate: '2026-12-13T09:00:00.000Z',
    decisions: ['Chốt ngân sách triển khai tháng 12'],
    openActions: [{ title: 'Gửi hợp đồng bản cuối', dueDate: '2026-12-22' }],
    ...overrides,
  };
}

function makePrep(cards?: UpcomingPrepCard[], enabled = true): LoadedAgendaPrep {
  return {
    enabled,
    cards: cards ?? [
      makePrepCard(),
      makePrepCard({
        agendaId: AGENDA_2,
        upcomingTitle: 'Họp chốt đơn quý 4',
        upcomingStartsAt: '2026-12-20T10:00:00.000Z',
        upcomingPlatform: 'Zoom',
        previousMeetingId: MEETING_2,
        previousMeetingTitle: 'Họp chốt đơn tuần trước',
        previousMeetingDate: '2026-12-14T10:00:00.000Z',
        decisions: ['Giữ nguyên chính sách chiết khấu 5%'],
        openActions: [{ title: 'Cập nhật bảng giá mới', dueDate: '2026-12-24' }],
      }),
    ],
  };
}

function makeProps(overrides: Partial<CardProps> = {}): CardProps {
  return {
    prep: makePrep(),
    isLoading: false,
    isError: false,
    errorReason: null,
    isOffline: false,
    locale: 'vi',
    sessionKey: 'https://api.example.test:org-alpha:user-1',
    onRetry: vi.fn(),
    onOpenMeeting: vi.fn(),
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

function findPressables(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.Pressable);
}

function findSecondaryButtons(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.SecondaryButton);
}

function findViews(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.View);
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
    const rawTree = PreMeetingPrepCard(props);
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
      throw new Error('PreMeetingPrepCard exceeded render convergence limit');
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
}

describe('PreMeetingPrepCard pure helpers (#10533)', () => {
  it('sanitizes control, bidi, zero-width, and line/paragraph separator characters while collapsing whitespace', () => {
    expect(
      sanitizePrepText('  \u0000Họp\u202e\tquý\u20284\u2029\u2066khách\u2069\u007f\u009b  hàng\ufeff\u200b  '),
    ).toBe('Họp quý 4 khách hàng');
    expect(sanitizePrepText('   \t\r\n\u202e\u2066\u200b   ')).toBe('');
    expect(sanitizePrepText(null)).toBe('');
    expect(sanitizePrepText(undefined)).toBe('');
  });

  it('resolves card titles via upcomingTitle -> previousMeetingTitle -> untitled fallback', () => {
    expect(resolvePrepCardTitle('  Họp mới  ', 'Họp cũ', 'Chưa đặt tên')).toBe('Họp mới');
    expect(resolvePrepCardTitle('   \t\u202e  ', '  Họp cũ  ', 'Chưa đặt tên')).toBe('Họp cũ');
    expect(resolvePrepCardTitle('', '   ', 'Chưa đặt tên')).toBe('Chưa đặt tên');
    expect(resolvePrepCardTitle(null, '\u0000\u200b', 'Chưa đặt tên')).toBe('Chưa đặt tên');
  });

  it('normalizes IDs and rejects empty, whitespace, or control-only identifiers', () => {
    expect(normalizePrepId(`  ${MEETING_1}\u202e  `)).toBe(MEETING_1);
    expect(normalizePrepId('')).toBeNull();
    expect(normalizePrepId('   \t\n  ')).toBeNull();
    expect(normalizePrepId('\u0000\u202e\u2066')).toBeNull();
    expect(normalizePrepId(null)).toBeNull();
  });

  it('validates ISO date and date-time strings strictly so Invalid Date never renders', () => {
    expect(isValidPrepDateString('2026-12-20')).toBe(true);
    expect(isValidPrepDateString('2024-02-29')).toBe(true);
    expect(isValidPrepDateString('2026-12-20T09:30:00.000Z')).toBe(true);
    expect(isValidPrepDateString('2026-12-20T09:30:00+07:00')).toBe(true);
    expect(isValidPrepDateString('2026-12-20 09:30:00.123456+0700')).toBe(true);

    expect(isValidPrepDateString('Invalid Date')).toBe(false);
    expect(isValidPrepDateString('not-a-date')).toBe(false);
    expect(isValidPrepDateString('2026-02-29')).toBe(false);
    expect(isValidPrepDateString('2026-02-31T09:00:00Z')).toBe(false);
    expect(isValidPrepDateString('2026-13-01')).toBe(false);
    expect(isValidPrepDateString('2026-12-20T25:00:00Z')).toBe(false);
    expect(isValidPrepDateString('2026-12-20T09:60:00Z')).toBe(false);
    expect(isValidPrepDateString('2026-12-20\u202e')).toBe(false);
    expect(isValidPrepDateString('')).toBe(false);
    expect(isValidPrepDateString('   ')).toBe(false);
    expect(isValidPrepDateString(null)).toBe(false);

    expect(formatPrepDate('2026-12-20', 'vi')).toBe('20/12/2026');
    expect(formatPrepDate('2026-12-20', 'en')).toBe('2026-12-20');
    expect(formatPrepDate('Invalid Date', 'vi')).toBeNull();
    expect(formatPrepDate('2026-02-30', 'vi')).toBeNull();

    expect(formatPrepDateTime('2026-12-20T09:30:00.000Z', 'vi')).not.toBeNull();
    expect(formatPrepDateTime('2026-12-20T09:30:00.000Z', 'vi')).not.toContain('Invalid');
    expect(formatPrepDateTime('2026-12-20 09:30:00.123456+0700', 'vi')).not.toBeNull();
    expect(formatPrepDateTime('not-a-date', 'vi')).toBeNull();
  });

  it('guards count badge visibility, suppressed errors, and error key mapping', () => {
    expect(
      shouldShowPrepCount({
        isOffline: false,
        isLoading: false,
        isError: false,
        prepEnabled: true,
        visibleCardCount: 2,
      }),
    ).toBe(true);
    expect(
      shouldShowPrepCount({
        isOffline: true,
        isLoading: false,
        isError: false,
        prepEnabled: true,
        visibleCardCount: 2,
      }),
    ).toBe(false);
    expect(
      shouldShowPrepCount({
        isOffline: false,
        isLoading: true,
        isError: false,
        prepEnabled: true,
        visibleCardCount: 2,
      }),
    ).toBe(false);
    expect(
      shouldShowPrepCount({
        isOffline: false,
        isLoading: false,
        isError: true,
        prepEnabled: true,
        visibleCardCount: 2,
      }),
    ).toBe(false);
    expect(
      shouldShowPrepCount({
        isOffline: false,
        isLoading: false,
        isError: false,
        prepEnabled: false,
        visibleCardCount: 2,
      }),
    ).toBe(false);
    expect(
      shouldShowPrepCount({
        isOffline: false,
        isLoading: false,
        isError: false,
        prepEnabled: true,
        visibleCardCount: 0,
      }),
    ).toBe(false);

    expect(isPrepSuppressedError(true, 'auth')).toBe(true);
    expect(isPrepSuppressedError(true, 'viewer')).toBe(true);
    expect(isPrepSuppressedError(true, 'module-disabled')).toBe(true);
    expect(isPrepSuppressedError(false, 'auth')).toBe(false);
    expect(isPrepSuppressedError(true, 'rate-limited')).toBe(false);

    expect(resolvePrepErrorKey('rate-limited')).toBe('meetings.detail.error.rateLimited');
    expect(resolvePrepErrorKey('kernel-step-up')).toBe('stepUp.kernel');
    expect(resolvePrepErrorKey('stale')).toBe('meetings.detail.error.stale');
    expect(resolvePrepErrorKey('not-found')).toBe('meetings.detail.error.notFound');
    expect(resolvePrepErrorKey('offline')).toBe('meetings.detail.offlineReadOnly');
    expect(resolvePrepErrorKey('refused')).toBe('meetings.prep.error');
    expect(resolvePrepErrorKey(null)).toBe('meetings.prep.error');
    expect(resolvePrepErrorKey(undefined)).toBe('meetings.prep.error');
    expect(resolvePrepErrorKey('unknown-runtime-reason' as MeetingActionFailureReason)).toBe(
      'meetings.prep.error',
    );
  });

  it('handles prototype keys safely in expansion state helpers and prunes stale agenda IDs', () => {
    const empty = new Map<string, boolean>();
    for (const protoKey of ['toString', 'constructor', 'valueOf', 'hasOwnProperty', '__proto__']) {
      expect(isAgendaExpanded(empty, protoKey, false)).toBe(false);
      expect(isAgendaExpanded(empty, protoKey, true)).toBe(true);

      const expanded = toggleAgendaExpanded(empty, protoKey, false);
      expect(isAgendaExpanded(expanded, protoKey, false)).toBe(true);

      const collapsed = toggleAgendaExpanded(expanded, protoKey, false);
      expect(isAgendaExpanded(collapsed, protoKey, false)).toBe(false);
    }

    const tracked = new Map<string, boolean>([
      [AGENDA_1, false],
      [AGENDA_2, true],
    ]);
    expect(pruneExpandedAgendaIds(tracked, new Set([AGENDA_1, AGENDA_2]))).toBe(tracked);

    const pruned = pruneExpandedAgendaIds(tracked, new Set([AGENDA_2]));
    expect(pruned.has(AGENDA_1)).toBe(false);
    expect(pruned.get(AGENDA_2)).toBe(true);
    expect(pruneExpandedAgendaIds(tracked, new Set()).size).toBe(0);
  });

  it('deduplicates cards by normalized agendaId, filters blank items, and enforces defensive caps', () => {
    const rawCards: UpcomingPrepCard[] = [
      makePrepCard({ agendaId: '   ' }),
      makePrepCard({
        agendaId: `  ${AGENDA_1.toUpperCase()}  `,
        upcomingTitle: '   \u202e  ',
        previousMeetingTitle: 'Họp\u0007\nchốt quý',
        upcomingPlatform: '  Google\u202e Meet  ',
        previousMeetingId: '   ',
        upcomingStartsAt: 'not-a-date',
        previousMeetingDate: '2026-02-31',
        openActions: [
          { title: '   ', dueDate: '2026-12-21' },
          { title: 'Việc 1\u202e', dueDate: '2026-12-22' },
          { title: 'Việc 2', dueDate: 'bad-date' },
          { title: 'Việc 3', dueDate: null },
          { title: 'Việc 4 vượt trần', dueDate: '2026-12-25' },
        ],
        decisions: [
          '  \u200b  ',
          'Quyết định 1\u2028tiếp',
          'Quyết định 2',
          'Quyết định 3',
          'Quyết định 4 vượt trần',
        ],
      }),
      // Duplicate of AGENDA_1 with different case -> skipped
      makePrepCard({ agendaId: AGENDA_1.toLowerCase(), upcomingTitle: 'Bản trùng lặp' }),
      ...Array.from({ length: MAX_PREP_CARDS + 3 }, (_, idx) =>
        makePrepCard({
          agendaId: `agenda-extra-${idx}`,
          upcomingTitle: `Cuộc họp bổ sung ${idx}`,
        }),
      ),
    ];

    const sanitized = sanitizePrepCards(rawCards, 'Cuộc họp chưa đặt tên');
    expect(sanitized).toHaveLength(MAX_PREP_CARDS);
    expect(sanitized[0]?.agendaId).toBe(AGENDA_1.toUpperCase());
    expect(sanitized[0]?.title).toBe('Họp chốt quý');
    expect(sanitized[0]?.upcomingPlatform).toBe('Google Meet');
    expect(sanitized[0]?.previousMeetingId).toBeNull();
    expect(sanitized[0]?.upcomingStartsAt).toBeNull();
    expect(sanitized[0]?.previousMeetingDate).toBeNull();
    expect(sanitized[0]?.openActions).toHaveLength(MAX_PREP_ACTIONS_PER_CARD);
    expect(sanitized[0]?.openActions[0]).toEqual({ title: 'Việc 1', dueDate: '2026-12-22' });
    expect(sanitized[0]?.openActions[1]).toEqual({ title: 'Việc 2', dueDate: null });
    expect(sanitized[0]?.decisions).toHaveLength(MAX_PREP_DECISIONS_PER_CARD);
    expect(sanitized[0]?.decisions[0]).toBe('Quyết định 1 tiếp');
    expect(sanitized.some((c) => c.title === 'Bản trùng lặp')).toBe(false);

    expect(formatPreviousMeetingCtaA11yLabel('Xem biên bản buổi trước', 'Họp tuần 50')).toBe(
      'Xem biên bản buổi trước: Họp tuần 50',
    );
  });
});

describe('PreMeetingPrepCard behavior, state isolation, tap locks, and a11y (#10533)', () => {
  let driver: ReturnType<typeof createCardDriver>;

  beforeEach(() => {
    vi.useFakeTimers();
    resetHarness();
    driver = createCardDriver();
  });

  afterEach(() => {
    driver.unmount();
    vi.useRealTimers();
  });

  it('does not auto-expand prototype-key agendaIds (toString, constructor, __proto__) and toggles them cleanly', () => {
    const prep = makePrep([
      makePrepCard({
        agendaId: AGENDA_1,
        upcomingTitle: 'Cuộc họp đầu tiên',
        decisions: ['Quyết định thẻ 1'],
      }),
      makePrepCard({
        agendaId: 'toString',
        upcomingTitle: 'Thẻ toString',
        decisions: ['Quyết định thẻ toString'],
      }),
      makePrepCard({
        agendaId: 'constructor',
        upcomingTitle: 'Thẻ constructor',
        decisions: ['Quyết định thẻ constructor'],
      }),
      makePrepCard({
        agendaId: '__proto__',
        upcomingTitle: 'Thẻ proto',
        decisions: ['Quyết định thẻ proto'],
      }),
    ]);

    let tree = driver.render(makeProps({ prep }));
    const pressables = findPressables(tree);
    expect(pressables).toHaveLength(4);
    expect(pressables[0]?.props['accessibilityState']).toEqual({ expanded: true });
    expect(pressables[1]?.props['accessibilityState']).toEqual({ expanded: false });
    expect(pressables[2]?.props['accessibilityState']).toEqual({ expanded: false });
    expect(pressables[3]?.props['accessibilityState']).toEqual({ expanded: false });

    const bodyTexts = findBodyTexts(tree);
    expect(bodyTexts).toContain('- Quyết định thẻ 1');
    expect(bodyTexts).not.toContain('- Quyết định thẻ toString');
    expect(bodyTexts).not.toContain('- Quyết định thẻ constructor');
    expect(bodyTexts).not.toContain('- Quyết định thẻ proto');

    // Toggle toString card open and then closed
    pressElement(pressables[1]);
    tree = driver.flushDirty();
    expect(findPressables(tree)[1]?.props['accessibilityState']).toEqual({ expanded: true });
    expect(findBodyTexts(tree)).toContain('- Quyết định thẻ toString');

    pressElement(findPressables(tree)[1]);
    tree = driver.flushDirty();
    expect(findPressables(tree)[1]?.props['accessibilityState']).toEqual({ expanded: false });
    expect(findBodyTexts(tree)).not.toContain('- Quyết định thẻ toString');
  });

  it('resets expansion state on sessionKey change, offline, error, and revocation, and prunes removed agenda IDs', () => {
    const props = makeProps({ sessionKey: 'org-alpha:user-1' });
    let tree = driver.render(props);

    // Expand card 2 and collapse card 1
    pressElement(findPressables(tree)[0]);
    tree = driver.flushDirty();
    pressElement(findPressables(tree)[1]);
    tree = driver.flushDirty();
    expect(findPressables(tree)[0]?.props['accessibilityState']).toEqual({ expanded: false });
    expect(findPressables(tree)[1]?.props['accessibilityState']).toEqual({ expanded: true });

    // Switch sessionKey (org/account switch) -> expansion state resets to defaults
    tree = driver.render(makeProps({ sessionKey: 'org-beta:user-2' }));
    expect(findPressables(tree)[0]?.props['accessibilityState']).toEqual({ expanded: true });
    expect(findPressables(tree)[1]?.props['accessibilityState']).toEqual({ expanded: false });

    // Expand card 2 again, then go offline -> state resets
    pressElement(findPressables(tree)[1]);
    tree = driver.flushDirty();
    expect(findPressables(tree)[1]?.props['accessibilityState']).toEqual({ expanded: true });

    driver.render(makeProps({ sessionKey: 'org-beta:user-2', isOffline: true }));
    tree = driver.render(makeProps({ sessionKey: 'org-beta:user-2', isOffline: false }));
    expect(findPressables(tree)[1]?.props['accessibilityState']).toEqual({ expanded: false });

    // Expand card 2 again, then trigger transient error -> state resets
    pressElement(findPressables(tree)[1]);
    tree = driver.flushDirty();
    expect(findPressables(tree)[1]?.props['accessibilityState']).toEqual({ expanded: true });

    driver.render(
      makeProps({ sessionKey: 'org-beta:user-2', isError: true, errorReason: 'rate-limited' }),
    );
    tree = driver.render(makeProps({ sessionKey: 'org-beta:user-2', isError: false }));
    expect(findPressables(tree)[1]?.props['accessibilityState']).toEqual({ expanded: false });

    // Expand card 2 again, then revoke access (auth) -> returns null and resets state upon recovery
    pressElement(findPressables(tree)[1]);
    tree = driver.flushDirty();
    expect(findPressables(tree)[1]?.props['accessibilityState']).toEqual({ expanded: true });

    expect(
      driver.render(
        makeProps({ sessionKey: 'org-beta:user-2', isError: true, errorReason: 'auth' }),
      ),
    ).toBeNull();
    tree = driver.render(makeProps({ sessionKey: 'org-beta:user-2', isError: false }));
    expect(findPressables(tree)[1]?.props['accessibilityState']).toEqual({ expanded: false });

    // Expand card 2, then replace prep.cards removing AGENDA_1 while keeping AGENDA_2 and adding AGENDA_3
    pressElement(findPressables(tree)[1]);
    tree = driver.flushDirty();
    expect(findPressables(tree)[1]?.props['accessibilityState']).toEqual({ expanded: true });

    const rotatedPrep = makePrep([
      makePrepCard({ agendaId: AGENDA_3, upcomingTitle: 'Cuộc họp mới 3' }),
      makePrepCard({ agendaId: AGENDA_2, upcomingTitle: 'Họp chốt đơn quý 4' }),
    ]);
    tree = driver.render(makeProps({ sessionKey: 'org-beta:user-2', prep: rotatedPrep }));
    expect(findPressables(tree)[0]?.props['accessibilityState']).toEqual({ expanded: true });
    expect(findPressables(tree)[1]?.props['accessibilityState']).toEqual({ expanded: true });

    // Remove AGENDA_2 so its stored override is pruned; if AGENDA_2 later reappears it defaults collapsed
    const withoutAgenda2 = makePrep([
      makePrepCard({ agendaId: AGENDA_3, upcomingTitle: 'Cuộc họp mới 3' }),
    ]);
    driver.render(makeProps({ sessionKey: 'org-beta:user-2', prep: withoutAgenda2 }));
    tree = driver.render(makeProps({ sessionKey: 'org-beta:user-2', prep: rotatedPrep }));
    expect(findPressables(tree)[1]?.props['accessibilityState']).toEqual({ expanded: false });
  });

  it('hides the count badge during offline, loading, error, disabled, and empty states even with stale prep cards', () => {
    const stalePrep = makePrep();
    const countBadgeText = t('meetings.prep.count', { count: '2' });

    const liveTree = driver.render(makeProps({ prep: stalePrep }));
    expect(findBadgeLabels(liveTree)).toContain(countBadgeText);

    const offlineTree = driver.render(makeProps({ prep: stalePrep, isOffline: true }));
    expect(findBadgeLabels(offlineTree)).not.toContain(countBadgeText);
    expect(findBodyTexts(offlineTree)).toContain(t('meetings.prep.offline'));

    const loadingTree = driver.render(makeProps({ prep: stalePrep, isLoading: true }));
    expect(findBadgeLabels(loadingTree)).not.toContain(countBadgeText);
    expect(findBodyTexts(loadingTree)).toContain(t('meetings.prep.loading'));

    const errorTree = driver.render(
      makeProps({ prep: stalePrep, isError: true, errorReason: 'rate-limited' }),
    );
    expect(findBadgeLabels(errorTree)).not.toContain(countBadgeText);

    const disabledTree = driver.render(makeProps({ prep: makePrep([], false) }));
    expect(findBadgeLabels(disabledTree)).not.toContain(countBadgeText);
    expect(findBodyTexts(disabledTree)).toContain(t('meetings.prep.calendarDisabled'));
  });

  it('suppresses auth/viewer/module-disabled errors and maps transient error reasons safely with accessible alert banner', () => {
    const stalePrep = makePrep();
    for (const reason of ['auth', 'viewer', 'module-disabled'] as const) {
      expect(
        driver.render(makeProps({ prep: stalePrep, isError: true, errorReason: reason })),
      ).toBeNull();
    }
    expect(
      driver.render(makeProps({ prep: null, isOffline: false, isLoading: false, isError: false })),
    ).toBeNull();

    const cases: Array<{ reason: MeetingActionFailureReason | null; expectedText: string }> = [
      { reason: 'rate-limited', expectedText: t('meetings.detail.error.rateLimited') },
      { reason: 'kernel-step-up', expectedText: t('stepUp.kernel') },
      { reason: 'stale', expectedText: t('meetings.detail.error.stale') },
      { reason: 'not-found', expectedText: t('meetings.detail.error.notFound') },
      { reason: 'refused', expectedText: t('meetings.prep.error') },
      { reason: null, expectedText: t('meetings.prep.error') },
    ];

    for (const item of cases) {
      const tree = driver.render(makeProps({ isError: true, errorReason: item.reason }));
      expect(findBodyTexts(tree)).toContain(item.expectedText);

      const alertContainer = findViews(tree).find(
        (view) =>
          view.props['accessibilityRole'] === 'alert' &&
          view.props['accessibilityLiveRegion'] === 'polite',
      );
      expect(alertContainer).toBeDefined();
    }
  });

  it('guards onRetry with a synchronous tap lock and disabled={isLoading}', () => {
    const onRetry = vi.fn();
    const tree = driver.render(
      makeProps({ isError: true, errorReason: 'rate-limited', isLoading: false, onRetry }),
    );
    const retryBtn = findSecondaryButtons(tree).find(
      (btn) => btn.props['label'] === t('meetings.prep.retry'),
    );
    expect(retryBtn).toBeDefined();
    expect(retryBtn?.props['disabled']).toBe(false);

    // Rapid double-tap triggers only once
    pressElement(retryBtn);
    pressElement(retryBtn);
    expect(onRetry).toHaveBeenCalledTimes(1);

    // Still locked before PREP_TAP_LOCK_MS elapses
    vi.advanceTimersByTime(PREP_TAP_LOCK_MS - 50);
    pressElement(retryBtn);
    expect(onRetry).toHaveBeenCalledTimes(1);

    // Unlocks after PREP_TAP_LOCK_MS
    vi.advanceTimersByTime(60);
    pressElement(retryBtn);
    expect(onRetry).toHaveBeenCalledTimes(2);

    // Stale closure cannot invoke onRetry once isLoading becomes true
    vi.advanceTimersByTime(PREP_TAP_LOCK_MS + 10);
    driver.render(
      makeProps({ isError: true, errorReason: 'rate-limited', isLoading: true, onRetry }),
    );
    pressElement(retryBtn);
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it('hides CTA when previousMeetingId is blank and guards valid onOpenMeeting against rapid double-taps', () => {
    const onOpenMeeting = vi.fn();
    const blankPrep = makePrep([
      makePrepCard({
        agendaId: AGENDA_1,
        previousMeetingId: '   \u202e  ',
        previousMeetingTitle: 'Buổi cũ thiếu ID',
      }),
    ]);
    const blankTree = driver.render(makeProps({ prep: blankPrep, onOpenMeeting }));
    expect(
      findSecondaryButtons(blankTree).find(
        (btn) => btn.props['label'] === t('meetings.prep.viewPreviousMeeting'),
      ),
    ).toBeUndefined();
    expect(onOpenMeeting).not.toHaveBeenCalled();

    const validPrep = makePrep([
      makePrepCard({
        agendaId: AGENDA_1,
        previousMeetingId: `  ${MEETING_1}  `,
        previousMeetingTitle: 'Họp giao ban tuần 50',
      }),
    ]);
    const validTree = driver.render(makeProps({ prep: validPrep, onOpenMeeting }));
    const openBtn = findSecondaryButtons(validTree).find(
      (btn) => btn.props['label'] === t('meetings.prep.viewPreviousMeeting'),
    );
    expect(openBtn).toBeDefined();
    expect(openBtn?.props['accessibilityLabel']).toBe(
      `${t('meetings.prep.viewPreviousMeeting')}: Họp giao ban tuần 50`,
    );

    pressElement(openBtn);
    pressElement(openBtn);
    expect(onOpenMeeting).toHaveBeenCalledTimes(1);
    expect(onOpenMeeting).toHaveBeenCalledWith(MEETING_1);

    vi.advanceTimersByTime(PREP_TAP_LOCK_MS + 10);
    pressElement(openBtn);
    expect(onOpenMeeting).toHaveBeenCalledTimes(2);
  });

  it('sanitizes rendered strings, never renders Invalid Date, and hides decorative +/- badges from screen readers', () => {
    const dirtyPrep = makePrep([
      makePrepCard({
        agendaId: AGENDA_1,
        upcomingTitle: '   \t\u202e  ',
        previousMeetingTitle: '   \u0000  ',
        upcomingStartsAt: 'Invalid Date',
        previousMeetingDate: 'not-a-date',
        upcomingPlatform: '  \u200b  ',
        openActions: [
          { title: '   ', dueDate: '2026-12-22' },
          { title: 'Kiểm tra\u202e tiến độ', dueDate: '2026-02-31' },
        ],
        decisions: ['   ', 'Thống nhất\u2028kế hoạch'],
      }),
    ]);

    const tree = driver.render(makeProps({ prep: dirtyPrep }));
    const texts = [...findTextContents(tree), ...findBodyTexts(tree)];

    expect(texts).toContain(t('meetings.upcoming.untitled'));
    expect(texts).toContain(
      t('meetings.today.briefFromPrevious', { title: t('meetings.upcoming.untitled') }),
    );
    expect(texts).toContain('- Kiểm tra tiến độ');
    expect(texts).toContain('- Thống nhất kế hoạch');
    for (const text of texts) {
      expect(text).not.toContain('Invalid Date');
      expect(text).not.toContain('not-a-date');
      expect(text).not.toContain('\u202e');
    }

    // Summary badge reflects filtered counts (1 action, 1 decision) and omits blank platform badge
    expect(findBadgeLabels(tree)).toContain(
      t('meetings.prep.summaryCounts', { actions: '1', decisions: '1' }),
    );
    expect(findBadgeLabels(tree)).not.toContain('');

    // Decorative +/- badge is hidden from assistive tech while parent Pressable retains >= 48px height
    const hiddenBadgeWrappers = findViews(tree).filter(
      (view) =>
        view.props['accessibilityElementsHidden'] === true &&
        view.props['importantForAccessibility'] === 'no-hide-descendants',
    );
    expect(hiddenBadgeWrappers).toHaveLength(1);
    expect(findBadgeLabels(hiddenBadgeWrappers[0])).toEqual(['-']);

    const cardPressable = findPressables(tree)[0];
    expect((cardPressable?.props['style'] as Record<string, unknown>)?.['minHeight']).toBe(48);
  });

  it('preserves AI-off deterministic flow, Vy-only guardrail, and source hygiene in PreMeetingPrepCard.tsx', () => {
    const source = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'meetings', 'PreMeetingPrepCard.tsx'),
      'utf8',
    );
    expect(source.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(source).not.toContain('aiEnabled');
    expect(source).not.toContain('Hỏi Ly');
    expect(source).not.toContain('Hỏi Uy');
    expect(source).not.toContain('Hỏi Dy');
    expect(source).not.toContain('Hỏi My');
    expect(source).not.toContain('Hỏi Ty');
    expect(source).not.toContain('\u2014');
    expect(source).toContain('accessibilityState={{ expanded: isExpanded }}');
    expect(source).toContain('minHeight: 48');
    expect(source).toContain("t('meetings.prep.error')");
  });
});
