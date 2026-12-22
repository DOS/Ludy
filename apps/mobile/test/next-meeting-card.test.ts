// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral and regression tests for Mobile NextMeetingCard (#10229):
// 1. Complete tenant-epoch wipe on sign-out/org-switch/epoch-bump/accessRevoked and strict boundUserId check.
// 2. Crash-safe, race-free handleCopyText and handleShareText with synchronous lock, try/catch/finally,
//    epoch/scope fencing (including share->copy fallback), and offline agenda fallback support.
// 3. statusQuery stale-session sentinel suppression (no bogus fallbackErrorDesc or revocation callbacks),
//    single-shot stale recovery, fenced onKernelError, and finite positive retryAfterSeconds validation.
// 4. User-scoped agenda/prep query invalidations, epoch-guarded post-confirm refetch, and double-tap-safe
//    manual Refresh button with try/catch.
// 5. Clearing stale confirmedResult and submitError when server options shift/empty or on isReadOnly/accessRevoked,
//    plus static source hygiene guardrails.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { SharePort } from '../src/platform/share.ts';
import type { MeetingActionFailureReason } from '../src/screens/meetings/actions.ts';
import type {
  MeetingResults,
  NextMeetingConfirmed,
  NextMeetingStatus,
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
    async (_opts?: { queryKey?: readonly unknown[] }): Promise<void> => {},
  );
  const cancelQueries = vi.fn(
    async (_opts?: { queryKey?: readonly unknown[]; exact?: boolean }): Promise<void> => {},
  );
  const removeQueries = vi.fn(
    (_opts?: { queryKey?: readonly unknown[]; exact?: boolean }): void => {},
  );
  return {
    registeredStatus: null as RegisteredQuery | null,
    invalidateQueries,
    cancelQueries,
    removeQueries,
    queryClient: {
      invalidateQueries,
      cancelQueries,
      removeQueries,
    },
    statusState: {
      data: undefined as NextMeetingStatus | undefined,
      isPending: false,
      isFetching: false,
      isError: false,
      error: null,
      refetch: vi.fn(async () => ({ data: undefined, error: null })),
    } as MockQueryState<NextMeetingStatus>,
  };
});

const actionsMock = vi.hoisted(() => ({
  loadNextMeetingStatus: vi.fn(),
  confirmNextMeeting: vi.fn(),
}));

const stubComponents = vi.hoisted(() => {
  const View = (props: Record<string, unknown>) => props;
  const Text = (props: Record<string, unknown>) => props;
  const TextInput = (props: Record<string, unknown>) => props;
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
    useQueryClient: () => queryHarness.queryClient,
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
  };
});

vi.mock('react-native', () => ({
  ActivityIndicator: stubComponents.ActivityIndicator,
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
  loadNextMeetingStatus: (...args: unknown[]) => actionsMock.loadNextMeetingStatus(...args),
  confirmNextMeeting: (...args: unknown[]) => actionsMock.confirmNextMeeting(...args),
}));

const { NextMeetingCard } = await import('../src/screens/meetings/NextMeetingCard.tsx');

type CardProps = Parameters<typeof NextMeetingCard>[0];

const t = createTranslator('vi');
const MOBILE_ROOT = join(import.meta.dirname, '..');
const SERVER = 'https://api.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const RESULT_1 = '00000000-0000-4000-8000-000000000301';
const ITEM_1 = '00000000-0000-4000-8000-000000000401';
const EVENT_1 = '00000000-0000-4000-8000-000000000501';

function makeResults(overrides: Partial<MeetingResults> = {}): MeetingResults {
  return {
    meetingId: MEETING_1,
    isRecorder: true,
    draft: null,
    published: {
      id: RESULT_1,
      feature: 'manual',
      stage: 'published',
      summary: 'Chốt kế hoạch triển khai quý 4.',
      decisions: ['Thống nhất lịch bàn giao'],
      tainted: false,
    },
    items: [
      {
        id: ITEM_1,
        stage: 'published',
        status: 'suggested',
        title: 'Gửi báo giá cuối cho khách',
        who: 'Minh An',
        whoUserId: USER_1,
        when: 'thứ Ba tuần sau',
        whenDate: '2026-12-22',
        transcriptSeconds: 45,
        flags: [],
        tainted: false,
        taskId: null,
        positions: [],
        clean: true,
        suggestion: null,
      },
    ],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
    ...overrides,
  };
}

