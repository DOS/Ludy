// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral, pure-helper, and regression tests for Mobile MeetingContextHistoryCard (#10373):
// 1. session.subscribe tenant/epoch teardown (sign-out, readOnly, org/server/user switch, strict null
//    boundUserId, epoch bump) and unmount action-sequence invalidation.
// 2. Monotonic actionSeqRef + activeActionIdRef lock across append and query retry (double-tap and
//    A->B->A stale finally isolation + out-of-order cache guard).
// 3. Tenant-fenced ref-stabilized revocation/not-found callbacks, localized danger error recovery
//    banner with locked Retry button (Math.ceil rate-limit wait), and transient stale-session recovery.
// 4. Deterministic content-derived decision keys across reordering/duplicates, busy-disabled
//    onOpenMeeting Pressable, accessibilityLiveRegion="polite" feedback wrappers, and source hygiene.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { MeetingActionFailureReason } from '../src/screens/meetings/actions.ts';
import type {
  MeetingContextHistory,
  MeetingContextHistoryMeeting,
  OrgMemberSummary,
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

interface RegisteredQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
}

type MockQueryError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
  staleSession?: true;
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

function makeReasonError(
  reason: MeetingActionFailureReason,
  opts: {
    retryAfterSeconds?: number | null;
    epoch?: number;
    scope?: string;
  } = {},
): MockQueryError {
  return Object.assign(new Error(reason), {
    reason,
    retryAfterSeconds: opts.retryAfterSeconds ?? null,
    ...(opts.epoch !== undefined ? { epoch: opts.epoch } : {}),
    ...(opts.scope !== undefined ? { scope: opts.scope } : {}),
  });
}

function makeStaleSessionError(opts: { epoch?: number; scope?: string } = {}): MockQueryError {
  return Object.assign(new Error('stale-session'), {
    staleSession: true as const,
    ...(opts.epoch !== undefined ? { epoch: opts.epoch } : {}),
    ...(opts.scope !== undefined ? { scope: opts.scope } : {}),
  });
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
  registered: null as RegisteredQuery | null,
  invalidateQueries: vi.fn(
    async (_opts?: { queryKey?: readonly unknown[]; exact?: boolean }): Promise<void> => {},
  ),
  cancelQueries: vi.fn(
    async (_opts?: { queryKey?: readonly unknown[]; exact?: boolean }): Promise<void> => {},
  ),
  removeQueries: vi.fn(
    (_opts?: { queryKey?: readonly unknown[]; exact?: boolean }): void => {},
  ),
  setQueryData: vi.fn((_queryKey: readonly unknown[], _updater: unknown): void => {}),
  history: {
    data: undefined as MeetingContextHistory | undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null as MockQueryError | null,
    refetch: vi.fn(async () => ({ isError: false, data: undefined, error: null })),
  } as MockQueryState<MeetingContextHistory>,
}));

const actionsMock = vi.hoisted(() => ({
  loadMeetingContextHistory: vi.fn(),
  appendContextHistoryItemToNotes: vi.fn(),
}));

const stubComponents = vi.hoisted(() => {
  const View = (_props: Record<string, unknown>): ReactNode => null;
  const Text = (_props: Record<string, unknown>): ReactNode => null;
  const Pressable = (_props: Record<string, unknown>): ReactNode => null;
  const Badge = (_props: Record<string, unknown>): ReactNode => null;
  const Banner = (_props: Record<string, unknown>): ReactNode => null;
  const Body = (_props: Record<string, unknown>): ReactNode => null;
  const ChoiceChip = (_props: Record<string, unknown>): ReactNode => null;
  const SecondaryButton = (_props: Record<string, unknown>): ReactNode => null;
  const SectionHeading = (_props: Record<string, unknown>): ReactNode => null;
  return {
    View,
    Text,
    Pressable,
    Badge,
    Banner,
    Body,
    ChoiceChip,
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
    useQueryClient: () => ({
      invalidateQueries: queryHarness.invalidateQueries,
      cancelQueries: queryHarness.cancelQueries,
      removeQueries: queryHarness.removeQueries,
      setQueryData: queryHarness.setQueryData,
    }),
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
      return queryHarness.history;
    },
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
  ChoiceChip: stubComponents.ChoiceChip,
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
  loadMeetingContextHistory: actionsMock.loadMeetingContextHistory,
  appendContextHistoryItemToNotes: actionsMock.appendContextHistoryItemToNotes,
}));

import {
  buildContextHistoryDecisionKeys,
  isFailClosedContextHistoryReason,
  isMatchingBoundUser,
  isStaleSessionQueryError,
  MeetingContextHistoryCard,
  type MeetingContextHistoryCardProps,
} from '../src/screens/meetings/MeetingContextHistoryCard.tsx';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const t = createTranslator('vi');

const SERVER_URL = 'https://api.example.test';
const OTHER_SERVER_URL = 'https://other.example.test';
const ORG_ALPHA = 'org-alpha';
const ORG_BETA = 'org-beta';
const USER_A = '00000000-0000-4000-8000-000000000101';
const USER_B = '00000000-0000-4000-8000-000000000102';
const MEETING_A = '00000000-0000-4000-8000-000000000201';
const MEETING_B = '00000000-0000-4000-8000-000000000202';
const PRIOR_MEETING_1 = '00000000-0000-4000-8000-000000000301';
const PRIOR_MEETING_2 = '00000000-0000-4000-8000-000000000302';
const PROJECT_1 = '00000000-0000-4000-8000-000000000401';
const PARTY_1 = '00000000-0000-4000-8000-000000000402';
const ITEM_1 = '00000000-0000-4000-8000-000000000501';

