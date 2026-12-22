// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for MeetingContextHistoryCard hardening (#11492):
// 1. Strict non-null/non-blank userId binding and disabled query / fail-closed render.
// 2. TanStack Query cancelQueries + removeQueries purge across scope/org/user/epoch/revocation/unmount.
// 3. Hermes-safe Unicode hygiene for titles, scopes, decisions, open items, assignees, a11y labels, and keys.
// 4. Fenced & double-tap guarded onOpenMeeting, invalid-date/count guards, and prototype-safe record lookups.
// 5. Assertive alert a11y for danger banners, polite live region for info banners, and busy-disabled ChoiceChips.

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
  opts: { retryAfterSeconds?: number | null; epoch?: number; scope?: string } = {},
): MockQueryError {
  return Object.assign(new Error(reason), {
    reason,
    retryAfterSeconds: opts.retryAfterSeconds ?? null,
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
  formatContextHistoryDate,
  isMatchingBoundUser,
  MeetingContextHistoryCard,
  toSafeNonNegativeInt,
  type MeetingContextHistoryCardProps,
} from '../src/screens/meetings/MeetingContextHistoryCard.tsx';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const t = createTranslator('vi');

const SERVER_URL = 'https://api.example.test';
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

describe('MeetingContextHistoryCard strict userId binding (#11492)', () => {
  it('fails closed in isMatchingBoundUser for null, blank, or mismatched users', () => {
    expect(isMatchingBoundUser(null, null)).toBe(false);
    expect(isMatchingBoundUser('', '')).toBe(false);
    expect(isMatchingBoundUser('   ', '   ')).toBe(false);
    expect(isMatchingBoundUser(USER_A, null)).toBe(false);
    expect(isMatchingBoundUser(null, USER_A)).toBe(false);
    expect(isMatchingBoundUser(USER_B, USER_A)).toBe(false);
    expect(isMatchingBoundUser(USER_A, USER_A)).toBe(true);
  });

  it('disables historyQuery, purges cache, returns null, and rejects queryFn when userId is null', async () => {
    runtimeHarness.boundUserId = null;
    const props = makeBaseProps({ userId: null });
    const tree = renderCardNullable(props);

    expect(tree).toBeNull();
    expect(queryHarness.registered?.enabled).toBe(false);
    const unboundKey = ['meetings', 'context-history', SERVER_URL, ORG_ALPHA, '', MEETING_A];
    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({
      queryKey: unboundKey,
      exact: true,
    });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: unboundKey,
      exact: true,
    });

    const controller = new AbortController();
    await expect(
      queryHarness.registered?.queryFn({ signal: controller.signal }),
    ).rejects.toThrow('stale-session');
    expect(actionsMock.loadMeetingContextHistory).not.toHaveBeenCalled();
  });
});

