// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for Mobile MeetingBriefCard (#11316):
// 1. Strict meetingId normalization (trim + lowercase) and non-empty trimmed userId binding.
// 2. QueryReasonError epoch + scope attachment, stale-session ignoring, and full error-effect fencing.
// 3. TanStack Query cache purging (brief-facts & brief-status) on revocation, read-only, scope change, and session invalidation.
// 4. Recoverable transient factsQuery.error and statusQuery.error alerts with synchronous-ref-locked Retry button.
// 5. Ref-synced live guards (eligible, aiEnabled, isReadOnly, accessRevoked, vyAnswer) across async boundaries.
// 6. Hermes-safe Unicode sanitization of rendered text and share title/message (zero BiDi/control/lone-surrogate leakage).
// 7. Accessibility live regions / alert roles and FactNumberPill accessible labels.
// 8. Static Hermes regex guard (zero Unicode property escapes or lookbehinds) and guardrail checks.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClient } from '@tanstack/react-query';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { SharePort } from '../src/platform/share.ts';
import type { MeetingActionFailureReason } from '../src/screens/meetings/actions.ts';
import {
  hasLoneSurrogate,
  hasStrippedDisplayChar,
} from '../src/screens/meetings/hermes-unicode.ts';
import {
  meetingBriefPageFactsKey,
  type MeetingBriefAnswer,
  type MeetingBriefFacts,
  type MeetingBriefStatus,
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

interface QueryFilterArg {
  queryKey?: readonly unknown[];
  exact?: boolean;
  predicate?: (query: { queryKey: readonly unknown[] }) => boolean;
}

type MockQueryError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
  epoch?: number;
  scope?: string;
  staleSession?: true;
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

function makeQueryState<T>(): MockQueryState<T> {
  return {
    data: undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => undefined),
  };
}

