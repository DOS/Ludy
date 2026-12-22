// SPDX-License-Identifier: AGPL-3.0-only
// Hardening regression tests for Mobile WeeklyDigestView (#11559):
// 1. Strict trimmed userId binding, React Query cancel/remove purge on sign-out/org/user/epoch/scope/unmount/revocation, and fenced onOpenMeeting taps.
// 2. Stale-session error tagging (isStaleSession: true) with danger banner suppression and synchronous retry locks + busy/disabled + session/epoch guards.
// 3. Hermes-safe Unicode text hygiene across rendered text, accessibilityLabel, and Share.share / sharePort payloads (zero forbidden regexes, zero contract imports).
// 4. Finite numeric/date guards (retryAfterSeconds, estimateTokens, dropped, sentence.facts, formatDigestDate) and alert accessibility on error/warning/share banners.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { SharePort } from '../src/platform/share.ts';
import type { MeetingActionFailureReason } from '../src/screens/meetings/actions.ts';
import {
  digestPageFactsKey,
  type DigestAnswer,
  type DigestFacts,
  type DigestStatus,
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
    clearScope: vi.fn(async (_scope: unknown) => undefined),
    emitSessionChange() {
      for (const listener of Array.from(listeners)) listener();
    },
  };
});

const queryHarness = vi.hoisted(() => ({
  cancelQueries: vi.fn(async (_filter?: unknown) => undefined),
  removeQueries: vi.fn((_filter?: unknown) => undefined),
  registeredFacts: null as RegisteredQuery | null,
  registeredStatus: null as RegisteredQuery | null,
  factsState: null as unknown,
  statusState: null as unknown,
}));

const actionsMock = vi.hoisted(() => ({
  loadWeeklyDigestFacts: vi.fn(),
  loadWeeklyDigestStatus: vi.fn(),
  runWeeklyDigestRecap: vi.fn(),
}));

const shareNativeMock = vi.hoisted(() => ({
  share: vi.fn(async (_content: { message: string; title?: string }) => ({
    action: 'sharedAction',
  })),
}));

const stubComponents = vi.hoisted(() => {
  const make = () => (props: Record<string, unknown>) => props;
  return {
    ActivityIndicator: make(),
    Pressable: make(),
    RefreshControl: make(),
    ScrollView: make(),
    Text: make(),
    View: make(),
    Badge: make(),
    Banner: make(),
    Body: make(),
    ChoiceChip: make(),
    PrimaryButton: make(),
    SecondaryButton: make(),
    SectionHeading: make(),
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
    useQueryClient: () => ({
      cancelQueries: queryHarness.cancelQueries,
      removeQueries: queryHarness.removeQueries,
    }),
    useQuery: (options: {
      queryKey: readonly unknown[];
      queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
      enabled?: boolean;
    }) => {
      const record: RegisteredQuery = {
        queryKey: options.queryKey,
        queryFn: options.queryFn,
        enabled: options.enabled !== false,
      };
      if (options.queryKey[1] === 'digest-status') {
        queryHarness.registeredStatus = record;
        return queryHarness.statusState;
      }
      queryHarness.registeredFacts = record;
      return queryHarness.factsState;
    },
  };
});

vi.mock('react-native', () => ({
  ActivityIndicator: stubComponents.ActivityIndicator,
  Pressable: stubComponents.Pressable,
  RefreshControl: stubComponents.RefreshControl,
  ScrollView: stubComponents.ScrollView,
  Share: { share: (content: { message: string; title?: string }) => shareNativeMock.share(content) },
  Text: stubComponents.Text,
  View: stubComponents.View,
}));