describe('MeetingContextHistoryCard TanStack Query cache purge (#11492)', () => {
  const keyA = ['meetings', 'context-history', SERVER_URL, ORG_ALPHA, USER_A, MEETING_A];

  it('cancels and removes previous scope historyQueryKey on org, user, or meeting change', () => {
    const propsA = makeBaseProps();
    renderCard(propsA);
    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();

    renderCard(makeBaseProps({ orgSlug: ORG_BETA }));
    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({ queryKey: keyA, exact: true });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({ queryKey: keyA, exact: true });

    const keyBeta = ['meetings', 'context-history', SERVER_URL, ORG_BETA, USER_A, MEETING_A];
    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();

    renderCard(makeBaseProps({ orgSlug: ORG_BETA, userId: USER_B }));
    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({ queryKey: keyBeta, exact: true });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({ queryKey: keyBeta, exact: true });

    const keyUserB = ['meetings', 'context-history', SERVER_URL, ORG_BETA, USER_B, MEETING_A];
    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();

    renderCard(makeBaseProps({ orgSlug: ORG_BETA, userId: USER_B, meetingId: MEETING_B }));
    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({ queryKey: keyUserB, exact: true });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({ queryKey: keyUserB, exact: true });
  });

  it.each([
    {
      label: 'sign-out',
      mutate: () => {
        runtimeHarness.sessionState = { status: 'signed-out', notice: null };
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
      label: 'user switch',
      mutate: () => {
        runtimeHarness.boundUserId = USER_B;
      },
    },
    {
      label: 'epoch bump',
      mutate: () => {
        runtimeHarness.epoch += 1;
      },
    },
  ])('cancels and removes historyQueryKey on session.subscribe $label', ({ mutate }) => {
    renderCard(makeBaseProps());
    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();

    mutate();
    runtimeHarness.emitSessionChange();

    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({ queryKey: keyA, exact: true });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({ queryKey: keyA, exact: true });
  });

  it.each(['module-disabled', 'auth', 'not-found'] as const)(
    'cancels and removes historyQueryKey on query-level %s revocation',
    (reason) => {
      const scopeA = `${SERVER_URL}:${ORG_ALPHA}:${USER_A}:${MEETING_A}`;
      queryHarness.history = {
        data: undefined,
        isPending: false,
        isFetching: false,
        isError: true,
        error: makeReasonError(reason, { epoch: 1, scope: scopeA }),
        refetch: vi.fn(async () => ({ isError: false, data: undefined, error: null })),
      };

      const props = makeBaseProps();
      expect(renderCardNullable(props)).toBeNull();
      expect(queryHarness.cancelQueries).toHaveBeenCalledWith({ queryKey: keyA, exact: true });
      expect(queryHarness.removeQueries).toHaveBeenCalledWith({ queryKey: keyA, exact: true });
      if (reason === 'not-found') {
        expect(props.onMeetingNotFound).toHaveBeenCalledTimes(1);
      } else {
        expect(props.onScopeRevoked).toHaveBeenCalledTimes(1);
      }
    },
  );

  it.each(['module-disabled', 'auth', 'not-found'] as const)(
    'cancels and removes historyQueryKey on append-level %s failure',
    async (reason) => {
      const props = makeBaseProps();
      const tree = renderCard(props);
      queryHarness.cancelQueries.mockClear();
      queryHarness.removeQueries.mockClear();

      actionsMock.appendContextHistoryItemToNotes.mockResolvedValueOnce({
        ok: false,
        reason,
      });

      const addLabel = t('meetings.detail.contextHistory.addDecisionA11y', {
        text: 'Chot pham vi kho truoc 20/12',
      });
      const btn = findElements(
        tree,
        (el) => el.type === stubComponents.SecondaryButton && el.props.accessibilityLabel === addLabel,
      )[0];
      if (!btn) throw new Error('Expected add decision button');
      (btn.props.onPress as () => void)();
      await flushMicrotasks();

      expect(queryHarness.cancelQueries).toHaveBeenCalledWith({ queryKey: keyA, exact: true });
      expect(queryHarness.removeQueries).toHaveBeenCalledWith({ queryKey: keyA, exact: true });
      if (reason === 'not-found') {
        expect(props.onMeetingNotFound).toHaveBeenCalledTimes(1);
      } else {
        expect(props.onScopeRevoked).toHaveBeenCalledTimes(1);
      }
    },
  );

  it('cancels and removes latest historyQueryKey on unmount even if cancelQueries throws', () => {
    renderCard(makeBaseProps());
    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();
    queryHarness.cancelQueries.mockImplementationOnce(() => {
      throw new Error('cancel-boom');
    });

    expect(() => unmountDriver()).not.toThrow();
    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({ queryKey: keyA, exact: true });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({ queryKey: keyA, exact: true });
  });
});

describe('MeetingContextHistoryCard Hermes Unicode hygiene (#11492)', () => {
  it('normalizes NFD/NFC and strips BiDi/invisible/control/lone-surrogate chars in decision keys', () => {
    const nfdTainted = 'Quye\u0302\u0301t \u202E\u200B\u0007\uD800đi\u0323nh';
    const nfcClean = 'Quyết định';
    const keys = buildContextHistoryDecisionKeys(`\u202E${PRIOR_MEETING_1}\u200B`, [
      nfdTainted,
      nfcClean,
    ]);

    expect(keys[0]).toBe(`dec:${PRIOR_MEETING_1}:${nfcClean}#1`);
    expect(keys[1]).toBe(`dec:${PRIOR_MEETING_1}:${nfcClean}#2`);
  });

  it('sanitizes title, scopes, decisions, items, assignee, and a11y labels and skips invisible-only decisions', async () => {
    const taintedScopeProject = {
      kind: 'project' as const,
      targetId: PROJECT_1,
      label: '\u202EERP\u200B Phase \u00071\uFEFF',
    };
    const invisibleScopeParty = {
      kind: 'party' as const,
      targetId: PARTY_1,
      label: '\u202E\u200B\u0007\uD800',
    };

    queryHarness.history = {
      data: makeHistory({
        scopes: [taintedScopeProject, invisibleScopeParty],
        meetings: [
          makePriorMeeting({
            title: '\u202EHop\u200B ERP\u0007\uD800',
            matchedScopes: [taintedScopeProject, invisibleScopeParty],
            decisions: ['\u202EQuye\u0302\u0301t\u200B dinh\u0007', '\u202E\u200B\u0007'],
            openItems: [
              {
                id: ITEM_1,
                title: '\u202EGia\u0301m sa\u0301t\u200B kho\u0007',
                who: '\u202EAn\u200B',
                whoUserId: USER_A,
                when: '2026-12-18',
                whenDate: '2026-12-18',
                due: '2026-12-18',
                assigned: true,
                taskStatus: 'in_progress',
                assigneeSeat: null,
                taskHidden: false,
              },
            ],
          }),
        ],
      }),
      isPending: false,
      isFetching: false,
      isError: false,
      error: null,
      refetch: vi.fn(async () => ({ isError: false, data: undefined, error: null })),
    };

    const props = makeBaseProps({
      orgMembers: [
        {
          userId: USER_A,
          displayName: '\u202ENguyen\u200B An\u0007',
          email: 'an@example.test',
          role: 'member',
        },
      ],
    });
    const tree = renderCard(props);

    const hasTaintedChar = (value: string): boolean =>
      value.includes('\u202E') ||
      value.includes('\u200B') ||
      value.includes('\u0007') ||
      value.includes('\uFEFF') ||
      value.includes('\uD800');

    const renderedText = collectText(tree);
    expect(hasTaintedChar(renderedText)).toBe(false);
    expect(renderedText).toContain('Hop ERP');
    expect(renderedText).toContain('ERP Phase 1');
    expect(renderedText).toContain('Quyết dinh');
    expect(renderedText).toContain('Giám sát kho');
    expect(renderedText).toContain('Nguyen An');

    // Invisible-only scope label falls back cleanly to kind label without trailing ": ".
    const partyBadges = findElements(
      tree,
      (el) =>
        el.type === stubComponents.Badge &&
        el.props.label === t('meetings.detail.contextHistory.scopeKind.party'),
    );
    expect(partyBadges).toHaveLength(1);

    // Invisible-only decision produces no append button (only 1 decision button + 1 open item button).
    const buttons = findElements(tree, (el) => el.type === stubComponents.SecondaryButton);
    expect(buttons).toHaveLength(2);
    for (const btn of buttons) {
      expect(hasTaintedChar(String(btn.props.accessibilityLabel))).toBe(false);
    }

    // Open-meeting Pressable a11y label is also sanitized.
    const openPressables = findElements(tree, (el) => el.type === stubComponents.Pressable);
    expect(openPressables).toHaveLength(1);
    expect(openPressables[0]?.props.accessibilityLabel).toBe(
      t('meetings.detail.contextHistory.openMeetingA11y', { title: 'Hop ERP' }),
    );

    // Appending the sanitized decision passes clean text to appendContextHistoryItemToNotes.
    actionsMock.appendContextHistoryItemToNotes.mockResolvedValueOnce({
      ok: true,
      value: {
        meetingId: MEETING_A,
        body: '- Quyết dinh',
        updatedAt: '2026-12-19T10:00:00.000Z',
        alreadyPresent: false,
      },
    });
    const firstBtn = buttons[0];
    if (!firstBtn) throw new Error('Expected first append button');
    (firstBtn.props.onPress as () => void)();
    await flushMicrotasks();
    expect(actionsMock.appendContextHistoryItemToNotes).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        line: '- Quyết dinh',
      }),
    );
  });
});