const SCOPE_PROJECT = {
  kind: 'project' as const,
  targetId: PROJECT_1,
  label: 'ERP Phase 1',
};

const SCOPE_PARTY = {
  kind: 'party' as const,
  targetId: PARTY_1,
  label: 'Cong ty ACME',
};

const ORG_MEMBERS: readonly OrgMemberSummary[] = [
  {
    userId: USER_A,
    displayName: 'Nguyen An',
    email: 'an@example.test',
    role: 'member',
  },
];

function makePriorMeeting(
  overrides: Partial<MeetingContextHistoryMeeting> = {},
): MeetingContextHistoryMeeting {
  return {
    meetingId: PRIOR_MEETING_1,
    title: 'Hop khoi dong ERP',
    startedAt: '2026-12-10T08:00:00.000Z',
    matchedScopes: [SCOPE_PROJECT],
    decisions: ['Chot pham vi kho truoc 20/12', 'Chot lich dao tao tuan sau'],
    openItems: [
      {
        id: ITEM_1,
        title: 'Gui danh sach tai khoan test',
        who: 'An',
        whoUserId: USER_A,
        when: '2026-12-18',
        whenDate: '2026-12-18',
        due: '2026-12-18',
        assigned: true,
        taskStatus: 'in_progress',
        assigneeSeat: 'PM',
        taskHidden: false,
      },
    ],
    ...overrides,
  };
}

function makeHistory(overrides: Partial<MeetingContextHistory> = {}): MeetingContextHistory {
  return {
    meetingId: MEETING_A,
    scopes: [SCOPE_PROJECT, SCOPE_PARTY],
    meetings: [
      makePriorMeeting(),
      makePriorMeeting({
        meetingId: PRIOR_MEETING_2,
        title: 'Hop voi khach hang ACME',
        startedAt: '2026-12-12T08:00:00.000Z',
        matchedScopes: [SCOPE_PARTY],
        decisions: ['Thong nhat bao gia dot 1'],
        openItems: [],
      }),
    ],
    hasMore: false,
    totalDecisions: 3,
    totalOpenItems: 1,
    ...overrides,
  };
}

function makeBaseProps(
  overrides: Partial<MeetingContextHistoryCardProps> = {},
): MeetingContextHistoryCardProps {
  return {
    meetingId: MEETING_A,
    serverUrl: SERVER_URL,
    orgSlug: ORG_ALPHA,
    userId: USER_A,
    role: 'member',
    locale: 'vi',
    isRecorder: true,
    orgMembers: ORG_MEMBERS,
    isReadOnly: false,
    hasLiveDetail: true,
    onOpenMeeting: vi.fn(),
    onScopeRevoked: vi.fn(),
    onMeetingNotFound: vi.fn(),
    ...overrides,
  };
}

function resetHookDriver() {
  for (const record of hookDriver.effects) {
    if (record && typeof record.cleanup === 'function') {
      record.cleanup();
    }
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
  hookDriver.dirty = false;
}

function unmountDriver() {
  for (let i = 0; i < hookDriver.effects.length; i += 1) {
    const record = hookDriver.effects[i];
    if (record && typeof record.cleanup === 'function') {
      record.cleanup();
    }
    hookDriver.effects[i] = undefined;
  }
}

function flushEffects() {
  const pending = hookDriver.pendingEffects.splice(0, hookDriver.pendingEffects.length);
  for (const item of pending) {
    const prev = hookDriver.effects[item.idx];
    if (prev && typeof prev.cleanup === 'function') {
      prev.cleanup();
    }
    const cleanup = item.effect();
    hookDriver.effects[item.idx] = { deps: item.deps, cleanup };
  }
}

function renderCardNullable(props: MeetingContextHistoryCardProps): ReactElement | null {
  let tree: ReactElement | null = null;
  for (let pass = 0; pass < 12; pass += 1) {
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.dirty = false;
    tree = MeetingContextHistoryCard(props);
    flushEffects();
    if (!hookDriver.dirty) {
      break;
    }
  }
  return tree;
}

function renderCard(props: MeetingContextHistoryCardProps): ReactElement {
  const tree = renderCardNullable(props);
  if (!tree) {
    throw new Error('Expected MeetingContextHistoryCard to render a non-null element');
  }
  return tree;
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

function findElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (node === null || node === undefined || typeof node === 'boolean') return out;
  if (typeof node === 'string' || typeof node === 'number') return out;
  if (Array.isArray(node)) {
    for (const child of node) {
      findElements(child, predicate, out);
    }
    return out;
  }
  if (isValidElement<Record<string, unknown>>(node)) {
    if (predicate(node)) {
      out.push(node);
    }
    if ('children' in node.props) {
      findElements(node.props.children as ReactNode, predicate, out);
    }
  }
  return out;
}

function collectText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(' ');
  if (isValidElement<Record<string, unknown>>(node)) {
    const parts: string[] = [];
    if (typeof node.props.label === 'string') {
      parts.push(node.props.label);
    }
    if ('children' in node.props) {
      const childText = collectText(node.props.children as ReactNode);
      if (childText) parts.push(childText);
    }
    return parts.join(' ');
  }
  return '';
}

