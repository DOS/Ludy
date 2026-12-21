// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral and regression tests for Mobile UpcomingMeetingsCard (#10543):
// 1. Case-insensitive, whitespace-trimmed pendingAgendaIds matching and blank event.meetingId normalization.
// 2. Event deduplication (dropping blank IDs), finite nowMs guard, and finite floored invitees badge guard.
// 3. Title sanitization against whitespace-only, C0/C1 control, Unicode bidi override/isolate, and
//    lone UTF-16 surrogate payloads across visible text and VoiceOver/TalkBack labels.
// 4. Expanded preview state reset when hasMorePreview becomes false, list empties, or scopeKey changes.
// 5. Synchronous ref-based tap locks (sync + Promise settle + unmount + sync throw recovery), Record
//    handler live invariant guards, and explicit disabled + accessibilityState on Open Pressable.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import type { UpcomingAgendaEvent } from '../src/screens/meetings/model.ts';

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
  mounted: false,
  postUnmountSetStates: 0,
}));

const stubComponents = vi.hoisted(() => {
  const View = (_props: Record<string, unknown>): ReactNode => null;
  const Text = (_props: Record<string, unknown>): ReactNode => null;
  const Pressable = (_props: Record<string, unknown>): ReactNode => null;
  const Badge = (_props: Record<string, unknown>): ReactNode => null;
  const Body = (_props: Record<string, unknown>): ReactNode => null;
  const PrimaryButton = (_props: Record<string, unknown>): ReactNode => null;
  const SecondaryButton = (_props: Record<string, unknown>): ReactNode => null;
  const SectionHeading = (_props: Record<string, unknown>): ReactNode => null;
  return {
    View,
    Text,
    Pressable,
    Badge,
    Body,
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
        if (!hookDriver.mounted) {
          hookDriver.postUnmountSetStates += 1;
          return;
        }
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

const {
  UpcomingMeetingsCard,
  deduplicateUpcomingEvents,
  normalizeFiniteNowMs,
  normalizePendingAgendaIds,
  normalizeUpcomingInviteeCount,
  normalizeUpcomingMeetingId,
  resolveUpcomingMeetingTitle,
  sanitizeUpcomingMeetingTitle,
} = await import('../src/screens/meetings/UpcomingMeetingsCard.tsx');

type CardProps = Parameters<typeof UpcomingMeetingsCard>[0];

const t = createTranslator('vi');
const MOBILE_ROOT = join(import.meta.dirname, '..');

const EVENT_1 = '00000000-0000-4000-8000-000000000801';
const EVENT_2 = '00000000-0000-4000-8000-000000000802';
const EVENT_3 = '00000000-0000-4000-8000-000000000803';
const EVENT_4 = '00000000-0000-4000-8000-000000000804';
const EVENT_5 = '00000000-0000-4000-8000-000000000805';
const MEETING_1 = '00000000-0000-4000-8000-000000000901';
const MEETING_2 = '00000000-0000-4000-8000-000000000902';

const BASE_NOW_MS = Date.parse('2026-12-20T08:00:00.000Z');

function makeEvent(overrides: Partial<UpcomingAgendaEvent> = {}): UpcomingAgendaEvent {
  return {
    id: EVENT_1,
    title: 'Họp giao ban tuần 51',
    startsAt: '2026-12-20T09:00:00.000Z',
    endsAt: '2026-12-20T09:30:00.000Z',
    timeZone: 'Asia/Ho_Chi_Minh',
    joinUrl: 'https://meet.google.com/abc-defg-hij',
    invitees: 3,
    meetingId: null,
    ...overrides,
  };
}

function makeFiveEvents(): UpcomingAgendaEvent[] {
  return [
    makeEvent({ id: EVENT_1, title: 'Cuộc họp 1' }),
    makeEvent({
      id: EVENT_2,
      title: 'Cuộc họp 2',
      startsAt: '2026-12-20T10:00:00.000Z',
      endsAt: '2026-12-20T10:30:00.000Z',
    }),
    makeEvent({
      id: EVENT_3,
      title: 'Cuộc họp 3',
      startsAt: '2026-12-20T11:00:00.000Z',
      endsAt: '2026-12-20T11:30:00.000Z',
    }),
    makeEvent({
      id: EVENT_4,
      title: 'Cuộc họp 4',
      startsAt: '2026-12-20T13:00:00.000Z',
      endsAt: '2026-12-20T13:30:00.000Z',
    }),
    makeEvent({
      id: EVENT_5,
      title: 'Cuộc họp 5',
      startsAt: '2026-12-20T14:00:00.000Z',
      endsAt: '2026-12-20T14:30:00.000Z',
    }),
  ];
}

function makeProps(overrides: Partial<CardProps> = {}): CardProps {
  return {
    events: [makeEvent()],
    more: false,
    role: 'admin',
    locale: 'vi',
    isRecordingActive: false,
    scopeKey: 'https://api.example.test:org-alpha:user-1',
    pendingAgendaIds: new Set<string>(),
    nowMs: BASE_NOW_MS,
    onOpenMeeting: vi.fn(),
    onRecordEvent: vi.fn(),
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

function findPrimaryButtons(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.PrimaryButton);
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
    hookDriver.mounted = true;
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.pendingEffects = [];
    hookDriver.dirty = false;
    const rawTree = UpcomingMeetingsCard(props);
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
      throw new Error('UpcomingMeetingsCard exceeded render convergence limit');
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
    await Promise.resolve();
    await Promise.resolve();
    return flushDirty();
  }

  function unmount(): void {
    hookDriver.mounted = false;
    for (let i = 0; i < hookDriver.effects.length; i += 1) {
      const rec = hookDriver.effects[i];
      if (rec && typeof rec.cleanup === 'function') {
        rec.cleanup();
      }
    }
    hookDriver.states = [];
    hookDriver.refs = [];
    hookDriver.memos = [];
    hookDriver.effects = [];
    hookDriver.pendingEffects = [];
    hookDriver.dirty = false;
  }

  return { render, flushDirty, settle, unmount };
}

describe('UpcomingMeetingsCard pure helpers (#10543)', () => {
  it('normalizes pendingAgendaIds case-insensitively with whitespace trimming', () => {
    expect(normalizePendingAgendaIds(undefined).size).toBe(0);
    const normalized = normalizePendingAgendaIds(
      new Set([`  ${EVENT_1.toUpperCase()}  `, '   ', '', EVENT_2]),
    );
    expect(normalized.has(EVENT_1)).toBe(true);
    expect(normalized.has(EVENT_2)).toBe(true);
    expect(normalized.size).toBe(2);
  });

  it('normalizes meetingId by trimming and converting blank strings to null', () => {
    expect(normalizeUpcomingMeetingId(`  ${MEETING_1}  `)).toBe(MEETING_1);
    expect(normalizeUpcomingMeetingId('   \t\n  ')).toBeNull();
    expect(normalizeUpcomingMeetingId('')).toBeNull();
    expect(normalizeUpcomingMeetingId(null)).toBeNull();
    expect(normalizeUpcomingMeetingId(undefined)).toBeNull();
  });

  it('deduplicates events by trimmed lowercase id, drops blank IDs, and normalizes meetingId', () => {
    const clean = makeEvent({ id: EVENT_1, title: 'Clean' });
    const dupCase = makeEvent({ id: `  ${EVENT_1.toUpperCase()}  `, title: 'Duplicate' });
    const blankId = makeEvent({ id: '   \t ', title: 'Blank ID' });
    const padded = makeEvent({
      id: `  ${EVENT_2}  `,
      title: 'Padded',
      meetingId: '   ',
    });
    const paddedRecorded = makeEvent({
      id: EVENT_3,
      title: 'Recorded',
      meetingId: `  ${MEETING_1}  `,
    });

    const deduped = deduplicateUpcomingEvents([
      clean,
      dupCase,
      blankId,
      padded,
      paddedRecorded,
    ]);

    expect(deduped).toHaveLength(3);
    expect(deduped[0]).toBe(clean);
    expect(deduped[1]?.id).toBe(EVENT_2);
    expect(deduped[1]?.meetingId).toBeNull();
    expect(deduped[2]?.id).toBe(EVENT_3);
    expect(deduped[2]?.meetingId).toBe(MEETING_1);
  });

  it('validates finite nowMs and safe floored invitee counts', () => {
    expect(normalizeFiniteNowMs(BASE_NOW_MS)).toBe(BASE_NOW_MS);
    expect(normalizeFiniteNowMs(0)).toBe(0);
    expect(normalizeFiniteNowMs(undefined)).toBeUndefined();
    expect(normalizeFiniteNowMs(Number.NaN)).toBeUndefined();
    expect(normalizeFiniteNowMs(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(normalizeFiniteNowMs(Number.NEGATIVE_INFINITY)).toBeUndefined();

    expect(normalizeUpcomingInviteeCount(5)).toBe(5);
    expect(normalizeUpcomingInviteeCount(3.9)).toBe(3);
    expect(normalizeUpcomingInviteeCount(0.8)).toBe(0);
    expect(normalizeUpcomingInviteeCount(0)).toBe(0);
    expect(normalizeUpcomingInviteeCount(-4)).toBe(0);
    expect(normalizeUpcomingInviteeCount(Number.NaN)).toBe(0);
    expect(normalizeUpcomingInviteeCount(Number.POSITIVE_INFINITY)).toBe(0);
    expect(normalizeUpcomingInviteeCount(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(normalizeUpcomingInviteeCount('5')).toBe(0);
  });

  it('sanitizes control, bidi, whitespace, and lone-surrogate titles while preserving valid emoji', () => {
    const fallback = t('meetings.upcoming.untitled');
    expect(sanitizeUpcomingMeetingTitle('  Họp\n\t\r\u2028giao   ban  ')).toBe('Họp giao ban');
    expect(sanitizeUpcomingMeetingTitle('\u202e\u2066\u200e\u061c\u200f\u202a\u2069')).toBe('');
    expect(sanitizeUpcomingMeetingTitle('\u0000\u0007\u001b\u007f\u009f')).toBe('');
    expect(sanitizeUpcomingMeetingTitle('\ud800')).toBe('');
    expect(sanitizeUpcomingMeetingTitle('\udc00')).toBe('');
    expect(sanitizeUpcomingMeetingTitle('\udc00\ud800')).toBe('');
    expect(sanitizeUpcomingMeetingTitle('📅 Họp\ud800 quý 4\udc00 \u202e(Q4)\u202c')).toBe(
      '📅 Họp quý 4 (Q4)',
    );

    expect(resolveUpcomingMeetingTitle('   ', fallback)).toBe(fallback);
    expect(resolveUpcomingMeetingTitle('\u202e\u2066', fallback)).toBe(fallback);
    expect(resolveUpcomingMeetingTitle('\ud800\u0000', fallback)).toBe(fallback);
    expect(resolveUpcomingMeetingTitle(null, fallback)).toBe(fallback);
    expect(resolveUpcomingMeetingTitle('  Chốt kế hoạch  ', fallback)).toBe('Chốt kế hoạch');
  });
});

describe('UpcomingMeetingsCard component behavior (#10543)', () => {
  let driver: ReturnType<typeof createCardDriver>;

  beforeEach(() => {
    hookDriver.states = [];
    hookDriver.refs = [];
    hookDriver.memos = [];
    hookDriver.effects = [];
    hookDriver.pendingEffects = [];
    hookDriver.dirty = false;
    hookDriver.mounted = false;
    hookDriver.postUnmountSetStates = 0;
    driver = createCardDriver();
  });

  afterEach(() => {
    driver.unmount();
    vi.restoreAllMocks();
  });

  it('matches uppercase/padded pendingAgendaIds, hides Record CTA, and suppresses recordingActiveHint', () => {
    const tree = driver.render(
      makeProps({
        events: [makeEvent({ id: EVENT_1, title: 'Họp chờ tải lên' })],
        isRecordingActive: true,
        pendingAgendaIds: new Set([`  ${EVENT_1.toUpperCase()}  `]),
      }),
    );

    expect(findBadgeLabels(tree)).toContain(t('meetings.upcoming.uploadingBadge'));
    expect(findPrimaryButtons(tree)).toHaveLength(0);
    expect(findBodyTexts(tree)).not.toContain(t('meetings.upcoming.recordingActiveHint'));
  });

  it('treats whitespace-only event.meetingId as unrecorded and trims valid meetingId for Open CTA', () => {
    const onOpenMeeting = vi.fn();
    const onRecordEvent = vi.fn();
    const tree = driver.render(
      makeProps({
        events: [
          makeEvent({ id: EVENT_1, title: 'Buổi chưa ghi', meetingId: '   \t ' }),
          makeEvent({
            id: EVENT_2,
            title: 'Buổi đã ghi',
            startsAt: '2026-12-20T10:00:00.000Z',
            endsAt: '2026-12-20T10:30:00.000Z',
            meetingId: `  ${MEETING_1}  `,
          }),
        ],
        onOpenMeeting,
        onRecordEvent,
      }),
    );

    // First event renders Record CTA with normalized null meetingId, never Open button
    const recordButtons = findPrimaryButtons(tree);
    expect(recordButtons).toHaveLength(1);
    pressElement(recordButtons[0]);
    expect(onRecordEvent).toHaveBeenCalledTimes(1);
    expect(onRecordEvent.mock.calls[0]?.[0]).toMatchObject({
      id: EVENT_1,
      meetingId: null,
    });

    // Second event renders Open Pressable and trims meetingId before invoking onOpenMeeting
    const openButtons = findPressables(tree);
    expect(openButtons).toHaveLength(1);
    pressElement(openButtons[0]);
    expect(onOpenMeeting).toHaveBeenCalledTimes(1);
    expect(onOpenMeeting).toHaveBeenCalledWith(MEETING_1);
  });

  it('deduplicates duplicate/case-variant events, skips blank IDs, and guards non-finite nowMs and invitees', () => {
    const tree = driver.render(
      makeProps({
        events: [
          makeEvent({ id: '   ', title: 'Malformed blank' }),
          makeEvent({
            id: `  ${EVENT_1.toUpperCase()}  `,
            title: 'Buổi chính',
            joinUrl: null,
            invitees: Number.POSITIVE_INFINITY,
          }),
          makeEvent({
            id: EVENT_1,
            title: 'Bản trùng lặp',
            invitees: 9,
          }),
          makeEvent({
            id: EVENT_2,
            title: 'Buổi phân số',
            startsAt: '2026-12-20T10:00:00.000Z',
            endsAt: '2026-12-20T10:30:00.000Z',
            joinUrl: null,
            invitees: 4.9,
          }),
          makeEvent({
            id: EVENT_3,
            title: 'Buổi dưới một',
            startsAt: '2026-12-20T11:00:00.000Z',
            endsAt: '2026-12-20T11:30:00.000Z',
            joinUrl: null,
            invitees: 0.7,
          }),
        ],
        nowMs: Number.NaN,
      }),
    );

    const texts = findTextContents(tree);
    expect(texts).toContain('Buổi chính');
    expect(texts).toContain('Buổi phân số');
    expect(texts).toContain('Buổi dưới một');
    expect(texts).not.toContain('Bản trùng lặp');
    expect(texts).not.toContain('Malformed blank');

    const badges = findBadgeLabels(tree);
    expect(badges).toContain(t('meetings.upcoming.count', { count: '3' }));
    expect(badges).toContain(t('meetings.upcoming.invitees', { count: '4' }));
    expect(badges.some((label) => label.includes('Infinity') || label.includes('NaN'))).toBe(false);
    expect(badges).not.toContain(t('meetings.upcoming.invitees', { count: '0' }));

    // Every rendered row card has a distinct normalized lowercase React key
    const rowKeys = findViews(tree)
      .map((view) => view.key)
      .filter((key): key is string => typeof key === 'string');
    expect(rowKeys).toEqual([EVENT_1, EVENT_2, EVENT_3]);
  });

  it('sanitizes bidi, control, and lone-surrogate titles in visible text and screen-reader labels', () => {
    const fallback = t('meetings.upcoming.untitled');
    const tree = driver.render(
      makeProps({
        events: [
          makeEvent({
            id: EVENT_1,
            title: '\u202e\u2066\ud800\u0007   ',
            meetingId: MEETING_1,
          }),
          makeEvent({
            id: EVENT_2,
            title: '📅 Họp\u0000\u202e tuần\udc00 51\u2069',
            startsAt: '2026-12-20T10:00:00.000Z',
            endsAt: '2026-12-20T10:30:00.000Z',
            meetingId: null,
          }),
        ],
      }),
    );

    const texts = findTextContents(tree);
    expect(texts).toContain(fallback);
    expect(texts).toContain('📅 Họp tuần 51');

    const openBtn = findPressables(tree)[0];
    expect(openBtn?.props['accessibilityLabel']).toBe(
      t('meetings.upcoming.openMeetingA11y', { title: fallback }),
    );

    const recordBtn = findPrimaryButtons(tree)[0];
    expect(recordBtn?.props['accessibilityLabel']).toBe(
      t('meetings.upcoming.recordA11y', { title: '📅 Họp tuần 51' }),
    );
  });

  it('resets expanded state when hasMorePreview becomes false, list empties, or scopeKey switches', () => {
    const fiveEvents = makeFiveEvents();

    // 1. Expand 5-item list
    let tree = driver.render(makeProps({ events: fiveEvents, scopeKey: 'org-a' }));
    expect(findPrimaryButtons(tree)).toHaveLength(3);
    const showMoreBtn = findSecondaryButtons(tree)[0];
    expect(showMoreBtn?.props['expanded']).toBe(false);
    pressElement(showMoreBtn);
    tree = driver.flushDirty();
    expect(findPrimaryButtons(tree)).toHaveLength(5);
    expect(findSecondaryButtons(tree)[0]?.props['expanded']).toBe(true);

    // 2. Shrink list to 2 items (hasMorePreview -> false), then grow back to 5 -> stays collapsed
    tree = driver.render(makeProps({ events: fiveEvents.slice(0, 2), scopeKey: 'org-a' }));
    expect(findSecondaryButtons(tree)).toHaveLength(0);
    tree = driver.render(makeProps({ events: fiveEvents, scopeKey: 'org-a' }));
    expect(findPrimaryButtons(tree)).toHaveLength(3);
    expect(findSecondaryButtons(tree)[0]?.props['expanded']).toBe(false);

    // 3. Expand again, then empty list (renders null), then reload 5 items -> stays collapsed
    pressElement(findSecondaryButtons(tree)[0]);
    tree = driver.flushDirty();
    expect(findPrimaryButtons(tree)).toHaveLength(5);
    tree = driver.render(makeProps({ events: [], scopeKey: 'org-a' }));
    expect(tree).toBeNull();
    tree = driver.render(makeProps({ events: fiveEvents, scopeKey: 'org-a' }));
    expect(findPrimaryButtons(tree)).toHaveLength(3);
    expect(findSecondaryButtons(tree)[0]?.props['expanded']).toBe(false);

    // 4. Expand in org-a, then switch scopeKey directly to org-b (also 5 items) -> collapses immediately
    pressElement(findSecondaryButtons(tree)[0]);
    tree = driver.flushDirty();
    expect(findPrimaryButtons(tree)).toHaveLength(5);
    tree = driver.render(makeProps({ events: fiveEvents, scopeKey: 'org-b' }));
    expect(findPrimaryButtons(tree)).toHaveLength(3);
    expect(findSecondaryButtons(tree)[0]?.props['expanded']).toBe(false);
  });

  it('guards onOpenMeeting with synchronous tap lock, async disabled/a11y state, rejection/throw recovery, and unmount safety', async () => {
    // 1. Synchronous callback: rapid double-tap fires once, unlocks after microtask
    const syncOpen = vi.fn();
    let tree = driver.render(
      makeProps({
        events: [makeEvent({ id: EVENT_1, meetingId: MEETING_1 })],
        onOpenMeeting: syncOpen,
      }),
    );
    let openBtn = findPressables(tree)[0];
    expect(openBtn?.props['disabled']).toBe(false);
    expect(openBtn?.props['accessibilityState']).toEqual({ disabled: false });

    pressElement(openBtn);
    pressElement(openBtn);
    expect(syncOpen).toHaveBeenCalledTimes(1);

    await driver.settle();
    pressElement(openBtn);
    expect(syncOpen).toHaveBeenCalledTimes(2);
    await driver.settle();

    // 2. Synchronous throw releases lock immediately so next tap succeeds
    let shouldThrow = true;
    const throwingOpen = vi.fn(() => {
      if (shouldThrow) {
        shouldThrow = false;
        throw new Error('nav failed');
      }
    });
    tree = driver.render(
      makeProps({
        events: [makeEvent({ id: EVENT_1, meetingId: MEETING_1 })],
        onOpenMeeting: throwingOpen,
      }),
    );
    openBtn = findPressables(tree)[0];
    expect(() => pressElement(openBtn)).toThrow('nav failed');
    pressElement(openBtn);
    expect(throwingOpen).toHaveBeenCalledTimes(2);
    await driver.settle();

    // 3. Promise-returning callback disables Open Pressable + a11y state until settle (resolve & reject)
    const deferredResolve = createDeferred<void>();
    const deferredReject = createDeferred<void>();
    const asyncOpen = vi
      .fn<(id: string) => Promise<void>>()
      .mockImplementationOnce(() => deferredResolve.promise)
      .mockImplementationOnce(() => deferredReject.promise);
    tree = driver.render(
      makeProps({
        events: [
          makeEvent({ id: EVENT_1, meetingId: MEETING_1 }),
          makeEvent({
            id: EVENT_2,
            startsAt: '2026-12-20T10:00:00.000Z',
            endsAt: '2026-12-20T10:30:00.000Z',
            meetingId: MEETING_2,
          }),
        ],
        onOpenMeeting: asyncOpen,
      }),
    );
    const [openBtn1, openBtn2] = findPressables(tree);
    pressElement(openBtn1);
    pressElement(openBtn1);
    pressElement(openBtn2);
    expect(asyncOpen).toHaveBeenCalledTimes(1);

    tree = driver.flushDirty();
    expect(findPressables(tree)[0]?.props['disabled']).toBe(true);
    expect(findPressables(tree)[0]?.props['accessibilityState']).toEqual({ disabled: true });

    deferredResolve.resolve();
    tree = await driver.settle();
    expect(findPressables(tree)[0]?.props['disabled']).toBe(false);
    expect(findPressables(tree)[0]?.props['accessibilityState']).toEqual({ disabled: false });

    // Rejected promise also unlocks cleanly without unhandled rejection
    pressElement(findPressables(tree)[0]);
    tree = driver.flushDirty();
    expect(findPressables(tree)[0]?.props['disabled']).toBe(true);
    deferredReject.reject(new Error('route error'));
    tree = await driver.settle();
    expect(findPressables(tree)[0]?.props['disabled']).toBe(false);

    // 4. Switching scopeKey clears in-flight Open lock and fences old promise settle
    const orgADeferred = createDeferred<void>();
    const orgBDeferred = createDeferred<void>();
    const scopedOpen = vi
      .fn<(id: string) => Promise<void>>()
      .mockImplementationOnce(() => orgADeferred.promise)
      .mockImplementationOnce(() => orgBDeferred.promise);
    tree = driver.render(
      makeProps({
        events: [makeEvent({ id: EVENT_1, meetingId: MEETING_1 })],
        scopeKey: 'org-a',
        onOpenMeeting: scopedOpen,
      }),
    );
    pressElement(findPressables(tree)[0]);
    tree = driver.flushDirty();
    expect(findPressables(tree)[0]?.props['disabled']).toBe(true);

    // Switch to org-b -> lock clears immediately
    tree = driver.render(
      makeProps({
        events: [makeEvent({ id: EVENT_2, meetingId: MEETING_2 })],
        scopeKey: 'org-b',
        onOpenMeeting: scopedOpen,
      }),
    );
    expect(findPressables(tree)[0]?.props['disabled']).toBe(false);
    pressElement(findPressables(tree)[0]);
    tree = driver.flushDirty();
    expect(scopedOpen).toHaveBeenCalledTimes(2);
    expect(findPressables(tree)[0]?.props['disabled']).toBe(true);

    // Stale org-a promise settling must NOT unlock org-b's active lock
    orgADeferred.resolve();
    tree = await driver.settle();
    expect(findPressables(tree)[0]?.props['disabled']).toBe(true);

    orgBDeferred.resolve();
    tree = await driver.settle();
    expect(findPressables(tree)[0]?.props['disabled']).toBe(false);

    // 5. Unmount while promise is pending does not call setState after unmount
    const pendingUnmount = createDeferred<void>();
    const unmountOpen = vi.fn(() => pendingUnmount.promise);
    tree = driver.render(
      makeProps({
        events: [makeEvent({ id: EVENT_1, meetingId: MEETING_1 })],
        onOpenMeeting: unmountOpen,
      }),
    );
    pressElement(findPressables(tree)[0]);
    driver.flushDirty();
    driver.unmount();
    pendingUnmount.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(hookDriver.postUnmountSetStates).toBe(0);
  });

  it('guards onRecordEvent with synchronous/async tap lock, throw recovery, and live invariant enforcement', async () => {
    // 1. Synchronous callback rapid double-tap -> once per tick
    const syncRecord = vi.fn();
    let tree = driver.render(
      makeProps({
        events: [makeEvent({ id: EVENT_1 })],
        onRecordEvent: syncRecord,
      }),
    );
    let recordBtn = findPrimaryButtons(tree)[0];
    pressElement(recordBtn);
    pressElement(recordBtn);
    expect(syncRecord).toHaveBeenCalledTimes(1);

    await driver.settle();
    pressElement(recordBtn);
    expect(syncRecord).toHaveBeenCalledTimes(2);
    await driver.settle();

    // 2. Promise-returning callback blocks until settled (resolve & reject)
    const deferredRec = createDeferred<void>();
    const deferredRecOk = createDeferred<void>();
    const asyncRecord = vi
      .fn<(event: UpcomingAgendaEvent) => Promise<void>>()
      .mockImplementationOnce(() => deferredRec.promise)
      .mockImplementationOnce(() => deferredRecOk.promise);
    tree = driver.render(
      makeProps({
        events: [makeEvent({ id: EVENT_1 })],
        onRecordEvent: asyncRecord,
      }),
    );
    recordBtn = findPrimaryButtons(tree)[0];
    pressElement(recordBtn);
    pressElement(recordBtn);
    expect(asyncRecord).toHaveBeenCalledTimes(1);
    deferredRec.reject(new Error('mic denied'));
    await driver.settle();
    pressElement(recordBtn);
    expect(asyncRecord).toHaveBeenCalledTimes(2);
    deferredRecOk.resolve();
    await driver.settle();

    // 3. Synchronous throw releases lock immediately
    let failOnce = true;
    const throwingRecord = vi.fn(() => {
      if (failOnce) {
        failOnce = false;
        throw new Error('recorder init error');
      }
    });
    tree = driver.render(
      makeProps({
        events: [makeEvent({ id: EVENT_1 })],
        onRecordEvent: throwingRecord,
      }),
    );
    recordBtn = findPrimaryButtons(tree)[0];
    expect(() => pressElement(recordBtn)).toThrow('recorder init error');
    pressElement(recordBtn);
    expect(throwingRecord).toHaveBeenCalledTimes(2);
    await driver.settle();

    // 4. Stale Record onPress closure enforces live role/isRecordingActive/pendingAgendaIds/recorded invariants
    const guardedRecord = vi.fn();
    tree = driver.render(
      makeProps({
        events: [makeEvent({ id: EVENT_1 })],
        role: 'admin',
        isRecordingActive: false,
        onRecordEvent: guardedRecord,
      }),
    );
    const staleRecordBtn = findPrimaryButtons(tree)[0];

    // Switch to viewer -> stale closure must refuse
    driver.render(
      makeProps({
        events: [makeEvent({ id: EVENT_1 })],
        role: 'viewer',
        isRecordingActive: false,
        onRecordEvent: guardedRecord,
      }),
    );
    pressElement(staleRecordBtn);
    expect(guardedRecord).toHaveBeenCalledTimes(0);

    // Switch to active recording -> direct onPress on disabled button must refuse
    tree = driver.render(
      makeProps({
        events: [makeEvent({ id: EVENT_1 })],
        role: 'admin',
        isRecordingActive: true,
        onRecordEvent: guardedRecord,
      }),
    );
    const activeRecordBtn = findPrimaryButtons(tree)[0];
    expect(activeRecordBtn?.props['disabled']).toBe(true);
    pressElement(activeRecordBtn);
    pressElement(staleRecordBtn);
    expect(guardedRecord).toHaveBeenCalledTimes(0);

    // Mark event pending upload (uppercase + padded) -> stale closure must refuse
    driver.render(
      makeProps({
        events: [makeEvent({ id: EVENT_1 })],
        role: 'admin',
        isRecordingActive: false,
        pendingAgendaIds: new Set([`  ${EVENT_1.toUpperCase()}  `]),
        onRecordEvent: guardedRecord,
      }),
    );
    pressElement(staleRecordBtn);
    expect(guardedRecord).toHaveBeenCalledTimes(0);

    // Mark event recorded in live props -> stale closure must refuse
    driver.render(
      makeProps({
        events: [makeEvent({ id: EVENT_1, meetingId: MEETING_1 })],
        role: 'admin',
        isRecordingActive: false,
        pendingAgendaIds: new Set<string>(),
        onRecordEvent: guardedRecord,
      }),
    );
    pressElement(staleRecordBtn);
    expect(guardedRecord).toHaveBeenCalledTimes(0);
  });

  it('preserves >= 48px touch targets, AI-off determinism, and source hygiene guardrails', () => {
    const tree = driver.render(
      makeProps({
        events: [makeEvent({ id: EVENT_1, meetingId: MEETING_1 })],
      }),
    );
    const openBtn = findPressables(tree)[0];
    const style = openBtn?.props['style'] as Record<string, unknown> | undefined;
    expect(Number(style?.['minHeight'])).toBeGreaterThanOrEqual(48);
    expect(Number(style?.['minWidth'])).toBeGreaterThanOrEqual(48);
    expect(openBtn?.props['accessibilityRole']).toBe('button');

    const source = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'meetings', 'UpcomingMeetingsCard.tsx'),
      'utf8',
    );
    expect(source.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(source).not.toContain('accessible={true}');
    expect(source).not.toContain('@ludy/kernel-contract');
    expect(source).not.toMatch(/\bconsole\.(?:log|warn|error|info|debug)\b/);
    expect(source).not.toMatch(/\b(?:Hỏi|Ask)\s+(?:Ly|Uy|Dy|My|Ty|Vy)\b/u);
    expect(source).not.toContain('\u2014');
  });
});
