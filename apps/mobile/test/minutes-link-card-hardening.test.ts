// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Mobile MinutesLinkCard hardening (#10968):
// (1) strict fail-closed non-empty userId binding across guards and the links query gate,
// (2) abort + scope + session epoch fencing of all 3 onKernelError callbacks,
// (3) synchronous Retry lock, pre-Alert tenant check and sanitized native share title,
// (4) exact TanStack Query cache purge on auth/module-disabled and finite number clamping,
// (5) alert roles and live regions on error, warning and loading banners.

import type { QueryClient } from '@tanstack/react-query';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { SharePort } from '../src/platform/share.ts';
import {
  MINUTES_LINKS_MAX,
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
  removeQueries: vi.fn(),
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

const {
  MinutesLinkCard,
  MINUTES_SHARE_TITLE_MAX,
  cleanMinutesShareTitle,
  isStrictlyBoundUser,
  safeMinutesLinkViews,
  safeRetryAfterSeconds,
} = await import('../src/screens/meetings/MinutesLinkCard.tsx');

type CardProps = Parameters<typeof MinutesLinkCard>[0];

const t = createTranslator('vi');
const SERVER = 'https://api.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const LINK_1 = '00000000-0000-4000-8000-000000000301';
const TOKEN_1 = 'a'.repeat(43);
const SHARE_URL_1 = `${SERVER}${MINUTES_PAGE_PATH}#${TOKEN_1}`;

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
  queryHarness.removeQueries.mockClear();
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


function findAlertWrappers(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.View).filter(
    (el) => el.props['accessibilityRole'] === 'alert',
  );
}

function linksKey(userId: string = USER_1) {
  return ['meetings', 'minutes-link', SERVER, ORG_A, userId, MEETING_1];
}

describe('MinutesLinkCard pure hardening helpers (#10968)', () => {
  it('binds only an exact, non-empty, non-null user', () => {
    expect(isStrictlyBoundUser(USER_1, USER_1)).toBe(true);
    expect(isStrictlyBoundUser(null, USER_1)).toBe(false);
    expect(isStrictlyBoundUser(USER_1, null)).toBe(false);
    expect(isStrictlyBoundUser(null, null)).toBe(false);
    expect(isStrictlyBoundUser('', '')).toBe(false);
    expect(isStrictlyBoundUser('  ', '  ')).toBe(false);
    expect(isStrictlyBoundUser(USER_2, USER_1)).toBe(false);
  });

  it('cleans the native share title: controls, bidi, zero-width, tags, lone surrogates, NFC, length', () => {
    const nfd = 'Họp giao ban'.normalize('NFD');
    expect(cleanMinutesShareTitle(nfd)).toBe('Họp giao ban'.normalize('NFC'));
    expect(cleanMinutesShareTitle('A\u202eB\u200bC\u0000D')).toBe('ABCD');
    expect(cleanMinutesShareTitle('Line1\nLine2\r\n\tLine3')).toBe('Line1 Line2 Line3');
    expect(cleanMinutesShareTitle('X\ud800Y\udc00Z')).toBe('XYZ');
    expect(cleanMinutesShareTitle('Tag\u{e0041}\u{e0042}s')).toBe('Tags');
    expect(cleanMinutesShareTitle('  \u200b\u202e \n ')).toBeUndefined();
    expect(cleanMinutesShareTitle(42)).toBeUndefined();
    const emoji = '😀'.repeat(MINUTES_SHARE_TITLE_MAX + 20);
    const capped = cleanMinutesShareTitle(emoji)!;
    expect(Array.from(capped)).toHaveLength(MINUTES_SHARE_TITLE_MAX);
    expect(capped).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
  });

  it('clamps retryAfterSeconds and view counts to finite safe integers', () => {
    expect(safeRetryAfterSeconds(2.1)).toBe(3);
    expect(safeRetryAfterSeconds(0)).toBeNull();
    expect(safeRetryAfterSeconds(-5)).toBeNull();
    expect(safeRetryAfterSeconds(Number.NaN)).toBeNull();
    expect(safeRetryAfterSeconds(Number.POSITIVE_INFINITY)).toBeNull();
    expect(safeRetryAfterSeconds(null)).toBeNull();
    expect(safeMinutesLinkViews(7.9)).toBe(7);
    expect(safeMinutesLinkViews(-1)).toBe(0);
    expect(safeMinutesLinkViews(Number.NaN)).toBe(0);
    expect(safeMinutesLinkViews(Number.POSITIVE_INFINITY)).toBe(0);
    expect(safeMinutesLinkViews('3')).toBe(0);
  });
});

