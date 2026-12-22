// SPDX-License-Identifier: AGPL-3.0-only
// Hardening regression tests for Mobile NextMeetingCard (#11378):
// 1. Strict fail-closed userId binding and normalized currentScope / statusQueryKey / enabled gate.
// 2. TanStack Query cache purge (removeQueries + cancelQueries) on scope switch, session/tenant/epoch
//    changes, revocation/restriction/ineligibility, and unmount.
// 3. Hermes-safe Unicode hygiene (NFC + C0/C1/bidi/invisible/surrogate stripping) across all rendered
//    and Copy/Share text, plus finite positive integer lengthMinutes guard and opt.day deduplication.
// 4. Retryable error visibility when open items are empty or populated, plus epoch/tenant/seq-fenced
//    error-recovery refetch in handleConfirmCalendarBlock.
// 5. Screen-reader alert/progressbar accessibility roles and live regions, plus static Hermes guardrails.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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

const {
  NextMeetingCard,
  isMatchingBoundUser,
  normalizeNextMeetingLengthMinutes,
} = await import('../src/screens/meetings/NextMeetingCard.tsx');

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

function findTextInputByA11yLabel(
  node: ReactNode,
  label: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.TextInput).find(
    (el) => el.props['accessibilityLabel'] === label,
  );
}

function findBodyTexts(node: ReactNode): string[] {
  return findElementsByType(node, stubComponents.Body)
    .map((el) => el.props['children'])
    .filter((child): child is string => typeof child === 'string');
}

function pressElement(el: ReactElement<Record<string, unknown>> | undefined): void {
  if (!el) throw new Error('Expected interactive element to be present');
  const onPress = el.props['onPress'];
  if (typeof onPress !== 'function') throw new Error('Expected element onPress');
  (onPress as () => void)();
}

function changeText(el: ReactElement<Record<string, unknown>> | undefined, val: string): void {
  if (!el) throw new Error('Expected TextInput to be present');
  const handler = el.props['onChangeText'];
  if (typeof handler !== 'function') throw new Error('Expected TextInput onChangeText');
  (handler as (next: string) => void)(val);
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

  return { render, flushDirty, settle, unmount, tree: () => latestTree };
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

describe('NextMeetingCard strict userId binding and normalized query key (#11378)', () => {
  it('enforces strict non-empty trimmed string matching in isMatchingBoundUser', () => {
    expect(isMatchingBoundUser(null, null)).toBe(false);
    expect(isMatchingBoundUser(undefined, undefined)).toBe(false);
    expect(isMatchingBoundUser('', '')).toBe(false);
    expect(isMatchingBoundUser('   ', '   ')).toBe(false);
    expect(isMatchingBoundUser(null, USER_1)).toBe(false);
    expect(isMatchingBoundUser(USER_1, null)).toBe(false);
    expect(isMatchingBoundUser('   ', USER_1)).toBe(false);
    expect(isMatchingBoundUser(USER_1, '   ')).toBe(false);
    expect(isMatchingBoundUser(USER_1, USER_2)).toBe(false);
    expect(isMatchingBoundUser(USER_1, USER_1)).toBe(true);
    expect(isMatchingBoundUser(`  ${USER_1}  `, USER_1)).toBe(true);
    expect(isMatchingBoundUser(USER_1, ` ${USER_1} `)).toBe(true);
  });

  it('disables statusQuery and fails closed for null/blank userId or meetingId', async () => {
    actionsMock.loadNextMeetingStatus.mockResolvedValue({ ok: true, value: makeStatus() });
    const invalidCases: Array<Partial<CardProps>> = [
      { userId: null },
      { userId: '' },
      { userId: '   \t  ' },
      { meetingId: '' },
      { meetingId: '   ' },
    ];

    for (const override of invalidCases) {
      hookDriver.states = [];
      hookDriver.refs = [];
      hookDriver.memos = [];
      hookDriver.effects = [];
      runtimeHarness.boundUserId = null;

      const driver = createCardDriver();
      activeDriver = driver;
      const tree = driver.render(makeProps(override));

      expect(tree).toBeNull();
      expect(queryHarness.registeredStatus?.enabled).toBe(false);
      let caught: MockQueryError | null = null;
      try {
        await queryHarness.registeredStatus?.queryFn({ signal: new AbortController().signal });
      } catch (err) {
        caught = err as MockQueryError;
      }
      expect(caught?.staleSession).toBe(true);
      expect(actionsMock.loadNextMeetingStatus).not.toHaveBeenCalled();

      driver.unmount();
      activeDriver = null;
    }
  });

  it('normalizes meetingId and userId consistently across queryKey, scope, load, and confirm invalidations', async () => {
    actionsMock.loadNextMeetingStatus.mockResolvedValue({ ok: true, value: makeStatus() });
    actionsMock.confirmNextMeeting.mockResolvedValue({ ok: true, value: makeConfirmed() });

    const driver = createCardDriver();
    activeDriver = driver;
    let tree = driver.render(
      makeProps({
        meetingId: `  ${MEETING_1.toUpperCase()}  `,
        userId: `  ${USER_1}  `,
      }),
    );

    const expectedKey = ['meetings', 'next-status', SERVER, ORG_A, USER_1, MEETING_1];
    expect(queryHarness.registeredStatus?.enabled).toBe(true);
    expect(queryHarness.registeredStatus?.queryKey).toEqual(expectedKey);

    await queryHarness.registeredStatus?.queryFn({ signal: new AbortController().signal });
    expect(actionsMock.loadNextMeetingStatus).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ meetingId: MEETING_1 }),
    );

    // Re-rendering with canonical casing/trimming must NOT purge cache as a scope switch.
    queryHarness.removeQueries.mockClear();
    tree = driver.render(makeProps({ meetingId: MEETING_1, userId: USER_1 }));
    expect(queryHarness.removeQueries).not.toHaveBeenCalled();

    pressElement(findPrimaryButtonByLabel(tree, t('meetings.detail.next.confirm')));
    await driver.settle();

    expect(actionsMock.confirmNextMeeting).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ meetingId: MEETING_1 }),
    );
    expect(queryHarness.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'agenda', SERVER, ORG_A, USER_1],
    });
    expect(queryHarness.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'prep', SERVER, ORG_A, USER_1],
    });
  });
});