function findButtonByA11y(
  tree: ReactNode,
  accessibilityLabel: string,
): ReactElement<Record<string, unknown>> {
  const matches = findElements(
    tree,
    (el) =>
      el.type === stubComponents.SecondaryButton &&
      el.props.accessibilityLabel === accessibilityLabel,
  );
  const first = matches[0];
  if (!first) {
    throw new Error(`Expected SecondaryButton with accessibilityLabel="${accessibilityLabel}"`);
  }
  return first;
}

function findButtonByLabel(
  tree: ReactNode,
  label: string,
): ReactElement<Record<string, unknown>> {
  const matches = findElements(
    tree,
    (el) => el.type === stubComponents.SecondaryButton && el.props.label === label,
  );
  const first = matches[0];
  if (!first) {
    throw new Error(`Expected SecondaryButton with label="${label}"`);
  }
  return first;
}

function findOpenMeetingPressable(
  tree: ReactNode,
  meetingTitle: string,
): ReactElement<Record<string, unknown>> {
  const expectedLabel = t('meetings.detail.contextHistory.openMeetingA11y', {
    title: meetingTitle,
  });
  const matches = findElements(
    tree,
    (el) =>
      el.type === stubComponents.Pressable && el.props.accessibilityLabel === expectedLabel,
  );
  const first = matches[0];
  if (!first) {
    throw new Error(`Expected Pressable with accessibilityLabel="${expectedLabel}"`);
  }
  return first;
}

function findPoliteBannerWrappers(
  tree: ReactNode,
): Array<ReactElement<Record<string, unknown>>> {
  return findElements(
    tree,
    (el) =>
      el.type === stubComponents.View &&
      el.props.accessibilityLiveRegion === 'polite' &&
      findElements(el, (child) => child.type === stubComponents.Banner).length > 0,
  );
}

function findAlertBannerWrappers(
  tree: ReactNode,
): Array<ReactElement<Record<string, unknown>>> {
  return findElements(
    tree,
    (el) =>
      el.type === stubComponents.View &&
      el.props.accessibilityRole === 'alert' &&
      el.props.accessibilityLiveRegion === 'assertive' &&
      findElements(el, (child) => child.type === stubComponents.Banner).length > 0,
  );
}

beforeEach(() => {
  resetHookDriver();
  runtimeHarness.epoch = 1;
  runtimeHarness.sessionState = {
    status: 'active',
    serverUrl: SERVER_URL,
    orgSlug: ORG_ALPHA,
  };
  runtimeHarness.boundUserId = USER_A;
  runtimeHarness.listeners.clear();
  runtimeHarness.reportKernelError.mockReset();
  runtimeHarness.clientFor.mockClear();

  queryHarness.registered = null;
  queryHarness.invalidateQueries.mockReset();
  queryHarness.invalidateQueries.mockResolvedValue(undefined);
  queryHarness.cancelQueries.mockReset();
  queryHarness.cancelQueries.mockResolvedValue(undefined);
  queryHarness.removeQueries.mockReset();
  queryHarness.setQueryData.mockReset();
  queryHarness.history = {
    data: makeHistory(),
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => ({ isError: false, data: undefined, error: null })),
  };

  actionsMock.loadMeetingContextHistory.mockReset();
  actionsMock.appendContextHistoryItemToNotes.mockReset();
});

afterEach(() => {
  resetHookDriver();
  runtimeHarness.listeners.clear();
});

describe('MeetingContextHistoryCard pure helpers (#10373)', () => {
  it('identifies stale-session sentinel errors and fail-closed query reasons', () => {
    expect(isStaleSessionQueryError(new Error('stale-session'))).toBe(true);
    expect(isStaleSessionQueryError(makeStaleSessionError())).toBe(true);
    expect(
      isStaleSessionQueryError(
        Object.assign(new Error('stale-session'), { reason: 'refused' as const }),
      ),
    ).toBe(false);
    expect(isStaleSessionQueryError(makeReasonError('refused'))).toBe(false);
    expect(isStaleSessionQueryError(null)).toBe(false);
    expect(isStaleSessionQueryError(undefined)).toBe(false);

    expect(isFailClosedContextHistoryReason('module-disabled')).toBe(true);
    expect(isFailClosedContextHistoryReason('auth')).toBe(true);
    expect(isFailClosedContextHistoryReason('not-found')).toBe(true);
    expect(isFailClosedContextHistoryReason('stale')).toBe(false);
    expect(isFailClosedContextHistoryReason('rate-limited')).toBe(false);
    expect(isFailClosedContextHistoryReason('refused')).toBe(false);
    expect(isFailClosedContextHistoryReason(null)).toBe(false);
    expect(isFailClosedContextHistoryReason(undefined)).toBe(false);
  });

  it('enforces strict user binding instead of fail-open null matching', () => {
    expect(isMatchingBoundUser(USER_A, USER_A)).toBe(true);
    expect(isMatchingBoundUser(null, USER_A)).toBe(false);
    expect(isMatchingBoundUser(USER_B, USER_A)).toBe(false);
    expect(isMatchingBoundUser(null, null)).toBe(false);
    expect(isMatchingBoundUser(USER_A, null)).toBe(false);
  });

  it('builds deterministic collision-free decision keys across reordering and duplicates', () => {
    const firstOrder = buildContextHistoryDecisionKeys(PRIOR_MEETING_1, [
      'Chot gia dot 1',
      '  Chot   lich   giao hang  ',
    ]);
    const reversedOrder = buildContextHistoryDecisionKeys(PRIOR_MEETING_1, [
      'Chot lich giao hang',
      'Chot gia dot 1',
    ]);
    expect(firstOrder[0]).toBe(reversedOrder[1]);
    expect(firstOrder[1]).toBe(reversedOrder[0]);

    const duplicatesAndLiteralSuffix = buildContextHistoryDecisionKeys(PRIOR_MEETING_1, [
      'Chot gia',
      'Chot gia',
      'Chot gia#2',
    ]);
    expect(new Set(duplicatesAndLiteralSuffix).size).toBe(3);
    expect(duplicatesAndLiteralSuffix[0]).not.toBe(duplicatesAndLiteralSuffix[1]);
    expect(duplicatesAndLiteralSuffix[1]).not.toBe(duplicatesAndLiteralSuffix[2]);
  });
});

