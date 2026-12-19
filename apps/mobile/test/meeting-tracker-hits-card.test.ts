// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral and regression tests for Mobile MeetingTrackerHitsCard (#10404):
// 1. Fail-closed tenant user binding (bound !== null && userId !== null && bound === userId)
//    plus mountedRef and scopeRef checks rejecting stale in-flight responses.
// 2. Fenced onKernelError reporting so late errors from a prior org/user/epoch/scope cannot
//    corrupt the active session.
// 3. session.subscribe tenant teardown (cancelQueries + removeQueries) on org switch, sign-out,
//    user switch, readOnly, or epoch bump, plus non-poisoning isStaleSession error recovery.
// 4. Scoped error-effect fencing stamping scope + epoch on QueryReasonError and gating
//    onScopeRevoked / onMeetingNotFound callbacks.
// 5. 'none' -> real signature transcript invalidation when dataUpdatedAt > 0 and finite
//    non-negative integer seek clamping on hit.seconds before rendering and jumping.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import type { MeetingActionFailureReason } from '../src/screens/meetings/actions.ts';
import type { MeetingTrackerHits } from '../src/screens/meetings/model.ts';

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

function makeStaleSessionError(scope: string, epoch: number): MockQueryError {
  return Object.assign(new Error('stale-session'), {
    isStaleSession: true as const,
    scope,
    epoch,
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
  MeetingTrackerHitsCard,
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
        term: 'chiet khau',
        count: 2,
        seconds: [15, 75],
        more: false,
      },
    ],
    ...over,
  };
}

