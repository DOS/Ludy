// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Mobile MeetingHighlightsCard hardening (#11049):
// (1) fail-closed non-empty userId binding across guards, query gate, card render, NUL-delimited scope,
//     and bounded awaitingBind re-render once post-commit session.bindUser settles;
// (2) abort + scope + sequence + session-epoch fencing on loadMeetingHighlights and removeMeetingHighlight onKernelError;
// (3) exact React Query cache purge on session drift, tenant transitions, module-disabled, auth, and not-found
//     before invoking onScopeRevoked / onMeetingNotFound;
// (4) synchronous Retry double-tap lock, stale-session banner suppression, and finite retryAfterSeconds clamping;
// (5) Hermes-safe display sanitization/NFC/capping for markedBy, speakerLabel, line.text, meetingTitle,
//     clamped seek timestamps, and polite/alert accessibility live regions on banners.

import type { QueryClient } from '@tanstack/react-query';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { SharePort } from '../src/platform/share.ts';
import {
  formatHighlightRangeLabel,
  HIGHLIGHT_SECOND_MAX,
  HIGHLIGHTS_PER_MEMBER_MAX,
  type MeetingHighlight,
  type MeetingHighlights,
} from '../src/screens/meetings/highlights.ts';
import type { MeetingTranscriptSegment } from '../src/screens/meetings/model.ts';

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

interface RegisteredHighlightsQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
}

interface MockHighlightsQueryState {
  data: MeetingHighlights | undefined;
  isPending: boolean;
  isFetching: boolean;
  isError: boolean;
  error:
    | (Error & {
        reason?: string;
        retryAfterSeconds?: number | null;
        scope?: string;
        epoch?: number;
        stale?: boolean;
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
  alert: vi.fn(
    (title: string, message: string, buttons?: AlertButtonArg[], options?: AlertOptionsArg) => {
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
  setQueryData: vi.fn(),
  invalidateQueries: vi.fn(async () => undefined),
  removeQueries: vi.fn(),
  registered: null as RegisteredHighlightsQuery | null,
  state: {
    data: undefined as MeetingHighlights | undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => undefined),
  } as MockHighlightsQueryState,
}));

const actionsMock = vi.hoisted(() => ({
  loadMeetingHighlights: vi.fn(),
  removeMeetingHighlight: vi.fn(),
}));

const stubComponents = vi.hoisted(() => {
  const View = (props: Record<string, unknown>) => props;
  const Text = (props: Record<string, unknown>) => props;
  const Pressable = (props: Record<string, unknown>) => props;
  const Badge = (props: Record<string, unknown>) => props;
  const Banner = (props: Record<string, unknown>) => props;
  const Body = (props: Record<string, unknown>) => props;
  const SecondaryButton = (props: Record<string, unknown>) => props;
  const SectionHeading = (props: Record<string, unknown>) => props;
  return {
    View,
    Text,
    Pressable,
    Badge,
    Banner,
    Body,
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
    useQueryClient: () =>
      ({
        setQueryData: queryHarness.setQueryData,
        invalidateQueries: queryHarness.invalidateQueries,
        removeQueries: queryHarness.removeQueries,
      }) as unknown as QueryClient,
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
  Alert: {
    alert: (...args: [string, string, AlertButtonArg[]?, AlertOptionsArg?]) =>
      alertHarness.alert(...args),
  },
  Pressable: stubComponents.Pressable,
  Text: stubComponents.Text,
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
  loadMeetingHighlights: (...args: unknown[]) => actionsMock.loadMeetingHighlights(...args),
  removeMeetingHighlight: (...args: unknown[]) => actionsMock.removeMeetingHighlight(...args),
}));

const {
  MeetingHighlightsCard,
  HIGHLIGHT_LINE_TEXT_MAX,
  HIGHLIGHT_MARKED_BY_MAX,
  HIGHLIGHT_MEETING_TITLE_MAX,
  HIGHLIGHT_SPEAKER_LABEL_MAX,
  buildHighlightScopeKey,
  clampHighlightSeekSeconds,
  isStaleSessionHighlightError,
  isStrictlyBoundHighlightUser,
  normalizeHighlightUserId,
  safeRetryAfterSeconds,
  sanitizeHighlightDisplayText,
} = await import('../src/screens/meetings/MeetingHighlightsCard.tsx');

type CardProps = Parameters<typeof MeetingHighlightsCard>[0];

const t = createTranslator('vi');
const SERVER = 'https://api.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const HIGHLIGHT_1 = '00000000-0000-4000-8000-000000000501';
const HIGHLIGHT_2 = '00000000-0000-4000-8000-000000000502';
const SEG_1 = '00000000-0000-4000-8000-000000000901';
const SEG_2 = '00000000-0000-4000-8000-000000000902';

function highlightsKey(
  meetingId = MEETING_1,
  userId = USER_1,
  orgSlug = ORG_A,
  serverUrl = SERVER,
) {
  return ['meetings', 'highlights', serverUrl, orgSlug, userId, meetingId];
}

function makeTranscriptSegments(overrides?: MeetingTranscriptSegment[]): MeetingTranscriptSegment[] {
  return (
    overrides ?? [
      {
        id: SEG_1,
        startSeconds: 15,
        endSeconds: 30,
        speakerLabel: 'Anh Minh',
        text: 'Chốt tiến độ bàn giao sản phẩm trong tháng này.',
        stage: 'published',
        corrected: false,
        source: 'ludy',
      },
      {
        id: SEG_2,
        startSeconds: 75,
        endSeconds: 95,
        speakerLabel: 'Chị Lan',
        text: 'Ngân sách tiếp thị giữ nguyên mức đã duyệt.',
        stage: 'published',
        corrected: false,
        source: 'ludy',
      },
    ]
  );
}

function makeHighlightsData(
  highlights?: MeetingHighlight[],
  meetingId = MEETING_1,
): MeetingHighlights {
  return {
    meetingId,
    highlights: highlights ?? [
      {
        id: HIGHLIGHT_1,
        startSeconds: 15,
        endSeconds: 15,
        mine: true,
        markedBy: 'Anh Minh',
      },
      {
        id: HIGHLIGHT_2,
        startSeconds: 75,
        endSeconds: 75,
        mine: false,
        markedBy: 'Chị Lan',
      },
    ],
  };
}

function makeSharePort(overrides: Partial<SharePort> = {}): SharePort {
  return {
    shareText: vi.fn(async () => 'shared' as const),
    copyText: vi.fn(async () => true),
    ...overrides,
  };
}

function makeProps(overrides: Partial<CardProps> = {}): CardProps {
  return {
    meetingId: MEETING_1,
    meetingTitle: 'Họp giao ban tuần 51',
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'owner',
    isRecorder: true,
    hasTranscript: true,
    transcriptSegments: makeTranscriptSegments(),
    transcriptHasError: false,
    isReadOnly: false,
    hasLiveDetail: true,
    sharePort: makeSharePort(),
    onJumpToHighlight: vi.fn(),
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

function collectTextStrings(node: ReactNode): string[] {
  const out: string[] = [];
  const visit = (cur: ReactNode) => {
    if (typeof cur === 'string') {
      out.push(cur);
      return;
    }
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const child of cur) visit(child);
      return;
    }
    if (!isValidElement(cur)) return;
    const props = cur.props as Record<string, unknown>;
    if ('children' in props) visit(props['children'] as ReactNode);
  };
  visit(node);
  return out;
}

function findSecondaryButtonByA11y(
  node: ReactNode,
  accessibilityLabel: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.SecondaryButton).find(
    (el) => el.props['accessibilityLabel'] === accessibilityLabel,
  );
}

