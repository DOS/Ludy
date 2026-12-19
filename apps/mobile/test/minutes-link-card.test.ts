// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral and regression tests for Mobile MinutesLinkCard (#10079):
// cross-user boundUserId tenant isolation, immediate secret URL wipe on session/readOnly transitions,
// deduped onScopeRevoked effect outside queryFn, same-scope return mutationSeqRef lock safety,
// Alert.alert double-tap guard and fresh latestRef closure reads, serialized Share/Copy rejection and
// post-revoke race safety, minutes-link-off/not-published cleanup, and Retry button busy guard.

import type { QueryClient } from '@tanstack/react-query';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { SharePort } from '../src/platform/share.ts';
import {
  MINUTES_PAGE_PATH,
  type MinutesLinkItem,
  type MinutesLinkItems,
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

interface RegisteredLinksQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
}

interface MockLinksQueryState {
  data: MinutesLinkItems | undefined;
  dataUpdatedAt: number;
  isPending: boolean;
  isFetching: boolean;
  isError: boolean;
  error:
    | (Error & {
        reason?: string;
        retryAfterSeconds?: number | null;
        scope?: string;
        epoch?: number;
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
  invalidateQueries: vi.fn(async () => undefined),
  registered: null as RegisteredLinksQuery | null,
  state: {
    data: {
      enabled: true,
      items: [],
    } as MinutesLinkItems | undefined,
    dataUpdatedAt: 1,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => undefined),
  } as MockLinksQueryState,
}));

const actionsMock = vi.hoisted(() => ({
  loadMeetingMinutesLinks: vi.fn(),
  createMeetingMinutesLink: vi.fn(),
  revokeMeetingMinutesLink: vi.fn(),
}));