function makeScopedError(
  reason: MeetingActionFailureReason,
  options: { retryAfterSeconds?: number | null; epoch?: number; scope?: string } = {},
): MockQueryError {
  return Object.assign(new Error(reason), {
    reason,
    retryAfterSeconds: options.retryAfterSeconds ?? null,
    epoch: options.epoch,
    scope: options.scope,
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

const queryHarness = vi.hoisted(() => {
  const removeQueries = vi.fn((_arg?: QueryFilterArg) => undefined);
  const cancelQueries = vi.fn(async (_arg?: QueryFilterArg) => undefined);
  const qc = {
    removeQueries,
    cancelQueries,
  } as unknown as QueryClient;
  return {
    qc,
    removeQueries,
    cancelQueries,
    registered: new Map<string, RegisteredQuery>(),
    facts: {
      data: undefined as MeetingBriefFacts | undefined,
      isPending: false,
      isFetching: false,
      isError: false,
      error: null as MockQueryError | null,
      refetch: vi.fn(async () => undefined),
    } as MockQueryState<MeetingBriefFacts>,
    status: {
      data: undefined as MeetingBriefStatus | undefined,
      isPending: false,
      isFetching: false,
      isError: false,
      error: null as MockQueryError | null,
      refetch: vi.fn(async () => undefined),
    } as MockQueryState<MeetingBriefStatus>,
  };
});

const actionsMock = vi.hoisted(() => ({
  loadMeetingBriefFacts: vi.fn(),
  loadMeetingBriefStatus: vi.fn(),
  writeMeetingBrief: vi.fn(),
}));

const stubComponents = vi.hoisted(() => {
  const View = (_props: Record<string, unknown>): ReactNode => null;
  const Text = (_props: Record<string, unknown>): ReactNode => null;
  const ActivityIndicator = (_props: Record<string, unknown>): ReactNode => null;
  const Badge = (_props: Record<string, unknown>): ReactNode => null;
  const Banner = (_props: Record<string, unknown>): ReactNode => null;
  const Body = (_props: Record<string, unknown>): ReactNode => null;
  const LinkButton = (_props: Record<string, unknown>): ReactNode => null;
  const SecondaryButton = (_props: Record<string, unknown>): ReactNode => null;
  const SectionHeading = (_props: Record<string, unknown>): ReactNode => null;
  return {
    View,
    Text,
    ActivityIndicator,
    Badge,
    Banner,
    Body,
    LinkButton,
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
    useQueryClient: () => queryHarness.qc,
    useQuery: (options: {
      queryKey: readonly unknown[];
      queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
      enabled?: boolean;
    }) => {
      const bucket = typeof options.queryKey[1] === 'string' ? options.queryKey[1] : 'unknown';
      queryHarness.registered.set(bucket, {
        queryKey: options.queryKey,
        queryFn: options.queryFn,
        enabled: options.enabled !== false,
      });
      switch (bucket) {
        case 'brief-facts':
          return queryHarness.facts;
        case 'brief-status':
          return queryHarness.status;
        default:
          return makeQueryState();
      }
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
  LinkButton: stubComponents.LinkButton,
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
  loadMeetingBriefFacts: actionsMock.loadMeetingBriefFacts,
  loadMeetingBriefStatus: actionsMock.loadMeetingBriefStatus,
  writeMeetingBrief: actionsMock.writeMeetingBrief,
}));

import {
  buildBriefQueryKey,
  createBriefQueryPurgeFilter,
  FactNumberPill,
  isStaleBriefSessionError,
  isStrictlyBoundBriefUser,
  MeetingBriefCard,
  normalizeBriefMeetingId,
  sanitizeBriefMultiline,
  sanitizeBriefPrepShareText,
  sanitizeBriefSingleLine,
  UNBOUND_BRIEF_USER_KEY,
  type MeetingBriefCardProps,
  type QueryReasonError,
} from '../src/screens/meetings/MeetingBriefCard.tsx';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const t = createTranslator('vi');

const SERVER_URL = 'https://api.example.test';
const ORG_ALPHA = 'org-alpha';
const ORG_BETA = 'org-beta';
const USER_A = '00000000-0000-4000-8000-000000000101';
const USER_B = '00000000-0000-4000-8000-000000000102';
const MEETING_A = '00000000-0000-4000-8000-000000000201';
const MEETING_B = '00000000-0000-4000-8000-000000000202';
const MEETING_PREV = '00000000-0000-4000-8000-000000000200';

function scopeKey(
  serverUrl: string,
  orgSlug: string,
  userId: string,
  meetingId: string,
): string {
  return `${serverUrl}\0${orgSlug}\0${userId.trim()}\0${meetingId.trim().toLowerCase()}`;
}

function makeFacts(over: Partial<MeetingBriefFacts> = {}): MeetingBriefFacts {
  return {
    previous: {
      meetingId: MEETING_PREV,
      title: 'Hop chot ke hoach tuan truoc',
      startedAt: '2026-11-10T02:00:00Z',
    },
    decisions: ['Chot gia uu dai 10% cho don hang Q4'],
    items: [
      {
        id: '00000000-0000-4000-8000-000000000210',
        title: 'Gui hop dong mau truoc thu Sau',
        who: 'Lan',
        whoUserId: null,
        assigneeSeat: null,
        when: 'thu Sau',
        whenDate: '2026-11-20',
        assigned: false,
        taskStatus: null,
        due: null,
      },
    ],
    customer: { partyId: '00000000-0000-4000-8000-000000000301', name: 'Cong ty Minh Anh' },
    deals: [],
    supplier: null,
    receivable: null,
    sign: null,
    empty: false,
    ...over,
  };
}

function makeStatus(over: Partial<MeetingBriefStatus> = {}): MeetingBriefStatus {
  return {
    enabled: true,
    reason: null,
    estimate: {
      inputTokens: 400,
      outputTokens: 120,
      cost: '1500',
    },
    ...over,
  };
}

function makeWrittenAnswer(
  facts: MeetingBriefFacts,
  sentences: MeetingBriefAnswer['sentences'] = [
    { text: 'Buoi truoc da chot gia uu dai 10% cho don Q4.', facts: [1] },
  ],
): MeetingBriefAnswer {
  return {
    state: 'written',
    errorCode: null,
    sentences,
    dropped: 0,
    factsKey: meetingBriefPageFactsKey(facts),
  };
}

function makeSharePort(over: Partial<SharePort> = {}): SharePort {
  return {
    copyText: vi.fn(async () => true),
    shareText: vi.fn(async () => 'shared' as const),
    ...over,
  };
}

function makeBaseProps(over: Partial<MeetingBriefCardProps> = {}): MeetingBriefCardProps {
  return {
    meetingId: MEETING_A,
    meetingTitle: 'Hop giao ban Q4',
    serverUrl: SERVER_URL,
    orgSlug: ORG_ALPHA,
    userId: USER_A,
    role: 'member',
    locale: 'vi',
    aiEnabled: true,
    orgMembers: [],
    isReadOnly: false,
    hasLiveDetail: true,
    accessRevoked: false,
    sharePort: makeSharePort(),
    onOpenMeeting: vi.fn(),
    onScopeRevoked: vi.fn(),
    onMeetingNotFound: vi.fn(),
    ...over,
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

function renderCardNullable(props: MeetingBriefCardProps): ReactElement | null {
  let tree: ReactElement | null = null;
  for (let pass = 0; pass < 12; pass += 1) {
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.dirty = false;
    tree = MeetingBriefCard(props);
    flushEffects();
    if (!hookDriver.dirty) {
      break;
    }
  }
  return tree;
}

function renderCard(props: MeetingBriefCardProps): ReactElement {
  const tree = renderCardNullable(props);
  if (!tree) {
    throw new Error('Expected MeetingBriefCard to render non-null tree');
  }
  return tree;
}

function findAllElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (node === null || node === undefined || typeof node === 'boolean') return out;
  if (typeof node === 'string' || typeof node === 'number') return out;
  if (Array.isArray(node)) {
    for (const child of node) {
      findAllElements(child, predicate, out);
    }
    return out;
  }
  if (isValidElement(node)) {
    const el = node as ReactElement<Record<string, unknown>>;
    if (predicate(el)) {
      out.push(el);
    }
    if ('children' in el.props) {
      findAllElements(el.props['children'] as ReactNode, predicate, out);
    }
  }
  return out;
}

function findSecondaryButtons(
  node: ReactNode,
  label: string,
): Array<ReactElement<Record<string, unknown>>> {
  return findAllElements(
    node,
    (el) => el.type === stubComponents.SecondaryButton && el.props['label'] === label,
  );
}

function pressButton(node: ReactNode, label: string, index = 0): void {
  const btn = findSecondaryButtons(node, label)[index];
  if (!btn) {
    throw new Error(`Expected SecondaryButton with label "${label}" at index ${index}`);
  }
  const onPress = btn.props['onPress'];
  if (typeof onPress !== 'function') {
    throw new Error(`SecondaryButton "${label}" has no onPress handler`);
  }
  (onPress as () => void)();
}

function collectText(node: ReactNode): string[] {
  if (node === null || node === undefined || typeof node === 'boolean') return [];
  if (typeof node === 'string' || typeof node === 'number') return [String(node)];
  if (Array.isArray(node)) {
    return node.flatMap((child) => collectText(child));
  }
  if (isValidElement(node)) {
    const el = node as ReactElement<Record<string, unknown>>;
    const parts: string[] = [];
    if (typeof el.props['label'] === 'string') {
      parts.push(el.props['label']);
    }
    if ('children' in el.props) {
      parts.push(...collectText(el.props['children'] as ReactNode));
    }
    return parts;
  }
  return [];
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

describe('MeetingBriefCard hardening (#11316)', () => {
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

    queryHarness.registered.clear();
    queryHarness.removeQueries.mockReset();
    queryHarness.cancelQueries.mockReset();
    queryHarness.facts = makeQueryState<MeetingBriefFacts>();
    queryHarness.status = makeQueryState<MeetingBriefStatus>();

    actionsMock.loadMeetingBriefFacts.mockReset();
    actionsMock.loadMeetingBriefStatus.mockReset();
    actionsMock.writeMeetingBrief.mockReset();
  });

  afterEach(() => {
    resetHookDriver();
  });

  describe('1. Strict meetingId normalization and non-empty trimmed userId binding', () => {
    it('normalizes meetingId (trim + lowercase) and enforces non-empty trimmed userId in query keys and enabled gates', () => {
      expect(normalizeBriefMeetingId('  00000000-0000-4000-8000-ABCDEF000201  ')).toBe(
        '00000000-0000-4000-8000-abcdef000201',
      );
      expect(normalizeBriefMeetingId('   ')).toBe('');
      expect(isStrictlyBoundBriefUser(USER_A, USER_A)).toBe(true);
      expect(isStrictlyBoundBriefUser(` ${USER_A} `, USER_A)).toBe(true);
      expect(isStrictlyBoundBriefUser('   ', '   ')).toBe(false);
      expect(isStrictlyBoundBriefUser(null, USER_A)).toBe(false);
      expect(isStrictlyBoundBriefUser(USER_B, USER_A)).toBe(false);

      expect(
        buildBriefQueryKey('brief-facts', {
          serverUrl: SERVER_URL,
          orgSlug: ORG_ALPHA,
          userId: '   ',
          meetingId: `  ${MEETING_A.toUpperCase()}  `,
        }),
      ).toEqual(['meetings', 'brief-facts', SERVER_URL, ORG_ALPHA, UNBOUND_BRIEF_USER_KEY, MEETING_A]);

      // Whitespace-only userId disables both queries even if boundUserId is whitespace.
      runtimeHarness.boundUserId = '   ';
      renderCardNullable(makeBaseProps({ userId: '   ', meetingId: ` ${MEETING_A.toUpperCase()} ` }));
      expect(queryHarness.registered.get('brief-facts')?.enabled).toBe(false);
      expect(queryHarness.registered.get('brief-status')?.enabled).toBe(false);
      expect(queryHarness.registered.get('brief-facts')?.queryKey).toEqual([
        'meetings',
        'brief-facts',
        SERVER_URL,
        ORG_ALPHA,
        UNBOUND_BRIEF_USER_KEY,
        MEETING_A,
      ]);

      // Valid trimmed userId + uppercase meetingId normalizes key and enables query once bound.
      resetHookDriver();
      runtimeHarness.boundUserId = USER_A;
      queryHarness.facts.data = makeFacts();
      renderCard(makeBaseProps({ userId: ` ${USER_A} `, meetingId: `  ${MEETING_A.toUpperCase()} ` }));
      expect(queryHarness.registered.get('brief-facts')?.enabled).toBe(true);
      expect(queryHarness.registered.get('brief-status')?.enabled).toBe(true);
      expect(queryHarness.registered.get('brief-facts')?.queryKey).toEqual([
        'meetings',
        'brief-facts',
        SERVER_URL,
        ORG_ALPHA,
        USER_A,
        MEETING_A,
      ]);
      expect(queryHarness.registered.get('brief-status')?.queryKey).toEqual([
        'meetings',
        'brief-status',
        SERVER_URL,
        ORG_ALPHA,
        USER_A,
        MEETING_A,
      ]);
    });

    it('re-enables queries once session.boundUserId() binds via session.subscribe', () => {
      runtimeHarness.boundUserId = null;
      const props = makeBaseProps();
      renderCardNullable(props);
      expect(queryHarness.registered.get('brief-facts')?.enabled).toBe(false);

      runtimeHarness.boundUserId = USER_A;
      runtimeHarness.emitSessionChange();
      renderCardNullable(props);
      expect(queryHarness.registered.get('brief-facts')?.enabled).toBe(true);
    });
  });

  describe('2. QueryReasonError epoch/scope attachment and error-effect fencing', () => {
    it('attaches epoch and scope to thrown errors in factsQuery and statusQuery', async () => {
      const facts = makeFacts();
      queryHarness.facts.data = facts;
      runtimeHarness.epoch = 7;

      const props = makeBaseProps({ meetingId: ` ${MEETING_A.toUpperCase()} ` });
      renderCard(props);

      const expectedScope = scopeKey(SERVER_URL, ORG_ALPHA, USER_A, MEETING_A);
      actionsMock.loadMeetingBriefFacts.mockResolvedValueOnce({
        ok: false,
        reason: 'rate-limited',
        retryAfterSeconds: 18,
      });
      actionsMock.loadMeetingBriefStatus.mockResolvedValueOnce({
        ok: false,
        reason: 'auth',
      });

      const ac = new AbortController();
      let factsErr: QueryReasonError | undefined;
      try {
        await queryHarness.registered.get('brief-facts')!.queryFn({ signal: ac.signal });
      } catch (err) {
        factsErr = err as QueryReasonError;
      }
      expect(factsErr?.reason).toBe('rate-limited');
      expect(factsErr?.retryAfterSeconds).toBe(18);
      expect(factsErr?.epoch).toBe(7);
      expect(factsErr?.scope).toBe(expectedScope);

      let statusErr: QueryReasonError | undefined;
      try {
        await queryHarness.registered.get('brief-status')!.queryFn({ signal: ac.signal });
      } catch (err) {
        statusErr = err as QueryReasonError;
      }
      expect(statusErr?.reason).toBe('auth');
      expect(statusErr?.epoch).toBe(7);
      expect(statusErr?.scope).toBe(expectedScope);
    });

    it('fences stale-scope, stale-epoch, stale-session, read-only, and revoked errors from firing onScopeRevoked or onMeetingNotFound', () => {
      const onScopeRevoked = vi.fn();
      const onMeetingNotFound = vi.fn();
      const props = makeBaseProps({ onScopeRevoked, onMeetingNotFound });
      queryHarness.facts.data = makeFacts();

      // 1. Stale meeting scope (MEETING_B error while active on MEETING_A) -> ignored.
      queryHarness.facts.error = makeScopedError('auth', {
        epoch: 1,
        scope: scopeKey(SERVER_URL, ORG_ALPHA, USER_A, MEETING_B),
      });
      queryHarness.status.error = makeScopedError('not-found', {
        epoch: 1,
        scope: scopeKey(SERVER_URL, ORG_ALPHA, USER_A, MEETING_B),
      });
      renderCard(props);
      expect(onScopeRevoked).not.toHaveBeenCalled();
      expect(onMeetingNotFound).not.toHaveBeenCalled();

      // 2. Stale epoch (epoch 1 error while active epoch is 2) -> ignored.
      runtimeHarness.epoch = 2;
      queryHarness.facts.error = makeScopedError('module-disabled', {
        epoch: 1,
        scope: scopeKey(SERVER_URL, ORG_ALPHA, USER_A, MEETING_A),
      });
      queryHarness.status.error = makeScopedError('not-found', {
        epoch: 1,
        scope: scopeKey(SERVER_URL, ORG_ALPHA, USER_A, MEETING_A),
      });
      renderCard(props);
      expect(onScopeRevoked).not.toHaveBeenCalled();
      expect(onMeetingNotFound).not.toHaveBeenCalled();

      // 3. stale-session error -> ignored.
      const staleErr = Object.assign(new Error('stale-session'), { staleSession: true as const });
      expect(isStaleBriefSessionError(staleErr)).toBe(true);
      queryHarness.facts.error = staleErr;
      queryHarness.status.error = staleErr;
      renderCard(props);
      expect(onScopeRevoked).not.toHaveBeenCalled();
      expect(onMeetingNotFound).not.toHaveBeenCalled();

      // 4. Matching scope + epoch while isReadOnly or accessRevoked -> fenced.
      const activeScope = scopeKey(SERVER_URL, ORG_ALPHA, USER_A, MEETING_A);
      queryHarness.facts.error = makeScopedError('auth', { epoch: 2, scope: activeScope });
      queryHarness.status.error = makeScopedError('not-found', { epoch: 2, scope: activeScope });
      renderCardNullable(makeBaseProps({ onScopeRevoked, onMeetingNotFound, isReadOnly: true }));
      renderCardNullable(makeBaseProps({ onScopeRevoked, onMeetingNotFound, accessRevoked: true }));
      expect(onScopeRevoked).not.toHaveBeenCalled();
      expect(onMeetingNotFound).not.toHaveBeenCalled();

      // 5. Matching scope + epoch while active & eligible -> fires once each.
      renderCard(props);
      expect(onScopeRevoked).toHaveBeenCalledTimes(1);
      expect(onMeetingNotFound).toHaveBeenCalledTimes(1);
    });
  });

  describe('3. TanStack Query cache purging on revocation, read-only, scope change, and session invalidation', () => {
    it('purges matching brief-facts and brief-status queries accurately in a real QueryClient', () => {
      const realQc = new QueryClient();
      const keyAlphaM1Facts = buildBriefQueryKey('brief-facts', {
        serverUrl: SERVER_URL,
        orgSlug: ORG_ALPHA,
        userId: USER_A,
        meetingId: MEETING_A,
      });
      const keyAlphaM1Status = buildBriefQueryKey('brief-status', {
        serverUrl: SERVER_URL,
        orgSlug: ORG_ALPHA,
        userId: USER_A,
        meetingId: MEETING_A,
      });
      const keyAlphaM2Facts = buildBriefQueryKey('brief-facts', {
        serverUrl: SERVER_URL,
        orgSlug: ORG_ALPHA,
        userId: USER_A,
        meetingId: MEETING_B,
      });
      const keyBetaM1Facts = buildBriefQueryKey('brief-facts', {
        serverUrl: SERVER_URL,
        orgSlug: ORG_BETA,
        userId: USER_A,
        meetingId: MEETING_A,
      });

      realQc.setQueryData(keyAlphaM1Facts, makeFacts());
      realQc.setQueryData(keyAlphaM1Status, makeStatus());
      realQc.setQueryData(keyAlphaM2Facts, makeFacts());
      realQc.setQueryData(keyBetaM1Facts, makeFacts());

      // Meeting-scoped purge removes only MEETING_A in ORG_ALPHA, leaving MEETING_B and ORG_BETA intact.
      realQc.removeQueries(
        createBriefQueryPurgeFilter('brief-facts', {
          serverUrl: SERVER_URL,
          orgSlug: ORG_ALPHA,
          meetingId: MEETING_A.toUpperCase(),
        }),
      );
      realQc.removeQueries(
        createBriefQueryPurgeFilter('brief-status', {
          serverUrl: SERVER_URL,
          orgSlug: ORG_ALPHA,
          meetingId: MEETING_A.toUpperCase(),
        }),
      );
      expect(realQc.getQueryData(keyAlphaM1Facts)).toBeUndefined();
      expect(realQc.getQueryData(keyAlphaM1Status)).toBeUndefined();
      expect(realQc.getQueryData(keyAlphaM2Facts)).toBeDefined();
      expect(realQc.getQueryData(keyBetaM1Facts)).toBeDefined();

      // Org-scoped purge removes remaining ORG_ALPHA entries while keeping ORG_BETA untouched.
      realQc.removeQueries(
        createBriefQueryPurgeFilter('brief-facts', {
          serverUrl: SERVER_URL,
          orgSlug: ORG_ALPHA,
        }),
      );
      expect(realQc.getQueryData(keyAlphaM2Facts)).toBeUndefined();
      expect(realQc.getQueryData(keyBetaM1Facts)).toBeDefined();
    });

    it('calls queryClient.removeQueries on accessRevoked, isReadOnly, scope change, and session.subscribe invalidation', () => {
      queryHarness.facts.data = makeFacts();
      const baseProps = makeBaseProps();
      renderCard(baseProps);
      queryHarness.removeQueries.mockClear();

      // 1. accessRevoked -> purges org-scoped brief-facts and brief-status.
      renderCardNullable(makeBaseProps({ accessRevoked: true }));
      const revokedBuckets = queryHarness.removeQueries.mock.calls.map(
        (call) => call[0]?.queryKey?.[1],
      );
      expect(revokedBuckets).toContain('brief-facts');
      expect(revokedBuckets).toContain('brief-status');

      // 2. isReadOnly -> purges meeting-scoped brief-facts and brief-status.
      resetHookDriver();
      queryHarness.removeQueries.mockClear();
      renderCard(baseProps);
      queryHarness.removeQueries.mockClear();
      renderCard(makeBaseProps({ isReadOnly: true }));
      const roBuckets = queryHarness.removeQueries.mock.calls.map((call) => call[0]?.queryKey?.[1]);
      expect(roBuckets).toContain('brief-facts');
      expect(roBuckets).toContain('brief-status');

      // 3. Scope change (meeting switch) -> purges previous meeting brief-facts and brief-status.
      resetHookDriver();
      renderCard(baseProps);
      queryHarness.removeQueries.mockClear();
      renderCard(makeBaseProps({ meetingId: MEETING_B }));
      const scopeBuckets = queryHarness.removeQueries.mock.calls.map(
        (call) => call[0]?.queryKey?.[1],
      );
      expect(scopeBuckets).toContain('brief-facts');
      expect(scopeBuckets).toContain('brief-status');

      // 4. session.subscribe epoch bump -> purges org-scoped brief-facts and brief-status.
      queryHarness.removeQueries.mockClear();
      runtimeHarness.epoch = 5;
      runtimeHarness.emitSessionChange();
      const epochBuckets = queryHarness.removeQueries.mock.calls.map(
        (call) => call[0]?.queryKey?.[1],
      );
      expect(epochBuckets).toContain('brief-facts');
      expect(epochBuckets).toContain('brief-status');
    });
  });

  describe('4. Recoverable transient factsQuery.error and statusQuery.error UI with locked Retry', () => {
    it('surfaces transient factsQuery.error with accessible alert and double-tap-locked Retry instead of returning null', async () => {
      const activeScope = scopeKey(SERVER_URL, ORG_ALPHA, USER_A, MEETING_A);
      const refetchDeferred = createDeferred<void>();
      queryHarness.facts.data = undefined;
      queryHarness.facts.isError = true;
      queryHarness.facts.error = makeScopedError('rate-limited', {
        retryAfterSeconds: 25,
        epoch: 1,
        scope: activeScope,
      });
      queryHarness.facts.refetch.mockImplementation(() => refetchDeferred.promise);

      const props = makeBaseProps();
      let tree = renderCard(props);

      expect(collectText(tree)).toContain(
        t('meetings.detail.error.rateLimitedWait', { seconds: '25' }),
      );
      const alertContainers = findAllElements(
        tree,
        (el) =>
          el.type === stubComponents.View &&
          el.props['accessibilityRole'] === 'alert' &&
          el.props['accessibilityLiveRegion'] === 'polite',
      );
      expect(alertContainers.length).toBeGreaterThan(0);

      // Synchronous double-tap lock: pressing Retry twice fires refetch exactly once.
      pressButton(tree, t('meetings.prep.retry'));
      pressButton(tree, t('meetings.prep.retry'));
      expect(queryHarness.facts.refetch).toHaveBeenCalledTimes(1);

      tree = renderCard(props);
      const retryBtn = findSecondaryButtons(tree, t('meetings.prep.retry'))[0];
      expect(retryBtn?.props['busy']).toBe(true);
      expect(retryBtn?.props['disabled']).toBe(true);

      refetchDeferred.resolve();
      await flushMicrotasks();
      tree = renderCard(props);
      expect(findSecondaryButtons(tree, t('meetings.prep.retry'))[0]?.props['disabled']).toBe(
        false,
      );
    });

    it('surfaces transient statusQuery.error in Vy section with locked Retry without hiding Vy errors', async () => {
      const activeScope = scopeKey(SERVER_URL, ORG_ALPHA, USER_A, MEETING_A);
      const refetchDeferred = createDeferred<void>();
      queryHarness.facts.data = makeFacts();
      queryHarness.status.data = undefined;
      queryHarness.status.isError = true;
      queryHarness.status.error = makeScopedError('refused', {
        epoch: 1,
        scope: activeScope,
      });
      queryHarness.status.refetch.mockImplementation(() => refetchDeferred.promise);

      const props = makeBaseProps();
      let tree = renderCard(props);

      expect(collectText(tree)).toContain(t('meetings.detail.brief.vyHeading'));
      expect(collectText(tree)).toContain(t('meetings.detail.error.refused'));

      pressButton(tree, t('meetings.prep.retry'));
      pressButton(tree, t('meetings.prep.retry'));
      expect(queryHarness.status.refetch).toHaveBeenCalledTimes(1);

      refetchDeferred.resolve();
      await flushMicrotasks();
      tree = renderCard(props);
      expect(findSecondaryButtons(tree, t('meetings.prep.retry'))[0]?.props['disabled']).toBe(
        false,
      );
    });

    it('does not show transient retry card for revocation/not-found/stale-session errors or when AI is off', () => {
      const activeScope = scopeKey(SERVER_URL, ORG_ALPHA, USER_A, MEETING_A);

      // Revocation error on factsQuery fails closed (returns null when no facts).
      queryHarness.facts.data = undefined;
      queryHarness.facts.error = makeScopedError('auth', { epoch: 1, scope: activeScope });
      expect(renderCardNullable(makeBaseProps())).toBeNull();

      // stale-session error on factsQuery returns null.
      resetHookDriver();
      queryHarness.facts.error = Object.assign(new Error('stale-session'), {
        staleSession: true as const,
      });
      expect(renderCardNullable(makeBaseProps())).toBeNull();

      // When AI is off, statusQuery.error is hidden while deterministic facts remain visible.
      resetHookDriver();
      queryHarness.facts.data = makeFacts();
      queryHarness.facts.error = null;
      queryHarness.status.error = makeScopedError('refused', { epoch: 1, scope: activeScope });
      const tree = renderCard(makeBaseProps({ aiEnabled: false }));
      expect(collectText(tree)).toContain(queryHarness.facts.data.decisions[0]!);
      expect(findSecondaryButtons(tree, t('meetings.prep.retry'))).toHaveLength(0);
    });
  });

  describe('5. Ref-synced live guards across async Vy and Copy/Share boundaries', () => {
    it('discards Vy response without mutating state when aiEnabled turns off or accessRevoked turns true mid-request', async () => {
      const facts = makeFacts();
      queryHarness.facts.data = facts;
      queryHarness.status.data = makeStatus();

      // Case A: aiEnabled flips false mid-request.
      const vyDeferredA = createDeferred<{ ok: true; value: MeetingBriefAnswer }>();
      actionsMock.writeMeetingBrief.mockImplementationOnce(
        async (deps: { onKernelError: (err: unknown) => void }) => {
          const result = await vyDeferredA.promise;
          deps.onKernelError(new Error('late-error'));
          return result;
        },
      );
      let tree = renderCard(makeBaseProps({ aiEnabled: true }));
      pressButton(tree, t('meetings.detail.brief.vySubmit'));

      renderCard(makeBaseProps({ aiEnabled: false }));
      vyDeferredA.resolve({
        ok: true,
        value: makeWrittenAnswer(facts, [{ text: 'Leaked Vy answer after AI off', facts: [1] }]),
      });
      await flushMicrotasks();
      tree = renderCard(makeBaseProps({ aiEnabled: true }));
      expect(collectText(tree)).not.toContain('Leaked Vy answer after AI off');
      expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

      // Case B: accessRevoked flips true mid-request.
      resetHookDriver();
      const vyDeferredB = createDeferred<{ ok: true; value: MeetingBriefAnswer }>();
      actionsMock.writeMeetingBrief.mockImplementationOnce(() => vyDeferredB.promise);
      tree = renderCard(makeBaseProps({ accessRevoked: false }));
      pressButton(tree, t('meetings.detail.brief.vySubmit'));

      renderCardNullable(makeBaseProps({ accessRevoked: true }));
      vyDeferredB.resolve({
        ok: true,
        value: makeWrittenAnswer(facts, [{ text: 'Leaked Vy answer after revoke', facts: [1] }]),
      });
      await flushMicrotasks();
      tree = renderCard(makeBaseProps({ accessRevoked: false }));
      expect(collectText(tree)).not.toContain('Leaked Vy answer after revoke');
    });

    it('preserves existing written vyAnswer via vyAnswerRef when a failed retry arrives', async () => {
      const facts = makeFacts();
      queryHarness.facts.data = facts;
      queryHarness.status.data = makeStatus();
      const written = makeWrittenAnswer(facts, [
        { text: 'Tom tat hop le da co san.', facts: [1] },
      ]);

      actionsMock.writeMeetingBrief
        .mockResolvedValueOnce({ ok: true, value: written })
        .mockResolvedValueOnce({
          ok: true,
          value: { state: 'failed', errorCode: 'BRIEF_FAILED', sentences: [], dropped: 0 },
        });

      const props = makeBaseProps();
      let tree = renderCard(props);
      pressButton(tree, t('meetings.detail.brief.vySubmit'));
      await flushMicrotasks();
      tree = renderCard(props);
      expect(collectText(tree)).toContain('Tom tat hop le da co san.');

      // Retry returns model state === 'failed' -> vyAnswerRef preserves existing written answer + shows error.
      pressButton(tree, t('meetings.detail.brief.vyRetry'));
      await flushMicrotasks();
      tree = renderCard(props);
      const texts = collectText(tree);
      expect(texts).toContain('Tom tat hop le da co san.');
      expect(texts).toContain(t('meetings.detail.brief.codes.BRIEF_FAILED'));
    });

    it('guards Copy and Share post-await against accessRevoked (including unavailable share fallback)', async () => {
      const facts = makeFacts();
      queryHarness.facts.data = facts;

      // Case 1: Share accessRevoked mid-flight -> unavailable fallback MUST NOT copy or set feedback.
      const shareDeferred = createDeferred<'shared' | 'dismissed' | 'unavailable'>();
      const sharePort = makeSharePort({
        shareText: vi.fn<SharePort['shareText']>().mockImplementationOnce(() => shareDeferred.promise),
        copyText: vi.fn<SharePort['copyText']>(async () => true),
      });

      const tree = renderCard(makeBaseProps({ sharePort, accessRevoked: false }));
      pressButton(tree, t('meetings.detail.brief.sharePrep'));

      renderCardNullable(makeBaseProps({ sharePort, accessRevoked: true }));
      shareDeferred.resolve('unavailable');
      await flushMicrotasks();

      expect(sharePort.copyText).not.toHaveBeenCalled();
      const reopened = renderCard(makeBaseProps({ sharePort, accessRevoked: false }));
      expect(collectText(reopened)).not.toContain(t('meetings.detail.brief.copiedPrep'));

      // Case 2: Copy accessRevoked mid-flight -> feedback suppressed.
      resetHookDriver();
      const copyDeferred = createDeferred<boolean>();
      const sharePortCopy = makeSharePort({
        copyText: vi.fn<SharePort['copyText']>().mockImplementationOnce(() => copyDeferred.promise),
      });
      const treeCopy = renderCard(makeBaseProps({ sharePort: sharePortCopy, accessRevoked: false }));
      pressButton(treeCopy, t('meetings.detail.brief.copyPrep'));
      renderCardNullable(makeBaseProps({ sharePort: sharePortCopy, accessRevoked: true }));
      copyDeferred.resolve(true);
      await flushMicrotasks();
      const reopenedCopy = renderCard(
        makeBaseProps({ sharePort: sharePortCopy, accessRevoked: false }),
      );
      expect(collectText(reopenedCopy)).not.toContain(t('meetings.detail.brief.copiedPrep'));
    });
  });

  describe('6. Hermes-safe Unicode sanitization of rendered strings and share title/message', () => {
    it('scrubs BiDi overrides, C0/C1 controls, invisible fillers, and lone surrogates while NFC-normalizing Vietnamese', () => {
      const nfdVietnamese = 'Ho\u0323p quy\u0301 \u202e4\u0007\u200b\ud800';
      const cleanedSingle = sanitizeBriefSingleLine(nfdVietnamese);
      expect(cleanedSingle).toBe('Họp quý 4');
      expect(hasLoneSurrogate(cleanedSingle)).toBe(false);
      expect(hasStrippedDisplayChar(cleanedSingle)).toBe(false);

      const cleanedMulti = sanitizeBriefMultiline('Dong 1\u202e\u0000\r\n\u200b\nDong 2\udc00');
      expect(cleanedMulti).toBe('Dong 1\nDong 2');
      expect(hasLoneSurrogate(cleanedMulti)).toBe(false);
      expect(cleanedMulti.includes('\r')).toBe(false);
      for (const line of cleanedMulti.split('\n')) {
        expect(hasStrippedDisplayChar(line)).toBe(false);
      }

      const cleanedPrep = sanitizeBriefPrepShareText('Header\u202e\n\n- Line 1\ud800');
      expect(cleanedPrep).toBe('Header\n\n- Line 1');
      expect(hasLoneSurrogate(cleanedPrep)).toBe(false);
      expect(cleanedPrep.includes('\r')).toBe(false);
      for (const line of cleanedPrep.split('\n')) {
        expect(hasStrippedDisplayChar(line)).toBe(false);
      }
    });

    it('sanitizes all rendered entities, Vy sentences, and share title with zero BiDi/control/lone-surrogate leakage', async () => {
      const dirtyFacts = makeFacts({
        previous: {
          meetingId: ` ${MEETING_PREV.toUpperCase()} `,
          title: 'Hop tuan truoc\u202e\u0007\ud800',
          startedAt: '2026-11-10T02:00:00Z',
        },
        customer: {
          partyId: '00000000-0000-4000-8000-000000000301',
          name: 'Cong ty \u202eMinh Anh\u200b\udc00',
        },
        decisions: ['Chot gia \u202e10%\u0007'],
        items: [
          {
            id: '00000000-0000-4000-8000-000000000210',
            title: 'Gui bao gia\u202e\ud800',
            who: 'Lan\u200b\u0007',
            whoUserId: null,
            assigneeSeat: null,
            when: 'thu Sau',
            whenDate: '2026-11-20',
            assigned: false,
            taskStatus: null,
            due: null,
          },
        ],
        deals: [
          {
            id: '00000000-0000-4000-8000-000000000401',
            title: 'Hop dong Q4\u202e\u0007',
            stage: 'Dam phan\u200b',
            amount: '50000000',
            expectedClose: '2026-12-15',
          },
        ],
        supplier: {
          partyId: '00000000-0000-4000-8000-000000000301',
          payableCount: 1,
          payableTotals: [{ currency: 'VND', amount: '12000000' }],
          omittedCurrencyCount: 0,
          oldestPayableDate: '2026-10-01',
          recentBills: [
            {
              id: '00000000-0000-4000-8000-000000000501',
              number: 'HD-\u202e001\ud800',
              date: '2026-11-01',
              total: '12000000',
              currency: 'VND',
              paid: false,
            },
          ],
        },
        receivable: {
          partyId: '00000000-0000-4000-8000-000000000301',
          openCount: 1,
          openTotals: [{ currency: 'VND', amount: '20000000' }],
          omittedCurrencyCount: 0,
          overdueCount: 0,
          overdueTotals: [],
          oldestOverdueDate: null,
          lastPaidDate: '2026-10-20',
          recentInvoices: [
            {
              id: '00000000-0000-4000-8000-000000000601',
              number: 'INV-\u202e99\u0007',
              issuedOn: '2026-11-01',
              dueOn: '2026-11-30',
              total: '20000000',
              currency: 'VND',
              status: 'open',
            },
          ],
        },
        sign: {
          partyId: '00000000-0000-4000-8000-000000000301',
          contracts: [
            {
              id: '00000000-0000-4000-8000-000000000701',
              title: 'HD Nguyen tac\u202e\ud800',
              status: 'sent',
              signedCount: 1,
              signerCount: 2,
              expiresAt: '2026-12-01',
              completedAt: null,
            },
          ],
          obligations: [
            {
              envelopeId: '00000000-0000-4000-8000-000000000801',
              title: 'Nghia vu bao hanh\u202e\u0007',
              contractValue: '100000000',
              currency: 'VND',
              expiryDate: '2027-01-01',
              renewalNoticeDate: null,
              autoRenew: false,
              pendingCount: 1,
              overdueCount: 0,
              pendingItems: [
                {
                  id: '00000000-0000-4000-8000-000000000802',
                  title: 'Kiem tra dinh ky\u202e\udc00',
                  dueDate: '2026-12-10',
                  overdue: false,
                },
              ],
            },
          ],
        },
      });

      queryHarness.facts.data = dirtyFacts;
      queryHarness.status.data = makeStatus();
      actionsMock.writeMeetingBrief.mockResolvedValueOnce({
        ok: true,
        value: makeWrittenAnswer(dirtyFacts, [
          { text: 'Vy tom tat:\u202e can theo doi HD-001\u0007\ud800', facts: [1] },
        ]),
      });

      const sharePort = makeSharePort();
      const props = makeBaseProps({
        meetingTitle: 'Hop giao ban\u202e Q4\u0007\ud800',
        sharePort,
      });

      let tree = renderCard(props);
      pressButton(tree, t('meetings.detail.brief.vySubmit'));
      await flushMicrotasks();
      tree = renderCard(props);

      const allRendered = collectText(tree);
      for (const piece of allRendered) {
        expect(hasLoneSurrogate(piece)).toBe(false);
        expect(hasStrippedDisplayChar(piece)).toBe(false);
      }
      expect(allRendered).toContain('Chot gia 10%');
      expect(allRendered).toContain('HD-001');
      expect(allRendered).toContain('INV-99');
      expect(allRendered).toContain('HD Nguyen tac');
      expect(allRendered).toContain('Nghia vu bao hanh');
      expect(allRendered).toContain('Vy tom tat: can theo doi HD-001');

      pressButton(tree, t('meetings.detail.brief.sharePrep'));
      await flushMicrotasks();
      expect(sharePort.shareText).toHaveBeenCalledTimes(1);
      const sharedPayload = (sharePort.shareText as ReturnType<typeof vi.fn>).mock.calls[0]![0] as {
        title: string;
        message: string;
      };
      expect(sharedPayload.title).toBe('Hop giao ban Q4');
      expect(hasLoneSurrogate(sharedPayload.title)).toBe(false);
      expect(hasStrippedDisplayChar(sharedPayload.title)).toBe(false);
      expect(hasLoneSurrogate(sharedPayload.message)).toBe(false);
      expect(sharedPayload.message.includes('\r')).toBe(false);
      for (const line of sharedPayload.message.split('\n')) {
        expect(hasStrippedDisplayChar(line)).toBe(false);
      }
    });
  });

  describe('7. Accessibility live regions, alert roles, and FactNumberPill labels', () => {
    it('adds accessible labels to FactNumberPill and polite/alert live regions on loading, error, and share feedback', async () => {
      const facts = makeFacts();
      queryHarness.facts.data = facts;
      queryHarness.status.data = makeStatus();

      const vyDeferred = createDeferred<{ ok: false; reason: MeetingActionFailureReason }>();
      actionsMock.writeMeetingBrief.mockImplementationOnce(() => vyDeferred.promise);

      const propsVi = makeBaseProps({ locale: 'vi' });
      let tree = renderCard(propsVi);

      // FactNumberPill receives locale prop and renders accessible localized label.
      const pillNodesVi = findAllElements(
        tree,
        (el) => el.type === FactNumberPill && el.props['n'] === 1 && el.props['locale'] === 'vi',
      );
      expect(pillNodesVi.length).toBeGreaterThan(0);
      const renderedPillVi = FactNumberPill({ n: 1, locale: 'vi' });
      expect(renderedPillVi.props['accessible']).toBe(true);
      expect(renderedPillVi.props['accessibilityLabel']).toBe('Mục 1');
      const pillViText = findAllElements(renderedPillVi, (el) => el.type === stubComponents.Text)[0];
      expect(pillViText?.props['importantForAccessibility']).toBe('no');

      // Loading container has accessibilityLiveRegion="polite".
      pressButton(tree, t('meetings.detail.brief.vySubmit'));
      tree = renderCard(propsVi);
      const loadingIndicators = findAllElements(
        tree,
        (el) =>
          el.type === stubComponents.ActivityIndicator &&
          el.props['accessibilityLabel'] === t('meetings.detail.brief.vyRunning'),
      );
      expect(loadingIndicators).toHaveLength(1);

      // Vy error banner has accessibilityRole="alert" and accessibilityLiveRegion="polite".
      vyDeferred.resolve({ ok: false, reason: 'refused' });
      await flushMicrotasks();
      tree = renderCard(propsVi);
      const alerts = findAllElements(
        tree,
        (el) =>
          el.type === stubComponents.View &&
          el.props['accessibilityRole'] === 'alert' &&
          el.props['accessibilityLiveRegion'] === 'polite',
      );
      expect(alerts.length).toBeGreaterThan(0);

      // Copy feedback banner has accessibilityLiveRegion="polite".
      pressButton(tree, t('meetings.detail.brief.copyPrep'));
      await flushMicrotasks();
      tree = renderCard(propsVi);
      const livePolite = findAllElements(
        tree,
        (el) => el.type === stubComponents.View && el.props['accessibilityLiveRegion'] === 'polite',
      );
      expect(livePolite.length).toBeGreaterThanOrEqual(2);

      // English locale FactNumberPill label.
      resetHookDriver();
      const treeEn = renderCard(makeBaseProps({ locale: 'en' }));
      const pillNodesEn = findAllElements(
        treeEn,
        (el) => el.type === FactNumberPill && el.props['n'] === 1 && el.props['locale'] === 'en',
      );
      expect(pillNodesEn.length).toBeGreaterThan(0);
      const renderedPillEn = FactNumberPill({ n: 1, locale: 'en' });
      expect(renderedPillEn.props['accessible']).toBe(true);
      expect(renderedPillEn.props['accessibilityLabel']).toBe('Fact 1');
    });
  });

  describe('8. Static Hermes regex and mobile guardrail checks', () => {
    it('contains zero Hermes-forbidden regex syntax, uses hermes-unicode.ts and useQueryClient, and preserves guardrails', () => {
      const src = readFileSync(
        join(MOBILE_ROOT, 'src/screens/meetings/MeetingBriefCard.tsx'),
        'utf8',
      );
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
      expect(src).toContain("from './hermes-unicode.ts'");
      expect(src).toContain('useQueryClient');
      expect(src).toContain('meetings.prep.retry');
      expect(src).not.toContain('\\p{');
      expect(src).not.toContain('\\P{');
      expect(src).not.toContain('(?<=');
      expect(src).not.toContain('(?<!');
      expect(src).not.toContain('\u2014');
      expect(src).not.toContain('@ludy/kernel-contract');
      expect(src).not.toMatch(/Hỏi (?:Ly|Uy|Dy|My|Ty|Vy)\b/i);
    });
  });
});
