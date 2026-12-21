// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral and regression tests for Mobile CatchUpCard (#10218):
// 1. Complete cross-tenant, offline, epoch, strict boundUserId, and accessRevoked/resultsRestricted state wipe.
// 2. Crash-safe, race-free handleCopyOrShare with synchronous lock, try/catch/finally, scope/epoch fencing,
//    and disabled/busy button states (including AI-off deterministic flow).
// 3. Abort/epoch fencing in statusQuery, single-fire revocation callbacks with ref reset, stale-session hygiene,
//    and Retry button double-tap lock.
// 4. Unexpected throw fallback in handleRunCatchUp, strict meetingId match guard, and redacted item-count
//    badge & share suppression.
// 5. Vietnam todayIso refresh across midnight on refetch/scope transitions and static source hygiene.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { SharePort } from '../src/platform/share.ts';
import type { MeetingActionFailureReason } from '../src/screens/meetings/actions.ts';
import type { CatchUpAnswer, CatchUpStatus } from '../src/screens/meetings/model.ts';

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
  scope?: string;
};

interface MockQueryState<T> {
  data: T | undefined;
  dataUpdatedAt: number;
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
  client: {
    removeQueries: vi.fn(),
    setQueryData: vi.fn(),
    invalidateQueries: vi.fn(async () => undefined),
  },
  registeredStatus: null as RegisteredQuery | null,
  statusState: {
    data: undefined as CatchUpStatus | undefined,
    dataUpdatedAt: 1000,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => ({ data: undefined, error: null })),
  } as MockQueryState<CatchUpStatus>,
}));

const actionsMock = vi.hoisted(() => ({
  loadMeetingCatchUpStatus: vi.fn(),
  writeMeetingCatchUp: vi.fn(),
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
    useQuery: (options: {
      queryKey: readonly unknown[];
      queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
      enabled?: boolean;
    }) => {
      queryHarness.registeredStatus = {
        queryKey: options.queryKey,
        queryFn: options.queryFn,
        enabled: options.enabled !== false,
      };
      return queryHarness.statusState;
    },
    useQueryClient: () => queryHarness.client,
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
  loadMeetingCatchUpStatus: (...args: unknown[]) => actionsMock.loadMeetingCatchUpStatus(...args),
  writeMeetingCatchUp: (...args: unknown[]) => actionsMock.writeMeetingCatchUp(...args),
}));

const { CatchUpCard } = await import('../src/screens/meetings/CatchUpCard.tsx');

type CardProps = Parameters<typeof CatchUpCard>[0];

const t = createTranslator('vi');
const MOBILE_ROOT = join(import.meta.dirname, '..');
const SERVER = 'https://api.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const ITEM_1 = '00000000-0000-4000-8000-000000000401';
const ITEM_2 = '00000000-0000-4000-8000-000000000402';

function makeStatus(overrides: Partial<CatchUpStatus> = {}): CatchUpStatus {
  return {
    meetingId: MEETING_1,
    available: true,
    reason: null,
    yourItems: [
      {
        itemId: ITEM_1,
        title: 'Gửi báo giá quý 4 cho đối tác',
        who: 'Minh',
        when: '2026-12-18',
        whenDate: '2026-12-18',
        status: 'accepted',
        taskId: ITEM_2,
        matchedBy: 'user_id',
      },
    ],
    estimate: {
      inputTokens: 420,
      outputTokens: 120,
      cost: '85',
    },
    ...overrides,
  };
}

