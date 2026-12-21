// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for Mobile OverdueReminderCard (#11257):
// 1. Fail-closed userId / session.boundUserId() binding and non-empty query keys,
// 2. Fenced onKernelError in both loadMeetingOverdueItems and loadMeetingReminderWords,
// 3. Scoped React Query cache purging on revocation, restriction, ineligibility, and tenant/epoch changes,
// 4. Synchronous Retry tap lock and bounded stale-session recovery,
// 5. Offline-capable local Copy/Share on cached drafts (isSameTenantEpoch without !cur.readOnly),
// 6. Hermes-safe Unicode title scrubbing, TextInput edit lock during vyLoading/shareActing,
//    and accessibilityRole="alert" / accessibilityLiveRegion="polite" on status/error banners.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClient } from '@tanstack/react-query';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { SharePort } from '../src/platform/share.ts';
import { safeMeetingErrorKey } from '../src/screens/meetings/model.ts';
import {
  REMINDER_MAX_CHARS,
  type ReminderOverdueItems,
} from '../src/screens/meetings/slice3y-model.ts';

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

interface RegisteredOverdueQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
}

interface QueryFilterArg {
  queryKey?: readonly unknown[];
  exact?: boolean;
  predicate?: (query: { queryKey: readonly unknown[] }) => boolean;
}