function findSecondaryButtonByLabel(
  node: ReactNode,
  label: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.SecondaryButton).find(
    (el) => el.props['label'] === label,
  );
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
    const tree = MeetingHighlightsCard(props);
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
      throw new Error('MeetingHighlightsCard exceeded render convergence limit');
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
      for (let tick = 0; tick < 8; tick += 1) {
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
  alertHarness.alert.mockClear();

  queryHarness.setQueryData.mockClear();
  queryHarness.invalidateQueries.mockClear();
  queryHarness.removeQueries.mockClear();
  queryHarness.registered = null;
  queryHarness.state = {
    data: makeHighlightsData(),
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => undefined),
  };

  actionsMock.loadMeetingHighlights.mockReset();
  actionsMock.removeMeetingHighlight.mockReset();
}

const H1_TIME = formatHighlightRangeLabel({ startSeconds: 15, endSeconds: 15 });
const H2_TIME = formatHighlightRangeLabel({ startSeconds: 75, endSeconds: 75 });
const COPY_H1_A11Y = t('meetings.detail.highlights.copyA11y', { time: H1_TIME });
const REMOVE_H1_A11Y = t('meetings.detail.highlights.removeA11y', { time: H1_TIME });
const REMOVE_H2_A11Y = t('meetings.detail.highlights.removeA11y', { time: H2_TIME });