describe('MinutesLinkCard hardening (#10968)', () => {
  let activeDriver: ReturnType<typeof createCardDriver> | null = null;

  beforeEach(() => {
    resetHarness();
  });

  afterEach(() => {
    activeDriver?.unmount();
    activeDriver = null;
  });

  it('keeps the links query disabled until the session is bound to the same non-empty user', () => {
    const driver = createCardDriver();
    activeDriver = driver;

    runtimeHarness.boundUserId = null;
    driver.render(makeProps());
    expect(queryHarness.registered?.enabled).toBe(false);

    runtimeHarness.boundUserId = USER_1;
    driver.render(makeProps({ userId: null }));
    expect(queryHarness.registered?.enabled).toBe(false);

    driver.render(makeProps({ userId: '   ' }));
    expect(queryHarness.registered?.enabled).toBe(false);

    driver.render(makeProps());
    expect(queryHarness.registered?.enabled).toBe(true);
  });

  it('re-renders and enables the links query once bindUser settles after the first render', async () => {
    const driver = createCardDriver();
    activeDriver = driver;
    runtimeHarness.boundUserId = null;
    driver.render(makeProps());
    expect(queryHarness.registered?.enabled).toBe(false);

    // The parent binds in its post-commit effect without notifying session subscribers.
    runtimeHarness.boundUserId = USER_1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(hookDriver.dirty).toBe(true);
    driver.flushDirty();
    expect(queryHarness.registered?.enabled).toBe(true);
  });

  it('drops a late create onKernelError after a same-org session epoch bump', async () => {
    const driver = createCardDriver();
    activeDriver = driver;
    const tree = driver.render(makeProps());
    const deferred = createDeferred<unknown>();
    const captured: { onKernelError: ((e: unknown) => void) | null } = { onKernelError: null };
    actionsMock.createMeetingMinutesLink.mockImplementationOnce(
      (deps: { onKernelError: (e: unknown) => void }) => {
        captured.onKernelError = deps.onKernelError;
        return deferred.promise;
      },
    );
    (
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.minutesLink.createButton'))!
        .props['onPress'] as () => void
    )();
    runtimeHarness.epoch += 1;
    captured.onKernelError!(new Error('401'));
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
    deferred.resolve({ ok: false, reason: 'auth' });
    await driver.settle();
    expect(queryHarness.removeQueries).not.toHaveBeenCalled();
  });

  it('fences the load onKernelError by abort signal, user binding and session epoch', async () => {
    const driver = createCardDriver();
    activeDriver = driver;
    driver.render(makeProps());
    const kernelErr = new Error('401');

    // Same scope: forwarded.
    actionsMock.loadMeetingMinutesLinks.mockImplementationOnce(
      async (deps: { onKernelError: (e: unknown) => void }) => {
        deps.onKernelError(kernelErr);
        return { ok: false, reason: 'auth' };
      },
    );
    await expect(
      queryHarness.registered!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('auth');
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    // Aborted signal: dropped.
    const aborted = new AbortController();
    actionsMock.loadMeetingMinutesLinks.mockImplementationOnce(
      async (deps: { onKernelError: (e: unknown) => void }) => {
        aborted.abort();
        deps.onKernelError(kernelErr);
        return { ok: false, reason: 'auth' };
      },
    );
    await expect(queryHarness.registered!.queryFn({ signal: aborted.signal })).rejects.toThrow();
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    // Another user bound before the late reply: dropped.
    actionsMock.loadMeetingMinutesLinks.mockImplementationOnce(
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

    // Cache epoch bumped (sign-out / org wipe) before the late reply: dropped.
    actionsMock.loadMeetingMinutesLinks.mockImplementationOnce(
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
  });

  it('fences create and revoke onKernelError after an org switch', async () => {
    const driver = createCardDriver();
    activeDriver = driver;
    let tree = driver.render(makeProps());

    const createDeferred1 = createDeferred<unknown>();
    const captured: { onKernelError: ((e: unknown) => void) | null } = { onKernelError: null };
    actionsMock.createMeetingMinutesLink.mockImplementationOnce(
      (deps: { onKernelError: (e: unknown) => void }) => {
        captured.onKernelError = deps.onKernelError;
        return createDeferred1.promise;
      },
    );
    (
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.minutesLink.createButton'))!
        .props['onPress'] as () => void
    )();
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    captured.onKernelError!(new Error('403'));
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
    createDeferred1.resolve({ ok: false, reason: 'auth' });
    await driver.settle();
    expect(queryHarness.removeQueries).not.toHaveBeenCalled();

    // Back on the original org, a fresh revoke forwards its kernel error.
    resetHarness();
    const driver2 = createCardDriver();
    activeDriver = driver2;
    tree = driver2.render(makeProps());
    actionsMock.revokeMeetingMinutesLink.mockImplementationOnce(
      async (deps: { onKernelError: (e: unknown) => void }) => {
        deps.onKernelError(new Error('401'));
        return { ok: false, reason: 'auth' };
      },
    );
    (
      findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.minutesLink.revokeButton'))!
        .props['onPress'] as () => void
    )();
    const confirm = alertHarness.calls[0]!.buttons.find((b) => b.style === 'destructive');
    confirm!.onPress!();
    await driver2.settle();
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({ queryKey: linksKey(), exact: true });
  });

  it('locks Retry synchronously so rapid double taps refetch once', async () => {
    const driver = createCardDriver();
    activeDriver = driver;
    const refetchDeferred = createDeferred<undefined>();
    const refetch = vi.fn(() => refetchDeferred.promise);
    queryHarness.state = {
      ...queryHarness.state,
      data: undefined,
      isError: true,
      isFetching: false,
      error: Object.assign(new Error('network'), { reason: 'network' }),
      refetch,
    };
    const tree = driver.render(makeProps());
    const retry = findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.prep.retry'))!;
    const press = retry.props['onPress'] as () => void;
    press();
    press();
    press();
    expect(refetch).toHaveBeenCalledTimes(1);

    refetchDeferred.resolve(undefined);
    await driver.settle();
    press();
    expect(refetch).toHaveBeenCalledTimes(2);
  });

  it('does not open the revoke Alert when the user binding or org changed before the tap', () => {
    const driver = createCardDriver();
    activeDriver = driver;
    const tree = driver.render(makeProps());
    const revoke = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.minutesLink.revokeButton'),
    )!.props['onPress'] as () => void;

    runtimeHarness.boundUserId = USER_2;
    revoke();
    expect(alertHarness.alert).not.toHaveBeenCalled();

    runtimeHarness.boundUserId = USER_1;
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    revoke();
    expect(alertHarness.alert).not.toHaveBeenCalled();

    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    revoke();
    expect(alertHarness.alert).toHaveBeenCalledTimes(1);
  });

  it('purges the exact links cache entry once per scope on auth or module-disabled load errors', () => {
    const driver = createCardDriver();
    activeDriver = driver;
    const onScopeRevoked = vi.fn();
    queryHarness.state = {
      ...queryHarness.state,
      data: undefined,
      isError: true,
      error: Object.assign(new Error('module-disabled'), {
        reason: 'module-disabled',
        scope: `${SERVER}:${ORG_A}:${USER_1}:${MEETING_1}`,
        epoch: 1,
      }),
    };
    driver.render(makeProps({ onScopeRevoked }));
    driver.render(makeProps({ onScopeRevoked }));
    expect(queryHarness.removeQueries).toHaveBeenCalledTimes(1);
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({ queryKey: linksKey(), exact: true });
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);
  });

  it('passes a sanitized NFC title to the native share sheet and omits an empty one', async () => {
    const sharePort = makeSharePort();
    const driver = createCardDriver();
    activeDriver = driver;
    const rawTitle = `\u202eHọp\nquý 4\u200b`.normalize('NFD');
    let tree = driver.render(makeProps({ sharePort, meetingTitle: rawTitle }));
    actionsMock.createMeetingMinutesLink.mockResolvedValue({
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
    (
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.minutesLink.shareButton'))!
        .props['onPress'] as () => void
    )();
    tree = await driver.settle();
    expect(sharePort.shareText).toHaveBeenLastCalledWith({
      title: 'Họp quý 4'.normalize('NFC'),
      message: SHARE_URL_1,
    });

    tree = driver.render(makeProps({ sharePort, meetingTitle: '\u200b\u202e' }));
    (
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.minutesLink.shareButton'))!
        .props['onPress'] as () => void
    )();
    await driver.settle();
    expect(sharePort.shareText).toHaveBeenLastCalledWith({ message: SHARE_URL_1 });
  });

  it('renders clamped view counts and ignores a non-finite retry-after on load errors', () => {
    const driver = createCardDriver();
    activeDriver = driver;
    queryHarness.state = {
      ...queryHarness.state,
      data: { enabled: true, items: [makeLiveLinkItem({ views: Number.NaN })] },
    };
    let tree = driver.render(makeProps());
    const viewsZero = t('meetings.minutesLink.views', { count: '0' });
    const metas = findElementsByType(tree, stubComponents.Text).map((el) => el.props['children']);
    expect(metas.some((c) => typeof c === 'string' && c.includes(viewsZero))).toBe(true);
    expect(metas.some((c) => typeof c === 'string' && c.includes('NaN'))).toBe(false);

    queryHarness.state = {
      ...queryHarness.state,
      data: undefined,
      isError: true,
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
        retryAfterSeconds: 1.2,
      }),
    };
    tree = driver.render(makeProps());
    expect(
      findBodyText(tree, t('meetings.detail.error.rateLimitedWait', { seconds: '2' })),
    ).toBe(true);
  });

  it('wraps load-error, limit-reached and one-time-link warnings in alert roles and marks loading busy', async () => {
    const driver = createCardDriver();
    activeDriver = driver;

    queryHarness.state = { ...queryHarness.state, data: undefined, isPending: true };
    let tree = driver.render(makeProps());
    const loading = findElementsByType(tree, stubComponents.View).find(
      (el) => el.props['accessibilityLiveRegion'] === 'polite',
    );
    expect(loading?.props['accessibilityState']).toEqual({ busy: true });

    queryHarness.state = {
      ...queryHarness.state,
      isPending: false,
      isError: true,
      error: Object.assign(new Error('network'), { reason: 'network' }),
    };
    tree = driver.render(makeProps());
    expect(findAlertWrappers(tree)).toHaveLength(1);

    const fullLive = Array.from({ length: MINUTES_LINKS_MAX }, (_, i) =>
      makeLiveLinkItem({ id: `00000000-0000-4000-8000-0000000004${String(i).padStart(2, '0')}` }),
    );
    queryHarness.state = {
      ...queryHarness.state,
      isError: false,
      error: null,
      data: { enabled: true, items: fullLive },
    };
    tree = driver.render(makeProps());
    expect(
      findAlertWrappers(tree).some((el) =>
        findBodyText(
          el.props['children'] as ReactNode,
          t('meetings.minutesLink.limitReached', { max: String(MINUTES_LINKS_MAX) }),
        ),
      ),
    ).toBe(true);
  });
});