interface MockOverdueQueryState {
  data: ReminderOverdueItems | undefined;
  isPending: boolean;
  isFetching: boolean;
  isError: boolean;
  error:
    | (Error & {
        reason?: string;
        retryAfterSeconds?: number | null;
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

const SERVER = 'https://api.example.test';
const OTHER_SERVER = 'https://other.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const ITEM_1 = '00000000-0000-4000-8000-000000000301';
const ITEM_2 = '00000000-0000-4000-8000-000000000302';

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
    clientFor: vi.fn((_serverUrl: string) => ({})),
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
  const invalidateQueries = vi.fn(async (_arg?: QueryFilterArg) => undefined);
  const qc = {
    removeQueries,
    cancelQueries,
    invalidateQueries,
  } as unknown as QueryClient;
  return {
    qc,
    removeQueries,
    cancelQueries,
    invalidateQueries,
    registered: null as RegisteredOverdueQuery | null,
    state: {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: false,
      error: null,
      refetch: vi.fn(async () => undefined),
    } as MockOverdueQueryState,
  };
});

const actionsMock = vi.hoisted(() => ({
  loadMeetingOverdueItems: vi.fn(),
  loadMeetingReminderWords: vi.fn(),
}));

const stubComponents = vi.hoisted(() => {
  const View = (props: Record<string, unknown>) => props;
  const Text = (props: Record<string, unknown>) => props;
  const TextInput = (props: Record<string, unknown>) => props;
  const Pressable = (props: Record<string, unknown>) => props;
  const ActivityIndicator = (props: Record<string, unknown>) => props;
  const Badge = (props: Record<string, unknown>) => props;
  const Banner = (props: Record<string, unknown>) => props;
  const Body = (props: Record<string, unknown>) => props;
  const ChoiceChip = (props: Record<string, unknown>) => props;
  const PrimaryButton = (props: Record<string, unknown>) => props;
  const SecondaryButton = (props: Record<string, unknown>) => props;
  const SectionHeading = (props: Record<string, unknown>) => props;
  return {
    View,
    Text,
    TextInput,
    Pressable,
    ActivityIndicator,
    Badge,
    Banner,
    Body,
    ChoiceChip,
    PrimaryButton,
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
  ActivityIndicator: stubComponents.ActivityIndicator,
  Pressable: stubComponents.Pressable,
  Text: stubComponents.Text,
  TextInput: stubComponents.TextInput,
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

vi.mock('../src/screens/meetings/actions.ts', () => ({
  loadMeetingOverdueItems: (...args: unknown[]) => actionsMock.loadMeetingOverdueItems(...args),
  loadMeetingReminderWords: (...args: unknown[]) => actionsMock.loadMeetingReminderWords(...args),
}));

const {
  OverdueReminderCard,
  UNBOUND_OVERDUE_USER_KEY,
  MAX_OVERDUE_ITEM_TITLE_CODE_POINTS,
  isStrictlyBoundOverdueUser,
  buildOverdueItemsQueryKey,
  createOverdueItemsPurgeFilter,
  dispatchFencedOverdueKernelError,
  sanitizeOverdueItemTitle,
} = await import('../src/screens/meetings/OverdueReminderCard.tsx');

type OverdueCardProps = Parameters<typeof OverdueReminderCard>[0];
const trVi = createTranslator('vi');
const MOBILE_ROOT = join(import.meta.dirname, '..');

function makeOverdueData(
  items: ReminderOverdueItems['items'] = [
    { itemId: ITEM_1, title: 'Chốt hợp đồng Q1', dueOn: '2026-12-01' },
    { itemId: ITEM_2, title: 'Gửi báo giá khách hàng', dueOn: '2026-12-10' },
  ],
  meetingId = MEETING_1,
): ReminderOverdueItems {
  return { meetingId, items };
}

function makeSharePort(overrides: Partial<SharePort> = {}): SharePort {
  return {
    copyText: vi.fn(async () => true),
    shareText: vi.fn(async () => 'shared' as const),
    ...overrides,
  };
}

function makeCardProps(overrides: Partial<OverdueCardProps> = {}): OverdueCardProps {
  return {
    meetingId: MEETING_1,
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'member',
    hasPublishedMinutes: true,
    resultsRestricted: false,
    locale: 'vi',
    aiEnabled: true,
    isReadOnly: false,
    hasLiveDetail: true,
    accessRevoked: false,
    sharePort: makeSharePort(),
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
    if (Object.is(cur.type, component)) {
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
  component: unknown,
  label: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, component).find((el) => el.props['label'] === label);
}

function findTextInput(node: ReactNode): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.TextInput)[0];
}

function findItemPressables(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.Pressable).filter(
    (el) => el.props['accessibilityRole'] === 'button',
  );
}

function findBodyTexts(node: ReactNode): string[] {
  return findElementsByType(node, stubComponents.Body)
    .map((el) => el.props['children'])
    .filter((child): child is string => typeof child === 'string');
}

function findViewsWithLiveRegion(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.View).filter(
    (el) => typeof el.props['accessibilityLiveRegion'] === 'string',
  );
}

function pressElement(el: ReactElement<Record<string, unknown>> | undefined): void {
  if (!el) throw new Error('Expected interactive element to be present');
  const onPress = el.props['onPress'];
  if (typeof onPress !== 'function') {
    throw new Error('Expected element to have an onPress function');
  }
  (onPress as () => void)();
}

function changeInputText(
  el: ReactElement<Record<string, unknown>> | undefined,
  value: string,
): void {
  if (!el) throw new Error('Expected TextInput element to be present');
  const onChangeText = el.props['onChangeText'];
  if (typeof onChangeText !== 'function') {
    throw new Error('Expected TextInput to have an onChangeText function');
  }
  (onChangeText as (next: string) => void)(value);
}

function createDriver() {
  let latestProps: OverdueCardProps | null = null;
  let latestTree: ReactNode = null;

  function renderOnce(props: OverdueCardProps): ReactNode {
    latestProps = props;
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.pendingEffects = [];
    hookDriver.dirty = false;
    const tree = OverdueReminderCard(props);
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

  function render(props: OverdueCardProps): ReactNode {
    let tree = renderOnce(props);
    let safety = 0;
    while (hookDriver.dirty && safety < 25) {
      safety += 1;
      tree = renderOnce(props);
    }
    if (safety >= 25) {
      throw new Error('OverdueReminderCard exceeded render convergence limit');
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

  queryHarness.registered = null;
  queryHarness.removeQueries.mockReset();
  queryHarness.cancelQueries.mockReset();
  queryHarness.cancelQueries.mockImplementation(async () => undefined);
  queryHarness.invalidateQueries.mockReset();
  queryHarness.invalidateQueries.mockImplementation(async () => undefined);
  queryHarness.state = {
    data: makeOverdueData(),
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => undefined),
  };

  actionsMock.loadMeetingOverdueItems.mockReset();
  actionsMock.loadMeetingReminderWords.mockReset();
}

describe('OverdueReminderCard hardening (#11257)', () => {
  beforeEach(() => {
    resetHarness();
  });

  afterEach(() => {
    resetHarness();
  });

  it('0. enforces Hermes regex safety, SPDX header, read-only hermes-unicode import, and source hygiene', () => {
    const src = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/OverdueReminderCard.tsx'),
      'utf8',
    );
    expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    // Strict Hermes constraints: zero ES2018 Unicode property escapes and zero regex lookbehinds
    expect(src).not.toMatch(/\\[pP]\{/);
    expect(src).not.toContain('(?<=');
    expect(src).not.toContain('(?<!');
    // Zero em dashes and zero kernel-contract references
    expect(src).not.toContain('\u2014');
    expect(src).not.toContain(['@ludy', 'kernel-contract'].join('/'));
    expect(src).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/);
    // Imports Hermes helper read-only and uses required hardening guards
    expect(src).toContain("from './hermes-unicode.ts'");
    expect(src).toContain('useQueryClient');
    expect(src).toContain('retryActingRef');
    expect(src).toContain('isSameTenantEpoch');
    expect(src).toContain('editable={!vyLoading && !shareActing}');
    expect(src).toContain('accessibilityLiveRegion="polite"');
    expect(src).toContain('staleTime: Infinity');
    expect(src).toContain('refetchOnWindowFocus: false');
    expect(src).toContain('minHeight: 48');
  });

  it('1. enforces fail-closed userId binding and never places empty string in overdueQueryKey', async () => {
    // Pure binding helper
    expect(isStrictlyBoundOverdueUser(USER_1, USER_1)).toBe(true);
    expect(isStrictlyBoundOverdueUser(` ${USER_1} `, `  ${USER_1} `)).toBe(true);
    expect(isStrictlyBoundOverdueUser(null, USER_1)).toBe(false);
    expect(isStrictlyBoundOverdueUser(undefined, USER_1)).toBe(false);
    expect(isStrictlyBoundOverdueUser('', USER_1)).toBe(false);
    expect(isStrictlyBoundOverdueUser('   ', USER_1)).toBe(false);
    expect(isStrictlyBoundOverdueUser(USER_1, null)).toBe(false);
    expect(isStrictlyBoundOverdueUser(USER_1, '')).toBe(false);
    expect(isStrictlyBoundOverdueUser(USER_1, '   ')).toBe(false);
    expect(isStrictlyBoundOverdueUser(USER_2, USER_1)).toBe(false);

    // Pure query-key helper never emits ''
    expect(
      buildOverdueItemsQueryKey({
        serverUrl: SERVER,
        orgSlug: ORG_A,
        userId: null,
        meetingId: MEETING_1,
      }),
    ).toEqual(['meetings', 'overdue-items', SERVER, ORG_A, UNBOUND_OVERDUE_USER_KEY, MEETING_1]);
    expect(
      buildOverdueItemsQueryKey({
        serverUrl: SERVER,
        orgSlug: ORG_A,
        userId: '   ',
        meetingId: MEETING_1,
      }),
    ).toEqual(['meetings', 'overdue-items', SERVER, ORG_A, UNBOUND_OVERDUE_USER_KEY, MEETING_1]);
    expect(
      buildOverdueItemsQueryKey({
        serverUrl: SERVER,
        orgSlug: ORG_A,
        userId: ` ${USER_1} `,
        meetingId: MEETING_1,
      }),
    ).toEqual(['meetings', 'overdue-items', SERVER, ORG_A, USER_1, MEETING_1]);

    // Component gate: boundUserId === null fails closed (never enables query or fires RPC)
    runtimeHarness.boundUserId = null;
    const driver = createDriver();
    let tree = driver.render(makeCardProps({ userId: USER_1 }));
    expect(tree).toBeNull();
    expect(queryHarness.registered?.enabled).toBe(false);
    await expect(
      queryHarness.registered!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('stale-session');
    expect(actionsMock.loadMeetingOverdueItems).not.toHaveBeenCalled();

    // Blank userId fails closed and never produces '' in queryKey
    runtimeHarness.boundUserId = USER_1;
    tree = driver.render(makeCardProps({ userId: '   ' }));
    expect(tree).toBeNull();
    expect(queryHarness.registered?.enabled).toBe(false);
    expect(queryHarness.registered?.queryKey[4]).toBe(UNBOUND_OVERDUE_USER_KEY);
    expect(queryHarness.registered?.queryKey).not.toContain('');
    await expect(
      queryHarness.registered!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('stale-session');
    expect(actionsMock.loadMeetingOverdueItems).not.toHaveBeenCalled();

    // Mismatched boundUserId fails closed
    runtimeHarness.boundUserId = USER_2;
    tree = driver.render(makeCardProps({ userId: USER_1 }));
    expect(tree).toBeNull();
    expect(queryHarness.registered?.enabled).toBe(false);
    await expect(
      queryHarness.registered!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('stale-session');
    expect(actionsMock.loadMeetingOverdueItems).not.toHaveBeenCalled();

    // Once bindUser settles to USER_1 via session.subscribe, card enables cleanly
    runtimeHarness.boundUserId = USER_1;
    runtimeHarness.emitSessionChange();
    tree = driver.flushDirty();
    expect(tree).not.toBeNull();
    expect(queryHarness.registered?.enabled).toBe(true);
    expect(queryHarness.registered?.queryKey[4]).toBe(USER_1);
  });

  it('2. fences onKernelError in both loadMeetingOverdueItems and loadMeetingReminderWords against stale unmount, abort, tenant switch, epoch bump, and sequence mismatch', async () => {
    // Pure fence helper coverage
    const reportSpy = vi.fn();
    const err401 = new Error('HTTP 401');
    expect(
      dispatchFencedOverdueKernelError(
        {
          mounted: true,
          currentScope: 's1',
          activeScope: 's1',
          aborted: false,
          currentSeq: 2,
          expectedSeq: 2,
          sameOnlineTenantEpoch: true,
        },
        reportSpy,
        err401,
      ),
    ).toBe(true);
    expect(reportSpy).toHaveBeenCalledTimes(1);

    reportSpy.mockClear();
    for (const staleFence of [
      { mounted: false, currentScope: 's1', activeScope: 's1', aborted: false, currentSeq: 2, expectedSeq: 2, sameOnlineTenantEpoch: true },
      { mounted: true, currentScope: 's2', activeScope: 's1', aborted: false, currentSeq: 2, expectedSeq: 2, sameOnlineTenantEpoch: true },
      { mounted: true, currentScope: 's1', activeScope: 's1', aborted: true, currentSeq: 2, expectedSeq: 2, sameOnlineTenantEpoch: true },
      { mounted: true, currentScope: 's1', activeScope: 's1', aborted: false, currentSeq: 3, expectedSeq: 2, sameOnlineTenantEpoch: true },
      { mounted: true, currentScope: 's1', activeScope: 's1', aborted: false, currentSeq: 2, expectedSeq: 2, sameOnlineTenantEpoch: false },
    ]) {
      expect(dispatchFencedOverdueKernelError(staleFence, reportSpy, err401)).toBe(false);
    }
    expect(reportSpy).not.toHaveBeenCalled();

    // Behavioral: loadMeetingOverdueItems onKernelError suppressed on abort, tenant switch, epoch bump, unmount
    const capturedOverdueCallbacks: Array<(err: unknown) => void> = [];
    const d1 = createDeferred<{ ok: false; reason: 'auth' }>();
    actionsMock.loadMeetingOverdueItems.mockImplementation(
      (deps: { onKernelError: (err: unknown) => void }) => {
        capturedOverdueCallbacks.push(deps.onKernelError);
        return d1.promise;
      },
    );

    const driver = createDriver();
    driver.render(makeCardProps());
    const ac1 = new AbortController();
    const p1 = queryHarness.registered!.queryFn({ signal: ac1.signal });
    expect(capturedOverdueCallbacks).toHaveLength(1);

    // Aborted signal suppresses reportKernelError
    ac1.abort();
    capturedOverdueCallbacks[0]!(err401);
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
    d1.resolve({ ok: false, reason: 'auth' });
    await expect(p1).rejects.toThrow('stale-session');

    // Tenant switch before late 401 suppresses reportKernelError
    const d2 = createDeferred<{ ok: false; reason: 'auth' }>();
    actionsMock.loadMeetingOverdueItems.mockImplementation(
      (deps: { onKernelError: (err: unknown) => void }) => {
        capturedOverdueCallbacks.push(deps.onKernelError);
        return d2.promise;
      },
    );
    const p2 = queryHarness.registered!.queryFn({ signal: new AbortController().signal });
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    runtimeHarness.emitSessionChange();
    capturedOverdueCallbacks[1]!(err401);
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
    d2.resolve({ ok: false, reason: 'auth' });
    await expect(p2).rejects.toThrow('stale-session');

    // Restore ORG_A and verify active in-flight loadMeetingOverdueItems DOES report 401
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    runtimeHarness.emitSessionChange();
    driver.flushDirty();
    const d3 = createDeferred<{ ok: false; reason: 'auth' }>();
    actionsMock.loadMeetingOverdueItems.mockImplementation(
      (deps: { onKernelError: (err: unknown) => void }) => {
        capturedOverdueCallbacks.push(deps.onKernelError);
        return d3.promise;
      },
    );
    const p3 = queryHarness.registered!.queryFn({ signal: new AbortController().signal });
    capturedOverdueCallbacks[2]!(err401);
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledWith(err401);
    d3.resolve({ ok: false, reason: 'auth' });
    await expect(p3).rejects.toThrow('auth');

    // Behavioral: loadMeetingReminderWords onKernelError suppressed when wordsSeqRef advances (item switch) or epoch bumps
    resetHarness();
    const capturedWordsCallbacks: Array<(err: unknown) => void> = [];
    const wordsDef1 = createDeferred<{ ok: false; reason: 'auth' }>();
    actionsMock.loadMeetingReminderWords.mockImplementation(
      (deps: { onKernelError: (err: unknown) => void }) => {
        capturedWordsCallbacks.push(deps.onKernelError);
        return wordsDef1.promise;
      },
    );

    const driver2 = createDriver();
    let tree = driver2.render(makeCardProps());
    pressElement(findItemPressables(tree)[0]);
    tree = driver2.flushDirty();

    pressElement(
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        trVi('meetings.detail.reminder.vyButton'),
      ),
    );
    tree = driver2.flushDirty();
    expect(capturedWordsCallbacks).toHaveLength(1);

    // Switching selected item bumps wordsSeqRef -> late 401 from first Vy call must NOT call reportKernelError
    pressElement(findItemPressables(tree)[1]);
    tree = driver2.flushDirty();
    capturedWordsCallbacks[0]!(err401);
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
    wordsDef1.resolve({ ok: false, reason: 'auth' });
    tree = await driver2.settle();

    // Start second Vy call, then bump epoch -> late 401 must NOT call reportKernelError
    const wordsDef2 = createDeferred<{ ok: false; reason: 'auth' }>();
    actionsMock.loadMeetingReminderWords.mockImplementation(
      (deps: { onKernelError: (err: unknown) => void }) => {
        capturedWordsCallbacks.push(deps.onKernelError);
        return wordsDef2.promise;
      },
    );
    pressElement(
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        trVi('meetings.detail.reminder.vyButton'),
      ),
    );
    tree = driver2.flushDirty();
    runtimeHarness.epoch += 1;
    runtimeHarness.emitSessionChange();
    capturedWordsCallbacks[1]!(err401);
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
    wordsDef2.resolve({ ok: false, reason: 'auth' });
    await driver2.settle();
  });

  it('3. purges overdue-items React Query cache on accessRevoked, resultsRestricted, !eligible, and tenant/epoch changes without touching sibling orgs or offline cache', () => {
    // Verify real QueryClient behavior with createOverdueItemsPurgeFilter
    const realQc = new QueryClient();
    const kOrgAM1 = ['meetings', 'overdue-items', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const kOrgAM1Unbound = [
      'meetings',
      'overdue-items',
      SERVER,
      ORG_A,
      UNBOUND_OVERDUE_USER_KEY,
      MEETING_1,
    ] as const;
    const kOrgAM2 = ['meetings', 'overdue-items', SERVER, ORG_A, USER_1, MEETING_2] as const;
    const kOrgBM1 = ['meetings', 'overdue-items', SERVER, ORG_B, USER_1, MEETING_1] as const;
    const kOtherServer = [
      'meetings',
      'overdue-items',
      OTHER_SERVER,
      ORG_A,
      USER_1,
      MEETING_1,
    ] as const;

    for (const k of [kOrgAM1, kOrgAM1Unbound, kOrgAM2, kOrgBM1, kOtherServer]) {
      realQc.setQueryData(k, { seeded: true });
    }
    // Meeting-scoped purge removes all entries for MEETING_1 in ORG_A, keeps MEETING_2 and ORG_B
    realQc.removeQueries(
      createOverdueItemsPurgeFilter({ serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_1 }),
    );
    expect(realQc.getQueryData(kOrgAM1)).toBeUndefined();
    expect(realQc.getQueryData(kOrgAM1Unbound)).toBeUndefined();
    expect(realQc.getQueryData(kOrgAM2)).toBeDefined();
    expect(realQc.getQueryData(kOrgBM1)).toBeDefined();
    expect(realQc.getQueryData(kOtherServer)).toBeDefined();

    // Blank meetingId filter never escalates into an org-wide purge
    realQc.setQueryData(kOrgAM1, { seeded: true });
    realQc.removeQueries(
      createOverdueItemsPurgeFilter({ serverUrl: SERVER, orgSlug: ORG_A, meetingId: '' }),
    );
    expect(realQc.getQueryData(kOrgAM1)).toBeDefined();
    expect(realQc.getQueryData(kOrgAM2)).toBeDefined();

    // Org-scoped purge (meetingId omitted) removes remaining ORG_A entries, keeps ORG_B and OTHER_SERVER
    realQc.removeQueries(createOverdueItemsPurgeFilter({ serverUrl: SERVER, orgSlug: ORG_A }));
    expect(realQc.getQueryData(kOrgAM1)).toBeUndefined();
    expect(realQc.getQueryData(kOrgAM2)).toBeUndefined();
    expect(realQc.getQueryData(kOrgBM1)).toBeDefined();
    expect(realQc.getQueryData(kOtherServer)).toBeDefined();

    // Behavioral: card calls queryClient.removeQueries on accessRevoked, resultsRestricted, !eligible, and tenant/epoch changes
    const driver = createDriver();
    driver.render(makeCardProps());
    expect(queryHarness.removeQueries).not.toHaveBeenCalled();

    // Transitioning online -> offline on same bound tenant/epoch MUST NOT purge cache
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: ORG_A,
      readOnly: true,
    };
    runtimeHarness.emitSessionChange();
    driver.render(makeCardProps({ isReadOnly: true }));
    expect(queryHarness.removeQueries).not.toHaveBeenCalled();

    // Restore online
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    runtimeHarness.emitSessionChange();
    driver.render(makeCardProps({ isReadOnly: false }));
    expect(queryHarness.removeQueries).not.toHaveBeenCalled();

    // accessRevoked -> purges org overdue-items family
    driver.render(makeCardProps({ accessRevoked: true }));
    expect(queryHarness.removeQueries).toHaveBeenCalledTimes(1);
    expect(queryHarness.removeQueries.mock.calls[0]?.[0]?.queryKey).toEqual([
      'meetings',
      'overdue-items',
      SERVER,
      ORG_A,
    ]);

    // resultsRestricted -> purges meeting overdue-items family
    queryHarness.removeQueries.mockClear();
    driver.render(makeCardProps({ accessRevoked: false, resultsRestricted: false }));
    expect(queryHarness.removeQueries).not.toHaveBeenCalled();
    driver.render(makeCardProps({ resultsRestricted: true }));
    expect(queryHarness.removeQueries).toHaveBeenCalledTimes(1);
    expect(queryHarness.removeQueries.mock.calls[0]?.[0]?.queryKey).toEqual([
      'meetings',
      'overdue-items',
      SERVER,
      ORG_A,
    ]);
    expect(
      queryHarness.removeQueries.mock.calls[0]?.[0]?.predicate?.({ queryKey: kOrgAM1 }),
    ).toBe(true);
    expect(
      queryHarness.removeQueries.mock.calls[0]?.[0]?.predicate?.({ queryKey: kOrgAM2 }),
    ).toBe(false);

    // !eligible (role becomes viewer) -> purges meeting overdue-items family
    queryHarness.removeQueries.mockClear();
    driver.render(makeCardProps({ resultsRestricted: false }));
    driver.render(makeCardProps({ role: 'viewer' }));
    expect(queryHarness.removeQueries).toHaveBeenCalledTimes(1);

    // Epoch bump via session.subscribe -> purges cache
    queryHarness.removeQueries.mockClear();
    driver.render(makeCardProps({ role: 'member' }));
    runtimeHarness.epoch += 1;
    runtimeHarness.emitSessionChange();
    expect(queryHarness.removeQueries).toHaveBeenCalledTimes(1);

    // Tenant switch via session.subscribe -> purges cache
    queryHarness.removeQueries.mockClear();
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    runtimeHarness.emitSessionChange();
    expect(queryHarness.removeQueries).toHaveBeenCalledTimes(1);
  });

  it('4. enforces synchronous retryActingRef double-tap lock and recovers cleanly from transient stale-session errors', async () => {
    // Part A: Rapid synchronous double-tap on Retry before isFetching updates fires refetch only once
    const refetchDef = createDeferred<void>();
    const refetch = vi.fn(() => refetchDef.promise);
    const rateLimitErr = Object.assign(new Error('rate-limited'), {
      reason: 'rate-limited',
      retryAfterSeconds: 20,
      epoch: 1,
    });
    queryHarness.state = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: rateLimitErr,
      refetch,
    };

    const driver = createDriver();
    let tree = driver.render(makeCardProps());
    const retryBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      trVi('meetings.prep.retry'),
    );
    expect(retryBtn?.props['disabled']).toBe(false);

    // Synchronous double-tap before React re-renders
    pressElement(retryBtn);
    pressElement(retryBtn);
    expect(refetch).toHaveBeenCalledTimes(1);

    // Re-rendered button shows busy & disabled even if React Query isFetching is still false
    tree = driver.flushDirty();
    const retryMidFlight = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      trVi('meetings.prep.retry'),
    );
    expect(retryMidFlight?.props['busy']).toBe(true);
    expect(retryMidFlight?.props['disabled']).toBe(true);
    pressElement(retryMidFlight);
    expect(refetch).toHaveBeenCalledTimes(1);

    // Resolving refetch releases lock so Retry becomes enabled again
    refetchDef.resolve();
    tree = await driver.settle();
    const retryAfter = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      trVi('meetings.prep.retry'),
    );
    expect(retryAfter?.props['busy']).toBe(false);
    expect(retryAfter?.props['disabled']).toBe(false);

    // Part B: Transient stale-session recovery when session stabilizes instead of permanently hiding the card
    resetHarness();
    const recoveryDef = createDeferred<void>();
    const recoveryRefetch = vi.fn(() => recoveryDef.promise);
    const staleErr = Object.assign(new Error('stale-session'), { stale: true, epoch: 1 });
    queryHarness.state = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: staleErr,
      refetch: recoveryRefetch,
    };

    // Start in offline session -> does not fire refetch yet, hides card while offline with 0 items
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: ORG_A,
      readOnly: true,
    };
    const driver2 = createDriver();
    let tree2 = driver2.render(makeCardProps({ isReadOnly: true }));
    expect(tree2).toBeNull();
    expect(recoveryRefetch).not.toHaveBeenCalled();

