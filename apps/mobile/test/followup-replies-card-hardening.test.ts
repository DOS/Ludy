// SPDX-License-Identifier: AGPL-3.0-only
// Dedicated hardening regression tests for Mobile FollowupRepliesCard (#11367):
// 1) Strict fail-closed serverUrl/orgSlug/userId/meetingId & boundUserId enforcement (never null === null)
// 2) React Query cache purge (removeQueries + cancelQueries) on scope change, session teardown,
//    epoch bump, accessRevoked, !eligible, and revocation/not-found failures
// 3) Hermes-safe Unicode sanitization via sanitizeHermesDisplayLine (control, BiDi, fillers, tags,
//    lone surrogates, Vietnamese NFC) with empty quote/address sub-block omission and zero forbidden regexes
// 4) Safe ISO date guards for recipient.repliedAt and item.repliedAt plus finite non-negative integer
//    clamping for replyEstimate tokens, vyAnswer.dropped, cutNotices, unverified, and retryAfterSeconds
// 5) Screen-reader accessibilityRole="alert" + accessibilityLiveRegion="polite" on all error banners
//    and accessibilityLiveRegion="polite" on the Vy status loading indicator
// 6) Deterministic AI-off parity and opt-in read-only Vy boundary.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type {
  LoadedFollowupReplyStatus,
  MeetingActionFailureReason,
} from '../src/screens/meetings/actions.ts';
import {
  hasLoneSurrogate,
  hasStrippedDisplayChar,
} from '../src/screens/meetings/hermes-unicode.ts';
import type {
  MeetingFollowupReplies,
  MeetingFollowupReplyCheckAnswer,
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

interface RegisteredQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
}

type MockQueryError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
  epoch?: number;
  scope?: string;
};

interface MockQueryState<T> {
  data: T | undefined;
  isPending: boolean;
  isFetching: boolean;
  isError: boolean;
  error: MockQueryError | null;
  refetch: ReturnType<typeof vi.fn>;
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
  queryClient: {
    cancelQueries: vi.fn(async () => undefined),
    removeQueries: vi.fn(),
  },
  registeredReplies: null as RegisteredQuery | null,
  registeredReplyStatus: null as RegisteredQuery | null,
  repliesState: {
    data: undefined as MeetingFollowupReplies | undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => ({ data: undefined, error: null })),
  } as MockQueryState<MeetingFollowupReplies>,
  replyStatusState: {
    data: undefined as LoadedFollowupReplyStatus | undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => ({ data: undefined, error: null })),
  } as MockQueryState<LoadedFollowupReplyStatus>,
}));

const actionsMock = vi.hoisted(() => ({
  loadMeetingFollowupReplies: vi.fn(),
  loadMeetingFollowupReplyStatus: vi.fn(),
  runMeetingFollowupReplyCheck: vi.fn(),
}));

const stubComponents = vi.hoisted(() => {
  const View = (props: Record<string, unknown>) => props;
  const Text = (props: Record<string, unknown>) => props;
  const ActivityIndicator = (props: Record<string, unknown>) => props;
  const Badge = (props: Record<string, unknown>) => props;
  const Banner = (props: Record<string, unknown>) => props;
  const Body = (props: Record<string, unknown>) => props;
  const SecondaryButton = (props: Record<string, unknown>) => props;
  const SectionHeading = (props: Record<string, unknown>) => props;
  return {
    View,
    Text,
    ActivityIndicator,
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
    useQueryClient: () => queryHarness.queryClient,
    useQuery: (options: {
      queryKey: readonly unknown[];
      queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
      enabled?: boolean;
    }) => {
      const kind = options.queryKey[1];
      const record: RegisteredQuery = {
        queryKey: options.queryKey,
        queryFn: options.queryFn,
        enabled: options.enabled !== false,
      };
      if (kind === 'followup-reply-status') {
        queryHarness.registeredReplyStatus = record;
        return queryHarness.replyStatusState;
      }
      queryHarness.registeredReplies = record;
      return queryHarness.repliesState;
    },
  };
});