describe('NextMeetingCard TanStack Query cache purge (#11378)', () => {
  it('purges previous queryKey on scope switch and latest queryKey on unmount', () => {
    const driver = createCardDriver();
    activeDriver = driver;
    driver.render(makeProps({ meetingId: MEETING_1, orgSlug: ORG_A, userId: USER_1 }));
    queryHarness.removeQueries.mockClear();
    queryHarness.cancelQueries.mockClear();

    // Switch to MEETING_2 -> purges MEETING_1 key.
    driver.render(makeProps({ meetingId: MEETING_2, orgSlug: ORG_A, userId: USER_1 }));
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'next-status', SERVER, ORG_A, USER_1, MEETING_1],
      exact: true,
    });
    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'next-status', SERVER, ORG_A, USER_1, MEETING_1],
      exact: true,
    });

    // Switch org/user -> purges MEETING_2 key under ORG_A/USER_1.
    queryHarness.removeQueries.mockClear();
    driver.render(makeProps({ meetingId: MEETING_2, orgSlug: ORG_B, userId: USER_2 }));
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'next-status', SERVER, ORG_A, USER_1, MEETING_2],
      exact: true,
    });

    // Unmount -> purges latest active key under ORG_B/USER_2.
    queryHarness.removeQueries.mockClear();
    driver.unmount();
    activeDriver = null;
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'next-status', SERVER, ORG_B, USER_2, MEETING_2],
      exact: true,
    });
  });

  it('purges query cache on tenant, user, and epoch change in session.subscribe without spurious refetch', () => {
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
    driver.render(makeProps());
    queryHarness.removeQueries.mockClear();

    const expectedKey = ['meetings', 'next-status', SERVER, ORG_A, USER_1, MEETING_1];

    // Epoch bump while session still active -> purges cache and does NOT auto-refetch stale error.
    runtimeHarness.epoch = 2;
    runtimeHarness.emitSessionChange();
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: expectedKey,
      exact: true,
    });
    expect(queryHarness.statusState.refetch).not.toHaveBeenCalled();

    // User mismatch -> purges cache.
    queryHarness.removeQueries.mockClear();
    runtimeHarness.boundUserId = USER_2;
    runtimeHarness.emitSessionChange();
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: expectedKey,
      exact: true,
    });

    // Sign-out -> purges cache.
    queryHarness.removeQueries.mockClear();
    runtimeHarness.sessionState = { status: 'signed-out', notice: null };
    runtimeHarness.boundUserId = null;
    runtimeHarness.emitSessionChange();
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: expectedKey,
      exact: true,
    });
  });

  it('purges query cache on accessRevoked, resultsRestricted, and !eligible transitions and handles removeQueries throws', () => {
    const driver = createCardDriver();
    activeDriver = driver;
    const baseProps = makeProps();
    driver.render(baseProps);

    const expectedKey = ['meetings', 'next-status', SERVER, ORG_A, USER_1, MEETING_1];

    queryHarness.removeQueries.mockClear();
    driver.render({ ...baseProps, accessRevoked: true });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: expectedKey,
      exact: true,
    });

    driver.render(baseProps);
    queryHarness.removeQueries.mockClear();
    driver.render({ ...baseProps, resultsRestricted: true });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: expectedKey,
      exact: true,
    });

    driver.render(baseProps);
    queryHarness.removeQueries.mockClear();
    driver.render({ ...baseProps, isRecorder: false });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: expectedKey,
      exact: true,
    });

    // Throwing removeQueries/cancelQueries must not crash revocation or unmount.
    queryHarness.removeQueries.mockImplementation(() => {
      throw new Error('cache-purge-boom');
    });
    queryHarness.cancelQueries.mockImplementation(() => {
      throw new Error('cache-cancel-boom');
    });
    expect(() => driver.render({ ...baseProps, accessRevoked: true })).not.toThrow();
    expect(() => driver.unmount()).not.toThrow();
    activeDriver = null;
  });

  it('purges query cache before invoking onScopeRevoked and onMeetingNotFound on query or confirm errors', async () => {
    const onScopeRevoked = vi.fn();
    const onMeetingNotFound = vi.fn();
    const expectedKey = ['meetings', 'next-status', SERVER, ORG_A, USER_1, MEETING_1];

    queryHarness.statusState = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: makeQueryError('auth', { epoch: 1 }),
      refetch: vi.fn(async () => ({ data: undefined, error: null })),
    };

    const driver = createCardDriver();
    activeDriver = driver;
    const tree = driver.render(makeProps({ onScopeRevoked, onMeetingNotFound }));
    expect(tree).toBeNull();
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: expectedKey,
      exact: true,
    });
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);

    // Confirm returning not-found also purges cache before callback.
    driver.unmount();
    hookDriver.states = [];
    hookDriver.refs = [];
    hookDriver.memos = [];
    hookDriver.effects = [];
    queryHarness.removeQueries.mockClear();
    queryHarness.statusState = {
      data: makeStatus(),
      isPending: false,
      isFetching: false,
      isError: false,
      error: null,
      refetch: vi.fn(async () => ({ data: undefined, error: null })),
    };
    actionsMock.confirmNextMeeting.mockResolvedValue({ ok: false, reason: 'not-found' });

    const driver2 = createCardDriver();
    activeDriver = driver2;
    const tree2 = driver2.render(makeProps({ onScopeRevoked, onMeetingNotFound }));
    pressElement(findPrimaryButtonByLabel(tree2, t('meetings.detail.next.confirm')));
    await driver2.settle();

    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: expectedKey,
      exact: true,
    });
    expect(onMeetingNotFound).toHaveBeenCalledTimes(1);
  });
});

