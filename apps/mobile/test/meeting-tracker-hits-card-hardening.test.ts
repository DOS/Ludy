// SPDX-License-Identifier: AGPL-3.0-only
// Hardening regression suite for Mobile MeetingTrackerHitsCard (#11535):
// 1. Strict trimmed userId and scope binding plus synchronous render-frame scopeRef/canQueryRef sync.
// 2. Complete TanStack Query cache purge (cancelQueries + removeQueries) on disable/revocation,
//    module-disabled/auth/not-found errors, scope change, and unmount.
// 3. Hermes-safe Unicode hygiene via hermes-unicode.ts, empty-term row dropping, and bounded
//    non-negative integer counts and seek timestamps (including non-array/oversized guards).
// 4. Fenced onJumpToSecond callback blocking stale taps across unmount, disable, scope switch,
//    tenant switch, and cache epoch bump.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import type { MeetingActionFailureReason } from '../src/screens/meetings/actions.ts';
import {
  TRACKER_SECONDS_MAX,
  TRACKER_TERMS_MAX,
  type MeetingTrackerHits,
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
  isStaleSession?: true;
  scope?: string;
  epoch?: number;
};

interface MockQueryState<T> {
  data: T | undefined;
  dataUpdatedAt: number;
  isPending: boolean;
  isFetching: boolean;
  isError: boolean;
  error: MockQueryError | null;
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

function makeQueryState(): MockQueryState<MeetingTrackerHits> {
  return {
    data: undefined,
    dataUpdatedAt: 0,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
  };
}

function makeReasonError(
  reason: MeetingActionFailureReason,
  extra: { scope?: string; epoch?: number; retryAfterSeconds?: number | null } = {},
): MockQueryError {
  return Object.assign(new Error(reason), {
    reason,
    retryAfterSeconds: extra.retryAfterSeconds ?? null,
    ...(extra.scope !== undefined ? { scope: extra.scope } : {}),
    ...(extra.epoch !== undefined ? { epoch: extra.epoch } : {}),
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
  const invalidateQueries = vi.fn(
    async (_opts?: { queryKey?: readonly unknown[]; exact?: boolean }): Promise<void> => {},
  );
  const cancelQueries = vi.fn(
    async (_opts?: { queryKey?: readonly unknown[]; exact?: boolean }): Promise<void> => {},
  );
  const removeQueries = vi.fn(
    (_opts?: { queryKey?: readonly unknown[]; exact?: boolean }): void => {},
  );
  const resetQueries = vi.fn(
    async (_opts?: { queryKey?: readonly unknown[]; exact?: boolean }): Promise<void> => {},
  );
  return {
    registered: null as RegisteredQuery | null,
    invalidateQueries,
    cancelQueries,
    removeQueries,
    resetQueries,
    client: {
      invalidateQueries,
      cancelQueries,
      removeQueries,
      resetQueries,
    },
    state: {
      data: undefined as MeetingTrackerHits | undefined,
      dataUpdatedAt: 0,
      isPending: false,
      isFetching: false,
      isError: false,
      error: null as MockQueryError | null,
    } as MockQueryState<MeetingTrackerHits>,
  };
});

const actionsMock = vi.hoisted(() => ({
  loadMeetingTrackerHits: vi.fn(),
}));

const stubComponents = vi.hoisted(() => {
  const View = (_props: Record<string, unknown>): ReactNode => null;
  const Text = (_props: Record<string, unknown>): ReactNode => null;
  const Pressable = (_props: Record<string, unknown>): ReactNode => null;
  const Badge = (_props: Record<string, unknown>): ReactNode => null;
  const Body = (_props: Record<string, unknown>): ReactNode => null;
  const SectionHeading = (_props: Record<string, unknown>): ReactNode => null;
  return {
    View,
    Text,
    Pressable,
    Badge,
    Body,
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
    useQueryClient: () => queryHarness.client,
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
  Body: stubComponents.Body,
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
  loadMeetingTrackerHits: actionsMock.loadMeetingTrackerHits,
}));

import {
  hasValidTrackerScope,
  isStrictlyBoundTrackerUser,
  MAX_TRACKER_HIT_COUNT,
  MAX_TRACKER_HIT_SECONDS,
  MeetingTrackerHitsCard,
  normalizeTrackerScopePart,
  sanitizeSeekSeconds,
  sanitizeTrackerHitCount,
  sanitizeTrackerHitsForRender,
  sanitizeTrackerHitTerm,
  type MeetingTrackerHitsCardProps,
} from '../src/screens/meetings/MeetingTrackerHitsCard.tsx';

const MOBILE_ROOT = join(import.meta.dirname, '..');

const SERVER_URL = 'https://api.example.test';
const ORG_ALPHA = 'org-alpha';
const ORG_BETA = 'org-beta';
const USER_A = '00000000-0000-4000-8000-000000000101';
const USER_B = '00000000-0000-4000-8000-000000000102';
const MEETING_A = '00000000-0000-4000-8000-000000000201';
const MEETING_B = '00000000-0000-4000-8000-000000000202';
const TERM_ID_1 = '00000000-0000-4000-8000-000000000301';
const TERM_ID_2 = '00000000-0000-4000-8000-000000000302';

function scopeFor(
  over: { serverUrl?: string; orgSlug?: string; userId?: string | null; meetingId?: string } = {},
): string {
  const s = over.serverUrl ?? SERVER_URL;
  const o = over.orgSlug ?? ORG_ALPHA;
  const u = over.userId === undefined ? USER_A : over.userId;
  const m = over.meetingId ?? MEETING_A;
  return `${s}:${o}:${u ?? ''}:${m}`;
}

function makeHits(over: Partial<MeetingTrackerHits> = {}): MeetingTrackerHits {
  return {
    meetingId: MEETING_A,
    tracked: 2,
    hits: [
      {
        id: TERM_ID_1,
        term: 'Chiết khấu',
        count: 2,
        seconds: [15, 75],
        more: false,
      },
    ],
    ...over,
  };
}

function makeBaseProps(
  over: Partial<MeetingTrackerHitsCardProps> = {},
): MeetingTrackerHitsCardProps {
  return {
    meetingId: MEETING_A,
    serverUrl: SERVER_URL,
    orgSlug: ORG_ALPHA,
    userId: USER_A,
    role: 'member',
    hasTranscript: true,
    transcriptSignature: 'sig-1',
    isReadOnly: false,
    hasLiveDetail: true,
    accessRevoked: false,
    onJumpToSecond: vi.fn(),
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

/** Runs a single render pass WITHOUT flushing effects to verify synchronous render-frame ref updates. */
function renderCardWithoutFlushingEffects(props: MeetingTrackerHitsCardProps): ReactElement | null {
  hookDriver.stateCursor = 0;
  hookDriver.refCursor = 0;
  hookDriver.memoCursor = 0;
  hookDriver.effectCursor = 0;
  hookDriver.dirty = false;
  return MeetingTrackerHitsCard(props);
}

function resetRegisteredQuery(): void {
  queryHarness.registered = null;
}

function requireRegisteredQuery(): RegisteredQuery {
  const registered = queryHarness.registered;
  if (!registered) {
    throw new Error('Expected MeetingTrackerHitsCard to register useQuery');
  }
  return registered;
}

function renderCardNullable(props: MeetingTrackerHitsCardProps): ReactElement | null {
  let tree: ReactElement | null = null;
  for (let pass = 0; pass < 12; pass += 1) {
    tree = renderCardWithoutFlushingEffects(props);
    flushEffects();
    if (!hookDriver.dirty) {
      break;
    }
  }
  return tree;
}

function renderCard(props: MeetingTrackerHitsCardProps): ReactElement {
  const tree = renderCardNullable(props);
  if (!tree) {
    throw new Error('Expected MeetingTrackerHitsCard to render non-null tree');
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

function extractText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement(node)) {
    const el = node as ReactElement<Record<string, unknown>>;
    return extractText(el.props['children'] as ReactNode);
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
  queryHarness.state = makeQueryState();
  queryHarness.invalidateQueries.mockReset();
  queryHarness.cancelQueries.mockReset();
  queryHarness.removeQueries.mockReset();
  queryHarness.resetQueries.mockReset();
  actionsMock.loadMeetingTrackerHits.mockReset();
});

afterEach(() => {
  resetHookDriver();
});

describe('MeetingTrackerHitsCard hardening - pure scope, Hermes hygiene, and numeric helpers (#11535)', () => {
  it('validates trimmed scope parts and enforces strict trimmedUserId === boundUserId', () => {
    expect(normalizeTrackerScopePart('  abc  ')).toBe('abc');
    expect(normalizeTrackerScopePart('   \t\n  ')).toBe('');
    expect(normalizeTrackerScopePart(null)).toBe('');
    expect(normalizeTrackerScopePart(123)).toBe('');

    expect(
      hasValidTrackerScope({
        serverUrl: SERVER_URL,
        orgSlug: ORG_ALPHA,
        userId: USER_A,
        meetingId: MEETING_A,
      }),
    ).toBe(true);
    expect(
      hasValidTrackerScope({
        serverUrl: '   ',
        orgSlug: ORG_ALPHA,
        userId: USER_A,
        meetingId: MEETING_A,
      }),
    ).toBe(false);
    expect(
      hasValidTrackerScope({
        serverUrl: SERVER_URL,
        orgSlug: '\t\n',
        userId: USER_A,
        meetingId: MEETING_A,
      }),
    ).toBe(false);
    expect(
      hasValidTrackerScope({
        serverUrl: SERVER_URL,
        orgSlug: ORG_ALPHA,
        userId: '  ',
        meetingId: MEETING_A,
      }),
    ).toBe(false);
    expect(
      hasValidTrackerScope({
        serverUrl: SERVER_URL,
        orgSlug: ORG_ALPHA,
        userId: USER_A,
        meetingId: '   ',
      }),
    ).toBe(false);

    expect(isStrictlyBoundTrackerUser(USER_A, USER_A)).toBe(true);
    expect(isStrictlyBoundTrackerUser(USER_A, `  ${USER_A}  `)).toBe(true);
    expect(isStrictlyBoundTrackerUser(`  ${USER_A}  `, USER_A)).toBe(false);
    expect(isStrictlyBoundTrackerUser('   ', '   ')).toBe(false);
    expect(isStrictlyBoundTrackerUser(null, USER_A)).toBe(false);
    expect(isStrictlyBoundTrackerUser(USER_A, null)).toBe(false);
    expect(isStrictlyBoundTrackerUser(USER_B, USER_A)).toBe(false);
  });

  it('sanitizes tracker terms with Hermes-safe Unicode hygiene and drops invisible-only terms', () => {
    const nfdDirty = `\u202e${'Chiết khấu quý 4'.normalize('NFD')}\u200b\u0007\u{e0041}\ud800\r\n\t🚀\udc00\ufeff`;
    expect(sanitizeTrackerHitTerm(nfdDirty)).toBe('Chiết khấu quý 4 🚀');
    expect(sanitizeTrackerHitTerm('   \u200b\u202e\ufeff\u{e0041}\udc00\ud800\r\n  ')).toBe('');
    expect(sanitizeTrackerHitTerm(null)).toBe('');
    expect(sanitizeTrackerHitTerm(undefined)).toBe('');
    expect(sanitizeTrackerHitTerm(42)).toBe('');
  });

  it('clamps hit counts and guards seconds against non-array, non-finite, negative, and oversized inputs', () => {
    expect(sanitizeTrackerHitCount(7)).toBe(7);
    expect(sanitizeTrackerHitCount(7.9)).toBe(7);
    expect(sanitizeTrackerHitCount(0)).toBe(0);
    expect(Object.is(sanitizeTrackerHitCount(-0), -0)).toBe(false);
    expect(sanitizeTrackerHitCount(-5)).toBe(0);
    expect(sanitizeTrackerHitCount(Number.NaN)).toBe(0);
    expect(sanitizeTrackerHitCount(Number.POSITIVE_INFINITY)).toBe(0);
    expect(sanitizeTrackerHitCount(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(sanitizeTrackerHitCount('5')).toBe(0);
    expect(sanitizeTrackerHitCount(null)).toBe(0);
    expect(sanitizeTrackerHitCount(MAX_TRACKER_HIT_COUNT + 500)).toBe(MAX_TRACKER_HIT_COUNT);
    expect(sanitizeTrackerHitCount(1e20)).toBe(MAX_TRACKER_HIT_COUNT);

    expect(sanitizeSeekSeconds(null)).toEqual([]);
    expect(sanitizeSeekSeconds(undefined)).toEqual([]);
    expect(sanitizeSeekSeconds('15')).toEqual([]);
    expect(sanitizeSeekSeconds({ 0: 15 })).toEqual([]);
    expect(
      sanitizeSeekSeconds([
        12.9,
        -5,
        -0,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        '30',
        null,
        MAX_TRACKER_HIT_SECONDS + 9999,
        1e15,
      ]),
    ).toEqual([12, 0, 0, MAX_TRACKER_HIT_SECONDS, MAX_TRACKER_HIT_SECONDS]);

    const manySeconds = Array.from({ length: TRACKER_SECONDS_MAX + 15 }, (_, idx) => idx * 10);
    expect(sanitizeSeekSeconds(manySeconds)).toHaveLength(TRACKER_SECONDS_MAX);
  });

  it('filters malformed rows, empty sanitized terms, duplicate IDs, and caps total rows', () => {
    expect(sanitizeTrackerHitsForRender(null)).toEqual([]);
    expect(sanitizeTrackerHitsForRender('bad')).toEqual([]);

    const rows = sanitizeTrackerHitsForRender([
      null,
      'invalid',
      { id: TERM_ID_1, term: '\u200b\u202e   ', count: 3, seconds: [10], more: true },
      {
        id: TERM_ID_1,
        term: '  Báo\u202e giá  ',
        count: 9.7,
        seconds: 'not-an-array',
        more: 'yes',
      },
      {
        id: TERM_ID_1,
        term: 'Hợp đồng',
        count: -4,
        seconds: [90_000, 30.8],
        more: true,
      },
      {
        id: `${TERM_ID_1}-2`,
        term: 'Thanh toán',
        count: 3,
        seconds: [60],
        more: false,
      },
    ]);

    expect(rows).toEqual([
      {
        key: TERM_ID_1,
        id: TERM_ID_1,
        term: 'Báo giá',
        count: 9,
        seconds: [],
        more: false,
      },
      {
        key: `${TERM_ID_1}-2`,
        id: TERM_ID_1,
        term: 'Hợp đồng',
        count: 0,
        seconds: [MAX_TRACKER_HIT_SECONDS, 30],
        more: true,
      },
      {
        key: `${TERM_ID_1}-2-2`,
        id: `${TERM_ID_1}-2`,
        term: 'Thanh toán',
        count: 3,
        seconds: [60],
        more: false,
      },
    ]);

    const manyRows = Array.from({ length: TRACKER_TERMS_MAX + 10 }, (_, idx) => ({
      id: `id-${idx}`,
      term: `term ${idx}`,
      count: 1,
      seconds: [idx],
      more: false,
    }));
    expect(sanitizeTrackerHitsForRender(manyRows)).toHaveLength(TRACKER_TERMS_MAX);
  });
});

describe('MeetingTrackerHitsCard hardening - strict scope binding & synchronous render-frame scopeRef (#11535)', () => {
  it('fails closed with canQuery=false and purges cache for blank/whitespace userId, serverUrl, orgSlug, or meetingId', async () => {
    const invalidVariants: Array<{ name: string; props: Partial<MeetingTrackerHitsCardProps> }> = [
      { name: 'blank userId', props: { userId: '' } },
      { name: 'whitespace userId', props: { userId: '   \t  ' } },
      { name: 'blank serverUrl', props: { serverUrl: '' } },
      { name: 'whitespace serverUrl', props: { serverUrl: '   ' } },
      { name: 'blank orgSlug', props: { orgSlug: '' } },
      { name: 'whitespace orgSlug', props: { orgSlug: '  \n  ' } },
      { name: 'blank meetingId', props: { meetingId: '' } },
      { name: 'whitespace meetingId', props: { meetingId: '   ' } },
    ];

    for (const variant of invalidVariants) {
      resetHookDriver();
      resetRegisteredQuery();
      queryHarness.cancelQueries.mockClear();
      queryHarness.removeQueries.mockClear();
      runtimeHarness.clientFor.mockClear();
      actionsMock.loadMeetingTrackerHits.mockReset();

      queryHarness.state.data = makeHits();
      const props = makeBaseProps(variant.props);
      const expectedKey = [
        'meetings',
        'tracker-hits',
        props.serverUrl,
        props.orgSlug,
        props.userId ?? '',
        props.meetingId,
      ];

      const tree = renderCardNullable(props);
      expect(tree, variant.name).toBeNull();
      const registered = requireRegisteredQuery();
      expect(registered.enabled, variant.name).toBe(false);
      expect(queryHarness.cancelQueries, variant.name).toHaveBeenCalledWith({
        queryKey: expectedKey,
        exact: true,
      });
      expect(queryHarness.removeQueries, variant.name).toHaveBeenCalledWith({
        queryKey: expectedKey,
        exact: true,
      });

      if (variant.name.includes('serverUrl')) {
        expect(runtimeHarness.clientFor, variant.name).not.toHaveBeenCalled();
      }

      await expect(
        registered.queryFn({ signal: new AbortController().signal }),
      ).rejects.toMatchObject({
        message: 'stale-session',
        isStaleSession: true,
      });
      expect(actionsMock.loadMeetingTrackerHits, variant.name).not.toHaveBeenCalled();
    }
  });

  it('rejects whitespace-only or whitespace-padded boundUserId and trims padded props on valid match', async () => {
    // Whitespace-only boundUserId fails closed even when userId is also whitespace-only.
    runtimeHarness.boundUserId = '   ';
    queryHarness.state.data = makeHits();
    expect(renderCardNullable(makeBaseProps({ userId: '   ' }))).toBeNull();
    expect(queryHarness.registered?.enabled).toBe(false);

    // Padded boundUserId fails strict trimmedUserId === boundUserId check.
    resetHookDriver();
    runtimeHarness.boundUserId = `  ${USER_A}  `;
    expect(renderCardNullable(makeBaseProps({ userId: USER_A }))).toBeNull();
    await expect(
      queryHarness.registered!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toMatchObject({
      message: 'stale-session',
      isStaleSession: true,
    });

    // Clean boundUserId matches trimmed userId and sends trimmed meetingId to loadMeetingTrackerHits.
    resetHookDriver();
    runtimeHarness.boundUserId = USER_A;
    actionsMock.loadMeetingTrackerHits.mockResolvedValueOnce({ ok: true, value: makeHits() });
    const tree = renderCardNullable(
      makeBaseProps({
        userId: `  ${USER_A}  `,
        meetingId: `  ${MEETING_A}  `,
        serverUrl: `  ${SERVER_URL}  `,
        orgSlug: `  ${ORG_ALPHA}  `,
      }),
    );
    expect(tree).not.toBeNull();
    expect(queryHarness.registered?.enabled).toBe(true);
    await expect(
      queryHarness.registered!.queryFn({ signal: new AbortController().signal }),
    ).resolves.toEqual(makeHits());
    expect(actionsMock.loadMeetingTrackerHits).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ meetingId: MEETING_A }),
    );
  });

  it('updates scopeRef and canQueryRef synchronously during render before useEffect flushes', async () => {
    // 1. Scope switch during render frame blocks in-flight response & onKernelError immediately.
    let capturedOnKernelError: ((err: unknown) => void) | undefined;
    const deferredScope = createDeferred<{ ok: true; value: MeetingTrackerHits }>();
    actionsMock.loadMeetingTrackerHits.mockImplementationOnce(
      async (deps: { onKernelError?: (err: unknown) => void }) => {
        capturedOnKernelError = deps.onKernelError;
        return deferredScope.promise;
      },
    );

    renderCardNullable(makeBaseProps({ meetingId: MEETING_A }));
    const req1 = queryHarness.registered!.queryFn({ signal: new AbortController().signal });
    expect(capturedOnKernelError).toBeDefined();

    // Render MEETING_B WITHOUT calling flushEffects().
    renderCardWithoutFlushingEffects(makeBaseProps({ meetingId: MEETING_B }));
    capturedOnKernelError!(new Error('late error from MEETING_A'));
    deferredScope.resolve({ ok: true, value: makeHits({ meetingId: MEETING_A }) });

    await expect(req1).rejects.toMatchObject({
      message: 'stale-session',
      isStaleSession: true,
      scope: scopeFor({ meetingId: MEETING_A }),
    });
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

    // 2. Revocation flip during render frame blocks in-flight response & onKernelError immediately.
    flushEffects();
    runtimeHarness.reportKernelError.mockReset();
    let capturedOnKernelError2: ((err: unknown) => void) | undefined;
    const deferredRevoke = createDeferred<{ ok: true; value: MeetingTrackerHits }>();
    actionsMock.loadMeetingTrackerHits.mockImplementationOnce(
      async (deps: { onKernelError?: (err: unknown) => void }) => {
        capturedOnKernelError2 = deps.onKernelError;
        return deferredRevoke.promise;
      },
    );

    renderCardNullable(makeBaseProps({ meetingId: MEETING_B, accessRevoked: false }));
    const req2 = queryHarness.registered!.queryFn({ signal: new AbortController().signal });
    expect(capturedOnKernelError2).toBeDefined();

    // Flip accessRevoked=true WITHOUT flushing effects.
    renderCardWithoutFlushingEffects(makeBaseProps({ meetingId: MEETING_B, accessRevoked: true }));
    capturedOnKernelError2!(new Error('late error after revocation'));
    deferredRevoke.resolve({ ok: true, value: makeHits({ meetingId: MEETING_B }) });

    await expect(req2).rejects.toMatchObject({
      message: 'stale-session',
      isStaleSession: true,
    });
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
  });
});

describe('MeetingTrackerHitsCard hardening - complete TanStack Query cache purge (#11535)', () => {
  it('cancels and removes hitsQueryKey whenever canQuery flips false via revocation, readOnly, viewer, or blank userId', () => {
    const keyA = ['meetings', 'tracker-hits', SERVER_URL, ORG_ALPHA, USER_A, MEETING_A];
    const disableTransitions: Array<{
      name: string;
      nextProps: Partial<MeetingTrackerHitsCardProps>;
      expectedPurgedKey: readonly unknown[];
    }> = [
      {
        name: 'accessRevoked flip',
        nextProps: { accessRevoked: true },
        expectedPurgedKey: keyA,
      },
      {
        name: 'isReadOnly flip',
        nextProps: { isReadOnly: true },
        expectedPurgedKey: keyA,
      },
      {
        name: 'viewer role flip',
        nextProps: { role: 'viewer' },
        expectedPurgedKey: keyA,
      },
      {
        name: 'userId null flip',
        nextProps: { userId: null },
        expectedPurgedKey: keyA,
      },
      {
        name: 'userId blank flip',
        nextProps: { userId: '   ' },
        expectedPurgedKey: keyA,
      },
      {
        name: 'hasTranscript false flip',
        nextProps: { hasTranscript: false },
        expectedPurgedKey: keyA,
      },
      {
        name: 'hasLiveDetail false flip',
        nextProps: { hasLiveDetail: false },
        expectedPurgedKey: keyA,
      },
    ];

    for (const transition of disableTransitions) {
      resetHookDriver();
      queryHarness.cancelQueries.mockClear();
      queryHarness.removeQueries.mockClear();

      renderCardNullable(makeBaseProps());
      expect(queryHarness.cancelQueries, transition.name).not.toHaveBeenCalled();
      expect(queryHarness.removeQueries, transition.name).not.toHaveBeenCalled();

      renderCardNullable(makeBaseProps(transition.nextProps));
      expect(queryHarness.cancelQueries, transition.name).toHaveBeenCalledWith({
        queryKey: transition.expectedPurgedKey,
        exact: true,
      });
      expect(queryHarness.removeQueries, transition.name).toHaveBeenCalledWith({
        queryKey: transition.expectedPurgedKey,
        exact: true,
      });
    }
  });

  it('cancels and removes hitsQueryKey on module-disabled, auth, and not-found query errors', () => {
    const expectedKey = ['meetings', 'tracker-hits', SERVER_URL, ORG_ALPHA, USER_A, MEETING_A];
    const cases: Array<{
      reason: 'module-disabled' | 'auth' | 'not-found';
      expectRevoked: boolean;
      expectNotFound: boolean;
    }> = [
      { reason: 'module-disabled', expectRevoked: true, expectNotFound: false },
      { reason: 'auth', expectRevoked: true, expectNotFound: false },
      { reason: 'not-found', expectRevoked: false, expectNotFound: true },
    ];

    for (const item of cases) {
      resetHookDriver();
      queryHarness.state = makeQueryState();
      queryHarness.cancelQueries.mockClear();
      queryHarness.removeQueries.mockClear();

      const onScopeRevoked = vi.fn();
      const onMeetingNotFound = vi.fn();
      queryHarness.state.isError = true;
      queryHarness.state.error = makeReasonError(item.reason, {
        scope: scopeFor(),
        epoch: 1,
      });

      renderCardNullable(makeBaseProps({ onScopeRevoked, onMeetingNotFound }));

      expect(queryHarness.cancelQueries, item.reason).toHaveBeenCalledWith({
        queryKey: expectedKey,
        exact: true,
      });
      expect(queryHarness.removeQueries, item.reason).toHaveBeenCalledWith({
        queryKey: expectedKey,
        exact: true,
      });
      expect(onScopeRevoked, item.reason).toHaveBeenCalledTimes(item.expectRevoked ? 1 : 0);
      expect(onMeetingNotFound, item.reason).toHaveBeenCalledTimes(item.expectNotFound ? 1 : 0);
      // Fail-closed disables the query for the failed scope so removing cache never loops refetches.
      expect(queryHarness.registered?.enabled, item.reason).toBe(false);

      // Switching to another meeting re-enables querying for the new scope.
      queryHarness.state.isError = false;
      queryHarness.state.error = null;
      renderCardNullable(makeBaseProps({ meetingId: MEETING_B, onScopeRevoked, onMeetingNotFound }));
      expect(queryHarness.registered?.enabled, `${item.reason} next scope`).toBe(true);
    }
  });

  it('cancels and removes hitsQueryKey on normal scope switch and unmount even without stale errors', () => {
    const keyA = ['meetings', 'tracker-hits', SERVER_URL, ORG_ALPHA, USER_A, MEETING_A];
    const keyB = ['meetings', 'tracker-hits', SERVER_URL, ORG_ALPHA, USER_A, MEETING_B];

    queryHarness.state.data = makeHits();
    renderCard(makeBaseProps({ meetingId: MEETING_A }));
    expect(queryHarness.cancelQueries).not.toHaveBeenCalled();
    expect(queryHarness.removeQueries).not.toHaveBeenCalled();

    // Switch scope MEETING_A -> MEETING_B purges keyA.
    renderCardNullable(makeBaseProps({ meetingId: MEETING_B }));
    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({ queryKey: keyA, exact: true });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({ queryKey: keyA, exact: true });

    // Unmount purges keyB.
    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();
    resetHookDriver();
    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({ queryKey: keyB, exact: true });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({ queryKey: keyB, exact: true });
  });

  it('does not throw during teardown when cancelQueries or removeQueries throws', () => {
    queryHarness.cancelQueries.mockImplementationOnce(() => {
      throw new Error('cancel boom');
    });
    queryHarness.removeQueries.mockImplementationOnce(() => {
      throw new Error('remove boom');
    });

    renderCardNullable(makeBaseProps());
    expect(() => renderCardNullable(makeBaseProps({ accessRevoked: true }))).not.toThrow();
  });
});

describe('MeetingTrackerHitsCard hardening - Hermes rendering, empty-term dropping, and numeric bounds (#11535)', () => {
  it('renders scrubbed NFC terms, drops empty sanitized rows, clamps counts/timestamps, and handles non-array seconds', () => {
    const onJumpToSecond = vi.fn();
    const malformedHits = {
      meetingId: MEETING_A,
      tracked: 3,
      hits: [
        {
          id: 'drop-me',
          term: '\u200b\u202e\ufeff\u{e0041}\ud800  ',
          count: 5,
          seconds: [10],
          more: false,
        },
        {
          id: TERM_ID_1,
          term: `\u202e${'Chiết khấu'.normalize('NFD')}\u0007\ud800`,
          count: 1e12,
          seconds: [100_000, -10, 45.8, Number.NaN, Number.POSITIVE_INFINITY],
          more: false,
        },
        {
          id: TERM_ID_2,
          term: 'Hợp đồng',
          count: Number.NaN,
          seconds: 'corrupt-seconds' as unknown as number[],
          more: false,
        },
      ],
    } as MeetingTrackerHits;
    queryHarness.state.data = malformedHits;

    const tree = renderCard(makeBaseProps({ onJumpToSecond }));

    const texts = findAllElements(tree, (el) => el.type === stubComponents.Text).map((el) =>
      extractText(el),
    );
    expect(texts).toContain('Chiết khấu');
    expect(texts).toContain('Hợp đồng');
    expect(texts.some((text) => text.includes('\u202e') || text.includes('\u200b'))).toBe(false);

    const badges = findAllElements(tree, (el) => el.type === stubComponents.Badge);
    expect(badges).toHaveLength(2);
    expect(String(badges[0]?.props['label'])).toContain(String(MAX_TRACKER_HIT_COUNT));
    expect(String(badges[1]?.props['label'])).toContain('0');

    const chips = findAllElements(tree, (el) => el.type === stubComponents.Pressable);
    expect(chips).toHaveLength(3);
    expect(chips.map((chip) => extractText(chip))).toEqual(['24:00:00', '00:00', '00:45']);

    for (const chip of chips) {
      expect(chip.props['accessibilityRole']).toBe('button');
      const a11yLabel = String(chip.props['accessibilityLabel']);
      expect(a11yLabel).toContain('Chiết khấu');
      expect(a11yLabel).not.toContain('\u202e');
      const style = chip.props['style'] as { minHeight?: number; minWidth?: number };
      expect(style.minHeight).toBeGreaterThanOrEqual(48);
      expect(style.minWidth).toBeGreaterThanOrEqual(48);
      (chip.props['onPress'] as () => void)();
    }

    expect(onJumpToSecond.mock.calls.map((call) => call[0])).toEqual([
      MAX_TRACKER_HIT_SECONDS,
      0,
      45,
    ]);
  });

  it('returns null instead of an empty card when all hit rows drop after Hermes sanitization', () => {
    queryHarness.state.data = makeHits({
      hits: [
        {
          id: TERM_ID_1,
          term: '  \u200b\u202e\ufeff  ',
          count: 2,
          seconds: [15],
          more: false,
        },
        {
          id: TERM_ID_2,
          term: '\udc00\ud800\u{e0041}',
          count: 1,
          seconds: [30],
          more: false,
        },
      ],
    });

    expect(renderCardNullable(makeBaseProps())).toBeNull();
  });
});

describe('MeetingTrackerHitsCard hardening - fenced onJumpToSecond callback (#11535)', () => {
  it('blocks stale onPress taps after unmount, revocation, disable, scope switch, tenant switch, or epoch bump', () => {
    const scenarios: Array<{ name: string; invalidate: () => void }> = [
      {
        name: 'unmount',
        invalidate: () => {
          resetHookDriver();
        },
      },
      {
        name: 'accessRevoked render (pre-effect)',
        invalidate: () => {
          renderCardWithoutFlushingEffects(makeBaseProps({ accessRevoked: true }));
        },
      },
      {
        name: 'isReadOnly render',
        invalidate: () => {
          renderCardNullable(makeBaseProps({ isReadOnly: true }));
        },
      },
      {
        name: 'viewer role render',
        invalidate: () => {
          renderCardNullable(makeBaseProps({ role: 'viewer' }));
        },
      },
      {
        name: 'blank userId render',
        invalidate: () => {
          renderCardNullable(makeBaseProps({ userId: '   ' }));
        },
      },
      {
        name: 'scope switch to MEETING_B (pre-effect)',
        invalidate: () => {
          renderCardWithoutFlushingEffects(makeBaseProps({ meetingId: MEETING_B }));
        },
      },
      {
        name: 'session org switch',
        invalidate: () => {
          runtimeHarness.sessionState = {
            status: 'active',
            serverUrl: SERVER_URL,
            orgSlug: ORG_BETA,
          };
        },
      },
      {
        name: 'session readOnly',
        invalidate: () => {
          runtimeHarness.sessionState = {
            status: 'active',
            serverUrl: SERVER_URL,
            orgSlug: ORG_ALPHA,
            readOnly: true,
          };
        },
      },
      {
        name: 'session signed-out',
        invalidate: () => {
          runtimeHarness.sessionState = { status: 'signed-out', notice: null };
        },
      },
      {
        name: 'boundUserId switched to USER_B',
        invalidate: () => {
          runtimeHarness.boundUserId = USER_B;
        },
      },
      {
        name: 'boundUserId cleared to null',
        invalidate: () => {
          runtimeHarness.boundUserId = null;
        },
      },
      {
        name: 'cache epoch bump',
        invalidate: () => {
          runtimeHarness.epoch = 2;
        },
      },
    ];

    for (const scenario of scenarios) {
      resetHookDriver();
      runtimeHarness.epoch = 1;
      runtimeHarness.sessionState = {
        status: 'active',
        serverUrl: SERVER_URL,
        orgSlug: ORG_ALPHA,
      };
      runtimeHarness.boundUserId = USER_A;

      const onJumpToSecond = vi.fn();
      queryHarness.state = makeQueryState();
      queryHarness.state.data = makeHits();

      const tree = renderCard(makeBaseProps({ onJumpToSecond }));
      const chips = findAllElements(tree, (el) => el.type === stubComponents.Pressable);
      expect(chips.length, scenario.name).toBeGreaterThan(0);
      const staleOnPress = chips[0]!.props['onPress'] as () => void;

      scenario.invalidate();
      staleOnPress();

      expect(onJumpToSecond, scenario.name).not.toHaveBeenCalled();
    }
  });
});

describe('MeetingTrackerHitsCard hardening - static Hermes & guardrail checks (#11535)', () => {
  it('enforces SPDX, hermes-unicode usage, zero forbidden regex tokens, zero contract imports, zero em dashes, and exact query key', () => {
    const cardPath = join(MOBILE_ROOT, 'src/screens/meetings/MeetingTrackerHitsCard.tsx');
    const testPath = join(MOBILE_ROOT, 'test/meeting-tracker-hits-card-hardening.test.ts');
    const cardSrc = readFileSync(cardPath, 'utf8');
    const testSrc = readFileSync(testPath, 'utf8');

    const forbiddenRegexTokens = [
      `\\${'p'}{`,
      `\\${'P'}{`,
      `(?<${'='}`,
      `(?<${'!'}`,
    ] as const;
    const forbiddenContract = ['@ludy', 'kernel-contract'].join('/');

    for (const [label, src] of [
      ['MeetingTrackerHitsCard.tsx', cardSrc],
      ['meeting-tracker-hits-card-hardening.test.ts', testSrc],
    ] as const) {
      expect(src.split('\n')[0], `${label} SPDX`).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
      expect(src, `${label} em dash`).not.toContain('\u2014');
      expect(src, `${label} contract import`).not.toContain(forbiddenContract);
      for (const token of forbiddenRegexTokens) {
        expect(src, `${label} forbidden regex ${token}`).not.toContain(token);
      }
    }

    expect(cardSrc).toContain("from './hermes-unicode.ts'");
    expect(cardSrc).toContain('sanitizeHermesDisplayLine');
    expect(cardSrc).toContain(
      "['meetings', 'tracker-hits', serverUrl, orgSlug, userId ?? '', meetingId]",
    );
    expect(cardSrc).toContain('refetchOnWindowFocus: false');
    expect(cardSrc).toContain('session.subscribe');
    expect(cardSrc).toContain('minHeight: 48');
    expect(cardSrc).toContain('minWidth: 48');
  });
});