vi.mock('react-native', () => ({
  ActivityIndicator: stubComponents.ActivityIndicator,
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
  loadMeetingFollowupReplies: (...args: unknown[]) =>
    actionsMock.loadMeetingFollowupReplies(...args),
  loadMeetingFollowupReplyStatus: (...args: unknown[]) =>
    actionsMock.loadMeetingFollowupReplyStatus(...args),
  runMeetingFollowupReplyCheck: (...args: unknown[]) =>
    actionsMock.runMeetingFollowupReplyCheck(...args),
}));

const {
  FollowupRepliesCard,
  asSafeNonNegativeInt,
  computeSafeEstimateTokens,
  formatSafeReplyDate,
  hasValidFollowupRepliesScope,
  isStrictlyBoundFollowupUser,
} = await import('../src/screens/meetings/FollowupRepliesCard.tsx');

type CardProps = Parameters<typeof FollowupRepliesCard>[0];

const t = createTranslator('vi');
const MOBILE_ROOT = join(import.meta.dirname, '..');
const SERVER = 'https://api.example.test';
const SERVER_2 = 'https://api-two.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const CONV_1 = '00000000-0000-4000-8000-000000000501';
const ITEM_1 = '00000000-0000-4000-8000-000000000401';
const ITEM_2 = '00000000-0000-4000-8000-000000000402';

function makeReplies(overrides: Partial<MeetingFollowupReplies> = {}): MeetingFollowupReplies {
  return {
    meetingId: MEETING_1,
    inboxAccess: true,
    unverified: 0,
    recipients: [
      {
        address: 'nam@example.org',
        repliedAt: '2026-12-18T08:00:00.000Z',
        conversationId: CONV_1,
      },
      {
        address: 'lan@example.com',
        repliedAt: null,
        conversationId: null,
      },
    ],
    ...overrides,
  };
}

function makeReplyStatus(
  overrides: Partial<LoadedFollowupReplyStatus> = {},
): LoadedFollowupReplyStatus {
  return {
    status: {
      meetingId: MEETING_1,
      enabled: true,
      reason: null,
    },
    estimate: {
      inputTokens: 600,
      outputTokens: 200,
      cost: '120',
    },
    ...overrides,
  };
}

function makeVyAnswer(
  overrides: Partial<MeetingFollowupReplyCheckAnswer> = {},
): MeetingFollowupReplyCheckAnswer {
  return {
    state: 'checked',
    errorCode: null,
    dropped: 0,
    items: [
      {
        itemId: ITEM_1,
        title: 'Gửi hợp đồng bản cuối cho khách hàng',
        status: 'confirmed',
        quote: 'Bên anh đã xác nhận bản hợp đồng cuối.',
        address: 'nam@example.org',
        conversationId: CONV_1,
        repliedAt: '2026-12-18T08:00:00.000Z',
      },
    ],
    ...overrides,
  };
}

function makeQueryError(
  reason: MeetingActionFailureReason,
  extra: { retryAfterSeconds?: number | null; epoch?: number; scope?: string } = {},
): MockQueryError {
  return Object.assign(new Error(reason), {
    reason,
    retryAfterSeconds: extra.retryAfterSeconds ?? null,
    ...(extra.epoch !== undefined ? { epoch: extra.epoch } : {}),
    ...(extra.scope !== undefined ? { scope: extra.scope } : {}),
  });
}

function makeProps(overrides: Partial<CardProps> = {}): CardProps {
  return {
    meetingId: MEETING_1,
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'owner',
    isRecorder: true,
    locale: 'vi',
    aiEnabled: true,
    isReadOnly: false,
    accessRevoked: false,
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
  label: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.SecondaryButton).find(
    (el) => el.props['label'] === label,
  );
}

function getOnPress(el: ReactElement<Record<string, unknown>> | undefined): () => void {
  if (!el) throw new Error('Expected interactive element to be present');
  const onPress = el.props['onPress'];
  if (typeof onPress !== 'function') throw new Error('Expected onPress function');
  return onPress as () => void;
}

function findBodyTexts(node: ReactNode): string[] {
  return findElementsByType(node, stubComponents.Body)
    .map((el) => el.props['children'])
    .filter((child): child is string => typeof child === 'string');
}

function findTextContents(node: ReactNode): string[] {
  return findElementsByType(node, stubComponents.Text)
    .map((el) => el.props['children'])
    .filter((child): child is string => typeof child === 'string');
}

function findBadgeLabels(node: ReactNode): string[] {
  return findElementsByType(node, stubComponents.Badge)
    .map((el) => el.props['label'])
    .filter((label): label is string => typeof label === 'string');
}