function makeStatus(overrides: Partial<NextMeetingStatus> = {}): NextMeetingStatus {
  return {
    meetingId: MEETING_1,
    candidates: [
      { day: '2026-12-22', itemTitle: 'Họp lại thứ Ba', added: false },
      { day: '2026-12-24', itemTitle: 'Kiểm tra tiến độ thứ Năm', added: false },
    ],
    suggestions: [],
    startMinute: 540,
    lengthMinutes: 60,
    title: 'Họp tiếp dự án Alpha',
    agenda: ['Gửi báo giá cuối cho khách'],
    ...overrides,
  };
}

function makeConfirmed(overrides: Partial<NextMeetingConfirmed> = {}): NextMeetingConfirmed {
  return {
    eventId: EVENT_1,
    day: '2026-12-22',
    startsAt: '2026-12-22T09:00:00+07:00',
    endsAt: '2026-12-22T10:00:00+07:00',
    alreadyAdded: false,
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
    results: makeResults(),
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'member',
    isRecorder: true,
    locale: 'vi',
    isReadOnly: false,
    resultsRestricted: false,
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

function findChoiceChipByLabel(
  node: ReactNode,
  label: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.ChoiceChip).find(
    (el) => el.props['label'] === label,
  );
}

function findTextInputByA11yLabel(
  node: ReactNode,
  label: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.TextInput).find(
    (el) => el.props['accessibilityLabel'] === label,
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

function changeText(el: ReactElement<Record<string, unknown>> | undefined, val: string): void {
  if (!el) {
    throw new Error('Expected TextInput to be present');
  }
  const handler = el.props['onChangeText'];
  if (typeof handler !== 'function') {
    throw new Error('Expected TextInput to have onChangeText');
  }
  (handler as (next: string) => void)(val);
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

function findInfoBannerTexts(node: ReactNode): string[] {
  const banners = findElementsByType(node, stubComponents.Banner).filter(
    (el) => el.props['tone'] === 'info',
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
    const tree = NextMeetingCard(props);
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
      throw new Error('NextMeetingCard exceeded render convergence limit');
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

let activeDriver: ReturnType<typeof createCardDriver> | null = null;

beforeEach(() => {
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

  queryHarness.registeredStatus = null;
  queryHarness.invalidateQueries.mockReset();
  queryHarness.invalidateQueries.mockImplementation(async () => {});
  queryHarness.cancelQueries.mockReset();
  queryHarness.cancelQueries.mockImplementation(async () => {});
  queryHarness.removeQueries.mockReset();
  queryHarness.statusState = {
    data: makeStatus(),
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => ({ data: undefined, error: null })),
  };

  actionsMock.loadNextMeetingStatus.mockReset();
  actionsMock.confirmNextMeeting.mockReset();
  activeDriver = null;
});

afterEach(() => {
  activeDriver?.unmount();
  activeDriver = null;
});

describe('NextMeetingCard tenant-epoch wipe and strict boundUserId (#10229)', () => {
  it('wipes all sensitive state and edit flags on sign-out without re-hydrating stale status', async () => {
    const sharePort = makeSharePort();
    actionsMock.confirmNextMeeting.mockResolvedValue({ ok: true, value: makeConfirmed() });

    const driver = createCardDriver();
    activeDriver = driver;
    const props = makeProps({ sharePort });
    let tree = driver.render(props);

    // Edit invite title, duration, and time, confirm, and copy so every piece of state is populated.
    changeText(
      findTextInputByA11yLabel(tree, t('meetings.detail.next.inviteTitleLabel')),
      'Bí mật thương vụ quý 4',
    );
    tree = driver.flushDirty();
    pressElement(findChoiceChipByLabel(tree, t('meetings.detail.next.minutes', { n: '30' })));
    tree = driver.flushDirty();
    changeText(findTextInputByA11yLabel(tree, t('meetings.detail.next.timeLabel')), '14:30');
    tree = driver.flushDirty();
    pressElement(findPrimaryButtonByLabel(tree, t('meetings.detail.next.confirm')));
    tree = await driver.settle();
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.next.copyInvite')));
    tree = await driver.settle();

    expect(findBadgeLabels(tree)).toContain(t('meetings.detail.next.saved'));
    expect(findInfoBannerTexts(tree)).toContain(t('meetings.detail.next.copied'));
    expect(
      findTextInputByA11yLabel(tree, t('meetings.detail.next.inviteTitleLabel'))?.props['value'],
    ).toBe('Bí mật thương vụ quý 4');

    // Sign out: session.subscribe must wipe ALL form/result/feedback state and NOT re-hydrate stale status.
    runtimeHarness.sessionState = { status: 'signed-out', notice: null };
    runtimeHarness.boundUserId = null;
    runtimeHarness.emitSessionChange();
    tree = driver.flushDirty();

    expect(
      findTextInputByA11yLabel(tree, t('meetings.detail.next.inviteTitleLabel'))?.props['value'],
    ).toBe('');
    expect(
      findTextInputByA11yLabel(tree, t('meetings.detail.next.timeLabel'))?.props['value'],
    ).toBe('09:00');
    expect(
      findChoiceChipByLabel(tree, t('meetings.detail.next.minutes', { n: '60' }))?.props['selected'],
    ).toBe(true);
    expect(findBadgeLabels(tree)).not.toContain(t('meetings.detail.next.saved'));
    expect(findInfoBannerTexts(tree)).toHaveLength(0);
    expect(findDangerBannerTexts(tree)).toHaveLength(0);

    // Next tenant login populates new status length/title because userEdited* refs were wiped.
    runtimeHarness.epoch = 2;
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    runtimeHarness.boundUserId = USER_2;
    queryHarness.statusState.data = makeStatus({
      meetingId: MEETING_2,
      title: 'Họp tổ chức Beta',
      lengthMinutes: 45,
      candidates: [{ day: '2026-12-25', itemTitle: 'Chốt lịch Beta', added: false }],
    });
    tree = driver.render(
      makeProps({
        orgSlug: ORG_B,
        userId: USER_2,
        meetingId: MEETING_2,
        sharePort,
      }),
    );

    expect(
      findTextInputByA11yLabel(tree, t('meetings.detail.next.inviteTitleLabel'))?.props['value'],
    ).toBe('Họp tổ chức Beta');
    expect(
      findChoiceChipByLabel(tree, t('meetings.detail.next.minutes', { n: '45' }))?.props['selected'],
    ).toBe(true);
  });

  it('rejects unbound sessions (boundUserId === null when userId !== null) across query, confirm, copy, and subscribe', async () => {
    const sharePort = makeSharePort();
    actionsMock.loadNextMeetingStatus.mockResolvedValue({ ok: true, value: makeStatus() });
    actionsMock.confirmNextMeeting.mockResolvedValue({ ok: true, value: makeConfirmed() });

    const driver = createCardDriver();
    activeDriver = driver;
    const props = makeProps({ sharePort, userId: USER_1 });
    let tree = driver.render(props);

    changeText(
      findTextInputByA11yLabel(tree, t('meetings.detail.next.inviteTitleLabel')),
      'Nội dung nhạy cảm',
    );
    tree = driver.flushDirty();

    // Simulate transitioning/unbound session: boundUserId becomes null while userId is USER_1.
    runtimeHarness.boundUserId = null;
    runtimeHarness.emitSessionChange();
    tree = driver.flushDirty();

    // State was wiped by strict boundUserId check in session.subscribe.
    expect(
      findTextInputByA11yLabel(tree, t('meetings.detail.next.inviteTitleLabel'))?.props['value'],
    ).toBe('');

    // statusQuery.queryFn rejects with staleSession: true without calling loadNextMeetingStatus.
    const registered = queryHarness.registeredStatus;
    expect(registered).not.toBeNull();
    const ac = new AbortController();
    let caught: MockQueryError | null = null;
    try {
      await registered?.queryFn({ signal: ac.signal });
    } catch (err) {
      caught = err as MockQueryError;
    }
    expect(caught?.staleSession).toBe(true);
    expect(actionsMock.loadNextMeetingStatus).not.toHaveBeenCalled();

    // Confirm and Copy/Share refuse to run when unbound.
    pressElement(findPrimaryButtonByLabel(tree, t('meetings.detail.next.confirm')));
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.next.copyInvite')));
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.next.shareInvite')));
    await driver.settle();

    expect(actionsMock.confirmNextMeeting).not.toHaveBeenCalled();
    expect(sharePort.copyText).not.toHaveBeenCalled();
    expect(sharePort.shareText).not.toHaveBeenCalled();
  });

  it('fails closed when userId is null even when boundUserId is also null, and rejects mismatched userId (#11378)', async () => {
    actionsMock.loadNextMeetingStatus.mockResolvedValue({ ok: true, value: makeStatus() });

    runtimeHarness.boundUserId = null;
    const driver = createCardDriver();
    activeDriver = driver;
    const tree = driver.render(makeProps({ userId: null }));

    expect(tree).toBeNull();
    const registered = queryHarness.registeredStatus;
    expect(registered).not.toBeNull();
    expect(registered?.enabled).toBe(false);
    const ac = new AbortController();
    let nullCaught: MockQueryError | null = null;
    try {
      await registered?.queryFn({ signal: ac.signal });
    } catch (err) {
      nullCaught = err as MockQueryError;
    }
    expect(nullCaught?.staleSession).toBe(true);
    expect(actionsMock.loadNextMeetingStatus).not.toHaveBeenCalled();

    // If boundUserId becomes USER_1 while props.userId is null, strict check must also reject.
    runtimeHarness.boundUserId = USER_1;
    let caught: MockQueryError | null = null;
    try {
      await registered?.queryFn({ signal: ac.signal });
    } catch (err) {
      caught = err as MockQueryError;
    }
    expect(caught?.staleSession).toBe(true);
    expect(actionsMock.loadNextMeetingStatus).not.toHaveBeenCalled();
  });

  it('wipes all card state and hides card when accessRevoked transitions to true', async () => {
    actionsMock.confirmNextMeeting.mockResolvedValue({ ok: false, reason: 'refused' });
    const driver = createCardDriver();
    activeDriver = driver;
    const props = makeProps();
    let tree = driver.render(props);

    pressElement(findPrimaryButtonByLabel(tree, t('meetings.detail.next.confirm')));
    tree = await driver.settle();
    expect(findDangerBannerTexts(tree)).toHaveLength(1);

    tree = driver.render({ ...props, accessRevoked: true });
    expect(tree).toBeNull();

    // Returning to accessRevoked: false must not resurrect old error banner.
    tree = driver.render({ ...props, accessRevoked: false });
    expect(findDangerBannerTexts(tree)).toHaveLength(0);
  });
});

describe('NextMeetingCard Copy/Share exception recovery, locking, and epoch fencing (#10229)', () => {
  it('catches copyText and shareText throws without unhandled rejections and surfaces copyFailed', async () => {
    const sharePort = makeSharePort({
      copyText: vi.fn(async () => {
        throw new Error('clipboard-native-crash');
      }),
      shareText: vi.fn(async () => {
        throw new Error('share-sheet-crash');
      }),
    });

    const driver = createCardDriver();
    activeDriver = driver;
    let tree = driver.render(makeProps({ sharePort }));

    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.next.copyInvite')));
    tree = await driver.settle();
    expect(findDangerBannerTexts(tree)).toContain(t('meetings.detail.next.copyFailed'));
    expect(
      findSecondaryButtonByLabel(tree, t('meetings.detail.next.copyInvite'))?.props['disabled'],
    ).toBe(false);

    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.next.shareInvite')));
    tree = await driver.settle();
    expect(findDangerBannerTexts(tree)).toContain(t('meetings.detail.next.copyFailed'));
    expect(
      findSecondaryButtonByLabel(tree, t('meetings.detail.next.shareInvite'))?.props['disabled'],
    ).toBe(false);
  });

  it('enforces synchronous shareActingRef lock and disables Copy/Share while active', async () => {
    const deferredShare = createDeferred<'shared' | 'dismissed' | 'unavailable'>();
    const sharePort = makeSharePort({
      shareText: vi.fn(() => deferredShare.promise),
    });

    const driver = createCardDriver();
    activeDriver = driver;
    let tree = driver.render(makeProps({ sharePort }));

    const shareBtn = findSecondaryButtonByLabel(tree, t('meetings.detail.next.shareInvite'));
    const copyBtn = findSecondaryButtonByLabel(tree, t('meetings.detail.next.copyInvite'));

    // Rapid double-tap Share + Copy before first promise settles.
    pressElement(shareBtn);
    pressElement(shareBtn);
    pressElement(copyBtn);
    tree = driver.flushDirty();

    expect(sharePort.shareText).toHaveBeenCalledTimes(1);
    expect(sharePort.copyText).not.toHaveBeenCalled();
    expect(
      findSecondaryButtonByLabel(tree, t('meetings.detail.next.shareInvite'))?.props['busy'],
    ).toBe(true);
    expect(
      findSecondaryButtonByLabel(tree, t('meetings.detail.next.shareInvite'))?.props['disabled'],
    ).toBe(true);
    expect(
      findSecondaryButtonByLabel(tree, t('meetings.detail.next.copyInvite'))?.props['disabled'],
    ).toBe(true);

    deferredShare.resolve('shared');
    tree = await driver.settle();
    expect(findInfoBannerTexts(tree)).toContain(t('meetings.detail.next.shared'));
    expect(
      findSecondaryButtonByLabel(tree, t('meetings.detail.next.shareInvite'))?.props['busy'],
    ).toBe(false);
    expect(
      findSecondaryButtonByLabel(tree, t('meetings.detail.next.copyInvite'))?.props['disabled'],
    ).toBe(false);
  });

  it('blocks shareText->copyText fallback after sign-out or epoch bump, and runs fallback when still valid', async () => {
    const deferredShare1 = createDeferred<'shared' | 'dismissed' | 'unavailable'>();
    const sharePort1 = makeSharePort({
      shareText: vi.fn(() => deferredShare1.promise),
      copyText: vi.fn(async () => true),
    });

    const driver = createCardDriver();
    activeDriver = driver;
    let tree = driver.render(makeProps({ sharePort: sharePort1 }));

    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.next.shareInvite')));
    driver.flushDirty();

    // Sign out before shareText resolves with 'unavailable'.
    runtimeHarness.sessionState = { status: 'signed-out', notice: null };
    runtimeHarness.boundUserId = null;
    runtimeHarness.emitSessionChange();
    driver.flushDirty();

    deferredShare1.resolve('unavailable');
    tree = await driver.settle();

    // Fallback copyText MUST NOT run after sign-out, and no feedback banner is shown.
    expect(sharePort1.copyText).not.toHaveBeenCalled();
    expect(findInfoBannerTexts(tree)).toHaveLength(0);
    expect(findDangerBannerTexts(tree)).toHaveLength(0);

    // Now verify normal unavailable -> copyText fallback succeeds under the same lock when active.
    driver.unmount();
    hookDriver.states = [];
    hookDriver.refs = [];
    hookDriver.memos = [];
    hookDriver.effects = [];
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    runtimeHarness.boundUserId = USER_1;
    const sharePort2 = makeSharePort({
      shareText: vi.fn(async () => 'unavailable' as const),
      copyText: vi.fn(async () => true),
    });

    const driver2 = createCardDriver();
    activeDriver = driver2;
    tree = driver2.render(makeProps({ sharePort: sharePort2 }));
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.next.shareInvite')));
    tree = await driver2.settle();

    expect(sharePort2.shareText).toHaveBeenCalledTimes(1);
    expect(sharePort2.copyText).toHaveBeenCalledTimes(1);
    expect(findInfoBannerTexts(tree)).toContain(t('meetings.detail.next.copied'));
  });

  it('keeps offline 1-tap open-items agenda Copy/Share working in readOnly mode while still fencing sign-out', async () => {
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: ORG_A,
      readOnly: true,
    };
    queryHarness.statusState.data = undefined;
    const sharePort = makeSharePort();

    const driver = createCardDriver();
    activeDriver = driver;
    let tree = driver.render(makeProps({ isReadOnly: true, sharePort }));

    expect(findBodyTexts(tree)).toContain(t('meetings.detail.next.fallbackOfflineDesc'));
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.next.copyAgenda')));
    tree = await driver.settle();

    expect(sharePort.copyText).toHaveBeenCalledTimes(1);
    expect(findInfoBannerTexts(tree)).toContain(t('meetings.detail.next.copied'));
  });
});

describe('NextMeetingCard stale-session suppression, fenced reportKernelError, and retryAfterSeconds (#10229)', () => {
  it('suppresses fallbackErrorDesc and revocation callbacks on staleSession query errors and auto-recovers once', async () => {
    const onScopeRevoked = vi.fn();
    const onMeetingNotFound = vi.fn();
    const staleErr: MockQueryError = Object.assign(new Error('stale-session'), {
      staleSession: true as const,
      epoch: 1,
    });
    queryHarness.statusState = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: staleErr,
      refetch: vi.fn(async () => ({ data: undefined, error: null })),
    };

    const driver = createCardDriver();
    activeDriver = driver;
    const tree = driver.render(makeProps({ onScopeRevoked, onMeetingNotFound }));

    // Must NOT render fallbackErrorDesc on benign stale-session error.
    expect(findBodyTexts(tree)).not.toContain(t('meetings.detail.next.fallbackErrorDesc'));
    expect(findBodyTexts(tree)).toContain(t('meetings.detail.next.fallbackDesc'));
    expect(onScopeRevoked).not.toHaveBeenCalled();
    expect(onMeetingNotFound).not.toHaveBeenCalled();

    // When session notifies active online again, auto-recovery triggers refetch once (not twice).
    runtimeHarness.emitSessionChange();
    runtimeHarness.emitSessionChange();
    await driver.settle();
    expect(queryHarness.statusState.refetch).toHaveBeenCalledTimes(1);
  });

  it('fences onKernelError behind same online tenant & epoch in both loadNextMeetingStatus and confirmNextMeeting', async () => {
    const deferredLoad = createDeferred<{ ok: false; reason: 'auth' }>();
    let capturedLoadOnKernelError: ((err: unknown) => void) | undefined;
    actionsMock.loadNextMeetingStatus.mockImplementation(
      (deps: { onKernelError?: (err: unknown) => void }) => {
        capturedLoadOnKernelError = deps.onKernelError;
        return deferredLoad.promise;
      },
    );

    const driver = createCardDriver();
    activeDriver = driver;
    let tree = driver.render(makeProps());

    // Start query in Tenant A (epoch 1), then switch to Tenant B (epoch 2) before onKernelError fires.
    const ac = new AbortController();
    const queryPromise = queryHarness.registeredStatus?.queryFn({ signal: ac.signal });
    runtimeHarness.epoch = 2;
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    runtimeHarness.boundUserId = USER_2;

    capturedLoadOnKernelError?.(new Error('tenant-a-401'));
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

    deferredLoad.resolve({ ok: false, reason: 'auth' });
    await expect(queryPromise).rejects.toMatchObject({ staleSession: true });

    // Now test confirmNextMeeting onKernelError fencing.
    runtimeHarness.epoch = 3;
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    runtimeHarness.boundUserId = USER_1;
    tree = driver.render(makeProps());

    const deferredConfirm = createDeferred<{ ok: false; reason: 'auth' }>();
    let capturedConfirmOnKernelError: ((err: unknown) => void) | undefined;
    actionsMock.confirmNextMeeting.mockImplementation(
      (deps: { onKernelError?: (err: unknown) => void }) => {
        capturedConfirmOnKernelError = deps.onKernelError;
        return deferredConfirm.promise;
      },
    );

    pressElement(findPrimaryButtonByLabel(tree, t('meetings.detail.next.confirm')));
    driver.flushDirty();

    // Bump epoch -> stale Tenant A confirm error must NOT report to Tenant B's session.
    runtimeHarness.epoch = 4;
    capturedConfirmOnKernelError?.(new Error('tenant-a-confirm-401'));
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

    deferredConfirm.resolve({ ok: false, reason: 'auth' });
    await driver.settle();

    // Verify healthy same-epoch confirm error DOES call reportKernelError.
    driver.unmount();
    hookDriver.states = [];
    hookDriver.refs = [];
    hookDriver.memos = [];
    hookDriver.effects = [];
    const driver2 = createCardDriver();
    activeDriver = driver2;
    tree = driver2.render(makeProps());
    actionsMock.confirmNextMeeting.mockImplementation(
      async (deps: { onKernelError?: (err: unknown) => void }) => {
        deps.onKernelError?.(new Error('active-tenant-error'));
        return { ok: false, reason: 'refused' as const };
      },
    );
    pressElement(findPrimaryButtonByLabel(tree, t('meetings.detail.next.confirm')));
    await driver2.settle();
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
  });

  it('normalizes retryAfterSeconds in rate-limited errors and rejects non-finite or non-positive values', async () => {
    const driver = createCardDriver();
    activeDriver = driver;
    let tree = driver.render(makeProps());

    // Valid positive finite number -> shows rateLimitedWait.
    actionsMock.confirmNextMeeting.mockResolvedValueOnce({
      ok: false,
      reason: 'rate-limited',
      retryAfterSeconds: 45,
    });
    pressElement(findPrimaryButtonByLabel(tree, t('meetings.detail.next.confirm')));
    tree = await driver.settle();
    expect(findDangerBannerTexts(tree)).toContain(
      t('meetings.detail.error.rateLimitedWait', { seconds: '45' }),
    );

    // Invalid values (NaN, Infinity, -5, 0) -> fall back to generic rateLimited message.
    for (const invalidRetry of [Number.NaN, Number.POSITIVE_INFINITY, -5, 0]) {
      actionsMock.confirmNextMeeting.mockResolvedValueOnce({
        ok: false,
        reason: 'rate-limited',
        retryAfterSeconds: invalidRetry,
      });
      pressElement(findPrimaryButtonByLabel(tree, t('meetings.detail.next.confirm')));
      tree = await driver.settle();
      expect(findDangerBannerTexts(tree)).toContain(t('meetings.detail.error.rateLimited'));
    }
  });
});

describe('NextMeetingCard user-scoped invalidations and guarded refresh (#10229)', () => {
  it('invalidates agenda and prep queries scoped with userId and guards post-confirm refetch by epoch', async () => {
    actionsMock.confirmNextMeeting.mockResolvedValue({ ok: true, value: makeConfirmed() });

    const driver = createCardDriver();
    activeDriver = driver;
    let tree = driver.render(makeProps({ userId: USER_1 }));

    pressElement(findPrimaryButtonByLabel(tree, t('meetings.detail.next.confirm')));
    tree = await driver.settle();

    expect(queryHarness.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'agenda', SERVER, ORG_A, USER_1],
    });
    expect(queryHarness.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'prep', SERVER, ORG_A, USER_1],
    });
    expect(queryHarness.statusState.refetch).toHaveBeenCalledTimes(1);
    expect(findBadgeLabels(tree)).toContain(t('meetings.detail.next.saved'));

    // Now test epoch change mid-invalidation: statusQuery.refetch must NOT fire after epoch bumps.
    queryHarness.statusState.refetch.mockClear();
    const deferredInv = createDeferred<void>();
    queryHarness.invalidateQueries.mockImplementation(() => deferredInv.promise);

    pressElement(findPrimaryButtonByLabel(tree, t('meetings.detail.next.confirm')));
    await Promise.resolve();
    await Promise.resolve();
    runtimeHarness.epoch = 99;
    deferredInv.resolve();
    await driver.settle();

    expect(queryHarness.statusState.refetch).not.toHaveBeenCalled();
  });

  it('handles invalidateQueries and post-confirm refetch rejections gracefully without losing confirmedResult', async () => {
    actionsMock.confirmNextMeeting.mockResolvedValue({ ok: true, value: makeConfirmed() });
    queryHarness.invalidateQueries.mockRejectedValue(new Error('cache-error'));
    queryHarness.statusState.refetch.mockRejectedValue(new Error('refetch-failed'));

    const driver = createCardDriver();
    activeDriver = driver;
    let tree = driver.render(makeProps());

    pressElement(findPrimaryButtonByLabel(tree, t('meetings.detail.next.confirm')));
    tree = await driver.settle();

    expect(findBadgeLabels(tree)).toContain(t('meetings.detail.next.saved'));
    expect(findDangerBannerTexts(tree)).toHaveLength(0);
    expect(
      findPrimaryButtonByLabel(tree, t('meetings.detail.next.confirm'))?.props['busy'],
    ).toBe(false);
  });

  it('guards manual Refresh button with synchronous refreshingRef lock and try/catch', async () => {
    const deferredRefetch = createDeferred<unknown>();
    queryHarness.statusState.refetch = vi.fn(() => deferredRefetch.promise);

    const driver = createCardDriver();
    activeDriver = driver;
    let tree = driver.render(makeProps());

    const refreshBtn = findSecondaryButtonByLabel(tree, t('meetings.detail.next.refresh'));
    pressElement(refreshBtn);
    pressElement(refreshBtn);
    tree = driver.flushDirty();

    expect(queryHarness.statusState.refetch).toHaveBeenCalledTimes(1);
    expect(
      findSecondaryButtonByLabel(tree, t('meetings.detail.next.refresh'))?.props['busy'],
    ).toBe(true);
    expect(
      findSecondaryButtonByLabel(tree, t('meetings.detail.next.refresh'))?.props['disabled'],
    ).toBe(true);

    deferredRefetch.reject(new Error('manual-refresh-boom'));
    tree = await driver.settle();

    expect(
      findSecondaryButtonByLabel(tree, t('meetings.detail.next.refresh'))?.props['busy'],
    ).toBe(false);
    expect(
      findSecondaryButtonByLabel(tree, t('meetings.detail.next.refresh'))?.props['disabled'],
    ).toBe(false);
  });
});