describe('MeetingContextHistoryCard session.subscribe teardown and strict user binding (#10373)', () => {
  it.each([
    {
      label: 'sign-out',
      mutate: () => {
        runtimeHarness.sessionState = { status: 'signed-out', notice: null };
      },
    },
    {
      label: 'readOnly transition',
      mutate: () => {
        runtimeHarness.sessionState = {
          status: 'active',
          serverUrl: SERVER_URL,
          orgSlug: ORG_ALPHA,
          readOnly: true,
        };
      },
    },
    {
      label: 'org switch',
      mutate: () => {
        runtimeHarness.sessionState = {
          status: 'active',
          serverUrl: SERVER_URL,
          orgSlug: ORG_BETA,
        };
      },
    },
    {
      label: 'server switch',
      mutate: () => {
        runtimeHarness.sessionState = {
          status: 'active',
          serverUrl: OTHER_SERVER_URL,
          orgSlug: ORG_ALPHA,
        };
      },
    },
    {
      label: 'user switch',
      mutate: () => {
        runtimeHarness.boundUserId = USER_B;
      },
    },
    {
      label: 'strict null boundUserId when userId is set',
      mutate: () => {
        runtimeHarness.boundUserId = null;
      },
    },
    {
      label: 'meetingsCache.epoch() increment',
      mutate: () => {
        runtimeHarness.epoch += 1;
      },
    },
  ])(
    'wipes transient state and drops late append results on $label',
    async ({ mutate }) => {
      const props = makeBaseProps();
      let tree = renderCard(props);

      // Select a scope chip so selectedScope is non-null.
      const chips = findElements(tree, (el) => el.type === stubComponents.ChoiceChip);
      const projectChip = chips.find(
        (el) => typeof el.props.label === 'string' && el.props.label.includes('ERP Phase 1'),
      );
      if (!projectChip) throw new Error('Expected project filter chip');
      (projectChip.props.onPress as () => void)();
      tree = renderCard(props);
      const selectedChipsBefore = findElements(
        tree,
        (el) => el.type === stubComponents.ChoiceChip && el.props.selected === true,
      );
      expect(selectedChipsBefore.some((el) => String(el.props.label).includes('ERP Phase 1'))).toBe(
        true,
      );

      // Start an in-flight append on the first decision.
      const deferred = createDeferred<{
        ok: true;
        value: { meetingId: string; body: string; updatedAt: string; alreadyPresent: boolean };
      }>();
      actionsMock.appendContextHistoryItemToNotes.mockReturnValueOnce(deferred.promise);

      const addDecisionBtn = findButtonByA11y(
        tree,
        t('meetings.detail.contextHistory.addDecisionA11y', {
          text: 'Chot pham vi kho truoc 20/12',
        }),
      );
      (addDecisionBtn.props.onPress as () => void)();
      tree = renderCard(props);
      expect(
        findButtonByA11y(
          tree,
          t('meetings.detail.contextHistory.addDecisionA11y', {
            text: 'Chot pham vi kho truoc 20/12',
          }),
        ).props.busy,
      ).toBe(true);

      // Trigger session / tenant / epoch transition via session.subscribe.
      mutate();
      runtimeHarness.emitSessionChange();
      tree = renderCard(props);

      // Transient state (selectedScope, appendingKey) is cleared immediately.
      const allChip = findElements(
        tree,
        (el) =>
          el.type === stubComponents.ChoiceChip &&
          el.props.label === t('meetings.detail.contextHistory.filterAll'),
      )[0];
      expect(allChip?.props.selected).toBe(true);
      expect(
        findButtonByA11y(
          tree,
          t('meetings.detail.contextHistory.addDecisionA11y', {
            text: 'Chot pham vi kho truoc 20/12',
          }),
        ).props.busy,
      ).toBe(false);

      // Late resolution of the superseded append must not mutate cache or UI feedback.
      deferred.resolve({
        ok: true,
        value: {
          meetingId: MEETING_A,
          body: '- Chot pham vi kho truoc 20/12',
          updatedAt: '2026-12-19T10:00:00.000Z',
          alreadyPresent: false,
        },
      });
      await flushMicrotasks();
      tree = renderCard(props);

      expect(queryHarness.setQueryData).not.toHaveBeenCalled();
      expect(queryHarness.invalidateQueries).not.toHaveBeenCalled();
      expect(findElements(tree, (el) => el.type === stubComponents.Banner)).toHaveLength(0);
    },
  );

  it('rejects queryFn with stale-session when boundUserId is null for a non-null userId', async () => {
    runtimeHarness.boundUserId = null;
    const props = makeBaseProps({ userId: USER_A });
    renderCard(props);

    const registered = queryHarness.registered;
    if (!registered) throw new Error('Expected history query to be registered');
    const controller = new AbortController();

    await expect(registered.queryFn({ signal: controller.signal })).rejects.toThrow(
      'stale-session',
    );
    expect(actionsMock.loadMeetingContextHistory).not.toHaveBeenCalled();
  });

  it('invalidates active action sequence on unmount so late append results do nothing', async () => {
    const props = makeBaseProps();
    const tree = renderCard(props);

    const deferred = createDeferred<{
      ok: false;
      reason: 'auth';
    }>();
    actionsMock.appendContextHistoryItemToNotes.mockReturnValueOnce(deferred.promise);

    const btn = findButtonByA11y(
      tree,
      t('meetings.detail.contextHistory.addDecisionA11y', {
        text: 'Chot pham vi kho truoc 20/12',
      }),
    );
    (btn.props.onPress as () => void)();

    unmountDriver();

    deferred.resolve({ ok: false, reason: 'auth' });
    await flushMicrotasks();

    expect(props.onScopeRevoked).not.toHaveBeenCalled();
    expect(queryHarness.setQueryData).not.toHaveBeenCalled();
  });
});