describe('NextMeetingCard Hermes-safe Unicode hygiene, lengthMinutes guard, and day deduplication (#11378)', () => {
  it('validates finite positive integer lengthMinutes with 60 fallback', () => {
    expect(normalizeNextMeetingLengthMinutes(Number.NaN)).toBe(60);
    expect(normalizeNextMeetingLengthMinutes(Number.POSITIVE_INFINITY)).toBe(60);
    expect(normalizeNextMeetingLengthMinutes(Number.NEGATIVE_INFINITY)).toBe(60);
    expect(normalizeNextMeetingLengthMinutes(0)).toBe(60);
    expect(normalizeNextMeetingLengthMinutes(-30)).toBe(60);
    expect(normalizeNextMeetingLengthMinutes(45.5)).toBe(60);
    expect(normalizeNextMeetingLengthMinutes('45')).toBe(60);
    expect(normalizeNextMeetingLengthMinutes(null)).toBe(60);
    expect(normalizeNextMeetingLengthMinutes(30)).toBe(30);
    expect(normalizeNextMeetingLengthMinutes(75)).toBe(75);
  });

  it('sanitizes NFD Vietnamese, bidi, C0/C1, invisible chars, and lone surrogates across display and Copy/Share', async () => {
    const sharePort = makeSharePort();
    const nfdTitle = 'Ho\u0323p quy\u0301 4';
    const nfcTitle = nfdTitle.normalize('NFC');
    const pollutedStatusTitle = `\u202E${nfdTitle}\u0000\u200B\uD800\u{E0041}`;
    const pollutedItemTitle = `\u2066Chốt\u0007 báo\u200B giá\uDC00 ${nfdTitle}`;
    const pollutedAgenda1 = `\u202E${nfdTitle}\u200B - Gửi\u0008 hợp đồng\uFEFF`;
    const duplicateNfcAgenda = `${nfcTitle} - Gửi hợp đồng`;

    queryHarness.statusState.data = makeStatus({
      title: pollutedStatusTitle,
      candidates: [
        { day: '2026-12-22', itemTitle: pollutedItemTitle, added: false },
        { day: ' 2026-12-22\u200B ', itemTitle: 'Bản trùng phải bỏ', added: true },
        { day: '\u202E\u200B', itemTitle: 'Ngày rỗng phải bỏ', added: false },
        { day: '2026-12-24', itemTitle: '\u202E\u200B\u0000', added: false },
      ],
      agenda: [pollutedAgenda1, duplicateNfcAgenda, '\u202E\u200B\u0007'],
      lengthMinutes: Number.NaN,
    });

    const driver = createCardDriver();
    activeDriver = driver;
    let tree = driver.render(
      makeProps({
        meetingTitle: '\u202EHọp\u0007 giao ban\uD800',
        sharePort,
      }),
    );

    const bodyTexts = findBodyTexts(tree);
    expect(bodyTexts).toContain(
      t('meetings.detail.next.calendarTitle', { title: nfcTitle }),
    );
    expect(bodyTexts).toContain(
      t('meetings.detail.next.fromItem', { item: `Chốt báo giá ${nfcTitle}` }),
    );
    expect(bodyTexts.filter((line) => line.startsWith('- '))).toEqual([
      `- ${nfcTitle} - Gửi hợp đồng`,
    ]);

    // Duplicate 2026-12-22 and invisible-only day are deduplicated/dropped -> only 2 day chips.
    const chips = findElementsByType(tree, stubComponents.ChoiceChip);
    const dayChips = chips.filter(
      (chip) =>
        chip.props['label'] === '22/12/2026' || chip.props['label'] === '24/12/2026',
    );
    expect(dayChips).toHaveLength(2);
    expect(dayChips.map((c) => c.key)).toEqual(['2026-12-22', '2026-12-24']);

    // Invalid NaN lengthMinutes falls back to 60 and never renders "NaN phút".
    const minuteChips = chips.filter((chip) => String(chip.props['label']).endsWith('phút'));
    expect(minuteChips.some((chip) => String(chip.props['label']).includes('NaN'))).toBe(false);
    expect(
      minuteChips.find((chip) => chip.props['label'] === t('meetings.detail.next.minutes', { n: '60' }))
        ?.props['selected'],
    ).toBe(true);

    // Selecting 2026-12-24 whose itemTitle is invisible-only omits the empty "Từ việc:" line.
    pressElement(dayChips[1]);
    tree = driver.flushDirty();
    expect(
      findBodyTexts(tree).some((line) => line.startsWith('Từ việc:')),
    ).toBe(false);

    // Editing inviteTitle strips bidi/controls/surrogates and NFC-normalizes while preserving spaces.
    const titleInput = findTextInputByA11yLabel(tree, t('meetings.detail.next.inviteTitleLabel'));
    expect(titleInput?.props['value']).toBe(nfcTitle);
    changeText(titleInput, `\u202E${nfdTitle} mới\u0007\u200B `);
    tree = driver.flushDirty();
    expect(
      findTextInputByA11yLabel(tree, t('meetings.detail.next.inviteTitleLabel'))?.props['value'],
    ).toBe(`${nfcTitle} mới `);

    // Copy/Share receives fully sanitized NFC title and agenda with zero bidi/control/surrogates.
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.next.shareInvite')));
    await driver.settle();
    expect(sharePort.shareText).toHaveBeenCalledTimes(1);
    const shareArg = (sharePort.shareText as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
      title?: string;
      message: string;
    };
    expect(shareArg.title).toBe(`${nfcTitle} mới`);
    expect(shareArg.message).toContain(`${nfcTitle} mới`);
    expect(shareArg.message).toContain(`- ${nfcTitle} - Gửi hợp đồng`);
    expect(hasStrippedDisplayChar(shareArg.message.replace(/\n/g, ' '))).toBe(false);
    expect(hasLoneSurrogate(shareArg.message)).toBe(false);

    // Confirm uses validated lengthMinutes (60), never NaN.
    actionsMock.confirmNextMeeting.mockResolvedValue({ ok: true, value: makeConfirmed() });
    pressElement(findPrimaryButtonByLabel(tree, t('meetings.detail.next.confirm')));
    await driver.settle();
    expect(actionsMock.confirmNextMeeting).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ lengthMinutes: 60 }),
    );
  });

  it('falls back to sanitized meetingTitle and fallbackAgenda when status title/agenda are invisible-only', async () => {
    const sharePort = makeSharePort();
    queryHarness.statusState.data = makeStatus({
      title: '\u202E\u200B\u0000',
      agenda: ['\u202E\u200B', '\u0007\uD800'],
      candidates: [],
      suggestions: [],
    });

    const driver = createCardDriver();
    activeDriver = driver;
    const tree = driver.render(
      makeProps({
        meetingTitle: '\u202EHo\u0323p tuần 51\u200B',
        results: makeResults({
          items: [
            {
              id: ITEM_1,
              stage: 'published',
              status: 'suggested',
              title: '\u2066Chốt\u0007 hợp đồng\u200B',
              who: 'An',
              whoUserId: USER_1,
              when: '',
              whenDate: null,
              transcriptSeconds: 10,
              flags: [],
              tainted: false,
              taskId: null,
              positions: [],
              clean: true,
              suggestion: null,
            },
          ],
        }),
        sharePort,
      }),
    );

    expect(findBodyTexts(tree)).toContain('- Chốt hợp đồng');
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.next.copyAgenda')));
    await driver.settle();
    const copied = (sharePort.copyText as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    expect(copied).toContain('Ho\u0323p tuần 51'.normalize('NFC'));
    expect(copied).toContain('- Chốt hợp đồng');
    expect(hasStrippedDisplayChar(copied.replace(/\n/g, ' '))).toBe(false);
    expect(hasLoneSurrogate(copied)).toBe(false);
  });
});