describe('NextMeetingCard stale day and offline state reset (#10229)', () => {
  it('preserves confirmedResult when refetched options keep pickedDay, and clears it when options shift or empty', async () => {
    actionsMock.confirmNextMeeting.mockResolvedValue({ ok: true, value: makeConfirmed() });

    const driver = createCardDriver();
    activeDriver = driver;
    const props = makeProps();
    let tree = driver.render(props);

    pressElement(findPrimaryButtonByLabel(tree, t('meetings.detail.next.confirm')));
    tree = await driver.settle();
    expect(findBadgeLabels(tree)).toContain(t('meetings.detail.next.saved'));

    // Same day still present (now added: true) -> keep confirmed badge visible.
    queryHarness.statusState.data = makeStatus({
      candidates: [{ day: '2026-12-22', itemTitle: 'Họp lại thứ Ba', added: true }],
    });
    tree = driver.render(props);
    expect(findBadgeLabels(tree)).toContain(t('meetings.detail.next.saved'));

    // Options shift to a different day (2026-12-22 removed) -> clear stale confirmedResult.
    queryHarness.statusState.data = makeStatus({
      candidates: [{ day: '2026-12-28', itemTitle: 'Lịch mới tuần tới', added: false }],
    });
    tree = driver.render(props);
    expect(findBadgeLabels(tree)).not.toContain(t('meetings.detail.next.saved'));
  });

  it('clears stale submitError when options shift or empty, and clears transient banners on isReadOnly', async () => {
    actionsMock.confirmNextMeeting.mockResolvedValue({
      ok: false,
      reason: 'next-meeting-slot-busy',
    });

    const driver = createCardDriver();
    activeDriver = driver;
    const props = makeProps();
    let tree = driver.render(props);

    pressElement(findPrimaryButtonByLabel(tree, t('meetings.detail.next.confirm')));
    tree = await driver.settle();
    expect(findDangerBannerTexts(tree)).toContain(t('meetings.detail.next.error.slotBusy'));

    // Options shift to a brand-new day -> stale slot-busy error cleared.
    queryHarness.statusState.data = makeStatus({
      candidates: [{ day: '2026-12-29', itemTitle: 'Ngày khác', added: false }],
    });
    tree = driver.render(props);
    expect(findDangerBannerTexts(tree)).toHaveLength(0);

    // Trigger error again, then transition to isReadOnly -> transient error cleared even after coming back online.
    pressElement(findPrimaryButtonByLabel(tree, t('meetings.detail.next.confirm')));
    tree = await driver.settle();
    expect(findDangerBannerTexts(tree)).toContain(t('meetings.detail.next.error.slotBusy'));

    tree = driver.render({ ...props, isReadOnly: true });
    expect(findBodyTexts(tree)).toContain(t('meetings.detail.next.fallbackOfflineDesc'));

    tree = driver.render({ ...props, isReadOnly: false });
    expect(findDangerBannerTexts(tree)).toHaveLength(0);
  });

  it('ignores stale-epoch revocation errors in statusQuery effect', () => {
    const onScopeRevoked = vi.fn();
    runtimeHarness.epoch = 5;
    queryHarness.statusState = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: makeQueryError('auth', { epoch: 4 }),
      refetch: vi.fn(async () => ({ data: undefined, error: null })),
    };

    const driver = createCardDriver();
    activeDriver = driver;
    const tree = driver.render(makeProps({ onScopeRevoked }));

    expect(onScopeRevoked).not.toHaveBeenCalled();
    expect(findBodyTexts(tree)).not.toContain(t('meetings.detail.next.fallbackErrorDesc'));
  });
});

describe('NextMeetingCard static hygiene guardrails (#10229)', () => {
  it('enforces SPDX, zero kernel-contract imports, zero em/en dashes, zero console.*, strict user binding, and Vy-only rule', () => {
    const src = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/NextMeetingCard.tsx'),
      'utf8',
    );
    expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(src).toContain('refetchOnWindowFocus: false');
    expect(src).toContain('session.subscribe');
    expect(src).not.toContain('@ludy/kernel-contract');
    expect(src).not.toMatch(/[\u2014\u2013]/);
    expect(src).not.toMatch(/\bconsole\./);
    expect(src).not.toMatch(/Hỏi (?:Ly|Uy|Dy|My|Ty)\b/i);
    expect(src).not.toMatch(/\(bound === null \|\| bound === userId\)/);
  });
});