describe('MeetingContextHistoryCard fenced open-meeting, safe dates/counts, and prototype-safe lookups (#11492)', () => {
  it('fences onOpenMeeting on active tenant session and blocks rapid double-taps', async () => {
    const onOpenMeeting = vi.fn();
    const props = makeBaseProps({ onOpenMeeting });
    let tree = renderCard(props);

    const openLabel = t('meetings.detail.contextHistory.openMeetingA11y', {
      title: 'Hop khoi dong ERP',
    });
    const pressable = findElements(
      tree,
      (el) => el.type === stubComponents.Pressable && el.props.accessibilityLabel === openLabel,
    )[0];
    if (!pressable) throw new Error('Expected open meeting Pressable');

    // Synchronous rapid double-tap invokes onOpenMeeting once.
    (pressable.props.onPress as () => void)();
    (pressable.props.onPress as () => void)();
    expect(onOpenMeeting).toHaveBeenCalledTimes(1);
    expect(onOpenMeeting).toHaveBeenCalledWith(PRIOR_MEETING_1);

    // After microtask flush, legitimate subsequent tap works again.
    await flushMicrotasks();
    (pressable.props.onPress as () => void)();
    expect(onOpenMeeting).toHaveBeenCalledTimes(2);

    // Async Promise-returning onOpenMeeting stays locked until settlement.
    await flushMicrotasks();
    const navDeferred = createDeferred<void>();
    onOpenMeeting.mockReturnValueOnce(navDeferred.promise);
    (pressable.props.onPress as () => void)();
    await flushMicrotasks();
    (pressable.props.onPress as () => void)();
    expect(onOpenMeeting).toHaveBeenCalledTimes(3);
    navDeferred.resolve(undefined);
    await flushMicrotasks();

    // Tenant session becomes inactive (org switch) -> Pressable disabled and handler drops call.
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER_URL,
      orgSlug: ORG_BETA,
    };
    tree = renderCard(props);
    const fencedPressable = findElements(
      tree,
      (el) => el.type === stubComponents.Pressable && el.props.accessibilityLabel === openLabel,
    )[0];
    if (!fencedPressable) throw new Error('Expected fenced open meeting Pressable');
    expect(fencedPressable.props.disabled).toBe(true);
    expect(fencedPressable.props.accessibilityState).toEqual({ disabled: true });
    (fencedPressable.props.onPress as () => void)();
    expect(onOpenMeeting).toHaveBeenCalledTimes(3);
  });

  it('guards invalid dates and non-finite counts safely without rendering Invalid Date', () => {
    expect(formatContextHistoryDate('not-a-date', 'vi')).toBe('');
    expect(formatContextHistoryDate('Invalid Date', 'vi')).toBe('');
    expect(formatContextHistoryDate('2026-02-31', 'vi')).toBe('');
    expect(formatContextHistoryDate('2026-02-31T08:00:00.000Z', 'vi')).toBe('');
    expect(formatContextHistoryDate('2026-99-99', 'en')).toBe('');
    expect(formatContextHistoryDate('', 'vi')).toBe('');
    expect(formatContextHistoryDate(null, 'vi')).toBe('');
    expect(formatContextHistoryDate(undefined, 'vi')).toBe('');
    expect(formatContextHistoryDate(12345, 'vi')).toBe('');
    expect(formatContextHistoryDate('2026-12-18', 'vi')).toBe('18/12/2026');
    expect(formatContextHistoryDate('\u202E2026-12-18\u200B', 'en')).toBe('2026-12-18');

    expect(toSafeNonNegativeInt(Number.NaN)).toBe(0);
    expect(toSafeNonNegativeInt(Number.POSITIVE_INFINITY)).toBe(0);
    expect(toSafeNonNegativeInt(-4)).toBe(0);
    expect(toSafeNonNegativeInt('3')).toBe(0);
    expect(toSafeNonNegativeInt(3.8)).toBe(3);

    queryHarness.history = {
      data: makeHistory({
        meetings: [
          makePriorMeeting({
            startedAt: 'not-a-valid-date',
            openItems: [
              {
                id: ITEM_1,
                title: 'Kiem tra ho so',
                who: 'An',
                whoUserId: USER_A,
                when: '2026-02-31',
                whenDate: '2026-02-31',
                due: '2026-02-31',
                assigned: true,
                taskStatus: 'todo',
                assigneeSeat: null,
                taskHidden: false,
              },
            ],
          }),
        ],
      }),
      isPending: false,
      isFetching: false,
      isError: false,
      error: null,
      refetch: vi.fn(async () => ({ isError: false, data: undefined, error: null })),
    };

    const tree = renderCard(makeBaseProps());
    const text = collectText(tree);
    expect(text).not.toContain('Invalid Date');
    expect(text).not.toContain('not-a-valid-date');
    expect(text).not.toContain('31/02/2026');
  });

  it('handles prototype-property keys safely in addedKeys and itemFeedback', async () => {
    queryHarness.history = {
      data: makeHistory({
        meetings: [
          makePriorMeeting({
            meetingId: PRIOR_MEETING_1,
            decisions: ['toString', '__proto__', 'constructor'],
            openItems: [
              {
                id: '__proto__',
                title: 'constructor',
                who: 'An',
                whoUserId: USER_A,
                when: null,
                whenDate: null,
                due: null,
                assigned: false,
                taskStatus: null,
                assigneeSeat: null,
                taskHidden: false,
              },
            ],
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

    // No spurious banners or hidden buttons from Object.prototype collisions.
    expect(findElements(tree, (el) => el.type === stubComponents.Banner)).toHaveLength(0);
    const addButtons = findElements(tree, (el) => el.type === stubComponents.SecondaryButton);
    expect(addButtons).toHaveLength(4);

    actionsMock.appendContextHistoryItemToNotes.mockResolvedValueOnce({
      ok: true,
      value: {
        meetingId: MEETING_A,
        body: '- __proto__',
        updatedAt: '2026-12-19T10:00:00.000Z',
        alreadyPresent: false,
      },
    });

    const protoBtn = addButtons.find(
      (btn) =>
        btn.props.accessibilityLabel ===
        t('meetings.detail.contextHistory.addDecisionA11y', { text: '__proto__' }),
    );
    if (!protoBtn) throw new Error('Expected __proto__ decision button');
    (protoBtn.props.onPress as () => void)();
    await flushMicrotasks();
    tree = renderCard(props);

    expect(findElements(tree, (el) => el.type === stubComponents.SecondaryButton)).toHaveLength(3);
    expect(collectText(tree)).toContain(t('meetings.detail.contextHistory.addedToNotes'));
  });
});

describe('MeetingContextHistoryCard alert a11y and busy ChoiceChip gating (#11492)', () => {
  it('uses assertive alert for danger banners, polite for info banners, and disables ChoiceChips while busy', async () => {
    const props = makeBaseProps();
    let tree = renderCard(props);

    // ChoiceChips are enabled before append.
    const chipsBefore = findElements(tree, (el) => el.type === stubComponents.ChoiceChip);
    expect(chipsBefore.length).toBeGreaterThan(1);
    for (const chip of chipsBefore) {
      expect(chip.props.disabled).toBe(false);
    }

    // Start in-flight append on open item -> ChoiceChips become disabled and ignore presses.
    const deferred = createDeferred<{ ok: false; reason: 'refused' }>();
    actionsMock.appendContextHistoryItemToNotes.mockReturnValueOnce(deferred.promise);

    const openItemBtn = findElements(
      tree,
      (el) =>
        el.type === stubComponents.SecondaryButton &&
        el.props.accessibilityLabel ===
          t('meetings.detail.contextHistory.addOpenItemA11y', {
            title: 'Gui danh sach tai khoan test',
          }),
    )[0];
    if (!openItemBtn) throw new Error('Expected open item button');
    (openItemBtn.props.onPress as () => void)();
    tree = renderCard(props);

    const chipsBusy = findElements(tree, (el) => el.type === stubComponents.ChoiceChip);
    for (const chip of chipsBusy) {
      expect(chip.props.disabled).toBe(true);
    }
    const projectChipBusy = chipsBusy.find(
      (chip) => typeof chip.props.label === 'string' && chip.props.label.includes('ERP Phase 1'),
    );
    if (!projectChipBusy) throw new Error('Expected busy project ChoiceChip');
    (projectChipBusy.props.onPress as () => void)();
    tree = renderCard(props);
    const selectedWhileBusy = findElements(
      tree,
      (el) => el.type === stubComponents.ChoiceChip && el.props.selected === true,
    );
    expect(selectedWhileBusy[0]?.props.label).toBe(
      t('meetings.detail.contextHistory.filterAll'),
    );

    // Resolve with danger error -> assertive alert wrapper + Banner alert props, chips re-enable.
    deferred.resolve({ ok: false, reason: 'refused' });
    await flushMicrotasks();
    tree = renderCard(props);

    for (const chip of findElements(tree, (el) => el.type === stubComponents.ChoiceChip)) {
      expect(chip.props.disabled).toBe(false);
    }
    const alertWrappers = findElements(
      tree,
      (el) =>
        el.type === stubComponents.View &&
        el.props.accessibilityRole === 'alert' &&
        el.props.accessibilityLiveRegion === 'assertive',
    );
    expect(alertWrappers).toHaveLength(1);
    const dangerBanners = findElements(
      alertWrappers[0],
      (el) =>
        el.type === stubComponents.Banner &&
        el.props.tone === 'danger' &&
        el.props.accessibilityRole === 'alert' &&
        el.props.accessibilityLiveRegion === 'assertive',
    );
    expect(dangerBanners).toHaveLength(1);

    // Resolve a decision append with info -> polite wrapper (not alert).
    actionsMock.appendContextHistoryItemToNotes.mockResolvedValueOnce({
      ok: true,
      value: {
        meetingId: MEETING_A,
        body: '- Chot pham vi kho truoc 20/12',
        updatedAt: '2026-12-19T10:00:00.000Z',
        alreadyPresent: false,
      },
    });
    const decisionBtn = findElements(
      tree,
      (el) =>
        el.type === stubComponents.SecondaryButton &&
        el.props.accessibilityLabel ===
          t('meetings.detail.contextHistory.addDecisionA11y', {
            text: 'Chot pham vi kho truoc 20/12',
          }),
    )[0];
    if (!decisionBtn) throw new Error('Expected decision append button');
    (decisionBtn.props.onPress as () => void)();
    await flushMicrotasks();
    tree = renderCard(props);

    const politeWrappers = findElements(
      tree,
      (el) =>
        el.type === stubComponents.View &&
        el.props.accessibilityLiveRegion === 'polite' &&
        el.props.accessibilityRole === undefined,
    );
    expect(politeWrappers).toHaveLength(1);
  });

  it('keeps zero Hermes-forbidden regex tokens and zero em/en dashes across source and tests', () => {
    const forbiddenTokens = ['\\' + 'p{', '\\' + 'P{', '(?' + '<=', '(?' + '<!'];
    const files = [
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingContextHistoryCard.tsx'),
      join(MOBILE_ROOT, 'test/meeting-context-history-card.test.ts'),
      join(MOBILE_ROOT, 'test/meeting-context-history-card-hardening.test.ts'),
    ];
    for (const filePath of files) {
      const content = readFileSync(filePath, 'utf8');
      expect(content.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
      expect(content).not.toMatch(/[\u2014\u2013]/);
      for (const token of forbiddenTokens) {
        expect(content.includes(token)).toBe(false);
      }
    }
  });
});