function makeBaseProps(over: Partial<MeetingTrackerHitsCardProps> = {}): MeetingTrackerHitsCardProps {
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

function renderCardNullable(props: MeetingTrackerHitsCardProps): ReactElement | null {
  let tree: ReactElement | null = null;
  for (let pass = 0; pass < 12; pass += 1) {
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.dirty = false;
    tree = MeetingTrackerHitsCard(props);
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

describe('MeetingTrackerHitsCard - fail-closed tenant user binding & mounted/scope fencing', () => {
  it('fails closed when session boundUserId is null before and mid-flight', async () => {
    runtimeHarness.boundUserId = null;
    queryHarness.state.data = makeHits();
    const tree = renderCardNullable(makeBaseProps());
    expect(tree).toBeNull();
    expect(queryHarness.registered).not.toBeNull();

    const ac = new AbortController();
    await expect(queryHarness.registered!.queryFn({ signal: ac.signal })).rejects.toMatchObject({
      message: 'stale-session',
      isStaleSession: true,
      scope: scopeFor(),
      epoch: 1,
    });
    expect(actionsMock.loadMeetingTrackerHits).not.toHaveBeenCalled();

    // Now start bound as USER_A, then drop boundUserId to null mid-flight.
    runtimeHarness.boundUserId = USER_A;
    const deferred = createDeferred<{ ok: true; value: MeetingTrackerHits }>();
    actionsMock.loadMeetingTrackerHits.mockReturnValueOnce(deferred.promise);
    renderCardNullable(makeBaseProps());
    const pending = queryHarness.registered!.queryFn({ signal: new AbortController().signal });
    runtimeHarness.boundUserId = null;
    deferred.resolve({ ok: true, value: makeHits() });

    await expect(pending).rejects.toMatchObject({
      message: 'stale-session',
      isStaleSession: true,
    });
  });

  it('disables query and fails closed when userId prop is null or boundUserId switches to another user', async () => {
    queryHarness.state.data = makeHits();
    const nullUserTree = renderCardNullable(makeBaseProps({ userId: null }));
    expect(nullUserTree).toBeNull();
    expect(queryHarness.registered?.enabled).toBe(false);
    await expect(
      queryHarness.registered!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toMatchObject({
      message: 'stale-session',
      isStaleSession: true,
    });
    expect(actionsMock.loadMeetingTrackerHits).not.toHaveBeenCalled();

    // Start valid as USER_A, switch boundUserId to USER_B mid-flight.
    const deferred = createDeferred<{ ok: true; value: MeetingTrackerHits }>();
    actionsMock.loadMeetingTrackerHits.mockReturnValueOnce(deferred.promise);
    renderCardNullable(makeBaseProps({ userId: USER_A }));
    expect(queryHarness.registered?.enabled).toBe(true);
    const pending = queryHarness.registered!.queryFn({ signal: new AbortController().signal });
    runtimeHarness.boundUserId = USER_B;
    deferred.resolve({ ok: true, value: makeHits() });

    await expect(pending).rejects.toMatchObject({
      message: 'stale-session',
      isStaleSession: true,
    });
  });

  it('rejects in-flight responses when component unmounts or scope switches to another meeting', async () => {
    const deferredUnmount = createDeferred<{ ok: true; value: MeetingTrackerHits }>();
    actionsMock.loadMeetingTrackerHits.mockReturnValueOnce(deferredUnmount.promise);
    renderCardNullable(makeBaseProps({ meetingId: MEETING_A }));
    const req1 = queryHarness.registered!.queryFn({ signal: new AbortController().signal });

    // Unmount before response lands.
    resetHookDriver();
    deferredUnmount.resolve({ ok: true, value: makeHits() });
    await expect(req1).rejects.toMatchObject({
      message: 'stale-session',
      isStaleSession: true,
    });

    // Re-mount on MEETING_A, then switch scope to MEETING_B mid-flight.
    const deferredScope = createDeferred<{ ok: true; value: MeetingTrackerHits }>();
    actionsMock.loadMeetingTrackerHits.mockReturnValueOnce(deferredScope.promise);
    renderCardNullable(makeBaseProps({ meetingId: MEETING_A }));
    const req2 = queryHarness.registered!.queryFn({ signal: new AbortController().signal });

    renderCardNullable(makeBaseProps({ meetingId: MEETING_B }));
    deferredScope.resolve({ ok: true, value: makeHits({ meetingId: MEETING_A }) });
    await expect(req2).rejects.toMatchObject({
      message: 'stale-session',
      isStaleSession: true,
      scope: scopeFor({ meetingId: MEETING_A }),
      epoch: 1,
    });
  });
});

describe('MeetingTrackerHitsCard - fenced onKernelError reporting', () => {
  it('forwards onKernelError only when signal is live and online tenant/epoch/scope still match', async () => {
    const kernelErr = new Error('HTTP 401');
    actionsMock.loadMeetingTrackerHits.mockImplementationOnce(
      async (deps: { onKernelError?: (e: unknown) => void }) => {
        deps.onKernelError?.(kernelErr);
        return { ok: false, reason: 'auth' as const };
      },
    );

    renderCardNullable(makeBaseProps());
    await expect(
      queryHarness.registered!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toMatchObject({
      reason: 'auth',
      scope: scopeFor(),
      epoch: 1,
    });
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledWith(kernelErr);
  });

  it('suppresses late onKernelError after org switch, unbound user, epoch bump, abort, or unmount', async () => {
    const scenarios: Array<{ name: string; mutate: (ac: AbortController) => void }> = [
      {
        name: 'org switch',
        mutate: () => {
          runtimeHarness.sessionState = {
            status: 'active',
            serverUrl: SERVER_URL,
            orgSlug: ORG_BETA,
          };
        },
      },
      {
        name: 'unbound user',
        mutate: () => {
          runtimeHarness.boundUserId = null;
        },
      },
      {
        name: 'epoch bump',
        mutate: () => {
          runtimeHarness.epoch = 2;
        },
      },
      {
        name: 'aborted signal',
        mutate: (ac) => {
          ac.abort();
        },
      },
      {
        name: 'scope switch',
        mutate: () => {
          renderCardNullable(makeBaseProps({ meetingId: MEETING_B }));
        },
      },
      {
        name: 'unmount',
        mutate: () => {
          resetHookDriver();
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
      runtimeHarness.reportKernelError.mockReset();

      let capturedOnKernelError: ((err: unknown) => void) | undefined;
      const deferred = createDeferred<{ ok: false; reason: 'auth' }>();
      actionsMock.loadMeetingTrackerHits.mockImplementationOnce(
        async (deps: { onKernelError?: (e: unknown) => void }) => {
          capturedOnKernelError = deps.onKernelError;
          return deferred.promise;
        },
      );

      renderCardNullable(makeBaseProps());
      const ac = new AbortController();
      const pending = queryHarness.registered!.queryFn({ signal: ac.signal });
      expect(capturedOnKernelError).toBeDefined();

      scenario.mutate(ac);
      capturedOnKernelError!(new Error(`late 401 (${scenario.name})`));
      deferred.resolve({ ok: false, reason: 'auth' });

      await expect(pending).rejects.toMatchObject({
        message: 'stale-session',
        isStaleSession: true,
      });
      expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
    }
  });
});

describe('MeetingTrackerHitsCard - session.subscribe teardown & stale-session recovery', () => {
  it('subscribes to session, cancels/removes exact query on org switch or sign-out, and unsubscribes on unmount', () => {
    const expectedKey = ['meetings', 'tracker-hits', SERVER_URL, ORG_ALPHA, USER_A, MEETING_A];
    renderCardNullable(makeBaseProps());
    expect(runtimeHarness.listeners.size).toBe(1);

    // Org switch tears down stale tenant query.
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER_URL,
      orgSlug: ORG_BETA,
    };
    runtimeHarness.emitSessionChange();
    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({
      queryKey: expectedKey,
      exact: true,
    });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: expectedKey,
      exact: true,
    });

    // Sign-out also tears down query.
    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();
    runtimeHarness.sessionState = { status: 'signed-out', notice: null };
    runtimeHarness.emitSessionChange();
    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({
      queryKey: expectedKey,
      exact: true,
    });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: expectedKey,
      exact: true,
    });

    // Unmount cleans up subscription.
    resetHookDriver();
    expect(runtimeHarness.listeners.size).toBe(0);
  });

  it('recovers once on scope re-entry and removes poisoned stale-session cache on scope exit', () => {
    const expectedKeyA = ['meetings', 'tracker-hits', SERVER_URL, ORG_ALPHA, USER_A, MEETING_A];
    const staleErr = makeStaleSessionError(scopeFor({ meetingId: MEETING_A }), 1);

    // Enter scope with a stale-session error while online: resets query once without looping.
    queryHarness.state.isError = true;
    queryHarness.state.error = staleErr;
    const onScopeRevoked = vi.fn();
    const onMeetingNotFound = vi.fn();
    const propsA = makeBaseProps({ meetingId: MEETING_A, onScopeRevoked, onMeetingNotFound });

    renderCardNullable(propsA);
    expect(queryHarness.resetQueries).toHaveBeenCalledTimes(1);
    expect(queryHarness.resetQueries).toHaveBeenCalledWith({
      queryKey: expectedKeyA,
      exact: true,
    });
    expect(onScopeRevoked).not.toHaveBeenCalled();
    expect(onMeetingNotFound).not.toHaveBeenCalled();

    // Re-rendering with a fresh stale error in the same scope:epoch must not trigger a reset loop.
    queryHarness.state.error = makeStaleSessionError(scopeFor({ meetingId: MEETING_A }), 1);
    renderCardNullable(propsA);
    expect(queryHarness.resetQueries).toHaveBeenCalledTimes(1);

    // Leaving MEETING_A while still on a stale-session error removes the poisoned query entry.
    queryHarness.state.isError = false;
    queryHarness.state.error = null;
    renderCardNullable(makeBaseProps({ meetingId: MEETING_B }));
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: expectedKeyA,
      exact: true,
    });
  });

  it('recovers via session.subscribe when session finishes binding while sitting on a stale-session error', () => {
    const expectedKey = ['meetings', 'tracker-hits', SERVER_URL, ORG_ALPHA, USER_A, MEETING_A];
    const staleErr = makeStaleSessionError(scopeFor(), 1);
    runtimeHarness.boundUserId = null;
    queryHarness.state.isError = true;
    queryHarness.state.error = staleErr;

    renderCardNullable(makeBaseProps());
    expect(queryHarness.resetQueries).not.toHaveBeenCalled();

    // Session binds to USER_A and notifies subscribers.
    runtimeHarness.boundUserId = USER_A;
    runtimeHarness.emitSessionChange();
    expect(queryHarness.resetQueries).toHaveBeenCalledTimes(1);
    expect(queryHarness.resetQueries).toHaveBeenCalledWith({
      queryKey: expectedKey,
      exact: true,
    });
  });

  it('does not auto-reset on real non-stale errors', () => {
    queryHarness.state.isError = true;
    queryHarness.state.error = makeReasonError('network', {
      scope: scopeFor(),
      epoch: 1,
    });
    const tree = renderCardNullable(makeBaseProps());
    expect(tree).toBeNull();
    expect(queryHarness.resetQueries).not.toHaveBeenCalled();
  });
});