vi.mock('../src/runtime.ts', async () => {
  const { createTranslator: makeTranslator } = await import('../src/i18n.ts');
  return {
    clientFor: (serverUrl: string) => ({ serverUrl }),
    meetingsCache: {
      epoch: () => runtimeHarness.epoch,
      clearScope: (scope: unknown) => runtimeHarness.clearScope(scope),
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
    t: makeTranslator('vi'),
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
  styles: new Proxy<Record<string, Record<string, unknown>>>({}, { get: () => ({}) }),
  usePalette: () => ({
    background: '#ffffff',
    surface: '#f8f9fa',
    border: '#d0d7de',
    text: '#111827',
    muted: '#6b7280',
    primary: '#2563eb',
  }),
}));

vi.mock('../src/screens/meetings/actions.ts', () => ({
  loadWeeklyDigestFacts: (...args: unknown[]) => actionsMock.loadWeeklyDigestFacts(...args),
  loadWeeklyDigestStatus: (...args: unknown[]) => actionsMock.loadWeeklyDigestStatus(...args),
  runWeeklyDigestRecap: (...args: unknown[]) => actionsMock.runWeeklyDigestRecap(...args),
}));

const {
  WeeklyDigestView,
  buildSanitizedWeeklyDigestShareText,
  clampDigestRetryAfterSeconds,
  formatDigestDate,
  isDigestBoundUser,
  isStaleDigestSessionError,
  pickDigestRevocationError,
  safeDigestDroppedCount,
  safeDigestEstimateTokens,
  sanitizeDigestFactNumbers,
  sanitizeDigestShareText,
} = await import('../src/screens/meetings/WeeklyDigestView.tsx');

type ViewProps = Parameters<typeof WeeklyDigestView>[0];

const MOBILE_ROOT = join(import.meta.dirname, '..');
const t = createTranslator('vi');
const SERVER = 'https://api.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const ITEM_1 = '00000000-0000-4000-8000-000000000401';

function makeFacts(overrides: Partial<DigestFacts> = {}): DigestFacts {
  return {
    days: 7,
    meetings: [
      {
        meetingId: MEETING_1,
        title: 'Họp chốt kế hoạch quý 1',
        startedAt: '2026-12-17T18:30:00.000Z',
        decisions: ['Chốt gói dịch vụ SME 499.000 đ/tháng'],
        items: [
          {
            id: ITEM_1,
            title: 'Gửi hợp đồng mẫu cho khách',
            who: 'Minh',
            whoUserId: USER_1,
            assigneeSeat: 'Kinh doanh',
            when: 'Thứ 6',
            whenDate: '2026-12-19',
            due: '2026-12-18T17:00:00.000Z',
            assigned: true,
            taskStatus: 'in_progress',
          },
        ],
      },
    ],
    cut: false,
    empty: false,
    ...overrides,
  } as DigestFacts;
}

const ENABLED_STATUS = { enabled: true, reason: null, estimate: null } as unknown as DigestStatus;

function makeRecap(facts: DigestFacts, overrides: Partial<DigestAnswer> = {}): DigestAnswer {
  return {
    state: 'written',
    errorCode: null,
    sentences: [{ text: 'Đội đã chốt giá gói SME.', facts: [1] }],
    dropped: 0,
    lines: 2,
    factsKey: digestPageFactsKey(facts),
    ...overrides,
  } as DigestAnswer;
}

function makeQueryError(
  reason: MeetingActionFailureReason,
  retryAfterSeconds: number | null = null,
): MockQueryError {
  return Object.assign(new Error(reason), { reason, retryAfterSeconds });
}

function makeStaleQueryError(): MockQueryError {
  return Object.assign(new Error('stale-session'), { isStaleSession: true as const });
}

function makeQueryState<T>(overrides: Partial<MockQueryState<T>> = {}): MockQueryState<T> {
  return {
    data: undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => ({ isSuccess: true })),
    ...overrides,
  };
}

function factsState(): MockQueryState<DigestFacts> {
  return queryHarness.factsState as MockQueryState<DigestFacts>;
}

function statusState(): MockQueryState<DigestStatus> {
  return queryHarness.statusState as MockQueryState<DigestStatus>;
}

function makeSharePort(overrides: Partial<SharePort> = {}): SharePort {
  return {
    copyText: vi.fn(async () => true),
    shareText: vi.fn(async () => 'shared' as const),
    ...overrides,
  };
}

function makeProps(overrides: Partial<ViewProps> = {}): ViewProps {
  return {
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'owner',
    locale: 'vi',
    aiEnabled: true,
    isReadOnly: false,
    isActiveTab: true,
    sharePort: makeSharePort(),
    headerContent: null,
    onOpenMeeting: vi.fn(),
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
    if ((cur.type as unknown) === component) out.push(cur as ReactElement<Record<string, unknown>>);
    const props = cur.props as Record<string, unknown>;
    if ('children' in props) visit(props['children'] as ReactNode);
  };
  visit(node);
  return out;
}

function collectText(node: ReactNode): string[] {
  const out: string[] = [];
  const visit = (cur: ReactNode) => {
    if (typeof cur === 'string' || typeof cur === 'number') {
      out.push(String(cur));
      return;
    }
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const child of cur) visit(child);
      return;
    }
    if (!isValidElement(cur)) return;
    const props = cur.props as Record<string, unknown>;
    if ('children' in props) visit(props['children'] as ReactNode);
  };
  visit(node);
  return out;
}