describe('NextMeetingCard retryable error visibility and fenced refetch (#11378)', () => {
  it('renders a compact retryable error card instead of null when activeQueryError occurs and agenda is empty', async () => {
    queryHarness.statusState = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: makeQueryError('rate-limited', { retryAfterSeconds: 30, epoch: 1 }),
      refetch: vi.fn(async () => ({ data: undefined, error: null })),
    };

    const driver = createCardDriver();
    activeDriver = driver;
    const tree = driver.render(
      makeProps({
        results: makeResults({ items: [] }),
      }),
    );

    expect(tree).not.toBeNull();
    const banners = findElementsByType(tree, stubComponents.Banner);
    expect(banners).toHaveLength(1);
    expect(banners[0]?.props['tone']).toBe('danger');
    expect(banners[0]?.props['accessibilityRole']).toBe('alert');
    expect(banners[0]?.props['accessibilityLiveRegion']).toBe('assertive');
    expect(findBodyTexts(banners[0])).toContain(
      t('meetings.detail.error.rateLimitedWait', { seconds: '30' }),
    );

    const retryBtn = findSecondaryButtonByLabel(tree, t('meetings.detail.next.refresh'));
    expect(retryBtn).toBeDefined();
    pressElement(retryBtn);
    await driver.settle();
    expect(queryHarness.statusState.refetch).toHaveBeenCalledTimes(1);
  });

  it('surfaces rate-limit/error detail banner alongside offline Copy/Share fallback when agenda is non-empty', () => {
    queryHarness.statusState = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: makeQueryError('rate-limited', { retryAfterSeconds: 15, epoch: 1 }),
      refetch: vi.fn(async () => ({ data: undefined, error: null })),
    };

    const driver = createCardDriver();
    activeDriver = driver;
    const tree = driver.render(makeProps());

    expect(findBodyTexts(tree)).toContain(t('meetings.detail.next.fallbackErrorDesc'));
    expect(findSecondaryButtonByLabel(tree, t('meetings.detail.next.copyAgenda'))).toBeDefined();
    expect(findSecondaryButtonByLabel(tree, t('meetings.detail.next.shareAgenda'))).toBeDefined();

    const dangerBanner = findElementsByType(tree, stubComponents.Banner).find(
      (b) => b.props['tone'] === 'danger',
    );
    expect(dangerBanner).toBeDefined();
    expect(dangerBanner?.props['accessibilityRole']).toBe('alert');
    expect(dangerBanner?.props['accessibilityLiveRegion']).toBe('assertive');
    expect(findBodyTexts(dangerBanner)).toContain(
      t('meetings.detail.error.rateLimitedWait', { seconds: '15' }),
    );
  });

  it('guards statusQuery.refetch in handleConfirmCalendarBlock error recovery by tenant/epoch/seq fence', async () => {
    const deferredConfirm = createDeferred<{ ok: false; reason: 'next-meeting-slot-busy' }>();
    actionsMock.confirmNextMeeting.mockImplementation(() => deferredConfirm.promise);

    const driver = createCardDriver();
    activeDriver = driver;
    const tree = driver.render(makeProps());

    pressElement(findPrimaryButtonByLabel(tree, t('meetings.detail.next.confirm')));
    driver.flushDirty();

    // Bump epoch before confirm resolves with slot-busy -> error recovery refetch MUST NOT fire.
    runtimeHarness.epoch = 2;
    deferredConfirm.resolve({ ok: false, reason: 'next-meeting-slot-busy' });
    await driver.settle();
    expect(queryHarness.statusState.refetch).not.toHaveBeenCalled();

    // When session/epoch remains healthy -> error recovery refetch DOES fire once.
    driver.unmount();
    hookDriver.states = [];
    hookDriver.refs = [];
    hookDriver.memos = [];
    hookDriver.effects = [];
    runtimeHarness.epoch = 3;
    queryHarness.statusState.refetch.mockClear();
    actionsMock.confirmNextMeeting.mockResolvedValue({
      ok: false,
      reason: 'next-meeting-date-invalid',
    });

    const driver2 = createCardDriver();
    activeDriver = driver2;
    const tree2 = driver2.render(makeProps());
    pressElement(findPrimaryButtonByLabel(tree2, t('meetings.detail.next.confirm')));
    await driver2.settle();
    expect(queryHarness.statusState.refetch).toHaveBeenCalledTimes(1);
  });

  it('catches unexpected loadNextMeetingStatus throws cleanly in queryFn with epoch/scope fencing and preserves typed reasons', async () => {
    actionsMock.loadNextMeetingStatus.mockRejectedValueOnce(new Error('network-crash'));
    const driver = createCardDriver();
    activeDriver = driver;
    driver.render(makeProps());

    let caught: MockQueryError | null = null;
    try {
      await queryHarness.registeredStatus?.queryFn({ signal: new AbortController().signal });
    } catch (err) {
      caught = err as MockQueryError;
    }
    expect(caught?.reason).toBe('refused');
    expect(caught?.epoch).toBe(1);
    expect(caught?.staleSession).toBeUndefined();

    // Preserves explicit failure reason and retryAfterSeconds if thrown directly.
    actionsMock.loadNextMeetingStatus.mockRejectedValueOnce(
      makeQueryError('auth', { retryAfterSeconds: null }),
    );
    let authCaught: MockQueryError | null = null;
    try {
      await queryHarness.registeredStatus?.queryFn({ signal: new AbortController().signal });
    } catch (err) {
      authCaught = err as MockQueryError;
    }
    expect(authCaught?.reason).toBe('auth');
    expect(authCaught?.epoch).toBe(1);
  });
});