    // Session stabilizes online on epoch 2 -> bounded single recovery refetch triggers and card shows loading (not null!)
    runtimeHarness.epoch = 2;
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    runtimeHarness.emitSessionChange();
    tree2 = driver2.render(makeCardProps({ isReadOnly: false }));
    expect(recoveryRefetch).toHaveBeenCalledTimes(1);
    expect(tree2).not.toBeNull();
    expect(findBodyTexts(tree2)).toContain(trVi('meetings.detail.reminder.loading'));

    // If recovery refetch still ends with stale-session at the same epoch, does NOT loop; renders Retry button instead of hiding permanently
    recoveryDef.resolve();
    tree2 = await driver2.settle();
    expect(recoveryRefetch).toHaveBeenCalledTimes(1);
    expect(tree2).not.toBeNull();
    const fallbackRetry = findButtonByLabel(
      tree2,
      stubComponents.SecondaryButton,
      trVi('meetings.prep.retry'),
    );
    expect(fallbackRetry?.props['disabled']).toBe(false);

    // Part C: Regression test for P1 deadlock: manual Retry transitions into stale-session BEFORE finally clears retryActing
    resetHarness();
    const manualRetryDef = createDeferred<void>();
    const autoRecoverDef = createDeferred<void>();
    let refetchCallCount = 0;
    const transitionRefetch = vi.fn(() => {
      refetchCallCount += 1;
      if (refetchCallCount === 1) return manualRetryDef.promise;
      return autoRecoverDef.promise;
    });
    queryHarness.state = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: Object.assign(new Error('rate-limited'), { reason: 'rate-limited', epoch: 1 }),
      refetch: transitionRefetch,
    };
    const driver3 = createDriver();
    let tree3 = driver3.render(makeCardProps());
    pressElement(
      findButtonByLabel(tree3, stubComponents.SecondaryButton, trVi('meetings.prep.retry')),
    );
    expect(transitionRefetch).toHaveBeenCalledTimes(1);
    tree3 = driver3.flushDirty();

    // While manual retryActing is still true, React Query transitions to stale-session
    queryHarness.state = {
      ...queryHarness.state,
      error: Object.assign(new Error('stale-session'), { stale: true, epoch: 1 }),
    };
    tree3 = driver3.render(makeCardProps());
    expect(findBodyTexts(tree3)).toContain(trVi('meetings.detail.reminder.loading'));

    // Manual Retry promise finishes -> retryActing clears -> canRecoverStaleSession flips true -> bounded recovery runs!
    manualRetryDef.resolve();
    tree3 = await driver3.settle();
    expect(transitionRefetch).toHaveBeenCalledTimes(2);
    autoRecoverDef.resolve();
    tree3 = await driver3.settle();
    // After recovery finishes, never deadlocks on spinner; Retry button is available
    expect(
      findButtonByLabel(tree3, stubComponents.SecondaryButton, trVi('meetings.prep.retry'))?.props[
        'disabled'
      ],
    ).toBe(false);
  });

  it('5. allows local Copy and Share on cached drafts while offline (isReadOnly + cur.readOnly) while keeping Vy network calls gated', async () => {
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: ORG_A,
      readOnly: true,
    };
    const sharePort = makeSharePort();
    const driver = createDriver();
    const offlineProps = makeCardProps({ isReadOnly: true, aiEnabled: true, sharePort });

    let tree = driver.render(offlineProps);
    expect(tree).not.toBeNull();
    expect(queryHarness.registered?.enabled).toBe(false);
    expect(findBodyTexts(tree)).toContain(trVi('meetings.detail.reminder.offlineNote'));

    // Select a cached overdue item offline
    pressElement(findItemPressables(tree)[0]);
    tree = driver.flushDirty();

    // Vy wording network button is hidden offline
    expect(
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        trVi('meetings.detail.reminder.vyButton'),
      ),
    ).toBeUndefined();

    // Copy works offline
    const copyBtn = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      trVi('meetings.detail.reminder.copyButton'),
    );
    expect(copyBtn?.props['disabled']).toBe(false);
    pressElement(copyBtn);
    tree = await driver.settle();
    expect(sharePort.copyText).toHaveBeenCalledTimes(1);
    expect(findBodyTexts(tree)).toContain(trVi('meetings.detail.reminder.copied'));

    // Share works offline
    const shareBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      trVi('meetings.detail.reminder.shareButton'),
    );
    expect(shareBtn?.props['disabled']).toBe(false);
    pressElement(shareBtn);
    tree = await driver.settle();
    expect(sharePort.shareText).toHaveBeenCalledTimes(1);
    expect(findBodyTexts(tree)).toContain(trVi('meetings.detail.reminder.shared'));

    // Tenant switch while offline mid-copy still blocks stale feedback and wipes composer state
    const offlineCopyDef = createDeferred<boolean>();
    const sharePort2 = makeSharePort({ copyText: vi.fn(() => offlineCopyDef.promise) });
    tree = driver.render(makeCardProps({ isReadOnly: true, sharePort: sharePort2 }));
    pressElement(
      findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        trVi('meetings.detail.reminder.copyButton'),
      ),
    );
    tree = driver.flushDirty();
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: ORG_B,
      readOnly: true,
    };
    runtimeHarness.emitSessionChange();
    tree = driver.flushDirty();
    expect(tree).toBeNull();
    offlineCopyDef.resolve(true);
    await driver.settle();
    expect(driver.tree()).toBeNull();
  });

  it('6. scrubs item.title via Hermes-safe helpers, locks TextInput during vyLoading/shareActing, announces banners via live regions, and works 100% with AI off', async () => {
    // Pure Hermes-safe title sanitizer coverage
    const nfdTitle = 'Chốt hợp đồng'.normalize('NFD');
    const dirtyTitle = `  ${nfdTitle}\u202E\u200B\u0007\n\tQ1\uD800\uFE0F  `;
    expect(sanitizeOverdueItemTitle(dirtyTitle)).toBe('Chốt hợp đồng Q1');
    expect(sanitizeOverdueItemTitle('\u200B\u202E\uDC00\uD800')).toBe('');

    const emojiTitle = '🚀'.repeat(MAX_OVERDUE_ITEM_TITLE_CODE_POINTS + 15);
    const boundedTitle = sanitizeOverdueItemTitle(emojiTitle);
    expect(Array.from(boundedTitle)).toHaveLength(MAX_OVERDUE_ITEM_TITLE_CODE_POINTS);

    // Component rendering with dirty title
    queryHarness.state = {
      ...queryHarness.state,
      data: makeOverdueData([
        { itemId: ITEM_1, title: dirtyTitle, dueOn: '2026-12-01' },
      ]),
    };

    const wordsDef = createDeferred<{
      ok: true;
      value: { ai: 'used'; words: { greeting: string; closing: string } };
    }>();
    actionsMock.loadMeetingReminderWords.mockReturnValue(wordsDef.promise);

    const copyDef = createDeferred<boolean>();
    const sharePort = makeSharePort({ copyText: vi.fn(() => copyDef.promise) });

    const driver = createDriver();
    let tree = driver.render(makeCardProps({ sharePort, aiEnabled: true }));

    // Item display text & accessibilityLabel are both Hermes-scrubbed
    const itemBtn = findItemPressables(tree)[0];
    expect(findBodyTexts(itemBtn)).toContain('Chốt hợp đồng Q1');
    const a11yLabel = String(itemBtn?.props['accessibilityLabel'] ?? '');
    expect(a11yLabel).toContain('Chốt hợp đồng Q1');
    expect(a11yLabel).not.toContain('\u202E');
    expect(a11yLabel).not.toContain('\u200B');
    expect(a11yLabel).not.toContain('\uD800');

    // Select item -> TextInput editable when idle
    pressElement(itemBtn);
    tree = driver.flushDirty();
    expect(findTextInput(tree)?.props['editable']).toBe(true);

    // During vyLoading -> TextInput editable is false
    pressElement(
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        trVi('meetings.detail.reminder.vyButton'),
      ),
    );
    tree = driver.flushDirty();
    expect(findTextInput(tree)?.props['editable']).toBe(false);

    wordsDef.resolve({
      ok: true,
      value: { ai: 'used', words: { greeting: 'Xin chào,', closing: 'Cảm ơn.' } },
    });
    tree = await driver.settle();
    expect(findTextInput(tree)?.props['editable']).toBe(true);

    // Vy status info notice wrapped in polite live region
    const liveViewsAfterVy = findViewsWithLiveRegion(tree);
    expect(
      liveViewsAfterVy.some(
        (v) =>
          v.props['accessibilityLiveRegion'] === 'polite' &&
          findBodyTexts(v).includes(trVi('meetings.detail.reminder.wording.used')),
      ),
    ).toBe(true);

    // During shareActing -> TextInput editable is false
    pressElement(
      findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        trVi('meetings.detail.reminder.copyButton'),
      ),
    );
    tree = driver.flushDirty();
    expect(findTextInput(tree)?.props['editable']).toBe(false);

    copyDef.resolve(false);
    tree = await driver.settle();
    expect(findTextInput(tree)?.props['editable']).toBe(true);

    // Share error banner wrapped with accessibilityRole="alert" and accessibilityLiveRegion="polite"
    const liveViewsAfterShareErr = findViewsWithLiveRegion(tree);
    expect(
      liveViewsAfterShareErr.some(
        (v) =>
          v.props['accessibilityRole'] === 'alert' &&
          v.props['accessibilityLiveRegion'] === 'polite' &&
          findBodyTexts(v).includes(trVi('meetings.detail.reminder.shareUnavailable')),
      ),
    ).toBe(true);

    // Too-long draft banner has accessibilityRole="alert" and accessibilityLiveRegion="polite"
    changeInputText(findTextInput(tree), 'A'.repeat(REMINDER_MAX_CHARS + 5));
    tree = driver.flushDirty();
    expect(
      findViewsWithLiveRegion(tree).some(
        (v) =>
          v.props['accessibilityRole'] === 'alert' &&
          v.props['accessibilityLiveRegion'] === 'polite' &&
          findBodyTexts(v).includes(
            trVi('meetings.detail.reminder.tooLong', { max: String(REMINDER_MAX_CHARS) }),
          ),
      ),
    ).toBe(true);

    // Empty draft banner has accessibilityRole="alert" and accessibilityLiveRegion="polite"
    changeInputText(findTextInput(tree), '   ');
    tree = driver.flushDirty();
    expect(
      findViewsWithLiveRegion(tree).some(
        (v) =>
          v.props['accessibilityRole'] === 'alert' &&
          v.props['accessibilityLiveRegion'] === 'polite' &&
          findBodyTexts(v).includes(trVi('meetings.detail.reminder.emptyDraft')),
      ),
    ).toBe(true);

    // Works 100% with AI off: deterministic draft + Copy succeeds without calling Vy RPC
    resetHarness();
    const aiOffShare = makeSharePort();
    const driverAiOff = createDriver();
    let aiOffTree = driverAiOff.render(makeCardProps({ aiEnabled: false, sharePort: aiOffShare }));
    pressElement(findItemPressables(aiOffTree)[0]);
    aiOffTree = driverAiOff.flushDirty();
    expect(
      findViewsWithLiveRegion(aiOffTree).some(
        (v) =>
          v.props['accessibilityLiveRegion'] === 'polite' &&
          findBodyTexts(v).includes(trVi('meetings.detail.reminder.aiOffNote')),
      ),
    ).toBe(true);
    pressElement(
      findButtonByLabel(
        aiOffTree,
        stubComponents.PrimaryButton,
        trVi('meetings.detail.reminder.copyButton'),
      ),
    );
    aiOffTree = await driverAiOff.settle();
    expect(aiOffShare.copyText).toHaveBeenCalledTimes(1);
    expect(actionsMock.loadMeetingReminderWords).not.toHaveBeenCalled();

    // Query error banner has accessibilityRole="alert" and accessibilityLiveRegion="polite"
    resetHarness();
    queryHarness.state = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: Object.assign(new Error('refused'), { reason: 'refused', epoch: 1 }),
      refetch: vi.fn(async () => undefined),
    };
    const driverErr = createDriver();
    const errTree = driverErr.render(makeCardProps());
    expect(
      findViewsWithLiveRegion(errTree).some(
        (v) =>
          v.props['accessibilityRole'] === 'alert' &&
          v.props['accessibilityLiveRegion'] === 'polite' &&
          findBodyTexts(v).includes(trVi(safeMeetingErrorKey('refused'))),
      ),
    ).toBe(true);
  });
});