function findAlertViews(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.View).filter(
    (el) =>
      el.props['accessibilityRole'] === 'alert' &&
      el.props['accessibilityLiveRegion'] === 'polite',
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
    const tree = FollowupRepliesCard(props);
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
      throw new Error('FollowupRepliesCard exceeded render convergence limit');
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
  queryHarness.queryClient.cancelQueries.mockReset();
  queryHarness.queryClient.cancelQueries.mockResolvedValue(undefined);
  queryHarness.queryClient.removeQueries.mockReset();
  queryHarness.registeredReplies = null;
  queryHarness.registeredReplyStatus = null;
  queryHarness.repliesState = {
    data: makeReplies(),
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => ({ data: queryHarness.repliesState.data, error: null })),
  };
  queryHarness.replyStatusState = {
    data: makeReplyStatus(),
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => ({ data: queryHarness.replyStatusState.data, error: null })),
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

  actionsMock.loadMeetingFollowupReplies.mockReset();
  actionsMock.loadMeetingFollowupReplyStatus.mockReset();
  actionsMock.runMeetingFollowupReplyCheck.mockReset();
}

describe('FollowupRepliesCard hardening (#11367)', () => {
  beforeEach(() => {
    resetHarness();
  });

  afterEach(() => {
    resetHarness();
  });

  describe('pure scope, user binding, date, and numeric guards', () => {
    it('enforces non-empty trimmed scope fields and strict boundUserId equality', () => {
      expect(
        hasValidFollowupRepliesScope({
          serverUrl: SERVER,
          orgSlug: ORG_A,
          userId: USER_1,
          meetingId: MEETING_1,
        }),
      ).toBe(true);

      expect(
        hasValidFollowupRepliesScope({
          serverUrl: '   ',
          orgSlug: ORG_A,
          userId: USER_1,
          meetingId: MEETING_1,
        }),
      ).toBe(false);
      expect(
        hasValidFollowupRepliesScope({
          serverUrl: SERVER,
          orgSlug: '',
          userId: USER_1,
          meetingId: MEETING_1,
        }),
      ).toBe(false);
      expect(
        hasValidFollowupRepliesScope({
          serverUrl: SERVER,
          orgSlug: ORG_A,
          userId: null,
          meetingId: MEETING_1,
        }),
      ).toBe(false);
      expect(
        hasValidFollowupRepliesScope({
          serverUrl: SERVER,
          orgSlug: ORG_A,
          userId: '  ',
          meetingId: MEETING_1,
        }),
      ).toBe(false);
      expect(
        hasValidFollowupRepliesScope({
          serverUrl: SERVER,
          orgSlug: ORG_A,
          userId: USER_1,
          meetingId: '\t\n',
        }),
      ).toBe(false);

      expect(isStrictlyBoundFollowupUser(USER_1, USER_1)).toBe(true);
      expect(isStrictlyBoundFollowupUser(null, null)).toBe(false);
      expect(isStrictlyBoundFollowupUser('', '')).toBe(false);
      expect(isStrictlyBoundFollowupUser('   ', '   ')).toBe(false);
      expect(isStrictlyBoundFollowupUser(null, USER_1)).toBe(false);
      expect(isStrictlyBoundFollowupUser(USER_1, null)).toBe(false);
      expect(isStrictlyBoundFollowupUser(USER_2, USER_1)).toBe(false);
    });

    it('validates ISO dates and rejects corrupt, out-of-calendar, or BiDi-polluted strings', () => {
      expect(formatSafeReplyDate('2026-12-18', 'vi')).toBe('18/12/2026');
      expect(formatSafeReplyDate('2026-12-18', 'en')).toBe('2026-12-18');
      expect(formatSafeReplyDate('2026-12-18T12:00:00.000Z', 'vi')).toBe('18/12/2026');
      expect(formatSafeReplyDate('2026-12-18T19:00:00+07:00', 'en')).toBe('2026-12-18');

      expect(formatSafeReplyDate(null, 'vi')).toBeNull();
      expect(formatSafeReplyDate(undefined, 'vi')).toBeNull();
      expect(formatSafeReplyDate('', 'vi')).toBeNull();
      expect(formatSafeReplyDate('   ', 'vi')).toBeNull();
      expect(formatSafeReplyDate('not-a-date', 'vi')).toBeNull();
      expect(formatSafeReplyDate('<script>alert(1)</script>', 'vi')).toBeNull();
      expect(formatSafeReplyDate('2026-02-30', 'vi')).toBeNull();
      expect(formatSafeReplyDate('2026-02-31T08:00:00Z', 'vi')).toBeNull();
      expect(formatSafeReplyDate('2026-13-01', 'vi')).toBeNull();
      expect(formatSafeReplyDate('2026-12-18T25:00:00Z', 'vi')).toBeNull();
      expect(formatSafeReplyDate('2026-12-18\u202e', 'vi')).toBeNull();
    });

    it('clamps finite non-negative integers and rejects NaN, Infinity, negatives, and overflow', () => {
      expect(asSafeNonNegativeInt(0)).toBe(0);
      expect(asSafeNonNegativeInt(7)).toBe(7);
      expect(asSafeNonNegativeInt(2.9)).toBe(2);
      expect(asSafeNonNegativeInt(-1)).toBeNull();
      expect(asSafeNonNegativeInt(Number.NaN)).toBeNull();
      expect(asSafeNonNegativeInt(Number.POSITIVE_INFINITY)).toBeNull();
      expect(asSafeNonNegativeInt(Number.NEGATIVE_INFINITY)).toBeNull();
      expect(asSafeNonNegativeInt('5')).toBeNull();

      expect(computeSafeEstimateTokens({ inputTokens: 600, outputTokens: 200 })).toBe(800);
      expect(computeSafeEstimateTokens({ inputTokens: 12.8, outputTokens: 3.9 })).toBe(15);
      expect(computeSafeEstimateTokens({ inputTokens: Number.NaN, outputTokens: 200 })).toBeNull();
      expect(
        computeSafeEstimateTokens({ inputTokens: Number.POSITIVE_INFINITY, outputTokens: 1 }),
      ).toBeNull();
      expect(computeSafeEstimateTokens({ inputTokens: -5, outputTokens: 100 })).toBeNull();
      expect(computeSafeEstimateTokens({ inputTokens: 1e308, outputTokens: 1e308 })).toBeNull();
      expect(computeSafeEstimateTokens(null)).toBeNull();
    });
  });

  describe('strict fail-closed binding in queries and handlers', () => {
    it('disables queries, renders null, skips clientFor, and blocks handlers when scope fields are blank or null', async () => {
      const invalidCases: Array<Partial<CardProps>> = [
        { userId: null },
        { userId: '' },
        { userId: '   ' },
        { serverUrl: '' },
        { serverUrl: '   ' },
        { orgSlug: '' },
        { orgSlug: '   ' },
        { meetingId: '' },
        { meetingId: '   ' },
      ];

      for (const overrides of invalidCases) {
        resetHarness();
        if (overrides.userId === null) {
          runtimeHarness.boundUserId = null;
        }
        const driver = createCardDriver();
        driver.render(makeProps(overrides));

        expect(driver.tree()).toBeNull();
        expect(queryHarness.registeredReplies?.enabled).toBe(false);
        expect(queryHarness.registeredReplyStatus?.enabled).toBe(false);

        if (typeof overrides.serverUrl === 'string' && overrides.serverUrl.trim().length === 0) {
          expect(runtimeHarness.clientFor).not.toHaveBeenCalled();
        }

        await expect(
          queryHarness.registeredReplies?.queryFn({ signal: new AbortController().signal }),
        ).rejects.toThrow('stale-session');
        await expect(
          queryHarness.registeredReplyStatus?.queryFn({ signal: new AbortController().signal }),
        ).rejects.toThrow('stale-session');

        expect(actionsMock.loadMeetingFollowupReplies).not.toHaveBeenCalled();
        expect(actionsMock.loadMeetingFollowupReplyStatus).not.toHaveBeenCalled();
      }
    });

    it('blocks stale refresh and Vy handlers when boundUserId is unbound or mismatched, and re-enables queries when re-bound', async () => {
      const driver = createCardDriver();
      driver.render(makeProps());
      expect(queryHarness.registeredReplies?.enabled).toBe(true);
      expect(queryHarness.registeredReplyStatus?.enabled).toBe(true);

      const onRefresh = getOnPress(
        findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.refresh')),
      );
      const onAsk = getOnPress(
        findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.vyAsk')),
      );

      // Unbind session via session.subscribe -> disables both queries and blocks handlers
      runtimeHarness.boundUserId = null;
      runtimeHarness.emitSessionChange();
      driver.flushDirty();
      expect(queryHarness.registeredReplies?.enabled).toBe(false);
      expect(queryHarness.registeredReplyStatus?.enabled).toBe(false);

      onRefresh();
      onAsk();
      await driver.settle();
      expect(queryHarness.repliesState.refetch).not.toHaveBeenCalled();
      expect(actionsMock.runMeetingFollowupReplyCheck).not.toHaveBeenCalled();

      // Re-bind matching user via session.subscribe -> re-enables queries reactively
      runtimeHarness.boundUserId = USER_1;
      runtimeHarness.emitSessionChange();
      driver.flushDirty();
      expect(queryHarness.registeredReplies?.enabled).toBe(true);
      expect(queryHarness.registeredReplyStatus?.enabled).toBe(true);
    });
  });

  describe('React Query cache purge via useQueryClient', () => {
    it('purges both followup-reply query keys on scope change, teardown, epoch change, accessRevoked, !eligible, and revocation errors', async () => {
      const driver = createCardDriver();
      driver.render(makeProps());

      const expectedRepliesKeyA = ['meetings', 'followup-replies', SERVER, ORG_A, USER_1, MEETING_1];
      const expectedStatusKeyA = [
        'meetings',
        'followup-reply-status',
        SERVER,
        ORG_A,
        USER_1,
        MEETING_1,
      ];

      // Initial mount with valid scope must NOT purge cached queries
      expect(queryHarness.queryClient.removeQueries).not.toHaveBeenCalled();

      // 1) Scope change (meetingId change) purges BOTH previous query keys
      driver.render(makeProps({ meetingId: MEETING_2 }));
      expect(queryHarness.queryClient.removeQueries).toHaveBeenCalledWith({
        queryKey: expectedRepliesKeyA,
        exact: true,
      });
      expect(queryHarness.queryClient.removeQueries).toHaveBeenCalledWith({
        queryKey: expectedStatusKeyA,
        exact: true,
      });

      // 2) Scope change (orgSlug / serverUrl / userId) purges previous keys
      queryHarness.queryClient.removeQueries.mockClear();
      driver.render(makeProps({ meetingId: MEETING_2, orgSlug: ORG_B, serverUrl: SERVER_2, userId: USER_2 }));
      expect(queryHarness.queryClient.removeQueries).toHaveBeenCalledWith({
        queryKey: ['meetings', 'followup-replies', SERVER, ORG_A, USER_1, MEETING_2],
        exact: true,
      });
      expect(queryHarness.queryClient.removeQueries).toHaveBeenCalledWith({
        queryKey: ['meetings', 'followup-reply-status', SERVER, ORG_A, USER_1, MEETING_2],
        exact: true,
      });

      // Reset back to primary scope
      runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
      runtimeHarness.boundUserId = USER_1;
      driver.render(makeProps());
      queryHarness.queryClient.removeQueries.mockClear();

      // 3) Epoch bump via session.subscribe purges both keys
      runtimeHarness.epoch = 2;
      runtimeHarness.emitSessionChange();
      expect(queryHarness.queryClient.removeQueries).toHaveBeenCalledWith({
        queryKey: expectedRepliesKeyA,
        exact: true,
      });
      expect(queryHarness.queryClient.removeQueries).toHaveBeenCalledWith({
        queryKey: expectedStatusKeyA,
        exact: true,
      });

      // 4) Sign-out teardown via session.subscribe purges both keys
      queryHarness.queryClient.removeQueries.mockClear();
      runtimeHarness.sessionState = { status: 'signed-out', notice: 'revoked' };
      runtimeHarness.emitSessionChange();
      expect(queryHarness.queryClient.removeQueries).toHaveBeenCalledWith({
        queryKey: expectedRepliesKeyA,
        exact: true,
      });
      expect(queryHarness.queryClient.removeQueries).toHaveBeenCalledWith({
        queryKey: expectedStatusKeyA,
        exact: true,
      });

      // 5) accessRevoked purges both keys
      runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
      driver.render(makeProps());
      queryHarness.queryClient.removeQueries.mockClear();
      driver.render(makeProps({ accessRevoked: true }));
      expect(queryHarness.queryClient.removeQueries).toHaveBeenCalledWith({
        queryKey: expectedRepliesKeyA,
        exact: true,
      });
      expect(queryHarness.queryClient.removeQueries).toHaveBeenCalledWith({
        queryKey: expectedStatusKeyA,
        exact: true,
      });

      // 6) !eligible (isRecorder: false) purges both keys
      driver.render(makeProps({ accessRevoked: false, isRecorder: true }));
      queryHarness.queryClient.removeQueries.mockClear();
      driver.render(makeProps({ accessRevoked: false, isRecorder: false }));
      expect(queryHarness.queryClient.removeQueries).toHaveBeenCalledWith({
        queryKey: expectedRepliesKeyA,
        exact: true,
      });
      expect(queryHarness.queryClient.removeQueries).toHaveBeenCalledWith({
        queryKey: expectedStatusKeyA,
        exact: true,
      });

      // 7) Query revocation error purges both keys before firing onScopeRevoked
      const onScopeRevoked = vi.fn();
      driver.render(makeProps({ isRecorder: true, onScopeRevoked }));
      queryHarness.queryClient.removeQueries.mockClear();
      queryHarness.repliesState.error = makeQueryError('auth', { epoch: runtimeHarness.epoch });
      driver.render(makeProps({ isRecorder: true, onScopeRevoked }));
      expect(onScopeRevoked).toHaveBeenCalledTimes(1);
      expect(queryHarness.queryClient.removeQueries).toHaveBeenCalledWith({
        queryKey: expectedRepliesKeyA,
        exact: true,
      });
      expect(queryHarness.queryClient.removeQueries).toHaveBeenCalledWith({
        queryKey: expectedStatusKeyA,
        exact: true,
      });

      // 8) Resilient if removeQueries throws during teardown
      queryHarness.repliesState.error = null;
      queryHarness.queryClient.removeQueries.mockImplementation(() => {
        throw new Error('cache-busy');
      });
      expect(() => {
        runtimeHarness.epoch = 3;
        runtimeHarness.emitSessionChange();
      }).not.toThrow();
    });
  });

  describe('Hermes-safe text hygiene and safe date/numeric rendering', () => {
    it('sanitizes control, BiDi, invisible fillers, Unicode tags, and lone surrogates while omitting empty quote/address sub-blocks', async () => {
      const nfdTitle = `${'Gửi hợp đồng'.normalize('NFD')}\u202e\u0007\ud800`;
      const expectedNfcTitle = 'Gửi hợp đồng';
      queryHarness.repliesState.data = makeReplies({
        recipients: [
          {
            address: '\u202enam@example.org\u200b\udfff\u0000',
            repliedAt: '2026-12-18T12:00:00.000Z',
            conversationId: CONV_1,
          },
          {
            address: '\u202e\u200b\ufeff\ud800\u3164',
            repliedAt: null,
            conversationId: null,
          },
        ],
      });

      actionsMock.runMeetingFollowupReplyCheck.mockResolvedValueOnce({
        ok: true,
        value: makeVyAnswer({
          items: [
            {
              itemId: ITEM_1,
              title: nfdTitle,
              status: 'confirmed',
              quote: `\u202e${'Đã xác nhận'.normalize('NFD')}\u0007\ud800\u{E0041}`,
              address: '\u2066nam@example.org\u2069\u2800',
              conversationId: CONV_1,
              repliedAt: '2026-12-18T12:00:00.000Z',
            },
            {
              itemId: ITEM_2,
              title: 'Mục có trích dẫn và địa chỉ rỗng sau lọc',
              status: 'disputed',
              quote: '\u202e\u200b\u0000\udfff\ud800',
              address: '\u200f\u202e\ufeff\u3164',
              conversationId: CONV_1,
              repliedAt: '2026-12-18T12:00:00.000Z',
            },
          ],
        }),
      });

      const driver = createCardDriver();
      driver.render(makeProps());
      getOnPress(findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.vyAsk')))();
      await driver.settle();

      const textContents = findTextContents(driver.tree());
      const bodyTexts = findBodyTexts(driver.tree());

      // Recipient address and item title sanitized & NFC-normalized
      expect(textContents).toContain('nam@example.org');
      expect(textContents).toContain(expectedNfcTitle);
      expect(
        textContents.every((txt) => !hasStrippedDisplayChar(txt) && !hasLoneSurrogate(txt)),
      ).toBe(true);

      // Item 1 quote and address sanitized cleanly
      expect(bodyTexts).toContain('"Đã xác nhận"');
      expect(bodyTexts).toContain('nam@example.org (18/12/2026)');

      // Item 2 quote sub-block omitted (no '""' and only one left-bordered quote block)
      expect(bodyTexts).not.toContain('""');
      const quoteBoxes = findElementsByType(driver.tree(), stubComponents.View).filter((el) => {
        const style = el.props['style'] as Record<string, unknown> | undefined;
        return style && typeof style === 'object' && style['borderLeftWidth'] === 3;
      });
      expect(quoteBoxes).toHaveLength(1);

      // Item 2 address sub-block omitted (no bare '(18/12/2026)')
      expect(bodyTexts.some((txt) => txt.includes(' (18/12/2026)') && txt.startsWith(' '))).toBe(
        false,
      );
      expect(bodyTexts.filter((txt) => txt.includes('18/12/2026'))).toEqual([
        'nam@example.org (18/12/2026)',
      ]);
    });

    it('guards corrupt repliedAt dates and non-finite estimate, dropped, unverified, and cut-notice numbers', async () => {
      queryHarness.repliesState.data = makeReplies({
        unverified: Number.POSITIVE_INFINITY,
        recipients: [
          {
            address: 'corrupt-date@example.org',
            repliedAt: 'NOT-A-VALID-DATE',
            conversationId: CONV_1,
          },
          {
            address: 'bad-cal@example.org',
            repliedAt: '2026-02-31',
            conversationId: CONV_1,
          },
        ],
      });
      queryHarness.replyStatusState.data = makeReplyStatus({
        estimate: {
          inputTokens: Number.NaN,
          outputTokens: 200,
          cost: '120',
        },
      });
      actionsMock.runMeetingFollowupReplyCheck.mockResolvedValueOnce({
        ok: true,
        value: makeVyAnswer({
          dropped: Number.POSITIVE_INFINITY,
          itemsCut: Number.POSITIVE_INFINITY,
          items: [
            {
              itemId: ITEM_1,
              title: 'Gửi hợp đồng',
              status: 'confirmed',
              quote: 'Xác nhận ngay.',
              address: 'corrupt-date@example.org',
              conversationId: CONV_1,
              repliedAt: '2026-02-31T99:99:99Z',
            },
          ],
        }),
      });

      const driver = createCardDriver();
      driver.render(makeProps());
      getOnPress(findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.vyAsk')))();
      await driver.settle();

      const badges = findBadgeLabels(driver.tree());
      const bodyTexts = findBodyTexts(driver.tree());

      // Corrupt recipient repliedAt omits date badge instead of rendering raw garbage
      expect(badges.some((b) => b.includes('NOT-A-VALID-DATE') || b.includes('31/02/2026'))).toBe(
        false,
      );
      expect(bodyTexts).not.toContain(t('meetings.detail.followupReplies.notYet'));

      // Corrupt item repliedAt falls back to clean address without raw corrupt date
      expect(bodyTexts).toContain('corrupt-date@example.org');
      expect(bodyTexts.some((txt) => txt.includes('2026-02-31') || txt.includes('Invalid Date'))).toBe(
        false,
      );

      // Non-finite estimate tokens, dropped count, unverified count, and cut notices never render NaN/Infinity
      expect(
        bodyTexts.some((txt) => txt.includes('NaN') || txt.includes('Infinity')),
      ).toBe(false);
    });
  });

  describe('screen-reader alert and live-region accessibility', () => {
    it('wraps all error banners with role=alert + liveRegion=polite and marks loading indicator polite', async () => {
      const driver = createCardDriver();

      // 1) Loading status indicator has accessibilityLiveRegion="polite"
      queryHarness.replyStatusState.isPending = true;
      driver.render(makeProps());
      const politeViews = findElementsByType(driver.tree(), stubComponents.View).filter(
        (el) => el.props['accessibilityLiveRegion'] === 'polite',
      );
      expect(
        politeViews.some((v) => findElementsByType(v, stubComponents.ActivityIndicator).length > 0),
      ).toBe(true);

      // 2) repliesBannerError and replyStatusBannerError each sit inside role=alert + liveRegion=polite
      queryHarness.replyStatusState.isPending = false;
      queryHarness.repliesState.isError = true;
      queryHarness.repliesState.error = makeQueryError('refused');
      queryHarness.replyStatusState.isError = true;
      queryHarness.replyStatusState.error = makeQueryError('rate-limited', {
        retryAfterSeconds: 12.2,
      });
      driver.render(makeProps());

      const alertsWithBanners = findAlertViews(driver.tree()).filter(
        (v) => findElementsByType(v, stubComponents.Banner).length > 0,
      );
      expect(alertsWithBanners.length).toBe(2);
      const alertTexts = alertsWithBanners.flatMap((v) => findBodyTexts(v));
      expect(alertTexts).toContain(t('meetings.detail.error.refused'));
      expect(alertTexts).toContain(
        t('meetings.detail.error.rateLimitedWait', { seconds: '13' }),
      );

      // 3) vyError banner sits inside role=alert + liveRegion=polite
      queryHarness.repliesState.isError = false;
      queryHarness.repliesState.error = null;
      queryHarness.replyStatusState.isError = false;
      queryHarness.replyStatusState.error = null;
      driver.render(makeProps());
      actionsMock.runMeetingFollowupReplyCheck.mockResolvedValueOnce({
        ok: false,
        reason: 'followup-reply-busy',
        retryAfterSeconds: 15,
      });
      getOnPress(findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.vyAsk')))();
      await driver.settle();
      expect(
        findAlertViews(driver.tree())
          .flatMap((v) => findBodyTexts(v))
          .includes(t('meetings.detail.error.rateLimitedWait', { seconds: '15' })),
      ).toBe(true);

      // 4) vyAnswer.state === 'failed' banner sits inside role=alert + liveRegion=polite
      actionsMock.runMeetingFollowupReplyCheck.mockResolvedValueOnce({
        ok: true,
        value: makeVyAnswer({
          state: 'failed',
          errorCode: 'FOLLOWUP_REPLY_TIMEOUT',
          items: [],
        }),
      });
      getOnPress(findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.vyRetry')))();
      await driver.settle();
      expect(
        findAlertViews(driver.tree())
          .flatMap((v) => findBodyTexts(v))
          .includes(t('meetings.detail.followupReplies.codes.FOLLOWUP_REPLY_TIMEOUT')),
      ).toBe(true);
    });
  });

  describe('AI-off parity and static Hermes/Vy hygiene', () => {
    it('keeps deterministic sanitized replies 100% usable with AI off and enforces zero Hermes-unsafe regexes', () => {
      queryHarness.repliesState.data = makeReplies({
        recipients: [
          {
            address: '\u202enam@example.org\u200b',
            repliedAt: '2026-12-18T08:00:00.000Z',
            conversationId: CONV_1,
          },
        ],
      });

      const driver = createCardDriver();
      driver.render(makeProps({ aiEnabled: false }));
      expect(queryHarness.registeredReplies?.enabled).toBe(true);
      expect(queryHarness.registeredReplyStatus?.enabled).toBe(false);
      expect(findTextContents(driver.tree())).toContain('nam@example.org');
      expect(findBadgeLabels(driver.tree())).toContain(
        t('meetings.detail.followupReplies.repliedOn', { date: '18/12/2026' }),
      );
      expect(findBodyTexts(driver.tree())).toContain(t('meetings.detail.followupReplies.vyAiOff'));

      const cardSrc = readFileSync(
        join(MOBILE_ROOT, 'src/screens/meetings/FollowupRepliesCard.tsx'),
        'utf8',
      );
      expect(cardSrc.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
      expect(cardSrc).not.toMatch(/\\p\{/);
      expect(cardSrc).not.toMatch(/\\P\{/);
      expect(cardSrc).not.toMatch(/\(\?<=/);
      expect(cardSrc).not.toMatch(/\(\?<!/);
      expect(cardSrc).not.toMatch(/[\u2014\u2013]/);
      expect(cardSrc).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/);
      expect(cardSrc).toContain('refetchOnWindowFocus: false');
      expect(cardSrc).toContain('enabled: canQueryReplyStatus');
    });
  });
});