const stubComponents = vi.hoisted(() => {
  const View = (props: Record<string, unknown>) => props;
  const Text = (props: Record<string, unknown>) => props;
  const ActivityIndicator = (props: Record<string, unknown>) => props;
  const Badge = (props: Record<string, unknown>) => props;
  const Banner = (props: Record<string, unknown>) => props;
  const Body = (props: Record<string, unknown>) => props;
  const PrimaryButton = (props: Record<string, unknown>) => props;
  const SecondaryButton = (props: Record<string, unknown>) => props;
  const SectionHeading = (props: Record<string, unknown>) => props;
  return {
    View,
    Text,
    ActivityIndicator,
    Badge,
    Banner,
    Body,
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
    useQueryClient: () =>
      ({
        invalidateQueries: queryHarness.invalidateQueries,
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
  ActivityIndicator: stubComponents.ActivityIndicator,
  Alert: {
    alert: (...args: [string, string, AlertButtonArg[]?, AlertOptionsArg?]) =>
      alertHarness.alert(...args),
  },
  Text: stubComponents.Text,
  View: stubComponents.View,
}));

vi.mock('../src/runtime.ts', async () => {
  const { createTranslator: makeTranslator } = await import('../src/i18n.ts');
  const translate = makeTranslator('vi');
  return {
    SERVER_POLICY: { kind: 'custom' as const },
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
  loadMeetingMinutesLinks: (...args: unknown[]) => actionsMock.loadMeetingMinutesLinks(...args),
  createMeetingMinutesLink: (...args: unknown[]) => actionsMock.createMeetingMinutesLink(...args),
  revokeMeetingMinutesLink: (...args: unknown[]) => actionsMock.revokeMeetingMinutesLink(...args),
}));

const { MinutesLinkCard } = await import('../src/screens/meetings/MinutesLinkCard.tsx');

type CardProps = Parameters<typeof MinutesLinkCard>[0];

const t = createTranslator('vi');
const SERVER = 'https://api.example.test';
const OTHER_SERVER = 'https://other.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const LINK_1 = '00000000-0000-4000-8000-000000000301';
const LINK_2 = '00000000-0000-4000-8000-000000000302';
const TOKEN_1 = 'a'.repeat(43);
const TOKEN_2 = 'b'.repeat(43);
const SHARE_URL_1 = `${SERVER}${MINUTES_PAGE_PATH}#${TOKEN_1}`;
const SHARE_URL_2 = `${SERVER}${MINUTES_PAGE_PATH}#${TOKEN_2}`;

function makeLiveLinkItem(overrides: Partial<MinutesLinkItem> = {}): MinutesLinkItem {
  return {
    id: LINK_1,
    state: 'live',
    createdAt: '2026-12-18T08:00:00.000Z',
    expiresAt: '2027-01-17T08:00:00.000Z',
    revokedAt: null,
    views: 0,
    firstViewedAt: null,
    ...overrides,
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
    meetingTitle: 'Hop giao ban tuan 51',
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'owner',
    isRecorder: true,
    hasPublishedMinutes: true,
    locale: 'vi',
    isReadOnly: false,
    sharePort: makeSharePort(),
    onScopeRevoked: vi.fn(),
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
  component: unknown,
  label: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, component).find((el) => el.props['label'] === label);
}

function findBodyText(node: ReactNode, text: string): boolean {
  return findElementsByType(node, stubComponents.Body).some((el) => el.props['children'] === text);
}

function findTextValue(node: ReactNode, text: string): boolean {
  return findElementsByType(node, stubComponents.Text).some((el) => el.props['children'] === text);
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
    const tree = MinutesLinkCard(props);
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
      throw new Error('MinutesLinkCard exceeded render convergence limit');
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
      for (let tick = 0; tick < 6; tick += 1) {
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

  queryHarness.invalidateQueries.mockClear();
  queryHarness.registered = null;
  queryHarness.state = {
    data: {
      enabled: true,
      items: [makeLiveLinkItem()],
    },
    dataUpdatedAt: 1,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => undefined),
  };

  actionsMock.loadMeetingMinutesLinks.mockReset();
  actionsMock.createMeetingMinutesLink.mockReset();
  actionsMock.revokeMeetingMinutesLink.mockReset();
}

describe('MinutesLinkCard hardening (#10079)', () => {
  let activeDriver: ReturnType<typeof createCardDriver> | null = null;

  beforeEach(() => {
    resetHarness();
  });

  afterEach(() => {
    activeDriver?.unmount();
    activeDriver = null;
  });

  it('rejects stale queryFn and create/revoke callbacks when boundUserId switches on the same (serverUrl, orgSlug)', async () => {
    const queryDeferred = createDeferred<{ ok: true; value: MinutesLinkItems }>();
    const createDeferredOutcome = createDeferred<{
      ok: true;
      value: { linkId: string; path: string; token: string; expiresAt: string };
    }>();
    const revokeDeferredOutcome = createDeferred<{
      ok: true;
      value: { linkId: string; revokedAt: string };
    }>();

    actionsMock.loadMeetingMinutesLinks.mockReturnValueOnce(queryDeferred.promise);
    actionsMock.createMeetingMinutesLink.mockReturnValueOnce(createDeferredOutcome.promise);
    actionsMock.revokeMeetingMinutesLink.mockReturnValueOnce(revokeDeferredOutcome.promise);

    const onScopeRevoked = vi.fn();
    const driver = createCardDriver();
    activeDriver = driver;
    const props = makeProps({ onScopeRevoked });

    let tree = driver.render(props);
    const registered = queryHarness.registered;
    expect(registered).not.toBeNull();

    // 1. Start queryFn for USER_1, switch boundUserId -> USER_2 on same (SERVER, ORG_A)
    const ac = new AbortController();
    const queryPromise = registered!.queryFn({ signal: ac.signal });
    runtimeHarness.boundUserId = USER_2;
    queryDeferred.resolve({ ok: true, value: { enabled: true, items: [] } });
    await expect(queryPromise).rejects.toThrow('stale-session');
    expect(onScopeRevoked).not.toHaveBeenCalled();

    // 2. Restore USER_1, start create, switch boundUserId -> USER_2 mid-flight
    runtimeHarness.boundUserId = USER_1;
    const createBtn = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.minutesLink.createButton'),
    );
    expect(createBtn).toBeDefined();
    (createBtn!.props['onPress'] as () => void)();
    tree = driver.flushDirty();
    expect(actionsMock.createMeetingMinutesLink).toHaveBeenCalledTimes(1);

    runtimeHarness.boundUserId = USER_2;
    createDeferredOutcome.resolve({
      ok: true,
      value: {
        linkId: LINK_1,
        path: `${MINUTES_PAGE_PATH}#${TOKEN_1}`,
        token: TOKEN_1,
        expiresAt: '2027-01-17T08:00:00.000Z',
      },
    });
    tree = await driver.settle();
    expect(findTextValue(tree, SHARE_URL_1)).toBe(false);
    expect(findBodyText(tree, t('meetings.minutesLink.createdSuccess'))).toBe(false);
    expect(queryHarness.invalidateQueries).not.toHaveBeenCalled();

    // 3. Restore USER_1, confirm revoke, switch boundUserId -> USER_2 mid-flight
    runtimeHarness.boundUserId = USER_1;
    const revokeBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.minutesLink.revokeButton'),
    );
    expect(revokeBtn).toBeDefined();
    (revokeBtn!.props['onPress'] as () => void)();
    expect(alertHarness.calls).toHaveLength(1);
    const confirmBtn = alertHarness.calls[0]?.buttons.find((b) => b.style === 'destructive');
    expect(confirmBtn?.onPress).toBeTypeOf('function');
    confirmBtn!.onPress!();
    tree = driver.flushDirty();
    expect(actionsMock.revokeMeetingMinutesLink).toHaveBeenCalledTimes(1);

    runtimeHarness.boundUserId = USER_2;
    revokeDeferredOutcome.resolve({
      ok: true,
      value: { linkId: LINK_1, revokedAt: '2026-12-18T09:00:00.000Z' },
    });
    tree = await driver.settle();
    expect(findBodyText(tree, t('meetings.minutesLink.revokedSuccess'))).toBe(false);
    expect(queryHarness.invalidateQueries).not.toHaveBeenCalled();

    // 4. boundUserId === null remains allowed before bindUser settles on initial sign-in
    runtimeHarness.boundUserId = null;
    actionsMock.loadMeetingMinutesLinks.mockResolvedValueOnce({
      ok: true,
      value: { enabled: true, items: [] },
    });
    const nullBoundResult = await queryHarness.registered!.queryFn({
      signal: new AbortController().signal,
    });
    expect(nullBoundResult).toEqual({ enabled: true, items: [] });
  });

  it('wipes secret createdLink URL, feedback, busy flags, and bumps sequence counters via session.subscribe on every invalidation transition', async () => {
    const scenarios: Array<{ name: string; mutate: () => void }> = [
      {
        name: 'signed-out',
        mutate: () => {
          runtimeHarness.sessionState = { status: 'signed-out', notice: null };
        },
      },
      {
        name: 'locked',
        mutate: () => {
          runtimeHarness.sessionState = { status: 'locked', serverUrl: SERVER };
        },
      },
      {
        name: 'readOnly offline',
        mutate: () => {
          runtimeHarness.sessionState = {
            status: 'active',
            serverUrl: SERVER,
            orgSlug: ORG_A,
            readOnly: true,
          };
        },
      },
      {
        name: 'serverUrl switch',
        mutate: () => {
          runtimeHarness.sessionState = {
            status: 'active',
            serverUrl: OTHER_SERVER,
            orgSlug: ORG_A,
          };
        },
      },
      {
        name: 'orgSlug switch',
        mutate: () => {
          runtimeHarness.sessionState = {
            status: 'active',
            serverUrl: SERVER,
            orgSlug: ORG_B,
          };
        },
      },
      {
        name: 'boundUserId switch',
        mutate: () => {
          runtimeHarness.boundUserId = USER_2;
        },
      },
      {
        name: 'meetingsCache epoch bump',
        mutate: () => {
          runtimeHarness.epoch += 1;
        },
      },
    ];

    for (const scenario of scenarios) {
      resetHarness();
      const driver = createCardDriver();
      activeDriver = driver;
      const props = makeProps();
      let tree = driver.render(props);

      // Create a link so secret URL + feedback are rendered
      actionsMock.createMeetingMinutesLink.mockResolvedValueOnce({
        ok: true,
        value: {
          linkId: LINK_1,
          path: `${MINUTES_PAGE_PATH}#${TOKEN_1}`,
          token: TOKEN_1,
          expiresAt: '2027-01-17T08:00:00.000Z',
        },
      });
      const createBtn = findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        t('meetings.minutesLink.createButton'),
      );
      (createBtn!.props['onPress'] as () => void)();
      tree = await driver.settle();
      expect(findTextValue(tree, SHARE_URL_1), `${scenario.name}: URL shown`).toBe(true);
      expect(
        findBodyText(tree, t('meetings.minutesLink.createdSuccess')),
        `${scenario.name}: feedback shown`,
      ).toBe(true);

      // Start an in-flight create so creating=true and actingRef=true
      const inFlightCreate = createDeferred<{
        ok: true;
        value: { linkId: string; path: string; token: string; expiresAt: string };
      }>();
      actionsMock.createMeetingMinutesLink.mockReturnValueOnce(inFlightCreate.promise);
      const createBtn2 = findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        t('meetings.minutesLink.createButton'),
      );
      (createBtn2!.props['onPress'] as () => void)();
      tree = driver.flushDirty();
      expect(
        findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.minutesLink.creating'))
          ?.props['busy'],
        `${scenario.name}: creating busy before transition`,
      ).toBe(true);

      // Emit session transition -> must immediately wipe secret URL, feedback, and busy flags
      scenario.mutate();
      runtimeHarness.emitSessionChange();
      tree = driver.flushDirty();

      expect(findTextValue(tree, SHARE_URL_1), `${scenario.name}: secret URL wiped`).toBe(false);
      expect(
        findBodyText(tree, t('meetings.minutesLink.createdSuccess')),
        `${scenario.name}: feedback cleared`,
      ).toBe(false);
      expect(
        findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.minutesLink.createButton'))
          ?.props['busy'],
        `${scenario.name}: creating cleared`,
      ).toBe(false);

      // Even if session becomes active again on same scope, late resolution of pre-reset request is dropped
      runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
      runtimeHarness.boundUserId = USER_1;
      inFlightCreate.resolve({
        ok: true,
        value: {
          linkId: LINK_2,
          path: `${MINUTES_PAGE_PATH}#${TOKEN_2}`,
          token: TOKEN_2,
          expiresAt: '2027-01-17T08:00:00.000Z',
        },
      });
      tree = await driver.settle();
      expect(findTextValue(tree, SHARE_URL_2), `${scenario.name}: late URL ignored`).toBe(false);

      driver.unmount();
      activeDriver = null;
    }
  });

  it('invokes onScopeRevoked deduped in useEffect (never in queryFn) and on create/revoke module-disabled or auth failures', async () => {
    const onScopeRevoked = vi.fn();
    const driver = createCardDriver();
    activeDriver = driver;
    const props = makeProps({ onScopeRevoked });

    let tree = driver.render(props);

    // 1. queryFn returning auth/module-disabled must NOT call onScopeRevoked inside queryFn
    actionsMock.loadMeetingMinutesLinks.mockResolvedValueOnce({
      ok: false,
      reason: 'module-disabled',
    });
    await expect(
      queryHarness.registered!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('module-disabled');
    expect(onScopeRevoked).not.toHaveBeenCalled();

    // 2. useEffect fires onScopeRevoked once and dedupes across re-renders on same scope + errorReason
    const authErr = Object.assign(new Error('auth'), {
      reason: 'auth',
      scope: `${SERVER}:${ORG_A}:${USER_1}:${MEETING_1}`,
      epoch: 1,
    });
    queryHarness.state = {
      ...queryHarness.state,
      data: undefined,
      isError: true,
      error: authErr,
    };
    driver.render(props);
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);

    // Re-render with same error or equivalent errorReason on same scope -> still 1
    driver.render(props);
    queryHarness.state = {
      ...queryHarness.state,
      error: Object.assign(new Error('auth'), {
        reason: 'auth',
        scope: `${SERVER}:${ORG_A}:${USER_1}:${MEETING_1}`,
        epoch: 1,
      }),
    };
    driver.render(props);
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);

    // 3. Stale scope/epoch/user errors must NOT fire onScopeRevoked
    queryHarness.state = {
      ...queryHarness.state,
      data: { enabled: true, items: [makeLiveLinkItem()] },
      isError: false,
      error: null,
    };
    driver.render(props);

    runtimeHarness.boundUserId = USER_2;
    queryHarness.state = {
      ...queryHarness.state,
      data: undefined,
      isError: true,
      error: Object.assign(new Error('module-disabled'), { reason: 'module-disabled' }),
    };
    driver.render(props);
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);

    runtimeHarness.boundUserId = USER_1;
    queryHarness.state = {
      ...queryHarness.state,
      error: Object.assign(new Error('module-disabled'), {
        reason: 'module-disabled',
        epoch: 99,
      }),
    };
    driver.render(props);
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);

    // 4. Create failing with module-disabled clears createdLink and invokes onScopeRevoked
    queryHarness.state = {
      ...queryHarness.state,
      data: { enabled: true, items: [makeLiveLinkItem()] },
      isError: false,
      error: null,
    };
    tree = driver.render(props);

    actionsMock.createMeetingMinutesLink.mockResolvedValueOnce({
      ok: true,
      value: {
        linkId: LINK_1,
        path: `${MINUTES_PAGE_PATH}#${TOKEN_1}`,
        token: TOKEN_1,
        expiresAt: '2027-01-17T08:00:00.000Z',
      },
    });
    (
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.minutesLink.createButton'))!
        .props['onPress'] as () => void
    )();
    tree = await driver.settle();
    expect(findTextValue(tree, SHARE_URL_1)).toBe(true);

    actionsMock.createMeetingMinutesLink.mockResolvedValueOnce({
      ok: false,
      reason: 'module-disabled',
    });
    (
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.minutesLink.createButton'))!
        .props['onPress'] as () => void
    )();
    tree = await driver.settle();
    expect(findTextValue(tree, SHARE_URL_1)).toBe(false);
    expect(onScopeRevoked).toHaveBeenCalledTimes(2);

    // 5. Revoke failing with auth clears createdLink and invokes onScopeRevoked
    actionsMock.createMeetingMinutesLink.mockResolvedValueOnce({
      ok: true,
      value: {
        linkId: LINK_1,
        path: `${MINUTES_PAGE_PATH}#${TOKEN_1}`,
        token: TOKEN_1,
        expiresAt: '2027-01-17T08:00:00.000Z',
      },
    });
    (
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.minutesLink.createButton'))!
        .props['onPress'] as () => void
    )();
    tree = await driver.settle();
    expect(findTextValue(tree, SHARE_URL_1)).toBe(true);

    actionsMock.revokeMeetingMinutesLink.mockResolvedValueOnce({
      ok: false,
      reason: 'auth',
    });
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.minutesLink.revokeButton'),
      )!.props['onPress'] as () => void
    )();
    const confirmBtn = alertHarness.calls[alertHarness.calls.length - 1]?.buttons.find(
      (b) => b.style === 'destructive',
    );
    confirmBtn!.onPress!();
    tree = await driver.settle();
    expect(findTextValue(tree, SHARE_URL_1)).toBe(false);
    expect(onScopeRevoked).toHaveBeenCalledTimes(3);
  });

  it('prevents stale create and revoke finally blocks from unlocking newer requests after same-scope navigation return', async () => {
    const driver = createCardDriver();
    activeDriver = driver;
    const propsM1 = makeProps({ meetingId: MEETING_1 });
    const propsM2 = makeProps({ meetingId: MEETING_2 });

    // --- Part A: Create same-scope return ---
    let tree = driver.render(propsM1);
    const create1 = createDeferred<{
      ok: true;
      value: { linkId: string; path: string; token: string; expiresAt: string };
    }>();
    const create2 = createDeferred<{
      ok: true;
      value: { linkId: string; path: string; token: string; expiresAt: string };
    }>();
    actionsMock.createMeetingMinutesLink
      .mockReturnValueOnce(create1.promise)
      .mockReturnValueOnce(create2.promise);

    (
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.minutesLink.createButton'))!
        .props['onPress'] as () => void
    )();
    tree = driver.flushDirty();
    expect(actionsMock.createMeetingMinutesLink).toHaveBeenCalledTimes(1);

    // Navigate away to MEETING_2, then back to MEETING_1 while create1 is still in-flight
    driver.render(propsM2);
    tree = driver.render(propsM1);

    // Start create2 on MEETING_1
    const createBtnM1 = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.minutesLink.createButton'),
    );
    expect(createBtnM1?.props['disabled']).toBe(false);
    (createBtnM1!.props['onPress'] as () => void)();
    tree = driver.flushDirty();
    expect(actionsMock.createMeetingMinutesLink).toHaveBeenCalledTimes(2);

    // Resolve stale create1 -> must NOT write URL 1 or unlock create2
    create1.resolve({
      ok: true,
      value: {
        linkId: LINK_1,
        path: `${MINUTES_PAGE_PATH}#${TOKEN_1}`,
        token: TOKEN_1,
        expiresAt: '2027-01-17T08:00:00.000Z',
      },
    });
    tree = await driver.settle();
    expect(findTextValue(tree, SHARE_URL_1)).toBe(false);
    const stillCreatingBtn = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.minutesLink.creating'),
    );
    expect(stillCreatingBtn?.props['busy']).toBe(true);
    expect(stillCreatingBtn?.props['disabled']).toBe(true);

    // Attempting a 3rd create while create2 is still running must be blocked by actingRef
    (stillCreatingBtn!.props['onPress'] as () => void)();
    expect(actionsMock.createMeetingMinutesLink).toHaveBeenCalledTimes(2);

    // Resolve create2 -> displays URL 2 and unlocks cleanly
    create2.resolve({
      ok: true,
      value: {
        linkId: LINK_2,
        path: `${MINUTES_PAGE_PATH}#${TOKEN_2}`,
        token: TOKEN_2,
        expiresAt: '2027-01-17T08:00:00.000Z',
      },
    });
    tree = await driver.settle();
    expect(findTextValue(tree, SHARE_URL_2)).toBe(true);
    expect(
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.minutesLink.createButton'))
        ?.props['busy'],
    ).toBe(false);

    // --- Part B: Revoke same-scope return ---
    const revoke1 = createDeferred<{ ok: true; value: { linkId: string; revokedAt: string } }>();
    const revoke2 = createDeferred<{ ok: true; value: { linkId: string; revokedAt: string } }>();
    actionsMock.revokeMeetingMinutesLink
      .mockReturnValueOnce(revoke1.promise)
      .mockReturnValueOnce(revoke2.promise);

    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.minutesLink.revokeButton'),
      )!.props['onPress'] as () => void
    )();
    alertHarness.calls[alertHarness.calls.length - 1]?.buttons
      .find((b) => b.style === 'destructive')!
      .onPress!();
    tree = driver.flushDirty();
    expect(actionsMock.revokeMeetingMinutesLink).toHaveBeenCalledTimes(1);

    // Navigate away to MEETING_2, then back to MEETING_1 while revoke1 is still in-flight
    driver.render(propsM2);
    tree = driver.render(propsM1);

    // Start revoke2 on MEETING_1
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.minutesLink.revokeButton'),
      )!.props['onPress'] as () => void
    )();
    alertHarness.calls[alertHarness.calls.length - 1]?.buttons
      .find((b) => b.style === 'destructive')!
      .onPress!();
    tree = driver.flushDirty();
    expect(actionsMock.revokeMeetingMinutesLink).toHaveBeenCalledTimes(2);

    // Resolve stale revoke1 -> must NOT write revokedSuccess or unlock revoke2
    revoke1.resolve({
      ok: true,
      value: { linkId: LINK_1, revokedAt: '2026-12-18T09:00:00.000Z' },
    });
    tree = await driver.settle();
    expect(findBodyText(tree, t('meetings.minutesLink.revokedSuccess'))).toBe(false);
    const stillRevokingBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.minutesLink.revoking'),
    );
    expect(stillRevokingBtn?.props['busy']).toBe(true);
    expect(stillRevokingBtn?.props['disabled']).toBe(true);

    // Resolve revoke2 -> writes revokedSuccess and unlocks cleanly
    revoke2.resolve({
      ok: true,
      value: { linkId: LINK_1, revokedAt: '2026-12-18T09:05:00.000Z' },
    });
    tree = await driver.settle();
    expect(findBodyText(tree, t('meetings.minutesLink.revokedSuccess'))).toBe(true);
    expect(
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.minutesLink.revokeButton'),
      )?.props['busy'],
    ).toBe(false);
  });

  it('guards handleConfirmRevoke against stacked alerts and reads fresh latestRef permissions and handlers on confirm', async () => {
    const driver = createCardDriver();
    activeDriver = driver;
    const baseProps = makeProps({ isRecorder: true, role: 'member' });

    let tree = driver.render(baseProps);
    const revokeBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.minutesLink.revokeButton'),
    );
    expect(revokeBtn).toBeDefined();

    // 1. Rapid double-tap opens at most one Alert
    (revokeBtn!.props['onPress'] as () => void)();
    (revokeBtn!.props['onPress'] as () => void)();
    expect(alertHarness.calls).toHaveLength(1);

    // Cancel releases alertOpenRef -> next tap opens a new Alert
    alertHarness.calls[0]!.buttons.find((b) => b.style === 'cancel')!.onPress!();
    (revokeBtn!.props['onPress'] as () => void)();
    expect(alertHarness.calls).toHaveLength(2);

    // onDismiss releases alertOpenRef -> next tap opens a new Alert
    alertHarness.calls[1]!.options?.onDismiss?.();
    (revokeBtn!.props['onPress'] as () => void)();
    expect(alertHarness.calls).toHaveLength(3);

    // Dismiss the 3rd alert before testing live-ref invalidation cases
    alertHarness.calls[2]!.options?.onDismiss?.();

    // 2. While Alert is open, invalidating live props or tenant prevents revoke
    const invalidationCases: Array<{ name: string; mutate: () => void; restore: () => void }> = [
      {
        name: 'isReadOnly flips true',
        mutate: () => {
          driver.render({ ...baseProps, isReadOnly: true });
        },
        restore: () => {
          driver.render(baseProps);
        },
      },
      {
        name: 'canManage drops (member + not recorder)',
        mutate: () => {
          driver.render({ ...baseProps, isRecorder: false, role: 'member' });
        },
        restore: () => {
          driver.render(baseProps);
        },
      },
      {
        name: 'hasPublishedMinutes flips false',
        mutate: () => {
          driver.render({ ...baseProps, hasPublishedMinutes: false });
        },
        restore: () => {
          driver.render(baseProps);
        },
      },
      {
        name: 'boundUserId switches mid-alert',
        mutate: () => {
          runtimeHarness.boundUserId = USER_2;
        },
        restore: () => {
          runtimeHarness.boundUserId = USER_1;
        },
      },
    ];

    for (const tc of invalidationCases) {
      tree = driver.render(baseProps);
      const btn = findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.minutesLink.revokeButton'),
      );
      (btn!.props['onPress'] as () => void)();
      const openedAlert = alertHarness.calls[alertHarness.calls.length - 1]!;
      tc.mutate();
      openedAlert.buttons.find((b) => b.style === 'destructive')!.onPress!();
      await driver.settle();
      expect(actionsMock.revokeMeetingMinutesLink, `${tc.name}: blocked revoke`).not.toHaveBeenCalled();
      tc.restore();
    }

    // 3. While Alert is open on same scope, role/isRecorder updates -> confirm invokes LATEST handler with fresh props
    tree = driver.render({ ...baseProps, isRecorder: true, role: 'member' });
    const freshRevokeBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.minutesLink.revokeButton'),
    );
    (freshRevokeBtn!.props['onPress'] as () => void)();
    const liveAlert = alertHarness.calls[alertHarness.calls.length - 1]!;

    // Re-render on same scope with updated role='admin', isRecorder=false (still canManage=true)
    driver.render({ ...baseProps, isRecorder: false, role: 'admin' });
    actionsMock.revokeMeetingMinutesLink.mockResolvedValueOnce({
      ok: true,
      value: { linkId: LINK_1, revokedAt: '2026-12-18T09:10:00.000Z' },
    });
    liveAlert.buttons.find((b) => b.style === 'destructive')!.onPress!();
    await driver.settle();

    expect(actionsMock.revokeMeetingMinutesLink).toHaveBeenCalledTimes(1);
    expect(actionsMock.revokeMeetingMinutesLink.mock.calls[0]?.[1]).toEqual({
      meetingId: MEETING_1,
      linkId: LINK_1,
      isRecorder: false,
      role: 'admin',
      confirmed: true,
    });
  });

  it('catches Share/Copy rejections, serializes busy state with disabled buttons, and drops late feedback after revoke', async () => {
    const shareText = vi.fn<SharePort['shareText']>();
    const copyText = vi.fn<SharePort['copyText']>();
    const sharePort: SharePort = { shareText, copyText };

    const driver = createCardDriver();
    activeDriver = driver;
    const props = makeProps({ sharePort });
    let tree = driver.render(props);

    // Create LINK_1
    actionsMock.createMeetingMinutesLink.mockResolvedValueOnce({
      ok: true,
      value: {
        linkId: LINK_1,
        path: `${MINUTES_PAGE_PATH}#${TOKEN_1}`,
        token: TOKEN_1,
        expiresAt: '2027-01-17T08:00:00.000Z',
      },
    });
    (
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.minutesLink.createButton'))!
        .props['onPress'] as () => void
    )();
    tree = await driver.settle();
    expect(findTextValue(tree, SHARE_URL_1)).toBe(true);

    // 1. shareText rejects -> caught safely, shows shareUnavailable danger feedback
    shareText.mockRejectedValueOnce(new Error('native share failure'));
    (
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.minutesLink.shareButton'))!
        .props['onPress'] as () => void
    )();
    tree = await driver.settle();
    expect(findBodyText(tree, t('meetings.detail.shareUnavailable'))).toBe(true);

    // 2. copyText rejects -> caught safely, shows shareUnavailable danger feedback
    copyText.mockRejectedValueOnce(new Error('clipboard failure'));
    (
      findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.minutesLink.copyButton'))!
        .props['onPress'] as () => void
    )();
    tree = await driver.settle();
    expect(findBodyText(tree, t('meetings.detail.shareUnavailable'))).toBe(true);

    // 3. Pending share disables Share, Copy, Dismiss and blocks concurrent taps
    const pendingShare = createDeferred<'shared' | 'dismissed' | 'unavailable'>();
    shareText.mockReturnValueOnce(pendingShare.promise);
    (
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.minutesLink.shareButton'))!
        .props['onPress'] as () => void
    )();
    tree = driver.flushDirty();

    const shareBtnBusy = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.minutesLink.shareButton'),
    );
    const copyBtnBusy = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.minutesLink.copyButton'),
    );
    const dismissBtnBusy = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.minutesLink.dismissButton'),
    );
    expect(shareBtnBusy?.props['busy']).toBe(true);
    expect(shareBtnBusy?.props['disabled']).toBe(true);
    expect(copyBtnBusy?.props['busy']).toBe(false);
    expect(copyBtnBusy?.props['disabled']).toBe(true);
    expect(dismissBtnBusy?.props['disabled']).toBe(true);

    // Rapid taps while busy must not invoke shareText/copyText or dismiss
    (shareBtnBusy!.props['onPress'] as () => void)();
    (copyBtnBusy!.props['onPress'] as () => void)();
    (dismissBtnBusy!.props['onPress'] as () => void)();
    expect(shareText).toHaveBeenCalledTimes(2);
    expect(copyText).toHaveBeenCalledTimes(1);
    expect(findTextValue(tree, SHARE_URL_1)).toBe(true);

    pendingShare.resolve('shared');
    tree = await driver.settle();
    expect(findBodyText(tree, t('meetings.minutesLink.sharedSuccess'))).toBe(true);
    expect(
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.minutesLink.shareButton'))
        ?.props['disabled'],
    ).toBe(false);

    // 4. Post-revoke race: share sheet resolves AFTER LINK_1 was revoked -> must NOT overwrite revokedSuccess
    const racedShare = createDeferred<'shared' | 'dismissed' | 'unavailable'>();
    shareText.mockReturnValueOnce(racedShare.promise);
    (
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.minutesLink.shareButton'))!
        .props['onPress'] as () => void
    )();
    tree = driver.flushDirty();

    actionsMock.revokeMeetingMinutesLink.mockResolvedValueOnce({
      ok: true,
      value: { linkId: LINK_1, revokedAt: '2026-12-18T09:15:00.000Z' },
    });
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.minutesLink.revokeButton'),
      )!.props['onPress'] as () => void
    )();
    alertHarness.calls[alertHarness.calls.length - 1]?.buttons
      .find((b) => b.style === 'destructive')!
      .onPress!();
    tree = await driver.settle();
    expect(findTextValue(tree, SHARE_URL_1)).toBe(false);
    expect(findBodyText(tree, t('meetings.minutesLink.revokedSuccess'))).toBe(true);

    // Now resolve the old share sheet -> must be ignored
    racedShare.resolve('shared');
    tree = await driver.settle();
    expect(findBodyText(tree, t('meetings.minutesLink.sharedSuccess'))).toBe(false);
    expect(findBodyText(tree, t('meetings.minutesLink.revokedSuccess'))).toBe(true);

    // 5. Pending copy shows copy busy state, then resolves cleanly
    actionsMock.createMeetingMinutesLink.mockResolvedValueOnce({
      ok: true,
      value: {
        linkId: LINK_2,
        path: `${MINUTES_PAGE_PATH}#${TOKEN_2}`,
        token: TOKEN_2,
        expiresAt: '2027-01-17T08:00:00.000Z',
      },
    });
    (
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.minutesLink.createButton'))!
        .props['onPress'] as () => void
    )();
    tree = await driver.settle();
    expect(findTextValue(tree, SHARE_URL_2)).toBe(true);

    const pendingCopy = createDeferred<boolean>();
    copyText.mockReturnValueOnce(pendingCopy.promise);
    (
      findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.minutesLink.copyButton'))!
        .props['onPress'] as () => void
    )();
    tree = driver.flushDirty();
    expect(
      findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.minutesLink.copyButton'))
        ?.props['busy'],
    ).toBe(true);
    expect(
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.minutesLink.shareButton'))
        ?.props['disabled'],
    ).toBe(true);

    pendingCopy.resolve(true);
    tree = await driver.settle();
    expect(findBodyText(tree, t('meetings.minutesLink.copiedSuccess'))).toBe(true);

    // Dismiss clears secret URL cleanly once not busy
    (
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.minutesLink.dismissButton'),
      )!.props['onPress'] as () => void
    )();
    tree = driver.flushDirty();
    expect(findTextValue(tree, SHARE_URL_2)).toBe(false);
  });

  it('clears createdLink on minutes-link-off, minutes-not-published, and isReadOnly=true, and disables Retry while fetching', async () => {
    const driver = createCardDriver();
    activeDriver = driver;
    const props = makeProps();
    let tree = driver.render(props);

    // Helper to create LINK_1 and confirm URL is shown
    const createLink1 = async () => {
      actionsMock.createMeetingMinutesLink.mockResolvedValueOnce({
        ok: true,
        value: {
          linkId: LINK_1,
          path: `${MINUTES_PAGE_PATH}#${TOKEN_1}`,
          token: TOKEN_1,
          expiresAt: '2027-01-17T08:00:00.000Z',
        },
      });
      (
        findButtonByLabel(
          tree,
          stubComponents.PrimaryButton,
          t('meetings.minutesLink.createButton'),
        )!.props['onPress'] as () => void
      )();
      tree = await driver.settle();
      expect(findTextValue(tree, SHARE_URL_1)).toBe(true);
    };

    // 1. minutes-link-off clears createdLink
    await createLink1();
    actionsMock.createMeetingMinutesLink.mockResolvedValueOnce({
      ok: false,
      reason: 'minutes-link-off',
    });
    (
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.minutesLink.createButton'))!
        .props['onPress'] as () => void
    )();
    tree = await driver.settle();
    expect(findTextValue(tree, SHARE_URL_1)).toBe(false);
    expect(findBodyText(tree, t('meetings.minutesLink.error.disabledByOrg'))).toBe(true);

    // 2. minutes-not-published clears createdLink
    await createLink1();
    actionsMock.createMeetingMinutesLink.mockResolvedValueOnce({
      ok: false,
      reason: 'minutes-not-published',
    });
    (
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.minutesLink.createButton'))!
        .props['onPress'] as () => void
    )();
    tree = await driver.settle();
    expect(findTextValue(tree, SHARE_URL_1)).toBe(false);
    expect(findBodyText(tree, t('meetings.minutesLink.error.notPublished'))).toBe(true);

    // 3. isReadOnly becoming true immediately wipes createdLink (stays wiped when returning online)
    await createLink1();
    tree = driver.render({ ...props, isReadOnly: true });
    expect(findTextValue(tree, SHARE_URL_1)).toBe(false);
    expect(findBodyText(tree, t('meetings.minutesLink.offline'))).toBe(true);

    tree = driver.render({ ...props, isReadOnly: false });
    expect(findTextValue(tree, SHARE_URL_1)).toBe(false);

    // 4. Retry button disables and shows busy while linksQuery.isFetching is true
    const refetch = vi.fn(async () => undefined);
    queryHarness.state = {
      ...queryHarness.state,
      data: undefined,
      isError: true,
      isFetching: true,
      error: Object.assign(new Error('network'), { reason: 'network' }),
      refetch,
    };
    tree = driver.render(props);
    const retryBusyBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.prep.retry'),
    );
    expect(retryBusyBtn?.props['busy']).toBe(true);
    expect(retryBusyBtn?.props['disabled']).toBe(true);
    (retryBusyBtn!.props['onPress'] as () => void)();
    expect(refetch).not.toHaveBeenCalled();

    queryHarness.state = {
      ...queryHarness.state,
      isFetching: false,
    };
    tree = driver.render(props);
    const retryReadyBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.prep.retry'),
    );
    expect(retryReadyBtn?.props['busy']).toBe(false);
    expect(retryReadyBtn?.props['disabled']).toBe(false);
    (retryReadyBtn!.props['onPress'] as () => void)();
    expect(refetch).toHaveBeenCalledTimes(1);
  });
});