describe('MeetingTrackerHitsCard - scoped error-effect fencing for revocation & not-found', () => {
  it('fires onScopeRevoked and onMeetingNotFound once for matching scope and epoch', () => {
    const onScopeRevoked = vi.fn();
    const onMeetingNotFound = vi.fn();
    const authErr = makeReasonError('auth', { scope: scopeFor(), epoch: 1 });

    queryHarness.state.isError = true;
    queryHarness.state.error = authErr;
    const props = makeBaseProps({ onScopeRevoked, onMeetingNotFound });
    renderCardNullable(props);
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);
    expect(onMeetingNotFound).not.toHaveBeenCalled();

    // Same error instance does not double-fire.
    renderCardNullable(props);
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);

    // Not-found error fires onMeetingNotFound once.
    queryHarness.state.error = makeReasonError('not-found', { scope: scopeFor(), epoch: 1 });
    renderCardNullable(props);
    expect(onMeetingNotFound).toHaveBeenCalledTimes(1);
  });

  it('ignores stale auth/not-found errors from Meeting 1, older epoch, missing stamps, or disabled props', () => {
    const onScopeRevoked = vi.fn();
    const onMeetingNotFound = vi.fn();

    // 1. Error stamped with MEETING_A cannot fire callbacks when card is on MEETING_B.
    queryHarness.state.isError = true;
    queryHarness.state.error = makeReasonError('auth', {
      scope: scopeFor({ meetingId: MEETING_A }),
      epoch: 1,
    });
    renderCardNullable(makeBaseProps({ meetingId: MEETING_B, onScopeRevoked, onMeetingNotFound }));
    expect(onScopeRevoked).not.toHaveBeenCalled();

    queryHarness.state.error = makeReasonError('not-found', {
      scope: scopeFor({ meetingId: MEETING_A }),
      epoch: 1,
    });
    renderCardNullable(makeBaseProps({ meetingId: MEETING_B, onScopeRevoked, onMeetingNotFound }));
    expect(onMeetingNotFound).not.toHaveBeenCalled();

    // 2. Stale epoch (error epoch 1 vs current cache epoch 2) is ignored.
    runtimeHarness.epoch = 2;
    queryHarness.state.error = makeReasonError('auth', {
      scope: scopeFor({ meetingId: MEETING_B }),
      epoch: 1,
    });
    renderCardNullable(makeBaseProps({ meetingId: MEETING_B, onScopeRevoked, onMeetingNotFound }));
    expect(onScopeRevoked).not.toHaveBeenCalled();

    // 3. Error without scope/epoch stamps fails closed.
    queryHarness.state.error = makeReasonError('not-found');
    renderCardNullable(makeBaseProps({ meetingId: MEETING_B, onScopeRevoked, onMeetingNotFound }));
    expect(onMeetingNotFound).not.toHaveBeenCalled();

    // 4. Matching scope/epoch still suppressed when read-only, no live detail, or no transcript.
    queryHarness.state.error = makeReasonError('auth', {
      scope: scopeFor({ meetingId: MEETING_B }),
      epoch: 2,
    });
    renderCardNullable(
      makeBaseProps({
        meetingId: MEETING_B,
        isReadOnly: true,
        onScopeRevoked,
        onMeetingNotFound,
      }),
    );
    renderCardNullable(
      makeBaseProps({
        meetingId: MEETING_B,
        hasLiveDetail: false,
        onScopeRevoked,
        onMeetingNotFound,
      }),
    );
    renderCardNullable(
      makeBaseProps({
        meetingId: MEETING_B,
        hasTranscript: false,
        onScopeRevoked,
        onMeetingNotFound,
      }),
    );
    expect(onScopeRevoked).not.toHaveBeenCalled();
  });
});