function findButtons(node: ReactNode, component: unknown, label: string) {
  return findElementsByType(node, component).filter((el) => el.props['label'] === label);
}

function press(el: ReactElement<Record<string, unknown>> | undefined): void {
  if (!el) throw new Error('Expected interactive element to be present');
  const onPress = el.props['onPress'];
  if (typeof onPress !== 'function') throw new Error('Expected an onPress function');
  (onPress as () => void)();
}

function createDriver() {
  let latestProps: ViewProps | null = null;
  let latestTree: ReactNode = null;

  function renderOnce(props: ViewProps): ReactNode {
    latestProps = props;
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.pendingEffects = [];
    hookDriver.dirty = false;
    const tree = WeeklyDigestView(props);
    latestTree = tree;
    for (const item of hookDriver.pendingEffects.splice(0)) {
      const prev = hookDriver.effects[item.idx];
      if (prev && typeof prev.cleanup === 'function') prev.cleanup();
      hookDriver.effects[item.idx] = { deps: item.deps, cleanup: item.effect() };
    }
    return tree;
  }

  function render(props: ViewProps): ReactNode {
    let tree = renderOnce(props);
    let safety = 0;
    while (hookDriver.dirty && safety < 25) {
      safety += 1;
      tree = renderOnce(props);
    }
    if (safety >= 25) throw new Error('WeeklyDigestView exceeded render convergence limit');
    return tree;
  }

  async function settle(): Promise<ReactNode> {
    for (let round = 0; round < 10; round += 1) {
      for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
      if (!hookDriver.dirty || !latestProps) break;
      render(latestProps);
    }
    return latestTree;
  }

  function unmount() {
    for (const record of hookDriver.effects) {
      if (record && typeof record.cleanup === 'function') record.cleanup();
    }
    hookDriver.effects = [];
  }

  return { render, settle, unmount, tree: () => latestTree };
}

function queryKeysFromMock(mockFn: {
  mock: { calls: readonly (readonly unknown[])[] };
}): Array<readonly unknown[]> {
  return mockFn.mock.calls
    .map((call) => (call[0] as { queryKey?: readonly unknown[] } | undefined)?.queryKey)
    .filter((k): k is readonly unknown[] => Array.isArray(k));
}

function resetHarness() {
  hookDriver.states = [];
  hookDriver.refs = [];
  hookDriver.memos = [];
  hookDriver.effects = [];
  hookDriver.pendingEffects = [];
  hookDriver.dirty = false;
  runtimeHarness.epoch = 1;
  runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
  runtimeHarness.boundUserId = USER_1;
  runtimeHarness.listeners.clear();
  runtimeHarness.reportKernelError.mockReset();
  runtimeHarness.clearScope.mockReset();
  runtimeHarness.clearScope.mockImplementation(async () => undefined);
  queryHarness.cancelQueries.mockReset();
  queryHarness.cancelQueries.mockImplementation(async () => undefined);
  queryHarness.removeQueries.mockReset();
  queryHarness.registeredFacts = null;
  queryHarness.registeredStatus = null;
  queryHarness.factsState = makeQueryState<DigestFacts>({ data: makeFacts() });
  queryHarness.statusState = makeQueryState<DigestStatus>({ data: ENABLED_STATUS });
  actionsMock.loadWeeklyDigestFacts.mockReset();
  actionsMock.loadWeeklyDigestStatus.mockReset();
  actionsMock.runWeeklyDigestRecap.mockReset();
  shareNativeMock.share.mockReset();
  shareNativeMock.share.mockImplementation(async () => ({ action: 'sharedAction' }));
}

describe('WeeklyDigestView static Hermes and license guard (#11559)', () => {
  it('contains SPDX header, imports hermes-unicode.ts, and avoids forbidden regex tokens, em dashes, and contract imports', () => {
    const src = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/WeeklyDigestView.tsx'),
      'utf8',
    );
    expect(src.split('\n')[0]).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
    expect(src).toContain("from './hermes-unicode.ts'");
    const forbiddenTokens = [`\\${'p'}{`, `\\${'P'}{`, `(?<${'='}`, `(?<${'!'}`];
    for (const token of forbiddenTokens) {
      expect(src).not.toContain(token);
    }
    expect(src).not.toContain('\u2014');
    expect(src).not.toContain(['@ludy', 'kernel-contract'].join('/'));
  });
});