describe('MeetingContextHistoryCard monotonic action lock across append and retry (#10373)', () => {
  it('blocks double-tap append and prevents stale A->B->A finally from unlocking newer append', async () => {
    const propsA = makeBaseProps({ meetingId: MEETING_A });
    let tree = renderCard(propsA);

    const deferred1 = createDeferred<{
      ok: true;
      value: { meetingId: string; body: string; updatedAt: string; alreadyPresent: boolean };
    }>();
    const deferred2 = createDeferred<{
      ok: true;
      value: { meetingId: string; body: string; updatedAt: string; alreadyPresent: boolean };
    }>();
    actionsMock.appendContextHistoryItemToNotes
      .mockReturnValueOnce(deferred1.promise)
      .mockReturnValueOnce(deferred2.promise);

    const dec1Label = t('meetings.detail.contextHistory.addDecisionA11y', {
      text: 'Chot pham vi kho truoc 20/12',
    });
    const dec2Label = t('meetings.detail.contextHistory.addDecisionA11y', {
      text: 'Chot lich dao tao tuan sau',
    });

    // Double-tap synchronously before re-render: second tap is ignored.
    const btn1 = findButtonByA11y(tree, dec1Label);
    (btn1.props.onPress as () => void)();
    (btn1.props.onPress as () => void)();
    expect(actionsMock.appendContextHistoryItemToNotes).toHaveBeenCalledTimes(1);

    // Leave A -> B -> A mid-request: scope reset bumps actionSeqRef and clears lock.
    renderCard(makeBaseProps({ meetingId: MEETING_B }));
    tree = renderCard(propsA);

    // Start newer append #2 on meeting A while #1 is still in flight.
    const btn2 = findButtonByA11y(tree, dec2Label);
    (btn2.props.onPress as () => void)();
    expect(actionsMock.appendContextHistoryItemToNotes).toHaveBeenCalledTimes(2);
    tree = renderCard(propsA);
    expect(findButtonByA11y(tree, dec2Label).props.busy).toBe(true);

    // Older append #1 settles first: its finally MUST NOT unlock #2 or overwrite cache.
    deferred1.resolve({
      ok: true,
      value: {
        meetingId: MEETING_A,
        body: '- STALE BODY FROM #1',
        updatedAt: '2026-12-19T09:00:00.000Z',
        alreadyPresent: false,
      },
    });
    await flushMicrotasks();
    tree = renderCard(propsA);

    expect(queryHarness.setQueryData).not.toHaveBeenCalled();
    expect(findButtonByA11y(tree, dec2Label).props.busy).toBe(true);

    // Attempting a 3rd append while #2 is still in flight must stay locked.
    (findButtonByA11y(tree, dec1Label).props.onPress as () => void)();
    expect(actionsMock.appendContextHistoryItemToNotes).toHaveBeenCalledTimes(2);

    // Now newer append #2 resolves cleanly.
    deferred2.resolve({
      ok: true,
      value: {
        meetingId: MEETING_A,
        body: '- Chot lich dao tao tuan sau',
        updatedAt: '2026-12-19T10:00:00.000Z',
        alreadyPresent: false,
      },
    });
    await flushMicrotasks();
    tree = renderCard(propsA);

    expect(queryHarness.setQueryData).toHaveBeenCalledTimes(1);
    expect(queryHarness.setQueryData).toHaveBeenCalledWith(
      ['meetings', 'notes', SERVER_URL, ORG_ALPHA, USER_A, MEETING_A],
      {
        meetingId: MEETING_A,
        body: '- Chot lich dao tao tuan sau',
        updatedAt: '2026-12-19T10:00:00.000Z',
      },
    );
    expect(collectText(tree)).toContain(t('meetings.detail.contextHistory.addedToNotes'));
  });

  it('locks retry button against double-tap and isolates A->B->A stale retry unlocks', async () => {
    const scopeA = `${SERVER_URL}:${ORG_ALPHA}:${USER_A}:${MEETING_A}`;
    const refetch1 = createDeferred<{ isError: boolean; data: undefined; error: null }>();
    const refetch2 = createDeferred<{ isError: boolean; data: undefined; error: null }>();
    const refetchMock = vi
      .fn()
      .mockReturnValueOnce(refetch1.promise)
      .mockReturnValueOnce(refetch2.promise);

    queryHarness.history = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: makeReasonError('refused', { epoch: 1, scope: scopeA }),
      refetch: refetchMock,
    };

    const propsA = makeBaseProps({ meetingId: MEETING_A });
    let tree = renderCard(propsA);

    const retryBtn1 = findButtonByLabel(tree, t('meetings.detail.series.retry'));
    (retryBtn1.props.onPress as () => void)();
    (retryBtn1.props.onPress as () => void)();
    expect(refetchMock).toHaveBeenCalledTimes(1);

    tree = renderCard(propsA);
    expect(findButtonByLabel(tree, t('meetings.detail.series.retry')).props.busy).toBe(true);
    expect(findButtonByLabel(tree, t('meetings.detail.series.retry')).props.disabled).toBe(true);

    // Leave A -> B -> A and trigger retry #2.
    renderCard(makeBaseProps({ meetingId: MEETING_B }));
    tree = renderCard(propsA);
    const retryBtn2 = findButtonByLabel(tree, t('meetings.detail.series.retry'));
    (retryBtn2.props.onPress as () => void)();
    expect(refetchMock).toHaveBeenCalledTimes(2);
    tree = renderCard(propsA);
    expect(findButtonByLabel(tree, t('meetings.detail.series.retry')).props.busy).toBe(true);

    // Stale retry #1 finishes first: must NOT clear retry #2's busy lock.
    refetch1.resolve({ isError: true, data: undefined, error: null });
    await flushMicrotasks();
    tree = renderCard(propsA);
    expect(findButtonByLabel(tree, t('meetings.detail.series.retry')).props.busy).toBe(true);

    // Attempting a 3rd retry while #2 is in flight must stay blocked.
    (findButtonByLabel(tree, t('meetings.detail.series.retry')).props.onPress as () => void)();
    expect(refetchMock).toHaveBeenCalledTimes(2);

    // Retry #2 resolves and unlocks cleanly.
    refetch2.resolve({ isError: false, data: undefined, error: null });
    await flushMicrotasks();
    tree = renderCard(propsA);
    expect(findButtonByLabel(tree, t('meetings.detail.series.retry')).props.busy).toBe(false);
  });

  it('formats rate-limited append errors with Math.ceil and handles unexpected rejections safely', async () => {
    const props = makeBaseProps();
    let tree = renderCard(props);

    const dec1Label = t('meetings.detail.contextHistory.addDecisionA11y', {
      text: 'Chot pham vi kho truoc 20/12',
    });
    const dec2Label = t('meetings.detail.contextHistory.addDecisionA11y', {
      text: 'Chot lich dao tao tuan sau',
    });

    actionsMock.appendContextHistoryItemToNotes.mockResolvedValueOnce({
      ok: false,
      reason: 'rate-limited',
      retryAfterSeconds: 4.2,
    });
    (findButtonByA11y(tree, dec1Label).props.onPress as () => void)();
    await flushMicrotasks();
    tree = renderCard(props);
    expect(collectText(tree)).toContain(
      t('meetings.detail.error.rateLimitedWait', { seconds: '5' }),
    );

    actionsMock.appendContextHistoryItemToNotes.mockRejectedValueOnce(new Error('boom'));
    (findButtonByA11y(tree, dec2Label).props.onPress as () => void)();
    await flushMicrotasks();
    tree = renderCard(props);
    expect(findAlertBannerWrappers(tree).length).toBe(2);
  });
});