describe('MeetingTrackerHitsCard - transcript invalidation & seek timestamp clamping', () => {
  it('invalidates hits on none -> real signature only when dataUpdatedAt > 0, and skips first observation', () => {
    const expectedKey = ['meetings', 'tracker-hits', SERVER_URL, ORG_ALPHA, USER_A, MEETING_A];

    // First observation with 'none' and no cached data yet.
    queryHarness.state.dataUpdatedAt = 0;
    renderCardNullable(makeBaseProps({ transcriptSignature: 'none' }));
    expect(queryHarness.invalidateQueries).not.toHaveBeenCalled();

    // Transition 'none' -> 'sig-1' while dataUpdatedAt === 0 skips redundant invalidation.
    renderCardNullable(makeBaseProps({ transcriptSignature: 'sig-1' }));
    expect(queryHarness.invalidateQueries).not.toHaveBeenCalled();

    // Subsequent 'sig-1' -> 'sig-2' invalidates.
    queryHarness.state.dataUpdatedAt = 1_700_000_000_000;
    renderCardNullable(makeBaseProps({ transcriptSignature: 'sig-2' }));
    expect(queryHarness.invalidateQueries).toHaveBeenCalledTimes(1);
    expect(queryHarness.invalidateQueries).toHaveBeenCalledWith({
      queryKey: expectedKey,
      exact: true,
    });

    // Dropping back 'sig-2' -> 'none' does not trigger a spurious invalidation.
    renderCardNullable(makeBaseProps({ transcriptSignature: 'none' }));
    expect(queryHarness.invalidateQueries).toHaveBeenCalledTimes(1);

    // Fresh scope starting at 'none', then hits populate (dataUpdatedAt > 0), then 'none' -> 'sig-real' MUST invalidate.
    queryHarness.invalidateQueries.mockClear();
    const expectedKeyB = ['meetings', 'tracker-hits', SERVER_URL, ORG_ALPHA, USER_A, MEETING_B];
    queryHarness.state.dataUpdatedAt = 0;
    renderCardNullable(makeBaseProps({ meetingId: MEETING_B, transcriptSignature: 'none' }));
    expect(queryHarness.invalidateQueries).not.toHaveBeenCalled();

    queryHarness.state.dataUpdatedAt = 1_700_000_005_000;
    renderCardNullable(makeBaseProps({ meetingId: MEETING_B, transcriptSignature: 'none' }));
    expect(queryHarness.invalidateQueries).not.toHaveBeenCalled();

    renderCardNullable(makeBaseProps({ meetingId: MEETING_B, transcriptSignature: 'sig-real' }));
    expect(queryHarness.invalidateQueries).toHaveBeenCalledTimes(1);
    expect(queryHarness.invalidateQueries).toHaveBeenCalledWith({
      queryKey: expectedKeyB,
      exact: true,
    });
  });

  it('filters non-finite seconds and clamps negative/fractional seconds to non-negative integers', () => {
    const onJumpToSecond = vi.fn();
    queryHarness.state.data = makeHits({
      hits: [
        {
          id: TERM_ID_1,
          term: 'bao gia',
          count: 7,
          seconds: [12.9, -5, 0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 65.4],
          more: true,
        },
      ],
    });
    queryHarness.state.dataUpdatedAt = 1_700_000_000_000;

    const tree = renderCard(makeBaseProps({ onJumpToSecond }));
    const chips = findAllElements(tree, (el) => el.type === stubComponents.Pressable);
    expect(chips).toHaveLength(4);

    const labels = chips.map((chip) => extractText(chip));
    expect(labels).toEqual(['00:12', '00:00', '00:00', '01:05']);

    for (const chip of chips) {
      expect(chip.props['accessibilityRole']).toBe('button');
      const style = chip.props['style'] as { minHeight?: number; minWidth?: number };
      expect(style.minHeight).toBeGreaterThanOrEqual(48);
      expect(style.minWidth).toBeGreaterThanOrEqual(48);
      (chip.props['onPress'] as () => void)();
    }

    expect(onJumpToSecond.mock.calls.map((call) => call[0])).toEqual([12, 0, 0, 65]);
  });
});

describe('MeetingTrackerHitsCard - static source hygiene guardrails', () => {
  it('preserves SPDX, exact query key, zero kernel-contract imports, zero em dashes, and 48px targets', () => {
    const src = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingTrackerHitsCard.tsx'),
      'utf8',
    );
    expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(src).toContain('refetchOnWindowFocus: false');
    expect(src).toContain('session.subscribe');
    expect(src).not.toContain('@ludy/kernel-contract');
    expect(src).not.toContain('\u2014');
    expect(src).toContain("['meetings', 'tracker-hits', serverUrl, orgSlug, userId ?? '', meetingId]");
    expect(src).toContain('minHeight: 48');
    expect(src).toContain('minWidth: 48');
  });
});