describe('WeeklyDigestView pure hardening helpers (#11559)', () => {
  it('enforces strict trimmed non-blank userId binding in isDigestBoundUser', () => {
    expect(isDigestBoundUser(USER_1, USER_1)).toBe(true);
    expect(isDigestBoundUser(`  ${USER_1}  `, USER_1)).toBe(true);
    expect(isDigestBoundUser(USER_1, `\t${USER_1}\n`)).toBe(true);
    expect(isDigestBoundUser('', '')).toBe(false);
    expect(isDigestBoundUser('   ', '   ')).toBe(false);
    expect(isDigestBoundUser('   ', USER_1)).toBe(false);
    expect(isDigestBoundUser(USER_1, '   ')).toBe(false);
    expect(isDigestBoundUser(null, USER_1)).toBe(false);
    expect(isDigestBoundUser(USER_1, null)).toBe(false);
    expect(isDigestBoundUser(undefined, USER_1)).toBe(false);
    expect(isDigestBoundUser(USER_2, USER_1)).toBe(false);
  });

  it('detects stale-session errors and ignores them in pickDigestRevocationError', () => {
    const stale = makeStaleQueryError();
    const auth = makeQueryError('auth');
    expect(isStaleDigestSessionError(stale)).toBe(true);
    expect(isStaleDigestSessionError(new Error('stale-session'))).toBe(true);
    expect(isStaleDigestSessionError(auth)).toBe(false);
    expect(isStaleDigestSessionError(null)).toBe(false);
    expect(pickDigestRevocationError(stale, null)).toBeNull();
    expect(pickDigestRevocationError(stale, auth)).toBe(auth);
  });

  it('clamps retryAfterSeconds, estimateTokens, dropped count, and sentence.facts safely', () => {
    expect(clampDigestRetryAfterSeconds(0)).toBeNull();
    expect(clampDigestRetryAfterSeconds(-4)).toBeNull();
    expect(clampDigestRetryAfterSeconds(Number.NaN)).toBeNull();
    expect(clampDigestRetryAfterSeconds(Number.POSITIVE_INFINITY)).toBeNull();
    expect(clampDigestRetryAfterSeconds('10')).toBeNull();
    expect(clampDigestRetryAfterSeconds(1.2)).toBe(2);
    expect(clampDigestRetryAfterSeconds(15)).toBe(15);

    expect(safeDigestEstimateTokens(null)).toBeNull();
    expect(safeDigestEstimateTokens({ inputTokens: Number.NaN, outputTokens: 100 })).toBeNull();
    expect(
      safeDigestEstimateTokens({ inputTokens: 100, outputTokens: Number.POSITIVE_INFINITY }),
    ).toBeNull();
    expect(safeDigestEstimateTokens({ inputTokens: -1, outputTokens: 100 })).toBeNull();
    expect(safeDigestEstimateTokens({ inputTokens: 1200.4, outputTokens: 300.7 })).toBe(1501);

    expect(safeDigestDroppedCount(Number.NaN)).toBe(0);
    expect(safeDigestDroppedCount(-3)).toBe(0);
    expect(safeDigestDroppedCount(0)).toBe(0);
    expect(safeDigestDroppedCount(2.8)).toBe(2);

    expect(
      sanitizeDigestFactNumbers([1, Number.NaN, -2, 0, 1.5, Number.POSITIVE_INFINITY, 1, 3, '2']),
    ).toEqual([1, 3]);
    expect(sanitizeDigestFactNumbers(null)).toEqual([]);
  });

  it('validates calendar dates and rejects invalid or bogus date strings in formatDigestDate', () => {
    expect(formatDigestDate('2026-12-19', 'vi')).toBe('19/12/2026');
    expect(formatDigestDate('2026-12-19', 'en')).toBe('2026-12-19');
    expect(formatDigestDate('\u202e2026-12-19\u200b', 'vi')).toBe('19/12/2026');
    expect(formatDigestDate('2026-02-31', 'vi')).toBe('');
    expect(formatDigestDate('2026-02-31T08:00:00.000Z', 'vi')).toBe('');
    expect(formatDigestDate('not-a-date', 'vi')).toBe('');
    expect(formatDigestDate('12345', 'vi')).toBe('');
    expect(formatDigestDate('', 'vi')).toBe('');
    expect(formatDigestDate(null, 'vi')).toBe('');
  });

  it('sanitizes share text while preserving section breaks and factsKey freshness gate', () => {
    const taintedFacts = makeFacts({
      meetings: [
        {
          meetingId: MEETING_1,
          title: 'Họp \u202e quý 1\u0007',
          startedAt: '2026-12-17T18:30:00.000Z',
          decisions: ['Chốt \u200b gói \u2066 SME'],
          items: [
            {
              id: ITEM_1,
              title: 'Gửi \ud800 hợp đồng\u0000',
              who: 'Minh\u202e',
              whoUserId: USER_1,
              assigneeSeat: null,
              when: 'Thứ 6',
              whenDate: '2026-02-31',
              due: null,
              assigned: true,
              taskStatus: 'in_progress',
            },
          ],
        },
      ],
    });
    const freshRecap = makeRecap(taintedFacts, {
      sentences: [
        {
          text: 'Vy \u202e chốt giá\u200b.',
          facts: [1, Number.NaN as unknown as number, -1, 1],
        },
      ],
    });

    const shared = buildSanitizedWeeklyDigestShareText({
      facts: taintedFacts,
      recap: freshRecap,
      locale: 'vi',
    });
    expect(shared).not.toBeNull();
    expect(shared).toContain('Họp quý 1');
    expect(shared).toContain('Chốt gói SME');
    expect(shared).toContain('Gửi hợp đồng');
    expect(shared).toContain('Vy chốt giá.');
    expect(shared).toContain('[Căn cứ: 1]');
    expect(shared).not.toContain('NaN');
    expect(shared).not.toContain('31/02/2026');
    expect(shared).not.toContain('\u202e');
    expect(shared).not.toContain('\u200b');
    expect(shared).not.toContain('\ud800');

    const staleRecap = makeRecap(taintedFacts, { factsKey: '0000000000000000' });
    const sharedWithoutStale = buildSanitizedWeeklyDigestShareText({
      facts: taintedFacts,
      recap: staleRecap,
      locale: 'vi',
    });
    expect(sharedWithoutStale).not.toContain('Đội đã chốt giá gói SME.');
    expect(sanitizeDigestShareText('  a\u202e \n\n\n  b\u200b  ')).toBe('a\n\nb');
  });
});