describe('MeetingContextHistoryCard query error recovery, stale-session, and fenced callbacks (#10373)', () => {
  it('renders localized danger banner with Math.ceil wait and Retry button for non-404/non-auth errors', () => {
    const scopeA = `${SERVER_URL}:${ORG_ALPHA}:${USER_A}:${MEETING_A}`;
    queryHarness.history = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: makeReasonError('rate-limited', {
        retryAfterSeconds: 2.1,
        epoch: 1,
        scope: scopeA,
      }),
      refetch: vi.fn(async () => ({ isError: false, data: undefined, error: null })),
    };

    const props = makeBaseProps();
    const tree = renderCard(props);

    expect(props.onScopeRevoked).not.toHaveBeenCalled();
    expect(props.onMeetingNotFound).not.toHaveBeenCalled();

    const banners = findElements(tree, (el) => el.type === stubComponents.Banner);
    expect(banners).toHaveLength(1);
    expect(banners[0]?.props.tone).toBe('danger');
    expect(collectText(banners[0])).toContain(
      t('meetings.detail.error.rateLimitedWait', { seconds: '3' }),
    );
    expect(findAlertBannerWrappers(tree)).toHaveLength(1);
    expect(findButtonByLabel(tree, t('meetings.detail.series.retry'))).toBeDefined();
  });

  it('stabilizes onScopeRevoked/onMeetingNotFound via refs and fences callbacks to active tenant epoch', () => {
    const scopeA = `${SERVER_URL}:${ORG_ALPHA}:${USER_A}:${MEETING_A}`;
    const revokedErr = makeReasonError('auth', { epoch: 1, scope: scopeA });
    queryHarness.history = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: revokedErr,
      refetch: vi.fn(async () => ({ isError: false, data: undefined, error: null })),
    };

    const onScopeRevoked1 = vi.fn();
    const onScopeRevoked2 = vi.fn();
    const onMeetingNotFound = vi.fn();

    // Fail-closed render returns null and calls onScopeRevoked once.
    expect(
      renderCardNullable(
        makeBaseProps({ onScopeRevoked: onScopeRevoked1, onMeetingNotFound }),
      ),
    ).toBeNull();
    expect(onScopeRevoked1).toHaveBeenCalledTimes(1);

    // Passing a new inline callback reference for the same error object must NOT re-fire.
    expect(
      renderCardNullable(
        makeBaseProps({ onScopeRevoked: onScopeRevoked2, onMeetingNotFound }),
      ),
    ).toBeNull();
    expect(onScopeRevoked1).toHaveBeenCalledTimes(1);
    expect(onScopeRevoked2).toHaveBeenCalledTimes(0);

    // Stale-epoch not-found error must NOT fire onMeetingNotFound.
    runtimeHarness.epoch = 2;
    queryHarness.history = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: makeReasonError('not-found', { epoch: 1, scope: scopeA }),
      refetch: vi.fn(async () => ({ isError: false, data: undefined, error: null })),
    };
    expect(
      renderCardNullable(
        makeBaseProps({ onScopeRevoked: onScopeRevoked2, onMeetingNotFound }),
      ),
    ).toBeNull();
    expect(onMeetingNotFound).not.toHaveBeenCalled();

    // Active-epoch not-found error fires onMeetingNotFound once.
    queryHarness.history = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: makeReasonError('not-found', { epoch: 2, scope: scopeA }),
      refetch: vi.fn(async () => ({ isError: false, data: undefined, error: null })),
    };
    expect(
      renderCardNullable(
        makeBaseProps({ onScopeRevoked: onScopeRevoked2, onMeetingNotFound }),
      ),
    ).toBeNull();
    expect(onMeetingNotFound).toHaveBeenCalledTimes(1);
  });

  it('recovers cleanly from transient stale-session without showing a spurious red banner or looping', async () => {
    const scopeA = `${SERVER_URL}:${ORG_ALPHA}:${USER_A}:${MEETING_A}`;
    const staleErr = makeStaleSessionError({ epoch: 1, scope: scopeA });
    const refetchMock = vi.fn(async () => ({ isError: false, data: undefined, error: null }));

    // Case 1: boundUserId is temporarily null when stale-session arrives -> no banner, no refetch yet.
    runtimeHarness.boundUserId = null;
    queryHarness.history = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: staleErr,
      refetch: refetchMock,
    };

    const props = makeBaseProps();
    expect(renderCardNullable(props)).toBeNull();
    expect(refetchMock).not.toHaveBeenCalled();
    expect(props.onScopeRevoked).not.toHaveBeenCalled();
    expect(props.onMeetingNotFound).not.toHaveBeenCalled();

    // Session hydrates boundUserId -> session.subscribe triggers exactly ONE recovery refetch.
    runtimeHarness.boundUserId = USER_A;
    runtimeHarness.emitSessionChange();
    expect(refetchMock).toHaveBeenCalledTimes(1);

    // Repeating emitSessionChange with the same stale error does NOT trigger a retry loop.
    runtimeHarness.emitSessionChange();
    expect(refetchMock).toHaveBeenCalledTimes(1);

    // Case 2: mid-flight epoch bump produces a new stale-session error while session is already valid
    // -> useEffect auto-recovers ONCE immediately without waiting for another session event.
    const staleErr2 = makeStaleSessionError({ epoch: 1, scope: scopeA });
    runtimeHarness.epoch = 2;
    queryHarness.history = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: staleErr2,
      refetch: refetchMock,
    };
    expect(renderCardNullable(props)).toBeNull();
    expect(refetchMock).toHaveBeenCalledTimes(2);
    expect(renderCardNullable(props)).toBeNull();
    expect(refetchMock).toHaveBeenCalledTimes(2);
  });

  it('suppresses queryFn onKernelError when session switched tenant mid-flight', async () => {
    const props = makeBaseProps();
    renderCard(props);

    const registered = queryHarness.registered;
    if (!registered) throw new Error('Expected registered query');

    actionsMock.loadMeetingContextHistory.mockImplementationOnce(
      async (deps: { onKernelError?: (err: unknown) => void }) => {
        runtimeHarness.sessionState = {
          status: 'active',
          serverUrl: SERVER_URL,
          orgSlug: ORG_BETA,
        };
        deps.onKernelError?.(new Error('401'));
        return { ok: false, reason: 'auth' };
      },
    );

    const controller = new AbortController();
    await expect(registered.queryFn({ signal: controller.signal })).rejects.toThrow(
      'stale-session',
    );
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
  });
});