describe('NextMeetingCard accessibility roles and live regions (#11378)', () => {
  it('wires progressbar role on loading indicator', () => {
    queryHarness.statusState = {
      data: undefined,
      isPending: true,
      isFetching: true,
      isError: false,
      error: null,
      refetch: vi.fn(async () => ({ data: undefined, error: null })),
    };

    const driver = createCardDriver();
    activeDriver = driver;
    const tree = driver.render(makeProps());

    const indicators = findElementsByType(tree, stubComponents.ActivityIndicator);
    expect(indicators).toHaveLength(1);
    expect(indicators[0]?.props['accessibilityRole']).toBe('progressbar');
    expect(indicators[0]?.props['accessibilityLabel']).toBe(t('meetings.detail.next.refresh'));
  });

  it('wires alert/liveRegion roles on warning, submitError, confirmedResult, and info/danger shareFeedback banners', async () => {
    const sharePort = makeSharePort({
      copyText: vi.fn(async () => false),
    });
    actionsMock.confirmNextMeeting.mockResolvedValueOnce({ ok: false, reason: 'refused' });

    const driver = createCardDriver();
    activeDriver = driver;
    let tree = driver.render(makeProps({ sharePort }));

    // 1. submitError banner -> alert + assertive.
    pressElement(findPrimaryButtonByLabel(tree, t('meetings.detail.next.confirm')));
    tree = await driver.settle();
    const submitErrBanner = findElementsByType(tree, stubComponents.Banner).find(
      (b) => b.props['tone'] === 'danger',
    );
    expect(submitErrBanner?.props['accessibilityRole']).toBe('alert');
    expect(submitErrBanner?.props['accessibilityLiveRegion']).toBe('assertive');

    // 2. parsedMinute === null warning banner -> alert + polite.
    changeText(findTextInputByA11yLabel(tree, t('meetings.detail.next.timeLabel')), '99:99');
    tree = driver.flushDirty();
    const warnBanner = findElementsByType(tree, stubComponents.Banner).find(
      (b) => b.props['tone'] === 'warn',
    );
    expect(warnBanner?.props['accessibilityRole']).toBe('alert');
    expect(warnBanner?.props['accessibilityLiveRegion']).toBe('polite');

    // Fix time and confirm -> confirmation banner has polite liveRegion.
    changeText(findTextInputByA11yLabel(tree, t('meetings.detail.next.timeLabel')), '10:00');
    tree = driver.flushDirty();
    actionsMock.confirmNextMeeting.mockResolvedValueOnce({ ok: true, value: makeConfirmed() });
    pressElement(findPrimaryButtonByLabel(tree, t('meetings.detail.next.confirm')));
    tree = await driver.settle();
    const confirmBanner = findElementsByType(tree, stubComponents.Banner).find(
      (b) => b.props['tone'] === 'info',
    );
    expect(confirmBanner?.props['accessibilityLiveRegion']).toBe('polite');

    // 3. Danger shareFeedback banner -> alert + assertive.
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.next.copyInvite')));
    tree = await driver.settle();
    const dangerShareBanner = findElementsByType(tree, stubComponents.Banner).find(
      (b) =>
        b.props['tone'] === 'danger' &&
        findBodyTexts(b).includes(t('meetings.detail.next.copyFailed')),
    );
    expect(dangerShareBanner?.props['accessibilityRole']).toBe('alert');
    expect(dangerShareBanner?.props['accessibilityLiveRegion']).toBe('assertive');

    // 4. Info shareFeedback banner -> polite liveRegion.
    (sharePort.copyText as ReturnType<typeof vi.fn>).mockResolvedValueOnce(true);
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.next.copyInvite')));
    tree = await driver.settle();
    const copiedBanner = findElementsByType(tree, stubComponents.Banner).find(
      (b) =>
        b.props['tone'] === 'info' && findBodyTexts(b).includes(t('meetings.detail.next.copied')),
    );
    expect(copiedBanner?.props['accessibilityLiveRegion']).toBe('polite');
  });
});

describe('NextMeetingCard static Hermes and security guardrails (#11378)', () => {
  it('forbids non-Hermes regexes, fail-open null user binding, em dashes, console.*, and coworker chat', () => {
    const src = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/NextMeetingCard.tsx'),
      'utf8',
    );
    expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(src).toContain('./hermes-unicode.ts');
    expect(src).toContain('removeQueries');
    expect(src).not.toContain('\\p{');
    expect(src).not.toContain('\\P{');
    expect(src).not.toContain('(?<=');
    expect(src).not.toContain('(?<!');
    expect(src).not.toMatch(/expectedUserId\s*===\s*null\s*\?\s*bound\s*===\s*null/);
    expect(src).not.toMatch(/[\u2014\u2013]/);
    expect(src).not.toMatch(/\bconsole\./);
    expect(src).not.toContain('@ludy/kernel-contract');
    expect(src).not.toMatch(/Hỏi (?:Ly|Uy|Dy|My|Ty)\b/i);
  });
});