function makeVyAnswer(overrides: Partial<CatchUpAnswer> = {}): CatchUpAnswer {
  return {
    state: 'written',
    errorCode: null,
    dropped: 0,
    lines: [
      {
        text: 'Nhóm đã chốt hạn gửi báo giá trước 17h thứ Sáu.',
        cite: { kind: 'decision', index: 1 },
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

function makeSharePort(overrides: Partial<SharePort> = {}): SharePort {
  return {
    copyText: vi.fn(async () => true),
    shareText: vi.fn(async () => 'shared' as const),
    ...overrides,
  };
}

function makeProps(overrides: Partial<CardProps> = {}): CardProps {
  return {
    meetingId: MEETING_1,
    meetingTitle: 'Họp giao ban tuần 51',
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'member',
    isRecorder: false,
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
    if (cur.type === component) {
      out.push(cur as ReactElement<Record<string, unknown>>);
    }
    const props = cur.props as Record<string, unknown>;
    if ('children' in props) visit(props['children'] as ReactNode);
  };
  visit(node);
  return out;
}

function findPrimaryButtonByLabel(
  node: ReactNode,
  label: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.PrimaryButton).find(
    (el) => el.props['label'] === label,
  );
}

function findSecondaryButtonByLabel(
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

function findBadgeLabels(node: ReactNode): string[] {
  return findElementsByType(node, stubComponents.Badge)
    .map((el) => el.props['label'])
    .filter((label): label is string => typeof label === 'string');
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
    const tree = CatchUpCard(props);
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
      throw new Error('CatchUpCard exceeded render convergence limit');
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
  queryHarness.registeredStatus = null;
  queryHarness.statusState = {
    data: makeStatus(),
    dataUpdatedAt: 1000,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => ({ data: queryHarness.statusState.data, error: null })),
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

  actionsMock.loadMeetingCatchUpStatus.mockReset();
  actionsMock.writeMeetingCatchUp.mockReset();
}

describe('CatchUpCard (#10218)', () => {
  beforeEach(() => {
    resetHarness();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetHarness();
  });

  it('wipes vyAnswer, vyError, shareFeedback, and in-flight locks on sign-out, offline, tenant/epoch switch, and strict boundUserId mismatch', async () => {
    const answer = makeVyAnswer();
    const vyLineText = `- ${answer.lines[0]?.text ?? ''}`;
    actionsMock.writeMeetingCatchUp.mockResolvedValue({ ok: true, value: answer });

    const sharePort = makeSharePort();
    const driver = createCardDriver();
    const props = makeProps({ sharePort });
    driver.render(props);

    // Populate both vyAnswer and shareFeedback
    pressElement(findPrimaryButtonByLabel(driver.tree(), t('meetings.detail.catchUp.vyButton')));
    await driver.settle();
    pressElement(findSecondaryButtonByLabel(driver.tree(), t('meetings.detail.catchUp.copyButton')));
    await driver.settle();

    expect(findBodyTexts(driver.tree())).toContain(vyLineText);
    expect(findBodyTexts(driver.tree())).toContain(t('meetings.detail.catchUp.copied'));

    // 1) Strict boundUserId: bound === null and bound === USER_2 must NOT match USER_1
    runtimeHarness.boundUserId = null;
    runtimeHarness.emitSessionChange();
    driver.flushDirty();
    expect(findBodyTexts(driver.tree())).not.toContain(vyLineText);
    expect(findBodyTexts(driver.tree())).not.toContain(t('meetings.detail.catchUp.copied'));

    // Restore USER_1, repopulate, then switch boundUserId to USER_2
    runtimeHarness.boundUserId = USER_1;
    runtimeHarness.emitSessionChange();
    driver.flushDirty();
    pressElement(findPrimaryButtonByLabel(driver.tree(), t('meetings.detail.catchUp.vyButton')));
    await driver.settle();
    expect(findBodyTexts(driver.tree())).toContain(vyLineText);

    runtimeHarness.boundUserId = USER_2;
    runtimeHarness.emitSessionChange();
    driver.flushDirty();
    expect(findBodyTexts(driver.tree())).not.toContain(vyLineText);

    // Restore boundUserId, repopulate vyError + shareFeedback, then bump meetingsCache.epoch()
    runtimeHarness.boundUserId = USER_1;
    runtimeHarness.emitSessionChange();
    driver.flushDirty();

    actionsMock.writeMeetingCatchUp.mockResolvedValueOnce({ ok: false, reason: 'catch-up-busy' });
    pressElement(findPrimaryButtonByLabel(driver.tree(), t('meetings.detail.catchUp.vyButton')));
    await driver.settle();
    pressElement(findSecondaryButtonByLabel(driver.tree(), t('meetings.detail.catchUp.copyButton')));
    await driver.settle();
    expect(findDangerBannerTexts(driver.tree())).toContain(t('meetings.detail.catchUp.error.busy'));
    expect(findBodyTexts(driver.tree())).toContain(t('meetings.detail.catchUp.copied'));

    // 2) Epoch change alone wipes state via session.subscribe
    runtimeHarness.epoch = 2;
    runtimeHarness.emitSessionChange();
    driver.flushDirty();
    expect(findDangerBannerTexts(driver.tree())).not.toContain(t('meetings.detail.catchUp.error.busy'));
    expect(findBodyTexts(driver.tree())).not.toContain(t('meetings.detail.catchUp.copied'));

    // 3) In-flight Vy run and in-flight Copy are cancelled on tenant switch / sign-out / offline
    const deferredVy = createDeferred<{ ok: true; value: CatchUpAnswer }>();
    const deferredCopy = createDeferred<boolean>();
    actionsMock.writeMeetingCatchUp.mockImplementationOnce(() => deferredVy.promise);
    vi.mocked(sharePort.copyText).mockImplementationOnce(() => deferredCopy.promise);

    // Vy and Copy/Share are mutually exclusive (#11357), so each in-flight action is cancelled
    // by its own tenant switch.
    pressElement(findPrimaryButtonByLabel(driver.tree(), t('meetings.detail.catchUp.vyButton')));
    driver.flushDirty();
    const copyWhileVy = findSecondaryButtonByLabel(
      driver.tree(),
      t('meetings.detail.catchUp.copyButton'),
    );
    expect(copyWhileVy?.props['disabled']).toBe(true);

    // Switch tenant to ORG_B and emit session change
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    runtimeHarness.emitSessionChange();
    driver.flushDirty();

    deferredVy.resolve({ ok: true, value: answer });
    await driver.settle();
    expect(findBodyTexts(driver.tree())).not.toContain(vyLineText);

    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    runtimeHarness.emitSessionChange();
    driver.flushDirty();
    pressElement(findSecondaryButtonByLabel(driver.tree(), t('meetings.detail.catchUp.copyButton')));
    driver.flushDirty();
    const vyWhileCopy = findPrimaryButtonByLabel(
      driver.tree(),
      t('meetings.detail.catchUp.vyButton'),
    );
    expect(vyWhileCopy?.props['disabled']).toBe(true);

    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    runtimeHarness.emitSessionChange();
    driver.flushDirty();
    deferredCopy.resolve(true);
    await driver.settle();
    expect(findBodyTexts(driver.tree())).not.toContain(t('meetings.detail.catchUp.copied'));

    // 4) Sign-out and readOnly transitions also wipe populated state
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    runtimeHarness.emitSessionChange();
    driver.flushDirty();
    actionsMock.writeMeetingCatchUp.mockResolvedValueOnce({ ok: true, value: answer });
    pressElement(findPrimaryButtonByLabel(driver.tree(), t('meetings.detail.catchUp.vyButton')));
    await driver.settle();
    expect(findBodyTexts(driver.tree())).toContain(vyLineText);

    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A, readOnly: true };
    runtimeHarness.emitSessionChange();
    driver.flushDirty();
    expect(findBodyTexts(driver.tree())).not.toContain(vyLineText);

    runtimeHarness.sessionState = { status: 'signed-out', notice: null };
    runtimeHarness.emitSessionChange();
    driver.flushDirty();
    expect(findBodyTexts(driver.tree())).not.toContain(vyLineText);

    driver.unmount();
  });

  it('wipes vyAnswer, vyError, and shareFeedback when accessRevoked or resultsRestricted becomes true', async () => {
    const answer = makeVyAnswer();
    const vyLineText = `- ${answer.lines[0]?.text ?? ''}`;
    actionsMock.writeMeetingCatchUp.mockResolvedValue({ ok: true, value: answer });

    const driver = createCardDriver();
    const baseProps = makeProps();
    driver.render(baseProps);

    // Populate Vy answer and copy feedback
    pressElement(findPrimaryButtonByLabel(driver.tree(), t('meetings.detail.catchUp.vyButton')));
    await driver.settle();
    pressElement(findSecondaryButtonByLabel(driver.tree(), t('meetings.detail.catchUp.copyButton')));
    await driver.settle();
    expect(findBodyTexts(driver.tree())).toContain(vyLineText);
    expect(findBodyTexts(driver.tree())).toContain(t('meetings.detail.catchUp.copied'));

    // Revoke access -> returns null and wipes internal state
    driver.render(makeProps({ ...baseProps, accessRevoked: true }));
    expect(driver.tree()).toBeNull();

    // Even if parent later toggles accessRevoked back to false, old Vy text & share feedback stay wiped
    driver.render(baseProps);
    expect(findBodyTexts(driver.tree())).not.toContain(vyLineText);
    expect(findBodyTexts(driver.tree())).not.toContain(t('meetings.detail.catchUp.copied'));

    // Repeat for resultsRestricted
    pressElement(findPrimaryButtonByLabel(driver.tree(), t('meetings.detail.catchUp.vyButton')));
    await driver.settle();
    pressElement(findSecondaryButtonByLabel(driver.tree(), t('meetings.detail.catchUp.copyButton')));
    await driver.settle();
    expect(findBodyTexts(driver.tree())).toContain(vyLineText);

    driver.render(makeProps({ ...baseProps, resultsRestricted: true }));
    expect(driver.tree()).toBeNull();

    driver.render(baseProps);
    expect(findBodyTexts(driver.tree())).not.toContain(vyLineText);
    expect(findBodyTexts(driver.tree())).not.toContain(t('meetings.detail.catchUp.copied'));

    driver.unmount();
  });

  it('guards handleCopyOrShare against OS rejections, rapid double-taps, and cross-meeting/epoch races, and works with AI off', async () => {
    const copyDeferred = createDeferred<boolean>();
    const shareDeferred = createDeferred<'shared' | 'dismissed' | 'unavailable'>();
    const sharePort: SharePort = {
      copyText: vi.fn(() => copyDeferred.promise),
      shareText: vi.fn(() => shareDeferred.promise),
    };

    const driver = createCardDriver();
    // AI off: deterministic yourItems and Copy/Share must still work 100%
    const props = makeProps({ aiEnabled: false, sharePort });
    driver.render(props);

    const copyBtn = findSecondaryButtonByLabel(driver.tree(), t('meetings.detail.catchUp.copyButton'));
    const shareBtn = findSecondaryButtonByLabel(driver.tree(), t('meetings.detail.catchUp.shareButton'));
    expect(copyBtn?.props['disabled']).toBe(false);
    expect(shareBtn?.props['disabled']).toBe(false);

    // Double-tap Copy synchronously -> only ONE copyText call; both buttons disabled while in flight
    pressElement(copyBtn);
    pressElement(copyBtn);
    pressElement(shareBtn);
    expect(sharePort.copyText).toHaveBeenCalledTimes(1);
    expect(sharePort.shareText).toHaveBeenCalledTimes(0);

    driver.flushDirty();
    const copyInFlight = findSecondaryButtonByLabel(driver.tree(), t('meetings.detail.catchUp.copyButton'));
    const shareInFlight = findSecondaryButtonByLabel(driver.tree(), t('meetings.detail.catchUp.shareButton'));
    expect(copyInFlight?.props['busy']).toBe(true);
    expect(copyInFlight?.props['disabled']).toBe(true);
    expect(shareInFlight?.props['busy']).toBe(false);
    expect(shareInFlight?.props['disabled']).toBe(true);

    // Reject copyText with raw OS error -> caught cleanly, safe Vietnamese danger feedback, no raw leak
    copyDeferred.reject(new Error('OS clipboard EACCES raw secret'));
    await driver.settle();

    expect(findDangerBannerTexts(driver.tree())).toContain(t('meetings.detail.catchUp.shareUnavailable'));
    expect(findBodyTexts(driver.tree()).join(' ')).not.toContain('EACCES');

    // Lock released after rejection
    const shareAfterReject = findSecondaryButtonByLabel(driver.tree(), t('meetings.detail.catchUp.shareButton'));
    expect(shareAfterReject?.props['disabled']).toBe(false);

    // Now test shareText rejection
    pressElement(shareAfterReject);
    driver.flushDirty();
    const shareBusy = findSecondaryButtonByLabel(driver.tree(), t('meetings.detail.catchUp.shareButton'));
    expect(shareBusy?.props['busy']).toBe(true);
    expect(shareBusy?.props['disabled']).toBe(true);

    shareDeferred.reject(new Error('Native share sheet crashed'));
    await driver.settle();
    expect(findDangerBannerTexts(driver.tree())).toContain(t('meetings.detail.catchUp.shareUnavailable'));
    expect(findBodyTexts(driver.tree()).join(' ')).not.toContain('crashed');

    // Cross-meeting race: start copy on MEETING_1, switch to MEETING_2 before resolve -> drop stale feedback
    const crossDeferred = createDeferred<boolean>();
    vi.mocked(sharePort.copyText).mockImplementationOnce(() => crossDeferred.promise);
    pressElement(findSecondaryButtonByLabel(driver.tree(), t('meetings.detail.catchUp.copyButton')));
    driver.flushDirty();

    queryHarness.statusState.data = makeStatus({ meetingId: MEETING_2 });
    driver.render(makeProps({ ...props, meetingId: MEETING_2 }));

    crossDeferred.resolve(true);
    await driver.settle();
    expect(findBodyTexts(driver.tree())).not.toContain(t('meetings.detail.catchUp.copied'));

    // Epoch drift race: bump epoch while share is in flight -> drop stale completion
    const epochDeferred = createDeferred<'shared' | 'dismissed' | 'unavailable'>();
    vi.mocked(sharePort.shareText).mockImplementationOnce(() => epochDeferred.promise);
    pressElement(findSecondaryButtonByLabel(driver.tree(), t('meetings.detail.catchUp.shareButton')));
    driver.flushDirty();

    runtimeHarness.epoch = 9;
    epochDeferred.resolve('shared');
    await driver.settle();
    expect(findBodyTexts(driver.tree())).not.toContain(t('meetings.detail.catchUp.shared'));

    driver.unmount();
  });

  it('fences statusQuery with abort signal and tenant epoch, deduplicates revocation callbacks, resets refs, and locks Retry', async () => {
    const onScopeRevoked = vi.fn();
    const onMeetingNotFound = vi.fn();
    const driver = createCardDriver();
    const props = makeProps({ onScopeRevoked, onMeetingNotFound });
    driver.render(props);

    const reg = queryHarness.registeredStatus;
    expect(reg).not.toBeNull();

    // 1) Aborted signal before fetch resolves -> throws stale-session and does NOT reportKernelError
    const abortCtrl = new AbortController();
    const statusDeferred = createDeferred<{ ok: true; value: CatchUpStatus }>();
    actionsMock.loadMeetingCatchUpStatus.mockImplementationOnce(
      (deps: { onKernelError?: (err: unknown) => void }) => {
        abortCtrl.abort();
        deps.onKernelError?.(new Error('401 stale'));
        return statusDeferred.promise;
      },
    );
    const abortedPromise = reg!.queryFn({ signal: abortCtrl.signal });
    statusDeferred.resolve({ ok: true, value: makeStatus() });
    await expect(abortedPromise).rejects.toThrow('stale-session');
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

    // 2) Epoch drift mid-flight -> throws stale-session instead of populating cache
    const driftCtrl = new AbortController();
    const driftDeferred = createDeferred<{ ok: true; value: CatchUpStatus }>();
    actionsMock.loadMeetingCatchUpStatus.mockImplementationOnce(() => driftDeferred.promise);
    const driftPromise = reg!.queryFn({ signal: driftCtrl.signal });
    runtimeHarness.epoch = 5;
    driftDeferred.resolve({ ok: true, value: makeStatus() });
    await expect(driftPromise).rejects.toThrow('stale-session');

    // 3) Strict boundUserId drift to null mid-flight -> throws stale-session
    runtimeHarness.epoch = 5;
    const boundCtrl = new AbortController();
    const boundDeferred = createDeferred<{ ok: true; value: CatchUpStatus }>();
    actionsMock.loadMeetingCatchUpStatus.mockImplementationOnce(() => boundDeferred.promise);
    const boundPromise = reg!.queryFn({ signal: boundCtrl.signal });
    runtimeHarness.boundUserId = null;
    boundDeferred.resolve({ ok: true, value: makeStatus() });
    await expect(boundPromise).rejects.toThrow('stale-session');

    // Restore valid session state
    runtimeHarness.boundUserId = USER_1;
    runtimeHarness.epoch = 5;

    // 4) Single-fire revocation callback: queryFn throws auth error WITHOUT firing onScopeRevoked directly
    actionsMock.loadMeetingCatchUpStatus.mockResolvedValueOnce({ ok: false, reason: 'auth' });
    let thrownErr: MockQueryError | null = null;
    try {
      await reg!.queryFn({ signal: new AbortController().signal });
    } catch (err) {
      thrownErr = err as MockQueryError;
    }
    expect(thrownErr?.reason).toBe('auth');
    expect(onScopeRevoked).toHaveBeenCalledTimes(0);

    // Passing the thrown error to statusQuery.error fires onScopeRevoked ONCE
    queryHarness.statusState.isError = true;
    queryHarness.statusState.error = thrownErr;
    driver.render(props);
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);

    // Re-rendering with the same error instance does NOT double-fire
    driver.render(props);
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);

    // Clearing statusQuery.error resets revokedErrRef so a new auth error fires again
    queryHarness.statusState.isError = false;
    queryHarness.statusState.error = null;
    driver.render(props);

    const secondAuthErr = makeQueryError('auth', { epoch: runtimeHarness.epoch });
    queryHarness.statusState.isError = true;
    queryHarness.statusState.error = secondAuthErr;
    driver.render(props);
    expect(onScopeRevoked).toHaveBeenCalledTimes(2);

    // Stale-epoch error does NOT fire onMeetingNotFound
    const staleNotFoundErr = makeQueryError('not-found', { epoch: runtimeHarness.epoch - 1 });
    queryHarness.statusState.error = staleNotFoundErr;
    driver.render(props);
    expect(onMeetingNotFound).toHaveBeenCalledTimes(0);

    // Current-epoch not-found fires once, then resets when cleared
    const liveNotFoundErr = makeQueryError('not-found', { epoch: runtimeHarness.epoch });
    queryHarness.statusState.error = liveNotFoundErr;
    driver.render(props);
    expect(onMeetingNotFound).toHaveBeenCalledTimes(1);

    // stale-session error suppresses danger banner, keeps Retry available (never stuck blank),
    // shows loading indicator while fetching, and auto-recovers once when session becomes valid again
    const recoveryRefetch = vi.fn(async () => ({ data: makeStatus(), error: null }));
    queryHarness.statusState.refetch = recoveryRefetch;
    queryHarness.statusState.data = undefined;
    queryHarness.statusState.isError = true;
    queryHarness.statusState.isFetching = false;
    queryHarness.statusState.error = new Error('stale-session');
    runtimeHarness.boundUserId = null;
    driver.render(props);

    expect(findDangerBannerTexts(driver.tree())).toHaveLength(0);
    expect(findSecondaryButtonByLabel(driver.tree(), t('meetings.prep.retry'))).toBeDefined();

    // Session still invalid -> subscribe must NOT trigger recovery refetch
    runtimeHarness.emitSessionChange();
    expect(recoveryRefetch).toHaveBeenCalledTimes(0);

    // Session rebinds to USER_1 (even across an epoch bump) -> auto-refetches ONCE (no loop)
    runtimeHarness.epoch += 1;
    runtimeHarness.boundUserId = USER_1;
    runtimeHarness.emitSessionChange();
    expect(recoveryRefetch).toHaveBeenCalledTimes(1);
    runtimeHarness.emitSessionChange();
    expect(recoveryRefetch).toHaveBeenCalledTimes(1);

    // While refetching a stale-session error, show loading indicator rather than blank body
    queryHarness.statusState.isFetching = true;
    driver.render(props);
    expect(findBodyTexts(driver.tree())).toContain(t('meetings.detail.catchUp.loading'));

    // 5) Retry button exposes disabled/busy while isFetching and deduplicates rapid double-taps
    const refetchDeferred = createDeferred<{ data: undefined; error: null }>();
    queryHarness.statusState.refetch = vi.fn(() => refetchDeferred.promise);
    queryHarness.statusState.isError = true;
    queryHarness.statusState.isFetching = false;
    queryHarness.statusState.error = makeQueryError('refused', { epoch: runtimeHarness.epoch });
    driver.render(props);

    const retryBtn = findSecondaryButtonByLabel(driver.tree(), t('meetings.prep.retry'));
    expect(retryBtn?.props['disabled']).toBe(false);
    expect(retryBtn?.props['busy']).toBe(false);

    // Rapid synchronous double-tap before isFetching flips -> only 1 refetch call
    pressElement(retryBtn);
    pressElement(retryBtn);
    expect(queryHarness.statusState.refetch).toHaveBeenCalledTimes(1);

    driver.flushDirty();
    const retryWhileActing = findSecondaryButtonByLabel(driver.tree(), t('meetings.prep.retry'));
    expect(retryWhileActing?.props['disabled']).toBe(true);
    expect(retryWhileActing?.props['busy']).toBe(true);

    // When statusQuery.isFetching is true directly, Retry is also disabled + busy
    refetchDeferred.resolve({ data: undefined, error: null });
    await driver.settle();
    queryHarness.statusState.isFetching = true;
    driver.render(props);
    const retryWhileFetching = findSecondaryButtonByLabel(driver.tree(), t('meetings.prep.retry'));
    expect(retryWhileFetching?.props['disabled']).toBe(true);
    expect(retryWhileFetching?.props['busy']).toBe(true);

    driver.unmount();
  });

  it('catches unexpected handleRunCatchUp errors with safe Vietnamese fallback and guards mismatched meetingId and redacted items', async () => {
    const driver = createCardDriver();
    const props = makeProps();
    driver.render(props);

    // 1) Unexpected throw in writeMeetingCatchUp is caught cleanly with safe Vietnamese fallback
    actionsMock.writeMeetingCatchUp.mockRejectedValueOnce(new Error('TypeError: internal boom'));
    pressElement(findPrimaryButtonByLabel(driver.tree(), t('meetings.detail.catchUp.vyButton')));
    await driver.settle();

    expect(findDangerBannerTexts(driver.tree())).toContain(t('meetings.detail.catchUp.codes.default'));
    expect(findBodyTexts(driver.tree()).join(' ')).not.toContain('internal boom');
    // Button lock released after unexpected error
    const vyBtnAfterErr = findPrimaryButtonByLabel(driver.tree(), t('meetings.detail.catchUp.vyButton'));
    expect(vyBtnAfterErr?.props['disabled']).toBe(false);
    expect(vyBtnAfterErr?.props['busy']).toBe(false);

    // 2) Unexpected throw after epoch drift does NOT write fallback error
    const errDeferred = createDeferred<never>();
    actionsMock.writeMeetingCatchUp.mockImplementationOnce(() => errDeferred.promise);
    pressElement(vyBtnAfterErr);
    driver.flushDirty();
    runtimeHarness.epoch = 42;
    errDeferred.reject(new Error('late transport failure'));
    await driver.settle();
    expect(findDangerBannerTexts(driver.tree())).toHaveLength(0);

    // 3) queryFn rejects mismatched meetingId from backend
    runtimeHarness.epoch = 42;
    actionsMock.loadMeetingCatchUpStatus.mockResolvedValueOnce({
      ok: true,
      value: makeStatus({ meetingId: MEETING_2 }),
    });
    await expect(
      queryHarness.registeredStatus!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('refused');

    // 4) Render ignores statusQuery.data with mismatched meetingId (no leaked items or badges)
    queryHarness.statusState.data = makeStatus({ meetingId: MEETING_2 });
    driver.render(props);
    expect(findBadgeLabels(driver.tree())).toHaveLength(0);
    expect(findBodyTexts(driver.tree())).not.toContain('Gửi báo giá quý 4 cho đối tác');
    expect(findSecondaryButtonByLabel(driver.tree(), t('meetings.detail.catchUp.copyButton'))).toBeUndefined();

    // 5) Redacted status hides item-count badge, suppresses yourItems & Copy/Share, and wipes prior vyAnswer
    queryHarness.statusState.data = makeStatus({ meetingId: MEETING_1 });
    driver.render(props);
    const answer = makeVyAnswer();
    actionsMock.writeMeetingCatchUp.mockResolvedValueOnce({ ok: true, value: answer });
    pressElement(findPrimaryButtonByLabel(driver.tree(), t('meetings.detail.catchUp.vyButton')));
    await driver.settle();
    expect(findBadgeLabels(driver.tree())).toContain(
      t('meetings.detail.catchUp.yourItemsTitle', { count: '1' }),
    );

    // Transition to redacted status that still carries a non-empty yourItems array in payload
    queryHarness.statusState.data = makeStatus({
      meetingId: MEETING_1,
      available: false,
      reason: 'redacted',
      yourItems: makeStatus().yourItems,
    });
    driver.render(props);

    expect(findBadgeLabels(driver.tree())).not.toContain(
      t('meetings.detail.catchUp.yourItemsTitle', { count: '1' }),
    );
    expect(findBodyTexts(driver.tree())).toContain(t('meetings.detail.catchUp.blocked.redacted'));
    expect(findBodyTexts(driver.tree())).not.toContain('Gửi báo giá quý 4 cho đối tác');
    expect(findSecondaryButtonByLabel(driver.tree(), t('meetings.detail.catchUp.copyButton'))).toBeUndefined();
    expect(findSecondaryButtonByLabel(driver.tree(), t('meetings.detail.catchUp.shareButton'))).toBeUndefined();

    driver.unmount();
  });

  it('refreshes Vietnam todayIso across midnight on refetch (dataUpdatedAt) and scope changes', () => {
    vi.useFakeTimers();
    // 2026-12-18 23:59:00 Asia/Ho_Chi_Minh (UTC+7) === 2026-12-18T16:59:00.000Z
    vi.setSystemTime(new Date('2026-12-18T16:59:00.000Z'));

    queryHarness.statusState.data = makeStatus({
      meetingId: MEETING_1,
      yourItems: [
        {
          itemId: ITEM_1,
          title: 'Kiểm tra hợp đồng giao hàng',
          who: 'An',
          when: '2026-12-18',
          whenDate: '2026-12-18',
          status: 'accepted',
          taskId: null,
          matchedBy: 'user_id',
        },
      ],
    });
    queryHarness.statusState.dataUpdatedAt = 1000;

    const driver = createCardDriver();
    const props = makeProps();
    driver.render(props);

    expect(findBadgeLabels(driver.tree())).toContain(t('meetings.detail.catchUp.urgencyToday'));
    expect(findBadgeLabels(driver.tree())).not.toContain(t('meetings.detail.catchUp.urgencyOverdue'));

    // Cross Vietnam midnight: 2026-12-19 00:01:00 Asia/Ho_Chi_Minh === 2026-12-18T17:01:00.000Z
    vi.setSystemTime(new Date('2026-12-18T17:01:00.000Z'));
    queryHarness.statusState.dataUpdatedAt = 2000;
    driver.render(props);

    expect(findBadgeLabels(driver.tree())).toContain(t('meetings.detail.catchUp.urgencyOverdue'));
    expect(findBadgeLabels(driver.tree())).not.toContain(t('meetings.detail.catchUp.urgencyToday'));

    // Advance another day and switch scope to MEETING_2 (same dataUpdatedAt) -> recomputes todayIso
    vi.setSystemTime(new Date('2026-12-19T17:01:00.000Z')); // 2026-12-20 00:01 Asia/Ho_Chi_Minh
    queryHarness.statusState.data = makeStatus({
      meetingId: MEETING_2,
      yourItems: [
        {
          itemId: ITEM_2,
          title: 'Chốt kế hoạch tháng 1',
          who: 'An',
          when: '2026-12-20',
          whenDate: '2026-12-20',
          status: 'suggested',
          taskId: null,
          matchedBy: 'name',
        },
      ],
    });
    driver.render(makeProps({ ...props, meetingId: MEETING_2 }));
    expect(findBadgeLabels(driver.tree())).toContain(t('meetings.detail.catchUp.urgencyToday'));

    driver.unmount();
  });

  it('fails closed when the userId prop is null, bound or not', async () => {
    const driver = createCardDriver();
    const props = makeProps({ userId: null });

    // Bound session USER_1 must NOT match null userId prop
    runtimeHarness.boundUserId = USER_1;
    driver.render(props);
    await expect(
      queryHarness.registeredStatus!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('stale-session');

    // Unbound session (bound === null) with a null userId prop fails closed (#11357)
    runtimeHarness.boundUserId = null;
    driver.render(props);
    expect(queryHarness.registeredStatus!.enabled).toBe(false);
    await expect(
      queryHarness.registeredStatus!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('stale-session');

    driver.unmount();
  });

  it('enforces static source hygiene (no kernel-contract, no em dashes, no render-phase ref writes, Vy-only)', () => {
    const src = readFileSync(join(MOBILE_ROOT, 'src/screens/meetings/CatchUpCard.tsx'), 'utf8');
    const forbiddenContractRef = ['@ludy', 'kernel-contract'].join('/');
    expect(src).not.toContain(forbiddenContractRef);
    expect(src).not.toContain('\u2014');
    expect(src).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/);
    expect(src).toContain('staleTime: Infinity');
    expect(src).toContain('refetchOnWindowFocus: false');
    expect(src).toContain('shareActingRef');
    expect(src).toContain('shareSeqRef');
    expect(src).not.toContain('bound === null || bound === userId');
    expect(src).toContain('isBoundCatchUpUser(bound, normalizedUserId)');
    // Every `.current =` mutation must live inside useEffect, resetCardState, or async handlers, never top-level render
    const topLevelRefWrites = src
      .split('\n')
      .filter((line) => /^  [a-zA-Z0-9_]+Ref\.current\s*=/.test(line));
    expect(topLevelRefWrites).toEqual([]);
  });
});