describe('MeetingContextHistoryCard decision keys, busy-disabled navigation, a11y, and hygiene (#10373)', () => {
  it('keeps addedKeys and feedback aligned to decision content when decisions reorder or duplicate', async () => {
    queryHarness.history = {
      data: makeHistory({
        meetings: [
          makePriorMeeting({
            decisions: ['Quyet dinh A', 'Quyet dinh B', 'Quyet dinh A'],
            openItems: [],
          }),
        ],
      }),
      isPending: false,
      isFetching: false,
      isError: false,
      error: null,
      refetch: vi.fn(async () => ({ isError: false, data: undefined, error: null })),
    };

    const props = makeBaseProps();
    let tree = renderCard(props);

    const aLabel = t('meetings.detail.contextHistory.addDecisionA11y', { text: 'Quyet dinh A' });
    const bLabel = t('meetings.detail.contextHistory.addDecisionA11y', { text: 'Quyet dinh B' });

    // Two duplicate "Quyet dinh A" buttons exist initially.
    const initialAButtons = findElements(
      tree,
      (el) => el.type === stubComponents.SecondaryButton && el.props.accessibilityLabel === aLabel,
    );
    expect(initialAButtons).toHaveLength(2);

    actionsMock.appendContextHistoryItemToNotes.mockResolvedValueOnce({
      ok: true,
      value: {
        meetingId: MEETING_A,
        body: '- Quyet dinh A',
        updatedAt: '2026-12-19T10:00:00.000Z',
        alreadyPresent: false,
      },
    });
    const firstAButton = initialAButtons[0];
    if (!firstAButton) throw new Error('Expected first duplicate A button');
    (firstAButton.props.onPress as () => void)();
    await flushMicrotasks();
    tree = renderCard(props);

    // Only the first occurrence of "Quyet dinh A" was marked added; the duplicate occurrence and B remain actionable.
    expect(
      findElements(
        tree,
        (el) =>
          el.type === stubComponents.SecondaryButton && el.props.accessibilityLabel === aLabel,
      ),
    ).toHaveLength(1);
    expect(
      findElements(
        tree,
        (el) =>
          el.type === stubComponents.SecondaryButton && el.props.accessibilityLabel === bLabel,
      ),
    ).toHaveLength(1);

    // Refetch reorders decisions: "Quyet dinh B" moves to index 0, "Quyet dinh A" moves to index 1.
    queryHarness.history = {
      ...queryHarness.history,
      data: makeHistory({
        meetings: [
          makePriorMeeting({
            decisions: ['Quyet dinh B', 'Quyet dinh A'],
            openItems: [],
          }),
        ],
      }),
    };
    tree = renderCard(props);

    // "Quyet dinh B" MUST stay actionable and NOT inherit "Quyet dinh A"'s added state.
    expect(
      findElements(
        tree,
        (el) =>
          el.type === stubComponents.SecondaryButton && el.props.accessibilityLabel === bLabel,
      ),
    ).toHaveLength(1);
    // "Quyet dinh A" (occurrence #1) stays marked added with its polite feedback banner.
    expect(
      findElements(
        tree,
        (el) =>
          el.type === stubComponents.SecondaryButton && el.props.accessibilityLabel === aLabel,
      ),
    ).toHaveLength(0);
    expect(findPoliteBannerWrappers(tree)).toHaveLength(1);
  });

  it('disables onOpenMeeting Pressable while an append is in flight and re-enables after completion', async () => {
    const onOpenMeeting = vi.fn();
    const props = makeBaseProps({ onOpenMeeting });
    let tree = renderCard(props);

    // Before append: enabled and navigates.
    const openBefore = findOpenMeetingPressable(tree, 'Hop khoi dong ERP');
    expect(openBefore.props.disabled).toBe(false);
    expect(openBefore.props.accessibilityState).toEqual({ disabled: false });
    (openBefore.props.onPress as () => void)();
    expect(onOpenMeeting).toHaveBeenCalledWith(PRIOR_MEETING_1);
    onOpenMeeting.mockClear();

    // Start in-flight append on open item.
    const deferred = createDeferred<{
      ok: true;
      value: { meetingId: string; body: string; updatedAt: string; alreadyPresent: boolean };
    }>();
    actionsMock.appendContextHistoryItemToNotes.mockReturnValueOnce(deferred.promise);

    const openItemBtn = findButtonByA11y(
      tree,
      t('meetings.detail.contextHistory.addOpenItemA11y', {
        title: 'Gui danh sach tai khoan test',
      }),
    );
    (openItemBtn.props.onPress as () => void)();
    tree = renderCard(props);

    const openWhileBusy = findOpenMeetingPressable(tree, 'Hop khoi dong ERP');
    expect(openWhileBusy.props.disabled).toBe(true);
    expect(openWhileBusy.props.accessibilityState).toEqual({ disabled: true });
    (openWhileBusy.props.onPress as () => void)();
    expect(onOpenMeeting).not.toHaveBeenCalled();

    // Finish append -> Pressable re-enables and open-item feedback banner uses polite live region.
    deferred.resolve({
      ok: true,
      value: {
        meetingId: MEETING_A,
        body: '- Gui danh sach tai khoan test (Nguyen An)',
        updatedAt: '2026-12-19T10:05:00.000Z',
        alreadyPresent: true,
      },
    });
    await flushMicrotasks();
    tree = renderCard(props);

    const openAfter = findOpenMeetingPressable(tree, 'Hop khoi dong ERP');
    expect(openAfter.props.disabled).toBe(false);
    (openAfter.props.onPress as () => void)();
    expect(onOpenMeeting).toHaveBeenCalledWith(PRIOR_MEETING_1);

    const politeWrappers = findPoliteBannerWrappers(tree);
    expect(politeWrappers).toHaveLength(1);
    expect(collectText(politeWrappers[0])).toContain(
      t('meetings.detail.contextHistory.alreadyInNotes'),
    );
  });

  it('preserves mobile source hygiene, a11y markers, Vy-only rule, and zero render-phase ref writes', () => {
    const sourcePath = join(
      MOBILE_ROOT,
      'src/screens/meetings/MeetingContextHistoryCard.tsx',
    );
    const text = readFileSync(sourcePath, 'utf8');

    expect(text.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(text).not.toMatch(/[\u2014\u2013]/);
    expect(text).not.toMatch(/@ludy\/kernel-contract/);
    expect(text).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
    expect(text).not.toMatch(/\bHỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/);
    expect(text).toMatch(/accessibilityRole/);
    expect(text).toMatch(/accessibilityLabel/);
    expect(text).toMatch(/accessibilityLiveRegion="polite"/);
    expect(text).toMatch(/isSameTenantSessionEpoch/);
    expect(text).toMatch(/minHeight:\s*48/);

    // Verify no render-phase ref writes directly at component top-level (2-space indentation).
    expect(text).not.toMatch(/^\s{2}[a-zA-Z0-9_]+Ref\.current\s*=/m);
  });
});