describe('MeetingHighlightsCard pure hardening helpers (#11049)', () => {
  it('normalizes userId and binds strictly to an exact non-empty bound user', () => {
    expect(normalizeHighlightUserId(USER_1)).toBe(USER_1);
    expect(normalizeHighlightUserId(`  ${USER_1}  `)).toBe(USER_1);
    expect(normalizeHighlightUserId('')).toBeNull();
    expect(normalizeHighlightUserId('   ')).toBeNull();
    expect(normalizeHighlightUserId(null)).toBeNull();
    expect(normalizeHighlightUserId(undefined)).toBeNull();

    expect(isStrictlyBoundHighlightUser(USER_1, USER_1)).toBe(true);
    expect(isStrictlyBoundHighlightUser(USER_1, ` ${USER_1} `)).toBe(true);
    expect(isStrictlyBoundHighlightUser(null, USER_1)).toBe(false);
    expect(isStrictlyBoundHighlightUser(USER_1, null)).toBe(false);
    expect(isStrictlyBoundHighlightUser(null, null)).toBe(false);
    expect(isStrictlyBoundHighlightUser('', '')).toBe(false);
    expect(isStrictlyBoundHighlightUser('   ', '   ')).toBe(false);
    expect(isStrictlyBoundHighlightUser(` ${USER_1}`, USER_1)).toBe(false);
    expect(isStrictlyBoundHighlightUser(USER_2, USER_1)).toBe(false);
  });

  it('uses NUL-delimited scope keys to prevent colon delimiter collisions', () => {
    const scopeA = buildHighlightScopeKey('https://a:b', 'org', USER_1, MEETING_1);
    const scopeB = buildHighlightScopeKey('https://a', 'b:org', USER_1, MEETING_1);
    expect(scopeA).not.toBe(scopeB);
    expect(scopeA).toContain('\0');
    expect(buildHighlightScopeKey(SERVER, ORG_A, ` ${USER_1} `, MEETING_1)).toBe(
      `${SERVER}\0${ORG_A}\0${USER_1}\0${MEETING_1}`,
    );
  });

  it('clamps retryAfterSeconds and seek timestamps safely', () => {
    expect(safeRetryAfterSeconds(0.1)).toBe(1);
    expect(safeRetryAfterSeconds(2.1)).toBe(3);
    expect(safeRetryAfterSeconds(15)).toBe(15);
    expect(safeRetryAfterSeconds(0)).toBeNull();
    expect(safeRetryAfterSeconds(-4)).toBeNull();
    expect(safeRetryAfterSeconds(Number.NaN)).toBeNull();
    expect(safeRetryAfterSeconds(Number.POSITIVE_INFINITY)).toBeNull();
    expect(safeRetryAfterSeconds(Number.NEGATIVE_INFINITY)).toBeNull();
    expect(safeRetryAfterSeconds(null)).toBeNull();
    expect(safeRetryAfterSeconds('10')).toBeNull();

    expect(Object.is(clampHighlightSeekSeconds(-0), 0)).toBe(true);
    expect(clampHighlightSeekSeconds(-12)).toBe(0);
    expect(clampHighlightSeekSeconds(Number.NaN)).toBe(0);
    expect(clampHighlightSeekSeconds(Number.POSITIVE_INFINITY)).toBe(0);
    expect(clampHighlightSeekSeconds(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(clampHighlightSeekSeconds('15')).toBe(0);
    expect(clampHighlightSeekSeconds(15.9)).toBe(15);
    expect(clampHighlightSeekSeconds(HIGHLIGHT_SECOND_MAX + 1000)).toBe(HIGHLIGHT_SECOND_MAX);
  });

  it('detects stale-session errors distinctly from normal load errors', () => {
    expect(isStaleSessionHighlightError(new Error('stale-session'))).toBe(true);
    expect(isStaleSessionHighlightError({ reason: 'stale-session' })).toBe(true);
    expect(isStaleSessionHighlightError({ stale: true })).toBe(true);
    expect(isStaleSessionHighlightError(new Error('network'))).toBe(false);
    expect(isStaleSessionHighlightError({ reason: 'rate-limited' })).toBe(false);
    expect(isStaleSessionHighlightError(null)).toBe(false);
    expect(isStaleSessionHighlightError('stale-session')).toBe(false);
  });

  it('sanitizes C0/C1, bidi, invisible/tags, lone surrogates, NFD Vietnamese, and caps by code points', () => {
    const nfd = 'Ho\u0323p quy\u0301 4'.normalize('NFD');
    expect(sanitizeHighlightDisplayText(nfd, 120)).toBe('Họp quý 4'.normalize('NFC'));
    expect(
      sanitizeHighlightDisplayText(
        'A\u0000\u001f\u007f\u009f\u202e\u200b\u034f\u061c\u2066\u2800\u3164\ufeffB',
        120,
      ),
    ).toBe('AB');
    expect(sanitizeHighlightDisplayText('Line1\r\nLine2\t\u0085\u2028Line3', 120)).toBe(
      'Line1 Line2 Line3',
    );
    expect(sanitizeHighlightDisplayText('X\ud800Y\udc00Z', 120)).toBe('XYZ');
    expect(sanitizeHighlightDisplayText('Tag\u{e0041}\u{e0042}s', 120)).toBe('Tags');
    expect(sanitizeHighlightDisplayText('  \u200b\u202e\u0000 \n ', 120)).toBe('');
    expect(sanitizeHighlightDisplayText(123, 120)).toBe('');
    expect(sanitizeHighlightDisplayText('Hello', 0)).toBe('');

    const emoji = '😀'.repeat(HIGHLIGHT_MARKED_BY_MAX + 15);
    const capped = sanitizeHighlightDisplayText(emoji, HIGHLIGHT_MARKED_BY_MAX);
    expect(Array.from(capped)).toHaveLength(HIGHLIGHT_MARKED_BY_MAX);
    expect(capped).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
  });
});

describe('MeetingHighlightsCard hardening (#11049)', () => {
  let activeDriver: ReturnType<typeof createCardDriver> | null = null;

  beforeEach(() => {
    resetHarness();
  });

  afterEach(() => {
    activeDriver?.unmount();
    activeDriver = null;
    vi.useRealTimers();
  });

  it('fails closed on null/empty userId or unbound/mismatched session and re-renders via bounded awaitingBind poll', async () => {
    vi.useFakeTimers();
    const driver = createCardDriver();
    activeDriver = driver;

    // 1. boundUserId === null -> disabled query, null render, queryFn rejects with stale-session without network call
    runtimeHarness.boundUserId = null;
    let tree = driver.render(makeProps());
    expect(tree).toBeNull();
    expect(queryHarness.registered?.enabled).toBe(false);
    await expect(
      queryHarness.registered!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('stale-session');
    expect(actionsMock.loadMeetingHighlights).not.toHaveBeenCalled();

    // 2. Parent binds userId after 250ms retry tick (without session.subscribe ping) -> awaitingBind poll wakes card
    vi.advanceTimersByTime(0);
    expect(hookDriver.dirty).toBe(false);
    runtimeHarness.boundUserId = USER_1;
    vi.advanceTimersByTime(250);
    expect(hookDriver.dirty).toBe(true);
    tree = driver.flushDirty();
    expect(tree).not.toBeNull();
    expect(queryHarness.registered?.enabled).toBe(true);

    // 3. Bounded retry cap stops polling cleanly after BIND_WAIT_ATTEMPTS without leaking timers
    runtimeHarness.boundUserId = null;
    tree = driver.render(makeProps());
    expect(tree).toBeNull();
    vi.advanceTimersByTime(15_000);
    expect(vi.getTimerCount()).toBe(0);
    runtimeHarness.boundUserId = USER_1;
    vi.advanceTimersByTime(1_000);
    expect(hookDriver.dirty).toBe(false);

    // 4. userId null or whitespace-only -> fails closed
    tree = driver.render(makeProps({ userId: null }));
    expect(tree).toBeNull();
    expect(queryHarness.registered?.enabled).toBe(false);

    tree = driver.render(makeProps({ userId: '   ' }));
    expect(tree).toBeNull();
    expect(queryHarness.registered?.enabled).toBe(false);

    // 5. Different boundUserId -> fails closed
    runtimeHarness.boundUserId = USER_2;
    tree = driver.render(makeProps({ userId: USER_1 }));
    expect(tree).toBeNull();
    expect(queryHarness.registered?.enabled).toBe(false);

    // 6. Trimmed non-empty userId matches exact boundUserId and normalizes query key
    runtimeHarness.boundUserId = USER_1;
    tree = driver.render(makeProps({ userId: `  ${USER_1}  ` }));
    expect(tree).not.toBeNull();
    expect(queryHarness.registered?.enabled).toBe(true);
    expect(queryHarness.registered?.queryKey).toEqual(highlightsKey());
  });

  it('fences loadMeetingHighlights onKernelError across abort, user/org drift, epoch bump, scope change, and unmount', async () => {
    const driver = createCardDriver();
    activeDriver = driver;
    driver.render(makeProps());
    const kernelErr = new Error('401');

    // Same active scope/epoch -> forwarded
    actionsMock.loadMeetingHighlights.mockImplementationOnce(
      async (deps: { onKernelError: (e: unknown) => void }) => {
        deps.onKernelError(kernelErr);
        return { ok: false, reason: 'auth' };
      },
    );
    await expect(
      queryHarness.registered!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('auth');
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    // Aborted signal -> dropped
    const aborted = new AbortController();
    actionsMock.loadMeetingHighlights.mockImplementationOnce(
      async (deps: { onKernelError: (e: unknown) => void }) => {
        aborted.abort();
        deps.onKernelError(kernelErr);
        return { ok: false, reason: 'auth' };
      },
    );
    await expect(queryHarness.registered!.queryFn({ signal: aborted.signal })).rejects.toThrow(
      'stale-session',
    );
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    // Bound user switches to another user mid-flight -> dropped
    actionsMock.loadMeetingHighlights.mockImplementationOnce(
      async (deps: { onKernelError: (e: unknown) => void }) => {
        runtimeHarness.boundUserId = USER_2;
        deps.onKernelError(kernelErr);
        return { ok: false, reason: 'auth' };
      },
    );
    await expect(
      queryHarness.registered!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('stale-session');
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
    runtimeHarness.boundUserId = USER_1;

    // Org switches mid-flight -> dropped
    actionsMock.loadMeetingHighlights.mockImplementationOnce(
      async (deps: { onKernelError: (e: unknown) => void }) => {
        runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
        deps.onKernelError(kernelErr);
        return { ok: false, reason: 'auth' };
      },
    );
    await expect(
      queryHarness.registered!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('stale-session');
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };

    // Epoch bumps mid-flight -> dropped
    actionsMock.loadMeetingHighlights.mockImplementationOnce(
      async (deps: { onKernelError: (e: unknown) => void }) => {
        runtimeHarness.epoch += 1;
        deps.onKernelError(kernelErr);
        return { ok: false, reason: 'auth' };
      },
    );
    await expect(
      queryHarness.registered!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('stale-session');
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    // Scope changes mid-flight (MEETING_1 -> MEETING_2) -> dropped
    const capturedLoad = createDeferred<{ ok: false; reason: 'auth' }>();
    let capturedErrCb: ((e: unknown) => void) | null = null;
    actionsMock.loadMeetingHighlights.mockImplementationOnce(
      (deps: { onKernelError: (e: unknown) => void }) => {
        capturedErrCb = deps.onKernelError;
        return capturedLoad.promise;
      },
    );
    const inFlight = queryHarness.registered!.queryFn({ signal: new AbortController().signal });
    driver.render(makeProps({ meetingId: MEETING_2 }));
    capturedErrCb!(kernelErr);
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
    capturedLoad.resolve({ ok: false, reason: 'auth' });
    await expect(inFlight).rejects.toThrow('stale-session');

    // Unmount mid-flight -> dropped
    const unmountLoad = createDeferred<{ ok: false; reason: 'auth' }>();
    let unmountErrCb: ((e: unknown) => void) | null = null;
    actionsMock.loadMeetingHighlights.mockImplementationOnce(
      (deps: { onKernelError: (e: unknown) => void }) => {
        unmountErrCb = deps.onKernelError;
        return unmountLoad.promise;
      },
    );
    const unmountPromise = queryHarness.registered!.queryFn({
      signal: new AbortController().signal,
    });
    driver.unmount();
    unmountErrCb!(kernelErr);
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
    unmountLoad.resolve({ ok: false, reason: 'auth' });
    await expect(unmountPromise).rejects.toThrow('stale-session');
  });

  it('fences removeMeetingHighlight onKernelError across org/user/epoch drift and A->B->A superseded requests', async () => {
    const driver = createCardDriver();
    activeDriver = driver;
    let tree = driver.render(makeProps());

    // 1. Late 401 after org switch is dropped
    const removeDeferred1 = createDeferred<unknown>();
    let captured1: ((e: unknown) => void) | null = null;
    actionsMock.removeMeetingHighlight.mockImplementationOnce(
      (deps: { onKernelError: (e: unknown) => void }) => {
        captured1 = deps.onKernelError;
        return removeDeferred1.promise;
      },
    );
    (findSecondaryButtonByA11y(tree, REMOVE_H1_A11Y)!.props['onPress'] as () => void)();
    alertHarness.calls[0]!.buttons.find((b) => b.style === 'destructive')!.onPress!();

    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    captured1!(new Error('401'));
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
    removeDeferred1.resolve({ ok: false, reason: 'auth' });
    await driver.settle();
    expect(queryHarness.removeQueries).not.toHaveBeenCalled();

    // 2. Superseded A->B->A remove on the same scope drops stale onKernelError
    resetHarness();
    const driver2 = createCardDriver();
    activeDriver = driver2;
    const propsM1 = makeProps({ meetingId: MEETING_1 });
    const propsM2 = makeProps({ meetingId: MEETING_2 });
    tree = driver2.render(propsM1);

    const removeA1 = createDeferred<unknown>();
    const removeA2 = createDeferred<unknown>();
    let cbA1: ((e: unknown) => void) | null = null;
    let cbA2: ((e: unknown) => void) | null = null;
    actionsMock.removeMeetingHighlight
      .mockImplementationOnce((deps: { onKernelError: (e: unknown) => void }) => {
        cbA1 = deps.onKernelError;
        return removeA1.promise;
      })
      .mockImplementationOnce((deps: { onKernelError: (e: unknown) => void }) => {
        cbA2 = deps.onKernelError;
        return removeA2.promise;
      });

    (findSecondaryButtonByA11y(tree, REMOVE_H1_A11Y)!.props['onPress'] as () => void)();
    alertHarness.calls[0]!.buttons.find((b) => b.style === 'destructive')!.onPress!();

    driver2.render(propsM2);
    tree = driver2.render(propsM1);

    (findSecondaryButtonByA11y(tree, REMOVE_H2_A11Y)!.props['onPress'] as () => void)();
    alertHarness.calls[1]!.buttons.find((b) => b.style === 'destructive')!.onPress!();

    // Stale A1 callback must be dropped even though scope and epoch still match
    cbA1!(new Error('403'));
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

    // Active A2 callback must be forwarded
    cbA2!(new Error('401'));
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    removeA1.resolve({ ok: false, reason: 'auth' });
    removeA2.resolve({ ok: false, reason: 'auth' });
    await driver2.settle();
  });

  it('purges highlightsQueryKey on session drift, tenant switch, and before revocation/not-found callbacks', async () => {
    // 1. session.subscribe drift purges cache
    const driver = createCardDriver();
    activeDriver = driver;
    driver.render(makeProps());
    runtimeHarness.boundUserId = null;
    runtimeHarness.emitSessionChange();
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: highlightsKey(),
      exact: true,
    });

    // 2. Tenant prop switch purges previous tenant key, while same-tenant meeting switch preserves it
    resetHarness();
    const driverTenant = createCardDriver();
    activeDriver = driverTenant;
    driverTenant.render(makeProps({ orgSlug: ORG_A, meetingId: MEETING_1 }));
    driverTenant.render(makeProps({ orgSlug: ORG_A, meetingId: MEETING_2 }));
    expect(queryHarness.removeQueries).not.toHaveBeenCalled();

    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    driverTenant.render(makeProps({ orgSlug: ORG_B, meetingId: MEETING_2 }));
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: highlightsKey(MEETING_2, USER_1, ORG_A, SERVER),
      exact: true,
    });

    // 3. Query errors (module-disabled, auth, not-found) purge cache BEFORE invoking callbacks
    const queryReasons: Array<{
      reason: 'module-disabled' | 'auth' | 'not-found';
      callback: 'revoked' | 'notFound';
    }> = [
      { reason: 'module-disabled', callback: 'revoked' },
      { reason: 'auth', callback: 'revoked' },
      { reason: 'not-found', callback: 'notFound' },
    ];
    for (const tc of queryReasons) {
      resetHarness();
      const d = createCardDriver();
      activeDriver = d;
      const onScopeRevoked = vi.fn();
      const onMeetingNotFound = vi.fn();
      queryHarness.state = {
        ...queryHarness.state,
        data: undefined,
        isError: true,
        error: Object.assign(new Error(tc.reason), {
          reason: tc.reason,
          scope: buildHighlightScopeKey(SERVER, ORG_A, USER_1, MEETING_1),
          epoch: 1,
        }),
      };
      const tree = d.render(makeProps({ onScopeRevoked, onMeetingNotFound }));
      expect(tree, tc.reason).toBeNull();
      expect(queryHarness.removeQueries, tc.reason).toHaveBeenCalledWith({
        queryKey: highlightsKey(),
        exact: true,
      });
      const targetCb = tc.callback === 'revoked' ? onScopeRevoked : onMeetingNotFound;
      expect(targetCb, tc.reason).toHaveBeenCalledTimes(1);
      expect(queryHarness.removeQueries.mock.invocationCallOrder[0]).toBeLessThan(
        targetCb.mock.invocationCallOrder[0]!,
      );
      d.unmount();
      activeDriver = null;
    }

    // 4. Stale-epoch query error does NOT purge cache or fire callbacks
    resetHarness();
    const driverStale = createCardDriver();
    activeDriver = driverStale;
    const staleRevoked = vi.fn();
    runtimeHarness.epoch = 5;
    queryHarness.state = {
      ...queryHarness.state,
      data: undefined,
      isError: true,
      error: Object.assign(new Error('auth'), {
        reason: 'auth',
        scope: buildHighlightScopeKey(SERVER, ORG_A, USER_1, MEETING_1),
        epoch: 4,
      }),
    };
    driverStale.render(makeProps({ onScopeRevoked: staleRevoked }));
    expect(queryHarness.removeQueries).not.toHaveBeenCalled();
    expect(staleRevoked).not.toHaveBeenCalled();

    // 5. Remove outcomes (module-disabled, auth, not-found) purge cache BEFORE invoking callbacks
    for (const tc of queryReasons) {
      resetHarness();
      const d = createCardDriver();
      activeDriver = d;
      const onScopeRevoked = vi.fn();
      const onMeetingNotFound = vi.fn();
      actionsMock.removeMeetingHighlight.mockResolvedValueOnce({ ok: false, reason: tc.reason });
      const tree = d.render(makeProps({ onScopeRevoked, onMeetingNotFound }));
      (findSecondaryButtonByA11y(tree, REMOVE_H1_A11Y)!.props['onPress'] as () => void)();
      alertHarness.calls[0]!.buttons.find((b) => b.style === 'destructive')!.onPress!();
      await d.settle();

      expect(queryHarness.removeQueries, `remove ${tc.reason}`).toHaveBeenCalledWith({
        queryKey: highlightsKey(),
        exact: true,
      });
      const targetCb = tc.callback === 'revoked' ? onScopeRevoked : onMeetingNotFound;
      expect(targetCb, `remove ${tc.reason}`).toHaveBeenCalledTimes(1);
      expect(queryHarness.removeQueries.mock.invocationCallOrder[0]).toBeLessThan(
        targetCb.mock.invocationCallOrder[0]!,
      );
      d.unmount();
      activeDriver = null;
    }
  });

  it('locks Retry synchronously against double-taps, suppresses stale-session error banner, and clamps retryAfterSeconds', async () => {
    const driver = createCardDriver();
    activeDriver = driver;

    // 1. stale-session errors never flash the red loadError banner
    for (const err of [
      new Error('stale-session'),
      Object.assign(new Error('other'), { reason: 'stale-session' }),
      Object.assign(new Error('other'), { stale: true }),
    ]) {
      queryHarness.state = {
        ...queryHarness.state,
        data: undefined,
        isError: true,
        isFetching: false,
        error: err,
      };
      expect(driver.render(makeProps())).toBeNull();
    }

    // 2. Synchronous double-tap lock on Retry + tenant/epoch check + rejection recovery
    const refetchDeferred = createDeferred<undefined>();
    const refetch = vi.fn(() => refetchDeferred.promise);
    queryHarness.state = {
      ...queryHarness.state,
      data: undefined,
      isError: true,
      isFetching: false,
      error: Object.assign(new Error('refused'), { reason: 'refused' }),
      refetch,
    };
    let tree = driver.render(makeProps());
    const retryBtn = findSecondaryButtonByLabel(tree, t('meetings.prep.retry'))!;
    const pressRetry = retryBtn.props['onPress'] as () => void;

    pressRetry();
    pressRetry();
    pressRetry();
    expect(refetch).toHaveBeenCalledTimes(1);

    refetchDeferred.reject(new Error('transient'));
    await driver.settle();

    // After settlement, a stale tenant blocks retry
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    pressRetry();
    expect(refetch).toHaveBeenCalledTimes(1);

    // Restoring tenant allows a fresh retry
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    refetch.mockResolvedValueOnce(undefined);
    pressRetry();
    expect(refetch).toHaveBeenCalledTimes(2);
    await driver.settle();

    // 3. retryAfterSeconds clamping on load error banner
    queryHarness.state = {
      ...queryHarness.state,
      error: Object.assign(new Error('rate-limited'), {
        reason: 'rate-limited',
        retryAfterSeconds: Number.POSITIVE_INFINITY,
      }),
    };
    tree = driver.render(makeProps());
    expect(findBodyText(tree, t('meetings.detail.error.rateLimited'))).toBe(true);

    queryHarness.state = {
      ...queryHarness.state,
      error: Object.assign(new Error('rate-limited'), {
        reason: 'rate-limited',
        retryAfterSeconds: 2.1,
      }),
    };
    tree = driver.render(makeProps());
    expect(findBodyText(tree, t('meetings.detail.error.rateLimitedWait', { seconds: '3' }))).toBe(
      true,
    );

    // 4. retryAfterSeconds clamping on remove error feedback
    resetHarness();
    const driverRemove = createCardDriver();
    activeDriver = driverRemove;
    actionsMock.removeMeetingHighlight.mockResolvedValueOnce({
      ok: false,
      reason: 'rate-limited',
      retryAfterSeconds: Number.NaN,
    });
    tree = driverRemove.render(makeProps());
    (findSecondaryButtonByA11y(tree, REMOVE_H1_A11Y)!.props['onPress'] as () => void)();
    alertHarness.calls[0]!.buttons.find((b) => b.style === 'destructive')!.onPress!();
    tree = await driverRemove.settle();
    expect(findBodyText(tree, t('meetings.detail.error.rateLimited'))).toBe(true);

    actionsMock.removeMeetingHighlight.mockResolvedValueOnce({
      ok: false,
      reason: 'rate-limited',
      retryAfterSeconds: 0.4,
    });
    (findSecondaryButtonByA11y(tree, REMOVE_H1_A11Y)!.props['onPress'] as () => void)();
    alertHarness.calls[1]!.buttons.find((b) => b.style === 'destructive')!.onPress!();
    tree = await driverRemove.settle();
    expect(findBodyText(tree, t('meetings.detail.error.rateLimitedWait', { seconds: '1' }))).toBe(
      true,
    );
  });

  it('sanitizes markedBy, speakerLabel, line.text, and meetingTitle across render, Alert, and share, and clamps seek timestamps', async () => {
    const driver = createCardDriver();
    activeDriver = driver;
    const onJumpToHighlight = vi.fn();
    const sharePort = makeSharePort({
      copyText: vi.fn(async () => false),
      shareText: vi.fn(async () => 'shared' as const),
    });

    const dirtySpeaker = `\u202eAnh\u0000 Minh\u200b ${'X'.repeat(HIGHLIGHT_SPEAKER_LABEL_MAX + 20)}`.normalize('NFD');
    const dirtyText = `Cho\u0302\u0301t\u202e tie\u0302\u0301n đo\u0323\u0302\ud800\u0007 ${'a'.repeat(HIGHLIGHT_LINE_TEXT_MAX + 30)}`;
    const dirtyMarkedBy = `\u202eChi\u0323 Lan\u200b\u0000\udc00`.normalize('NFD');
    const dirtyTitle = `\u202eHo\u0323p\nquy\u0301 4\u200b ${'T'.repeat(HIGHLIGHT_MEETING_TITLE_MAX + 25)}`.normalize('NFD');

    queryHarness.state = {
      ...queryHarness.state,
      data: makeHighlightsData([
        {
          id: HIGHLIGHT_1,
          startSeconds: 15,
          endSeconds: 15,
          mine: false,
          markedBy: dirtyMarkedBy,
        },
        {
          id: HIGHLIGHT_2,
          startSeconds: -10,
          endSeconds: -10,
          mine: false,
          markedBy: '\u202e\u200b\u0000   ',
        },
        {
          id: '00000000-0000-4000-8000-000000000503',
          startSeconds: Number.NaN,
          endSeconds: Number.NaN,
          mine: true,
          markedBy: null,
        },
      ]),
    };

    const tree = driver.render(
      makeProps({
        meetingTitle: dirtyTitle,
        sharePort,
        onJumpToHighlight,
        transcriptSegments: [
          {
            id: SEG_1,
            startSeconds: 15,
            endSeconds: 30,
            speakerLabel: dirtySpeaker,
            text: dirtyText,
            stage: 'published',
            corrected: false,
            source: 'ludy',
          },
        ],
      }),
    );

    const hasDisallowed = (s: string) =>
      ['\u202e', '\u200b', '\u0000', '\u0007', '\ud800', '\udc00'].some((ch) => s.includes(ch));

    const renderedText = collectTextStrings(tree).join('\n');
    expect(renderedText).toContain(
      t('meetings.detail.highlights.markedBy', { who: 'Chị Lan'.normalize('NFC') }),
    );
    expect(renderedText).toContain(
      t('meetings.detail.highlights.markedBy', { who: t('meetings.detail.highlights.aMember') }),
    );
    expect(hasDisallowed(renderedText)).toBe(false);

    // Native Alert.alert uses sanitized markedBy
    (findSecondaryButtonByA11y(tree, REMOVE_H1_A11Y)!.props['onPress'] as () => void)();
    expect(alertHarness.calls[0]?.message).toContain('Chị Lan'.normalize('NFC'));
    expect(hasDisallowed(alertHarness.calls[0]?.message ?? '')).toBe(false);
    alertHarness.calls[0]!.options?.onDismiss?.();

    // Native share sheet receives sanitized, NFC-normalized, length-capped title and quote text
    (findSecondaryButtonByA11y(tree, COPY_H1_A11Y)!.props['onPress'] as () => void)();
    await driver.settle();
    expect(sharePort.shareText).toHaveBeenCalledTimes(1);
    const sharePayload = (sharePort.shareText as ReturnType<typeof vi.fn>).mock.calls[0]![0] as {
      title?: string;
      message: string;
    };
    expect(sharePayload.title).toBeDefined();
    expect(Array.from(sharePayload.title!).length).toBeLessThanOrEqual(HIGHLIGHT_MEETING_TITLE_MAX);
    expect(sharePayload.title).toMatch(/^Họp quý 4 /);
    expect(hasDisallowed(sharePayload.title!)).toBe(false);
    expect(sharePayload.title!.includes('\n')).toBe(false);
    expect(hasDisallowed(sharePayload.message)).toBe(false);

    // Jump buttons clamp negative and NaN timestamps to 0, valid timestamps pass through,
    // and stale-scope or stale-session presses are dropped
    const jumpButtons = findElementsByType(tree, stubComponents.Pressable);
    expect(jumpButtons).toHaveLength(3);
    (jumpButtons[0]!.props['onPress'] as () => void)();
    (jumpButtons[1]!.props['onPress'] as () => void)();
    (jumpButtons[2]!.props['onPress'] as () => void)();
    expect(onJumpToHighlight.mock.calls).toEqual([[15], [0], [0]]);

    const staleMeeting1Jump = jumpButtons[0]!.props['onPress'] as () => void;
    driver.render(makeProps({ meetingId: MEETING_2, onJumpToHighlight }));
    staleMeeting1Jump();
    expect(onJumpToHighlight).toHaveBeenCalledTimes(3);

    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    staleMeeting1Jump();
    expect(onJumpToHighlight).toHaveBeenCalledTimes(3);
  });

  it('exposes polite live regions and alert roles on load-error, limit-warning, and feedback banners', async () => {
    const driver = createCardDriver();
    activeDriver = driver;

    // 1. Danger load-error banner has accessibilityRole="alert" + accessibilityLiveRegion="polite"
    queryHarness.state = {
      ...queryHarness.state,
      data: undefined,
      isError: true,
      error: Object.assign(new Error('refused'), { reason: 'refused' }),
    };
    let tree = driver.render(makeProps());
    const errorLiveViews = findElementsByType(tree, stubComponents.View).filter(
      (el) =>
        el.props['accessibilityRole'] === 'alert' &&
        el.props['accessibilityLiveRegion'] === 'polite',
    );
    expect(errorLiveViews).toHaveLength(1);
    expect(
      findBodyText(
        errorLiveViews[0]!.props['children'] as ReactNode,
        t('meetings.detail.highlights.loadError'),
      ),
    ).toBe(true);

    // 2. Limit-warning banner has accessibilityLiveRegion="polite"
    const maxHighlights: MeetingHighlight[] = Array.from(
      { length: HIGHLIGHTS_PER_MEMBER_MAX },
      (_, i) => ({
        id: `00000000-0000-4000-8000-0000000006${String(i).padStart(2, '0')}`,
        startSeconds: 15,
        endSeconds: 15,
        mine: true,
        markedBy: 'Anh Minh',
      }),
    );
    queryHarness.state = {
      ...queryHarness.state,
      isError: false,
      error: null,
      data: makeHighlightsData(maxHighlights),
    };
    tree = driver.render(makeProps());
    const politeViews = findElementsByType(tree, stubComponents.View).filter(
      (el) => el.props['accessibilityLiveRegion'] === 'polite',
    );
    expect(
      politeViews.some((el) =>
        findBodyText(
          el.props['children'] as ReactNode,
          t('meetings.detail.highlights.limitBanner', { max: String(HIGHLIGHTS_PER_MEMBER_MAX) }),
        ),
      ),
    ).toBe(true);

    // 3. Info feedback (copy success) has polite live region without alert role
    const copyBtn = findSecondaryButtonByA11y(tree, COPY_H1_A11Y)!;
    (copyBtn.props['onPress'] as () => void)();
    tree = await driver.settle();
    const infoFeedbackView = findElementsByType(tree, stubComponents.View).find(
      (el) =>
        el.props['accessibilityLiveRegion'] === 'polite' &&
        el.props['accessibilityRole'] === undefined &&
        findBodyText(
          el.props['children'] as ReactNode,
          t('meetings.detail.highlights.copiedSuccess'),
        ),
    );
    expect(infoFeedbackView).toBeDefined();

    // 4. Danger feedback (remove failure) has accessibilityRole="alert" + accessibilityLiveRegion="polite"
    actionsMock.removeMeetingHighlight.mockResolvedValueOnce({
      ok: false,
      reason: 'refused',
    });
    const removeBtn = findSecondaryButtonByA11y(tree, REMOVE_H1_A11Y)!;
    (removeBtn.props['onPress'] as () => void)();
    alertHarness.calls[0]!.buttons.find((b) => b.style === 'destructive')!.onPress!();
    tree = await driver.settle();
    const dangerFeedbackView = findElementsByType(tree, stubComponents.View).find(
      (el) =>
        el.props['accessibilityRole'] === 'alert' &&
        el.props['accessibilityLiveRegion'] === 'polite' &&
        findBodyText(el.props['children'] as ReactNode, t('meetings.detail.error.refused')),
    );
    expect(dangerFeedbackView).toBeDefined();
  });
});
