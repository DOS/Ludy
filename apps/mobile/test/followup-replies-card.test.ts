// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral and regression tests for Mobile FollowupRepliesCard (#10204):
// strict boundUserId enforcement and full vyAnswer/vyError/lock wipe on session teardown,
// tenant switch, epoch change, accessRevoked, !eligible, !aiEnabled, and isReadOnly;
// live post-await prop ref guards in handleRunVyReplyCheck; shadow-free dual-query error effect;
// explicit replyStatusQuery.isError banner + locked retry button; synchronously locked unified
// Refresh with reply-fingerprint stale vyAnswer reset and transient repliesQuery.error banner;
// clean Vy retry isolation (never rendering stale vyAnswer alongside vyError); AI-off/offline
// deterministic status; disambiguated list keys; and static source hygiene.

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
  epoch?: number;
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

const { FollowupRepliesCard } = await import(
  '../src/screens/meetings/FollowupRepliesCard.tsx'
);

type CardProps = Parameters<typeof FollowupRepliesCard>[0];

const t = createTranslator('vi');
const MOBILE_ROOT = join(import.meta.dirname, '..');
const SERVER = 'https://api.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const CONV_1 = '00000000-0000-4000-8000-000000000501';
const CONV_2 = '00000000-0000-4000-8000-000000000502';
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
        quote: 'Bên anh đã xác nhận bản hợp đồng cuối và sẽ ký trước thứ Sáu.',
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
  extra: { retryAfterSeconds?: number | null; epoch?: number } = {},
): MockQueryError {
  return Object.assign(new Error(reason), {
    reason,
    retryAfterSeconds: extra.retryAfterSeconds ?? null,
    ...(extra.epoch !== undefined ? { epoch: extra.epoch } : {}),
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
  if (!el) {
    throw new Error('Expected interactive element to be present');
  }
  const onPress = el.props['onPress'];
  if (typeof onPress !== 'function') {
    throw new Error('Expected element to have an onPress function');
  }
  return onPress as () => void;
}

function pressElement(el: ReactElement<Record<string, unknown>> | undefined): void {
  getOnPress(el)();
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

function findDangerBannerTexts(node: ReactNode): string[] {
  const banners = findElementsByType(node, stubComponents.Banner).filter(
    (el) => el.props['tone'] === 'danger',
  );
  const texts: string[] = [];
  for (const banner of banners) {
    texts.push(...findBodyTexts(banner));
  }
  return texts;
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

describe('FollowupRepliesCard (#10204)', () => {
  beforeEach(() => {
    resetHarness();
  });

  afterEach(() => {
    resetHarness();
  });

  it('strictly enforces boundUserId and wipes vyAnswer quotes, vyError, and in-flight Vy runs on sign-out, tenant switch, epoch bump, and unbound session', async () => {
    const answer = makeVyAnswer();
    const quoteText = `"${answer.items[0]?.quote ?? ''}"`;
    actionsMock.runMeetingFollowupReplyCheck.mockResolvedValueOnce({
      ok: true,
      value: answer,
    });

    const driver = createCardDriver();
    const props = makeProps();
    driver.render(props);

    // 1) Run Vy check and verify customer email quote is displayed
    pressElement(findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.vyAsk')));
    await driver.settle();
    expect(findBodyTexts(driver.tree())).toContain(quoteText);

    // 2) Unbind session (boundUserId becomes null while userId === USER_1) -> MUST wipe vyAnswer immediately
    runtimeHarness.boundUserId = null;
    runtimeHarness.emitSessionChange();
    driver.flushDirty();
    expect(findBodyTexts(driver.tree())).not.toContain(quoteText);
    expect(findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.vyAsk'))).toBeDefined();

    // Verify queryFn also rejects unbound session immediately without calling RPC
    const repliesFn = queryHarness.registeredReplies?.queryFn;
    expect(repliesFn).toBeDefined();
    await expect(
      repliesFn?.({ signal: new AbortController().signal }),
    ).rejects.toThrow('stale-session');
    expect(actionsMock.loadMeetingFollowupReplies).not.toHaveBeenCalled();

    // 3) Re-bind USER_1, populate vyError, then switch boundUserId to USER_2 -> MUST wipe vyError
    runtimeHarness.boundUserId = USER_1;
    actionsMock.runMeetingFollowupReplyCheck.mockResolvedValueOnce({
      ok: false,
      reason: 'rate-limited',
      retryAfterSeconds: 30,
    });
    pressElement(findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.vyAsk')));
    await driver.settle();
    expect(findDangerBannerTexts(driver.tree())).toContain(
      t('meetings.detail.error.rateLimitedWait', { seconds: '30' }),
    );

    runtimeHarness.boundUserId = USER_2;
    runtimeHarness.emitSessionChange();
    driver.flushDirty();
    expect(findDangerBannerTexts(driver.tree())).toEqual([]);

    // 4) Re-bind USER_1, start an in-flight Vy run, then sign out -> late reply MUST be discarded
    runtimeHarness.boundUserId = USER_1;
    const pendingCheck = createDeferred<{ ok: true; value: MeetingFollowupReplyCheckAnswer }>();
    actionsMock.runMeetingFollowupReplyCheck.mockReturnValueOnce(pendingCheck.promise);
    pressElement(findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.vyAsk')));
    driver.flushDirty();
    expect(
      findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.vyRunning'))?.props['busy'],
    ).toBe(true);

    runtimeHarness.sessionState = { status: 'signed-out', notice: null };
    runtimeHarness.emitSessionChange();
    driver.flushDirty();
    expect(
      findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.vyAsk')),
    ).toBeDefined();

    pendingCheck.resolve({ ok: true, value: answer });
    await driver.settle();
    expect(findBodyTexts(driver.tree())).not.toContain(quoteText);

    // 5) Restore session, run Vy check, then switch org / bump epoch -> wipes vyAnswer immediately
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    actionsMock.runMeetingFollowupReplyCheck.mockResolvedValueOnce({
      ok: true,
      value: answer,
    });
    pressElement(findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.vyAsk')));
    await driver.settle();
    expect(findBodyTexts(driver.tree())).toContain(quoteText);

    runtimeHarness.epoch = 2;
    runtimeHarness.emitSessionChange();
    driver.flushDirty();
    expect(findBodyTexts(driver.tree())).not.toContain(quoteText);

    // 6) Restore, populate vyAnswer, switch org via session.subscribe -> wipes immediately
    actionsMock.runMeetingFollowupReplyCheck.mockResolvedValueOnce({
      ok: true,
      value: answer,
    });
    pressElement(findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.vyAsk')));
    await driver.settle();
    expect(findBodyTexts(driver.tree())).toContain(quoteText);

    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    runtimeHarness.emitSessionChange();
    driver.flushDirty();
    expect(findBodyTexts(driver.tree())).not.toContain(quoteText);

    // 7) Verify userId === null fails closed even when bound === null (#11367)
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    runtimeHarness.boundUserId = null;
    actionsMock.runMeetingFollowupReplyCheck.mockClear();
    driver.render(makeProps({ userId: null }));
    expect(driver.tree()).toBeNull();
    expect(queryHarness.registeredReplies?.enabled).toBe(false);
    expect(queryHarness.registeredReplyStatus?.enabled).toBe(false);
    await expect(
      queryHarness.registeredReplies?.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('stale-session');
    expect(actionsMock.runMeetingFollowupReplyCheck).not.toHaveBeenCalled();
  });

  it('discards late runMeetingFollowupReplyCheck responses and wipes state on accessRevoked, !eligible, !aiEnabled, and isReadOnly transitions within the same epoch', async () => {
    const answer = makeVyAnswer();
    const quoteText = `"${answer.items[0]?.quote ?? ''}"`;
    const onScopeRevoked = vi.fn();

    const driver = createCardDriver();
    driver.render(makeProps({ onScopeRevoked }));

    // 1) Mid-flight !aiEnabled transition -> clears loading and discards late response
    const dAiOff = createDeferred<{ ok: true; value: MeetingFollowupReplyCheckAnswer }>();
    actionsMock.runMeetingFollowupReplyCheck.mockReturnValueOnce(dAiOff.promise);
    pressElement(findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.vyAsk')));
    driver.flushDirty();

    driver.render(makeProps({ aiEnabled: false, onScopeRevoked }));
    expect(findBodyTexts(driver.tree())).toContain(t('meetings.detail.followupReplies.vyAiOff'));

    dAiOff.resolve({ ok: true, value: answer });
    await driver.settle();

    // Re-enabling AI must NOT reveal the discarded late quote
    driver.render(makeProps({ aiEnabled: true, onScopeRevoked }));
    expect(findBodyTexts(driver.tree())).not.toContain(quoteText);

    // 2) Populated vyAnswer wiped immediately when aiEnabled flips to false
    actionsMock.runMeetingFollowupReplyCheck.mockResolvedValueOnce({ ok: true, value: answer });
    pressElement(findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.vyAsk')));
    await driver.settle();
    expect(findBodyTexts(driver.tree())).toContain(quoteText);

    driver.render(makeProps({ aiEnabled: false, onScopeRevoked }));
    driver.render(makeProps({ aiEnabled: true, onScopeRevoked }));
    expect(findBodyTexts(driver.tree())).not.toContain(quoteText);

    // 3) Mid-flight accessRevoked transition -> discards late response and does not call onScopeRevoked
    const dRevoked = createDeferred<{ ok: false; reason: 'auth' }>();
    actionsMock.runMeetingFollowupReplyCheck.mockReturnValueOnce(dRevoked.promise);
    pressElement(findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.vyAsk')));
    driver.flushDirty();

    driver.render(makeProps({ accessRevoked: true, onScopeRevoked }));
    expect(driver.tree()).toBeNull();

    dRevoked.resolve({ ok: false, reason: 'auth' });
    await driver.settle();
    expect(onScopeRevoked).not.toHaveBeenCalled();

    // 4) Populated vyAnswer wiped when !eligible (isRecorder becomes false), even if re-enabled later
    driver.render(makeProps({ accessRevoked: false, isRecorder: true, onScopeRevoked }));
    actionsMock.runMeetingFollowupReplyCheck.mockResolvedValueOnce({ ok: true, value: answer });
    pressElement(findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.vyAsk')));
    await driver.settle();
    expect(findBodyTexts(driver.tree())).toContain(quoteText);

    driver.render(makeProps({ isRecorder: false, onScopeRevoked }));
    expect(driver.tree()).toBeNull();
    driver.render(makeProps({ isRecorder: true, onScopeRevoked }));
    expect(findBodyTexts(driver.tree())).not.toContain(quoteText);

    // 5) Mid-flight isReadOnly transition -> discards late response while keeping deterministic replies readable
    const dOffline = createDeferred<{ ok: true; value: MeetingFollowupReplyCheckAnswer }>();
    actionsMock.runMeetingFollowupReplyCheck.mockReturnValueOnce(dOffline.promise);
    pressElement(findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.vyAsk')));
    driver.flushDirty();

    driver.render(makeProps({ isReadOnly: true, onScopeRevoked }));
    expect(findTextContents(driver.tree())).toContain('nam@example.org');
    expect(findBodyTexts(driver.tree())).toContain(t('meetings.detail.offlineReadOnly'));

    dOffline.resolve({ ok: true, value: answer });
    await driver.settle();

    driver.render(makeProps({ isReadOnly: false, onScopeRevoked }));
    expect(findBodyTexts(driver.tree())).not.toContain(quoteText);
  });

  it('evaluates both repliesQuery.error and replyStatusQuery.error without shadowing, prioritizes auth/module-disabled over not-found, and ignores stale-session', () => {
    const onScopeRevoked = vi.fn();
    const onMeetingNotFound = vi.fn();
    const driver = createCardDriver();

    // 1) Transient repliesQuery.error must NOT shadow replyStatusQuery.error = 'auth'
    queryHarness.repliesState.isError = true;
    queryHarness.repliesState.error = makeQueryError('refused');
    queryHarness.replyStatusState.isError = true;
    queryHarness.replyStatusState.error = makeQueryError('auth');
    driver.render(makeProps({ onScopeRevoked, onMeetingNotFound }));
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);
    expect(onMeetingNotFound).toHaveBeenCalledTimes(0);

    // 2) Transient repliesQuery.error must NOT shadow replyStatusQuery.error = 'module-disabled'
    queryHarness.replyStatusState.error = makeQueryError('module-disabled');
    driver.render(makeProps({ onScopeRevoked, onMeetingNotFound }));
    expect(onScopeRevoked).toHaveBeenCalledTimes(2);
    expect(onMeetingNotFound).toHaveBeenCalledTimes(0);

    // 3) Transient repliesQuery.error must NOT shadow replyStatusQuery.error = 'not-found'
    queryHarness.replyStatusState.error = makeQueryError('not-found');
    driver.render(makeProps({ onScopeRevoked, onMeetingNotFound }));
    expect(onScopeRevoked).toHaveBeenCalledTimes(2);
    expect(onMeetingNotFound).toHaveBeenCalledTimes(1);

    // 4) 'auth' from replyStatusQuery takes priority over 'not-found' from repliesQuery
    queryHarness.repliesState.error = makeQueryError('not-found');
    queryHarness.replyStatusState.error = makeQueryError('auth');
    driver.render(makeProps({ onScopeRevoked, onMeetingNotFound }));
    expect(onScopeRevoked).toHaveBeenCalledTimes(3);
    expect(onMeetingNotFound).toHaveBeenCalledTimes(1);

    // 5) Synthetic 'stale-session' errors are ignored completely
    queryHarness.repliesState.error = new Error('stale-session');
    queryHarness.replyStatusState.error = new Error('stale-session');
    driver.render(makeProps({ onScopeRevoked, onMeetingNotFound }));
    expect(onScopeRevoked).toHaveBeenCalledTimes(3);
    expect(onMeetingNotFound).toHaveBeenCalledTimes(1);
    expect(findDangerBannerTexts(driver.tree())).toEqual([]);

    // 6) accessRevoked === true suppresses callbacks
    queryHarness.repliesState.error = null;
    queryHarness.replyStatusState.error = makeQueryError('auth');
    driver.render(makeProps({ accessRevoked: true, onScopeRevoked, onMeetingNotFound }));
    expect(onScopeRevoked).toHaveBeenCalledTimes(3);

    // 7) Stale epoch error is ignored
    runtimeHarness.epoch = 3;
    queryHarness.replyStatusState.error = makeQueryError('auth', { epoch: 1 });
    driver.render(makeProps({ accessRevoked: false, onScopeRevoked, onMeetingNotFound }));
    expect(onScopeRevoked).toHaveBeenCalledTimes(3);

    // 8) !eligible and isReadOnly suppress error-effect callbacks
    queryHarness.replyStatusState.error = makeQueryError('auth', { epoch: 3 });
    driver.render(makeProps({ isRecorder: false, onScopeRevoked, onMeetingNotFound }));
    expect(onScopeRevoked).toHaveBeenCalledTimes(3);

    driver.render(makeProps({ isRecorder: true, isReadOnly: true, onScopeRevoked, onMeetingNotFound }));
    expect(onScopeRevoked).toHaveBeenCalledTimes(3);
  });

  it('guards onKernelError by tenant, scope, and epoch so late 401s never sign out a newly active session', async () => {
    const driver = createCardDriver();
    driver.render(makeProps());

    // 1) repliesQuery.queryFn late onKernelError after epoch bump -> suppressed
    const repliesDeferred = createDeferred<{ ok: false; reason: 'auth' }>();
    let capturedRepliesOnKernelError: ((err: unknown) => void) | undefined;
    actionsMock.loadMeetingFollowupReplies.mockImplementationOnce(
      (deps: { onKernelError?: (err: unknown) => void }) => {
        capturedRepliesOnKernelError = deps.onKernelError;
        return repliesDeferred.promise;
      },
    );
    const repliesPromise = queryHarness.registeredReplies?.queryFn({
      signal: new AbortController().signal,
    });
    expect(capturedRepliesOnKernelError).toBeDefined();

    // Switch org & bump epoch before late 401 arrives
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    runtimeHarness.epoch = 2;
    runtimeHarness.emitSessionChange();
    capturedRepliesOnKernelError?.(new Error('late-401-replies'));
    repliesDeferred.resolve({ ok: false, reason: 'auth' });
    await expect(repliesPromise).rejects.toThrow('stale-session');
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

    // 2) handleRunVyReplyCheck late onKernelError after epoch bump -> suppressed
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    driver.render(makeProps());
    const vyDeferred = createDeferred<{ ok: false; reason: 'auth' }>();
    let capturedVyOnKernelError: ((err: unknown) => void) | undefined;
    actionsMock.runMeetingFollowupReplyCheck.mockImplementationOnce(
      (deps: { onKernelError?: (err: unknown) => void }) => {
        capturedVyOnKernelError = deps.onKernelError;
        return vyDeferred.promise;
      },
    );
    pressElement(findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.vyAsk')));
    driver.flushDirty();
    expect(capturedVyOnKernelError).toBeDefined();

    runtimeHarness.epoch = 3;
    runtimeHarness.emitSessionChange();
    capturedVyOnKernelError?.(new Error('late-401-vy'));
    vyDeferred.resolve({ ok: false, reason: 'auth' });
    await driver.settle();
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

    // 3) Same-epoch active-tenant onKernelError DOES forward to session.reportKernelError
    driver.render(makeProps());
    actionsMock.runMeetingFollowupReplyCheck.mockImplementationOnce(
      async (deps: { onKernelError?: (err: unknown) => void }) => {
        deps.onKernelError?.(new Error('live-401'));
        return { ok: false, reason: 'auth' };
      },
    );
    pressElement(findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.vyAsk')));
    await driver.settle();
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
  });

  it('renders an explicit danger banner and locked retry button on replyStatusQuery.isError instead of a blank Vy section', async () => {
    const retryDeferred = createDeferred<{ data: LoadedFollowupReplyStatus; error: null }>();
    queryHarness.replyStatusState = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: makeQueryError('rate-limited', { retryAfterSeconds: 45 }),
      refetch: vi.fn(() => retryDeferred.promise),
    };

    const driver = createCardDriver();
    driver.render(makeProps());

    // Danger banner displays formatted rate-limit wait message
    expect(findDangerBannerTexts(driver.tree())).toContain(
      t('meetings.detail.error.rateLimitedWait', { seconds: '45' }),
    );
    const retryButton = findButtonByLabel(driver.tree(), t('meetings.prep.retry'));
    expect(retryButton).toBeDefined();

    // Rapid double-tap on Retry is synchronously locked via replyStatusRetryingRef
    const onRetryPress = getOnPress(retryButton);
    onRetryPress();
    onRetryPress();
    expect(queryHarness.replyStatusState.refetch).toHaveBeenCalledTimes(1);

    driver.flushDirty();
    expect(findButtonByLabel(driver.tree(), t('meetings.prep.retry'))?.props['busy']).toBe(true);

    // Resolve retry and transition query state to loaded
    const loaded = makeReplyStatus();
    queryHarness.replyStatusState.isError = false;
    queryHarness.replyStatusState.error = null;
    queryHarness.replyStatusState.data = loaded;
    retryDeferred.resolve({ data: loaded, error: null });
    await driver.settle();

    driver.render(makeProps());
    expect(findDangerBannerTexts(driver.tree())).toEqual([]);
    expect(findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.vyAsk'))).toBeDefined();

    // Synthetic 'stale-session' error on replyStatusQuery does NOT render a danger banner
    queryHarness.replyStatusState.isError = true;
    queryHarness.replyStatusState.error = new Error('stale-session');
    driver.render(makeProps());
    expect(findDangerBannerTexts(driver.tree())).toEqual([]);

    // Background refetch failure while cached data exists shows both danger banner + Retry AND preserves Vy Ask button
    queryHarness.replyStatusState.isError = true;
    queryHarness.replyStatusState.error = makeQueryError('refused');
    queryHarness.replyStatusState.data = loaded;
    driver.render(makeProps());
    expect(findDangerBannerTexts(driver.tree())).toContain(t('meetings.detail.error.refused'));
    expect(findButtonByLabel(driver.tree(), t('meetings.prep.retry'))).toBeDefined();
    expect(findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.vyAsk'))).toBeDefined();
  });

  it('synchronously locks Refresh, refetches both queries, clears stale vyAnswer on fingerprint change, and surfaces transient repliesQuery.error banner', async () => {
    const answer = makeVyAnswer();
    const quoteText = `"${answer.items[0]?.quote ?? ''}"`;
    actionsMock.runMeetingFollowupReplyCheck.mockResolvedValueOnce({
      ok: true,
      value: answer,
    });

    const driver = createCardDriver();
    driver.render(makeProps());

    // Populate vyAnswer first
    pressElement(findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.vyAsk')));
    await driver.settle();
    expect(findBodyTexts(driver.tree())).toContain(quoteText);

    // 1) Rapid double-tap Refresh with unchanged replies -> single refetch of both queries, vyAnswer preserved
    const sameReplies = makeReplies();
    const refresh1 = createDeferred<{ data: MeetingFollowupReplies; error: null }>();
    const status1 = createDeferred<{ data: LoadedFollowupReplyStatus; error: null }>();
    queryHarness.repliesState.refetch = vi.fn(() => refresh1.promise);
    queryHarness.replyStatusState.refetch = vi.fn(() => status1.promise);

    const refreshBtn = findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.refresh'));
    const onRefresh = getOnPress(refreshBtn);
    onRefresh();
    onRefresh();
    expect(queryHarness.repliesState.refetch).toHaveBeenCalledTimes(1);
    expect(queryHarness.replyStatusState.refetch).toHaveBeenCalledTimes(0);

    driver.flushDirty();
    expect(
      findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.refresh'))?.props['busy'],
    ).toBe(true);

    refresh1.resolve({ data: sameReplies, error: null });
    await Promise.resolve();
    await Promise.resolve();
    expect(queryHarness.replyStatusState.refetch).toHaveBeenCalledTimes(1);

    status1.resolve({ data: makeReplyStatus(), error: null });
    await driver.settle();
    expect(findBodyTexts(driver.tree())).toContain(quoteText);

    // 2) Refresh returning a new customer reply (fingerprint changed) -> clears stale vyAnswer immediately
    const updatedReplies = makeReplies({
      recipients: [
        {
          address: 'nam@example.org',
          repliedAt: '2026-12-18T08:00:00.000Z',
          conversationId: CONV_1,
        },
        {
          address: 'lan@example.com',
          repliedAt: '2026-12-18T10:30:00.000Z',
          conversationId: CONV_2,
        },
      ],
    });
    queryHarness.repliesState.refetch = vi.fn(async () => {
      queryHarness.repliesState.data = updatedReplies;
      return { data: updatedReplies, error: null };
    });
    queryHarness.replyStatusState.refetch = vi.fn(async () => ({
      data: makeReplyStatus(),
      error: null,
    }));

    pressElement(findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.refresh')));
    await driver.settle();
    expect(queryHarness.repliesState.refetch).toHaveBeenCalledTimes(1);
    expect(queryHarness.replyStatusState.refetch).toHaveBeenCalledTimes(1);
    expect(findBodyTexts(driver.tree())).not.toContain(quoteText);

    // 3) Transient repliesQuery.error while cached replies remain -> surfaces danger banner without hiding recipients
    queryHarness.repliesState.isError = true;
    queryHarness.repliesState.error = makeQueryError('refused');
    driver.render(makeProps());
    expect(findTextContents(driver.tree())).toContain('nam@example.org');
    expect(findDangerBannerTexts(driver.tree())).toContain(t('meetings.detail.error.refused'));

    // 4) Mid-flight session teardown during Refresh -> aborts before calling replyStatusQuery.refetch()
    queryHarness.repliesState.isError = false;
    queryHarness.repliesState.error = null;
    driver.render(makeProps());
    const refreshTeardown = createDeferred<{ data: MeetingFollowupReplies; error: null }>();
    queryHarness.repliesState.refetch = vi.fn(() => refreshTeardown.promise);
    queryHarness.replyStatusState.refetch = vi.fn(async () => ({
      data: makeReplyStatus(),
      error: null,
    }));

    pressElement(findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.refresh')));
    driver.flushDirty();
    runtimeHarness.epoch = 99;
    runtimeHarness.emitSessionChange();
    driver.flushDirty();

    refreshTeardown.resolve({ data: updatedReplies, error: null });
    await driver.settle();
    expect(queryHarness.replyStatusState.refetch).not.toHaveBeenCalled();
  });

  it('isolates Vy retry failures from stale vyAnswer, locks rapid Vy double-taps, and preserves AI-off deterministic status', async () => {
    const answer = makeVyAnswer();
    const quoteText = `"${answer.items[0]?.quote ?? ''}"`;

    const driver = createCardDriver();
    driver.render(makeProps());

    // 1) Rapid double-tap on Vy check triggers only ONE metered RPC call
    const firstRun = createDeferred<{ ok: true; value: MeetingFollowupReplyCheckAnswer }>();
    actionsMock.runMeetingFollowupReplyCheck.mockReturnValueOnce(firstRun.promise);
    const askBtn = findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.vyAsk'));
    const onAsk = getOnPress(askBtn);
    onAsk();
    onAsk();
    expect(actionsMock.runMeetingFollowupReplyCheck).toHaveBeenCalledTimes(1);

    firstRun.resolve({ ok: true, value: answer });
    await driver.settle();
    expect(findBodyTexts(driver.tree())).toContain(quoteText);

    // 2) Retry fails -> MUST clear stale vyAnswer so error banner and stale quote never render together
    actionsMock.runMeetingFollowupReplyCheck.mockResolvedValueOnce({
      ok: false,
      reason: 'followup-reply-busy',
      retryAfterSeconds: 20,
    });
    pressElement(findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.vyRetry')));
    await driver.settle();

    expect(findDangerBannerTexts(driver.tree())).toContain(
      t('meetings.detail.error.rateLimitedWait', { seconds: '20' }),
    );
    expect(findBodyTexts(driver.tree())).not.toContain(quoteText);

    // 3) Unexpected rejection on retry also surfaces danger banner and keeps vyAnswer null
    actionsMock.runMeetingFollowupReplyCheck.mockRejectedValueOnce(new Error('network-drop'));
    pressElement(findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.vyRetry')));
    await driver.settle();
    expect(findDangerBannerTexts(driver.tree())).toContain(t('meetings.detail.error.refused'));
    expect(findBodyTexts(driver.tree())).not.toContain(quoteText);

    // 4) AI-off mode keeps deterministic recipient status and Refresh working without calling replyStatusQuery
    driver.render(makeProps({ aiEnabled: false }));
    expect(queryHarness.registeredReplyStatus?.enabled).toBe(false);
    expect(findTextContents(driver.tree())).toContain('nam@example.org');
    expect(findBodyTexts(driver.tree())).toContain(t('meetings.detail.followupReplies.vyAiOff'));

    queryHarness.repliesState.refetch = vi.fn(async () => ({
      data: makeReplies(),
      error: null,
    }));
    queryHarness.replyStatusState.refetch = vi.fn(async () => ({
      data: makeReplyStatus(),
      error: null,
    }));
    pressElement(findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.refresh')));
    await driver.settle();
    expect(queryHarness.repliesState.refetch).toHaveBeenCalledTimes(1);
    expect(queryHarness.replyStatusState.refetch).not.toHaveBeenCalled();
  });

  it('disambiguates duplicate recipient and Vy item keys and satisfies mobile static hygiene', async () => {
    queryHarness.repliesState.data = makeReplies({
      recipients: [
        {
          address: 'dup@example.org',
          repliedAt: '2026-12-18T08:00:00.000Z',
          conversationId: CONV_1,
        },
        {
          address: 'dup@example.org',
          repliedAt: '2026-12-18T09:00:00.000Z',
          conversationId: CONV_2,
        },
      ],
    });
    actionsMock.runMeetingFollowupReplyCheck.mockResolvedValueOnce({
      ok: true,
      value: makeVyAnswer({
        items: [
          {
            itemId: ITEM_1,
            title: 'Gửi hợp đồng bản 1',
            status: 'confirmed',
            quote: 'Đã xác nhận bản 1.',
            address: 'dup@example.org',
            conversationId: CONV_1,
            repliedAt: '2026-12-18T08:00:00.000Z',
          },
          {
            itemId: ITEM_1,
            title: 'Gửi hợp đồng bản 2',
            status: 'disputed',
            quote: 'Cần sửa lại điều khoản bản 2.',
            address: 'dup@example.org',
            conversationId: CONV_2,
            repliedAt: '2026-12-18T09:00:00.000Z',
          },
          {
            itemId: ITEM_2,
            title: 'Chốt lịch bàn giao',
            status: 'no_word',
            quote: null,
            address: null,
            conversationId: null,
            repliedAt: null,
          },
        ],
      }),
    });

    const driver = createCardDriver();
    driver.render(makeProps());
    pressElement(findButtonByLabel(driver.tree(), t('meetings.detail.followupReplies.vyAsk')));
    await driver.settle();

    const views = findElementsByType(driver.tree(), stubComponents.View);
    const keys = views.map((el) => el.key).filter((k): k is string => typeof k === 'string');
    expect(keys).toContain('dup@example.org:0');
    expect(keys).toContain('dup@example.org:1');
    expect(keys).toContain(`${ITEM_1}:0`);
    expect(keys).toContain(`${ITEM_1}:1`);
    expect(keys).toContain(`${ITEM_2}:2`);

    // Switching meetingId resets vyAnswer cleanly
    driver.render(makeProps({ meetingId: MEETING_2 }));
    expect(findBodyTexts(driver.tree())).not.toContain('"Đã xác nhận bản 1."');

    // Static source hygiene assertions on FollowupRepliesCard.tsx
    const cardSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/FollowupRepliesCard.tsx'),
      'utf8',
    );
    expect(cardSrc.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    const forbiddenContractRef = ['@ludy', 'kernel-contract'].join('/');
    expect(cardSrc).not.toContain(forbiddenContractRef);
    expect(cardSrc).not.toMatch(/[\u2014\u2013]/);
    expect(cardSrc).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/);
    expect(cardSrc).toContain('refetchOnWindowFocus: false');
    expect(cardSrc).toContain('enabled: canQueryReplyStatus');
    // Zero render-phase ref writes at component body 2-space indent
    expect(cardSrc).not.toMatch(/^\s{2}[a-zA-Z0-9_]+Ref\.current\s*=/m);
  });
});