describe('WeeklyDigestView behavioral hardening (#11559)', () => {
  beforeEach(() => {
    resetHarness();
  });

  afterEach(() => {
    resetHarness();
  });

  it('rejects whitespace-only userId and tags stale-session aborts with isStaleSession: true', async () => {
    runtimeHarness.boundUserId = '   ';
    const driver = createDriver();
    driver.render(makeProps({ userId: '   ' }));
    expect(queryHarness.registeredFacts?.enabled).toBe(false);
    expect(queryHarness.registeredStatus?.enabled).toBe(false);

    let factsCaught: MockQueryError | null = null;
    try {
      await queryHarness.registeredFacts?.queryFn({ signal: new AbortController().signal });
    } catch (err) {
      factsCaught = err as MockQueryError;
    }
    expect(factsCaught?.message).toBe('stale-session');
    expect(factsCaught?.isStaleSession).toBe(true);

    let statusCaught: MockQueryError | null = null;
    try {
      await queryHarness.registeredStatus?.queryFn({ signal: new AbortController().signal });
    } catch (err) {
      statusCaught = err as MockQueryError;
    }
    expect(statusCaught?.message).toBe('stale-session');
    expect(statusCaught?.isStaleSession).toBe(true);
    expect(actionsMock.loadWeeklyDigestFacts).not.toHaveBeenCalled();
    expect(actionsMock.loadWeeklyDigestStatus).not.toHaveBeenCalled();
    driver.unmount();
  });

  it('purges both digest and digest-status queries on sign-out, org/user switch, epoch bump, scope change, and unmount', () => {
    const driver = createDriver();
    const propsA = makeProps();
    driver.render(propsA);
    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();

    // Sign-out via session.subscribe
    runtimeHarness.sessionState = { status: 'signed-out', notice: null };
    runtimeHarness.emitSessionChange();
    const cancelOnSignOut = queryKeysFromMock(queryHarness.cancelQueries);
    const removeOnSignOut = queryKeysFromMock(queryHarness.removeQueries);
    expect(cancelOnSignOut.some((k) => k[0] === 'meetings' && k[1] === 'digest')).toBe(true);
    expect(cancelOnSignOut.some((k) => k[0] === 'meetings' && k[1] === 'digest-status')).toBe(true);
    expect(removeOnSignOut.some((k) => k[0] === 'meetings' && k[1] === 'digest')).toBe(true);
    expect(removeOnSignOut.some((k) => k[0] === 'meetings' && k[1] === 'digest-status')).toBe(true);

    // Restore active session and trigger epoch change via session.subscribe
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    runtimeHarness.emitSessionChange();
    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();

    runtimeHarness.epoch = 2;
    runtimeHarness.emitSessionChange();
    const cancelOnEpoch = queryKeysFromMock(queryHarness.cancelQueries);
    const removeOnEpoch = queryKeysFromMock(queryHarness.removeQueries);
    expect(cancelOnEpoch.some((k) => k[1] === 'digest')).toBe(true);
    expect(cancelOnEpoch.some((k) => k[1] === 'digest-status')).toBe(true);
    expect(removeOnEpoch.some((k) => k[1] === 'digest')).toBe(true);
    expect(removeOnEpoch.some((k) => k[1] === 'digest-status')).toBe(true);

    // Scope prop change (org switch) purges previous scope (ORG_A) without wiping ORG_B
    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    driver.render(makeProps({ orgSlug: ORG_B }));
    const removeOnScope = queryKeysFromMock(queryHarness.removeQueries);
    expect(removeOnScope.some((k) => k[1] === 'digest' && k[3] === ORG_A)).toBe(true);
    expect(removeOnScope.some((k) => k[1] === 'digest-status' && k[3] === ORG_A)).toBe(true);

    // Unmount cleanup purges latest scope (ORG_B)
    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();
    driver.unmount();
    const cancelOnUnmount = queryKeysFromMock(queryHarness.cancelQueries);
    const removeOnUnmount = queryKeysFromMock(queryHarness.removeQueries);
    expect(cancelOnUnmount.some((k) => k[1] === 'digest' && k[3] === ORG_B)).toBe(true);
    expect(cancelOnUnmount.some((k) => k[1] === 'digest-status' && k[3] === ORG_B)).toBe(true);
    expect(removeOnUnmount.some((k) => k[1] === 'digest' && k[3] === ORG_B)).toBe(true);
    expect(removeOnUnmount.some((k) => k[1] === 'digest-status' && k[3] === ORG_B)).toBe(true);
  });

  it('cancels both digest queries on revocation and suppresses danger banners for stale-session errors', () => {
    queryHarness.factsState = makeQueryState<DigestFacts>({
      isError: true,
      error: makeStaleQueryError(),
    });
    const staleFactsDriver = createDriver();
    const staleFactsTree = staleFactsDriver.render(makeProps());
    const dangerBanners = findElementsByType(staleFactsTree, stubComponents.Banner).filter(
      (b) => b.props['tone'] === 'danger',
    );
    expect(dangerBanners).toHaveLength(0);
    expect(
      findButtons(staleFactsTree, stubComponents.SecondaryButton, t('meetings.digest.retry')),
    ).toHaveLength(0);
    staleFactsDriver.unmount();

    resetHarness();
    queryHarness.statusState = makeQueryState<DigestStatus>({
      isError: true,
      error: makeStaleQueryError(),
    });
    const staleStatusDriver = createDriver();
    const staleStatusTree = staleStatusDriver.render(makeProps());
    const statusDangerBanners = findElementsByType(staleStatusTree, stubComponents.Banner).filter(
      (b) => b.props['tone'] === 'danger',
    );
    expect(statusDangerBanners).toHaveLength(0);
    staleStatusDriver.unmount();

    resetHarness();
    runtimeHarness.clearScope.mockImplementation(async () => {
      runtimeHarness.epoch += 1;
    });
    queryHarness.statusState = makeQueryState<DigestStatus>({
      isError: true,
      error: makeQueryError('module-disabled'),
    });
    const props = makeProps();
    const revokedDriver = createDriver();
    revokedDriver.render(props);
    expect(props.onScopeRevoked).toHaveBeenCalledTimes(1);
    expect(props.onScopeRevoked).toHaveBeenCalledWith('module-disabled');
    const canceled = queryKeysFromMock(queryHarness.cancelQueries);
    expect(canceled.some((k) => k[1] === 'digest')).toBe(true);
    expect(canceled.some((k) => k[1] === 'digest-status')).toBe(true);

    // Re-rendering after synchronous epoch bump in clearScope must not loop or purge preserved key
    const removeCallsAfterRevoke = queryHarness.removeQueries.mock.calls.length;
    revokedDriver.render(props);
    expect(props.onScopeRevoked).toHaveBeenCalledTimes(1);
    expect(queryHarness.removeQueries).toHaveBeenCalledTimes(removeCallsAfterRevoke);
    revokedDriver.unmount();
  });

  it('enforces synchronous retry locks, busy/disabled states, and session/epoch guards on factsQuery and statusQuery Retry buttons', async () => {
    const factsDeferred = createDeferred<{ isSuccess: boolean }>();
    queryHarness.factsState = makeQueryState<DigestFacts>({
      isError: true,
      error: makeQueryError('rate-limited', 4.2),
      refetch: vi.fn(() => factsDeferred.promise),
    });
    const factsDriver = createDriver();
    const factsTree = factsDriver.render(makeProps());
    expect(collectText(factsTree).join(' ')).toContain('5');
    const [factsRetry] = findButtons(
      factsTree,
      stubComponents.SecondaryButton,
      t('meetings.digest.retry'),
    );
    press(factsRetry);
    press(factsRetry);
    expect(factsState().refetch).toHaveBeenCalledTimes(1);

    const busyTree = factsDriver.render(makeProps());
    const [busyFactsRetry] = findButtons(
      busyTree,
      stubComponents.SecondaryButton,
      t('meetings.digest.retry'),
    );
    expect(busyFactsRetry?.props['busy']).toBe(true);
    expect(busyFactsRetry?.props['disabled']).toBe(true);

    factsDeferred.resolve({ isSuccess: true });
    await factsDriver.settle();

    // Epoch changed before next retry tap -> ignored
    runtimeHarness.epoch = 2;
    const [postEpochRetry] = findButtons(
      factsDriver.tree(),
      stubComponents.SecondaryButton,
      t('meetings.digest.retry'),
    );
    press(postEpochRetry);
    expect(factsState().refetch).toHaveBeenCalledTimes(1);
    factsDriver.unmount();

    // Same synchronous lock and session guard for statusQuery Retry button
    resetHarness();
    const statusDeferred = createDeferred<{ isSuccess: boolean }>();
    queryHarness.statusState = makeQueryState<DigestStatus>({
      isError: true,
      error: makeQueryError('rate-limited', 2.1),
      refetch: vi.fn(() => statusDeferred.promise),
    });
    const statusDriver = createDriver();
    const statusTree = statusDriver.render(makeProps());
    expect(collectText(statusTree).join(' ')).toContain('3');
    const [statusRetry] = findButtons(
      statusTree,
      stubComponents.SecondaryButton,
      t('meetings.digest.retry'),
    );
    press(statusRetry);
    press(statusRetry);
    expect(statusState().refetch).toHaveBeenCalledTimes(1);

    const busyStatusTree = statusDriver.render(makeProps());
    const [busyStatusRetry] = findButtons(
      busyStatusTree,
      stubComponents.SecondaryButton,
      t('meetings.digest.retry'),
    );
    expect(busyStatusRetry?.props['busy']).toBe(true);
    expect(busyStatusRetry?.props['disabled']).toBe(true);

    statusDeferred.resolve({ isSuccess: true });
    await statusDriver.settle();

    runtimeHarness.boundUserId = USER_2;
    const [postSwitchStatusRetry] = findButtons(
      statusDriver.tree(),
      stubComponents.SecondaryButton,
      t('meetings.digest.retry'),
    );
    press(postSwitchStatusRetry);
    expect(statusState().refetch).toHaveBeenCalledTimes(1);
    statusDriver.unmount();
  });

  it('fences onOpenMeeting taps on active bound session, epoch, and mount, and blocks same-frame double taps', async () => {
    const onOpenMeeting = vi.fn();
    const props = makeProps({ onOpenMeeting });
    const driver = createDriver();
    const tree = driver.render(props);
    const pressables = findElementsByType(tree, stubComponents.Pressable);
    expect(pressables.length).toBeGreaterThanOrEqual(2);

    // Same-frame double tap invokes once
    press(pressables[0]);
    press(pressables[0]);
    expect(onOpenMeeting).toHaveBeenCalledTimes(1);
    expect(onOpenMeeting).toHaveBeenCalledWith(MEETING_1);

    await Promise.resolve();

    // Epoch changed -> fact tap ignored
    runtimeHarness.epoch = 2;
    press(pressables[1]);
    expect(onOpenMeeting).toHaveBeenCalledTimes(1);

    // Restore epoch, switch user -> ignored
    runtimeHarness.epoch = 1;
    runtimeHarness.boundUserId = USER_2;
    press(pressables[0]);
    expect(onOpenMeeting).toHaveBeenCalledTimes(1);

    // Restore user, unmount -> ignored
    runtimeHarness.boundUserId = USER_1;
    driver.unmount();
    press(pressables[0]);
    expect(onOpenMeeting).toHaveBeenCalledTimes(1);
  });

  it('sanitizes rendered UI text, accessibilityLabel, numeric/date fields, and exposes alert accessibility on banners', async () => {
    const taintedFacts = makeFacts({
      meetings: [
        {
          meetingId: MEETING_1,
          title: 'Họp \u202e kế hoạch\u200b',
          startedAt: 'not-a-valid-date',
          decisions: ['Chốt \u2066 phương án\u0007'],
          items: [
            {
              id: ITEM_1,
              title: 'Gửi \ud800 báo giá',
              who: 'Lan\u202e',
              whoUserId: USER_1,
              assigneeSeat: null,
              when: 'Thứ 6',
              whenDate: '2026-02-31',
              due: null,
              assigned: true,
              taskStatus: 'in_progress',
            },
          ],
        },
      ],
    });
    queryHarness.factsState = makeQueryState<DigestFacts>({ data: taintedFacts });
    queryHarness.statusState = makeQueryState<DigestStatus>({
      data: {
        enabled: true,
        reason: null,
        estimate: { cost: null, inputTokens: Number.NaN, outputTokens: 100 },
      } as unknown as DigestStatus,
    });
    actionsMock.runWeeklyDigestRecap.mockResolvedValue({
      ok: true,
      value: makeRecap(taintedFacts, {
        sentences: [
          {
            text: 'Tóm tắt \u202e Vy\u200b',
            facts: [1, Number.NaN as unknown as number, -3, 2.5],
          },
        ],
        dropped: Number.NaN as unknown as number,
        factsKey: 'stale-key-to-trigger-warn',
      }),
    });

    const sharePort = makeSharePort({ copyText: vi.fn(async () => true) });
    const driver = createDriver();
    const initialTree = driver.render(makeProps({ sharePort }));

    // Trigger Vy recap and Share so both warning banner (stale recap) and shareFeedback alert render
    press(findButtons(initialTree, stubComponents.PrimaryButton, t('meetings.digest.vySubmit'))[0]);
    await driver.settle();
    press(
      findButtons(driver.tree(), stubComponents.SecondaryButton, t('meetings.digest.shareButton'))[0],
    );
    await driver.settle();

    const finalTree = driver.tree();
    const allText = collectText(finalTree).join(' ');
    expect(allText).toContain('Họp kế hoạch');
    expect(allText).toContain('Chốt phương án');
    expect(allText).toContain('Gửi báo giá');
    expect(allText).toContain('Lan');
    expect(allText).toContain('Tóm tắt Vy');
    expect(allText).not.toContain('NaN');
    expect(allText).not.toContain('31/02/2026');
    expect(allText).not.toContain('not-a-valid-date');
    expect(allText).not.toContain('\u202e');
    expect(allText).not.toContain('\u200b');
    expect(allText).not.toContain('\ud800');

    // accessibilityLabel sanitized on Pressables
    const pressables = findElementsByType(finalTree, stubComponents.Pressable);
    for (const p of pressables) {
      const label = String(p.props['accessibilityLabel'] ?? '');
      expect(label).not.toContain('\u202e');
      expect(label).not.toContain('\u200b');
    }

    // Warning and shareFeedback banners expose alert role + polite live region without nested duplicates
    const alertBanners = findElementsByType(finalTree, stubComponents.Banner).filter(
      (b) => b.props['accessibilityRole'] === 'alert',
    );
    expect(alertBanners.length).toBeGreaterThanOrEqual(2);
    expect(alertBanners.every((b) => b.props['accessibilityLiveRegion'] === 'polite')).toBe(true);
    expect(
      findElementsByType(finalTree, stubComponents.View).filter(
        (v) => v.props['accessibilityRole'] === 'alert',
      ),
    ).toHaveLength(0);

    driver.unmount();

    // Verify danger banner uses alert + assertive and clamps non-finite retryAfterSeconds
    resetHarness();
    queryHarness.factsState = makeQueryState<DigestFacts>({
      isError: true,
      error: makeQueryError('rate-limited', Number.POSITIVE_INFINITY),
    });
    const errDriver = createDriver();
    const errTree = errDriver.render(makeProps());
    expect(collectText(errTree).join(' ')).not.toContain('Infinity');
    const assertiveAlertBanners = findElementsByType(errTree, stubComponents.Banner).filter(
      (b) =>
        b.props['accessibilityRole'] === 'alert' &&
        b.props['accessibilityLiveRegion'] === 'assertive',
    );
    expect(assertiveAlertBanners).toHaveLength(1);
    errDriver.unmount();
  });
});
