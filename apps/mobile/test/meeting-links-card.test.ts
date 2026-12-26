// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral, pure-helper, and regression tests for Mobile MeetingLinksCard (#10260):
// 1. Strict fail-closed user binding and full session.subscribe state/ref wipe.
// 2. Duplicate destructive Alert.alert guard (alertOpenRef) with Cancel, Confirm, onDismiss,
//    session-switch, and unmount release plus tenant/scope fencing on confirm.
// 3. Monotonic opSeqRef fencing for mutation finally locks and epoch-gated onKernelError across
//    all 6 queries and 2 mutations.
// 4. Synchronous refetch locks on metered Vy suggestions and retry buttons, rate-limited countdown
//    display, and stale-session error banner suppression across all queries.
// 5. Accessibility labels on all 4 inline linking spinners, unmount cleanup, and static source hygiene.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { MeetingActionFailureReason } from '../src/screens/meetings/actions.ts';
import type {
  MeetingDealPickerItem,
  MeetingLinkTargets,
  MeetingLinksSnapshot,
  MeetingLinkSuggested,
  MeetingPartyChoice,
  MeetingProjectPickerItem,
  ResolvedMeetingLink,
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
};

interface MockQueryState<T> {
  data: T | undefined;
  isPending: boolean;
  isFetching: boolean;
  isError: boolean;
  error: MockQueryError | null;
  refetch: ReturnType<typeof vi.fn>;
}

interface AlertButtonMock {
  text?: string;
  style?: 'default' | 'cancel' | 'destructive';
  onPress?: () => void;
}

interface AlertOptionsMock {
  cancelable?: boolean;
  onDismiss?: () => void;
}

interface AlertCallRecord {
  title: string;
  message: string;
  buttons: AlertButtonMock[];
  options: AlertOptionsMock | undefined;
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

function makeQueryState<T>(): MockQueryState<T> {
  return {
    data: undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => ({ data: undefined, error: null })),
  };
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
  calls: [] as AlertCallRecord[],
  alert: vi.fn(
    (
      title: string,
      message = '',
      buttons: AlertButtonMock[] = [],
      options?: AlertOptionsMock,
    ) => {
      alertHarness.calls.push({ title, message, buttons, options });
    },
  ),
}));

const queryHarness = vi.hoisted(() => ({
  registered: new Map<string, RegisteredQuery>(),
  invalidateQueries: vi.fn(async (_opts?: { queryKey?: readonly unknown[] }): Promise<void> => {}),
  cancelQueries: vi.fn(),
  removeQueries: vi.fn(),
  links: {
    data: undefined as MeetingLinksSnapshot | undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null as MockQueryError | null,
    refetch: vi.fn(async () => ({ data: undefined, error: null })),
  } as MockQueryState<MeetingLinksSnapshot>,
  linkTargets: {
    data: undefined as MeetingLinkTargets | undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null as MockQueryError | null,
    refetch: vi.fn(async () => ({ data: undefined, error: null })),
  } as MockQueryState<MeetingLinkTargets>,
  partySearch: {
    data: undefined as MeetingPartyChoice[] | undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null as MockQueryError | null,
    refetch: vi.fn(async () => ({ data: undefined, error: null })),
  } as MockQueryState<MeetingPartyChoice[]>,
  partyDeals: {
    data: undefined as MeetingDealPickerItem[] | undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null as MockQueryError | null,
    refetch: vi.fn(async () => ({ data: undefined, error: null })),
  } as MockQueryState<MeetingDealPickerItem[]>,
  projects: {
    data: undefined as MeetingProjectPickerItem[] | undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null as MockQueryError | null,
    refetch: vi.fn(async () => ({ data: undefined, error: null })),
  } as MockQueryState<MeetingProjectPickerItem[]>,
  suggestions: {
    data: undefined as MeetingLinkSuggested | undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null as MockQueryError | null,
    refetch: vi.fn(async () => ({ data: undefined, error: null })),
  } as MockQueryState<MeetingLinkSuggested>,
}));

const actionsMock = vi.hoisted(() => ({
  loadMeetingLinks: vi.fn(),
  loadMeetingLinkTargets: vi.fn(),
  searchMeetingParties: vi.fn(),
  loadMeetingPartyDeals: vi.fn(),
  loadMeetingLinkableProjects: vi.fn(),
  loadMeetingLinkSuggestions: vi.fn(),
  addMeetingLink: vi.fn(),
  removeMeetingLink: vi.fn(),
}));

const stubComponents = vi.hoisted(() => {
  const View = (_props: Record<string, unknown>): ReactNode => null;
  const Text = (_props: Record<string, unknown>): ReactNode => null;
  const TextInput = (_props: Record<string, unknown>): ReactNode => null;
  const Pressable = (_props: Record<string, unknown>): ReactNode => null;
  const ActivityIndicator = (_props: Record<string, unknown>): ReactNode => null;
  const Badge = (_props: Record<string, unknown>): ReactNode => null;
  const Banner = (_props: Record<string, unknown>): ReactNode => null;
  const Body = (_props: Record<string, unknown>): ReactNode => null;
  const ChoiceChip = (_props: Record<string, unknown>): ReactNode => null;
  const PrimaryButton = (_props: Record<string, unknown>): ReactNode => null;
  const SecondaryButton = (_props: Record<string, unknown>): ReactNode => null;
  const SectionHeading = (_props: Record<string, unknown>): ReactNode => null;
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
    useQueryClient: () => ({
      invalidateQueries: queryHarness.invalidateQueries,
      cancelQueries: queryHarness.cancelQueries,
      removeQueries: queryHarness.removeQueries,
    }),
    useQuery: (options: {
      queryKey: readonly unknown[];
      queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
      enabled?: boolean;
    }) => {
      const bucket = typeof options.queryKey[1] === 'string' ? options.queryKey[1] : 'unknown';
      queryHarness.registered.set(bucket, {
        queryKey: options.queryKey,
        queryFn: options.queryFn,
        enabled: options.enabled !== false,
      });
      switch (bucket) {
        case 'links':
          return queryHarness.links;
        case 'link-targets':
          return queryHarness.linkTargets;
        case 'link-party-search':
          return queryHarness.partySearch;
        case 'link-party-deals':
          return queryHarness.partyDeals;
        case 'link-projects':
          return queryHarness.projects;
        case 'link-suggestions':
          return queryHarness.suggestions;
        default:
          return makeQueryState();
      }
    },
  };
});

vi.mock('react-native', () => ({
  ActivityIndicator: stubComponents.ActivityIndicator,
  Alert: { alert: alertHarness.alert },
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
  loadMeetingLinks: actionsMock.loadMeetingLinks,
  loadMeetingLinkTargets: actionsMock.loadMeetingLinkTargets,
  searchMeetingParties: actionsMock.searchMeetingParties,
  loadMeetingPartyDeals: actionsMock.loadMeetingPartyDeals,
  loadMeetingLinkableProjects: actionsMock.loadMeetingLinkableProjects,
  loadMeetingLinkSuggestions: actionsMock.loadMeetingLinkSuggestions,
  addMeetingLink: actionsMock.addMeetingLink,
  removeMeetingLink: actionsMock.removeMeetingLink,
}));

import {
  classifyMeetingLinkSuggestionError,
  isStaleSessionQueryError,
  isStrictMeetingLinksUserMatch,
  MeetingLinksCard,
  type MeetingLinksCardProps,
} from '../src/screens/meetings/MeetingLinksCard.tsx';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const translateVi = createTranslator('vi');

const SERVER_URL = 'https://api.example.test';
const ORG_ALPHA = 'org-alpha';
const USER_A = '00000000-0000-4000-8000-000000000101';
const USER_B = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const PARTY_1 = '00000000-0000-4000-8000-000000000301';
const PARTY_2 = '00000000-0000-4000-8000-000000000302';
const DEAL_1 = '00000000-0000-4000-8000-000000000401';
const PROJECT_1 = '00000000-0000-4000-8000-000000000501';
const LINK_1 = '00000000-0000-4000-8000-000000000701';
const LINK_2 = '00000000-0000-4000-8000-000000000702';

function makeResolvedLink(over: Partial<ResolvedMeetingLink> = {}): ResolvedMeetingLink {
  return {
    id: LINK_1,
    meetingId: MEETING_1,
    kind: 'party',
    targetId: PARTY_1,
    displayName: 'Công ty Hoa Sen',
    createdBy: USER_A,
    createdAt: '2026-12-18T08:00:00.000Z',
    ...over,
  };
}

function makeBaseProps(over: Partial<MeetingLinksCardProps> = {}): MeetingLinksCardProps {
  return {
    meetingId: MEETING_1,
    hasTranscript: true,
    aiEnabled: true,
    serverUrl: SERVER_URL,
    orgSlug: ORG_ALPHA,
    userId: USER_A,
    role: 'member',
    isRecorder: true,
    isReadOnly: false,
    isDetailPending: false,
    hasLiveDetail: true,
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

function unmountDriver() {
  for (let i = 0; i < hookDriver.effects.length; i += 1) {
    const record = hookDriver.effects[i];
    if (record && typeof record.cleanup === 'function') {
      record.cleanup();
    }
    hookDriver.effects[i] = undefined;
  }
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

function renderCard(props: MeetingLinksCardProps): ReactElement {
  let tree: ReactElement | null = null;
  for (let pass = 0; pass < 12; pass += 1) {
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.dirty = false;
    tree = MeetingLinksCard(props);
    flushEffects();
    if (!hookDriver.dirty) {
      break;
    }
  }
  if (!tree) {
    throw new Error('Failed to render MeetingLinksCard');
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

function findFirstElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  description: string,
): ReactElement<Record<string, unknown>> {
  const found = findAllElements(node, predicate)[0];
  if (!found) {
    throw new Error(`Expected element not found: ${description}`);
  }
  return found;
}

function pressElement(el: ReactElement<Record<string, unknown>>): void {
  const onPress = el.props['onPress'];
  if (typeof onPress !== 'function') {
    throw new Error('Expected element to expose onPress');
  }
  (onPress as () => void)();
}

function changeText(el: ReactElement<Record<string, unknown>>, value: string): void {
  const onChangeText = el.props['onChangeText'];
  if (typeof onChangeText !== 'function') {
    throw new Error('Expected TextInput to expose onChangeText');
  }
  (onChangeText as (v: string) => void)(value);
}

function collectText(node: ReactNode): string[] {
  if (node === null || node === undefined || typeof node === 'boolean') return [];
  if (typeof node === 'string' || typeof node === 'number') return [String(node)];
  if (Array.isArray(node)) {
    return node.flatMap((child) => collectText(child));
  }
  if (isValidElement(node)) {
    const el = node as ReactElement<Record<string, unknown>>;
    const parts: string[] = [];
    if (typeof el.props['label'] === 'string') {
      parts.push(el.props['label']);
    }
    if ('children' in el.props) {
      parts.push(...collectText(el.props['children'] as ReactNode));
    }
    return parts;
  }
  return [];
}

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function resetAllHarnesses() {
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

  alertHarness.calls = [];
  alertHarness.alert.mockClear();

  queryHarness.registered.clear();
  queryHarness.invalidateQueries.mockReset();
  queryHarness.invalidateQueries.mockResolvedValue(undefined);
  queryHarness.cancelQueries.mockClear();
  queryHarness.removeQueries.mockClear();
  queryHarness.links = makeQueryState<MeetingLinksSnapshot>();
  queryHarness.linkTargets = makeQueryState<MeetingLinkTargets>();
  queryHarness.partySearch = makeQueryState<MeetingPartyChoice[]>();
  queryHarness.partyDeals = makeQueryState<MeetingDealPickerItem[]>();
  queryHarness.projects = makeQueryState<MeetingProjectPickerItem[]>();
  queryHarness.suggestions = makeQueryState<MeetingLinkSuggested>();

  for (const fn of Object.values(actionsMock)) {
    fn.mockReset();
  }
}

beforeEach(() => {
  resetAllHarnesses();
});

afterEach(() => {
  unmountDriver();
  vi.useRealTimers();
});

describe('MeetingLinksCard pure helpers', () => {
  it('enforces strict fail-closed user binding (rejects bound === null when userId !== null)', () => {
    expect(isStrictMeetingLinksUserMatch(null, null)).toBe(false);
    expect(isStrictMeetingLinksUserMatch(USER_A, USER_A)).toBe(true);
    expect(isStrictMeetingLinksUserMatch(null, USER_A)).toBe(false);
    expect(isStrictMeetingLinksUserMatch(USER_A, null)).toBe(false);
    expect(isStrictMeetingLinksUserMatch(USER_B, USER_A)).toBe(false);
  });

  it('distinguishes internal stale-session sentinels from real query failures', () => {
    expect(isStaleSessionQueryError(new Error('stale-session'))).toBe(true);
    expect(isStaleSessionQueryError(null)).toBe(false);
    expect(isStaleSessionQueryError(undefined)).toBe(false);
    expect(isStaleSessionQueryError(new Error('refused'))).toBe(false);
    expect(
      isStaleSessionQueryError(
        Object.assign(new Error('rate-limited'), { reason: 'rate-limited' as const }),
      ),
    ).toBe(false);
    expect(
      isStaleSessionQueryError({
        message: 'stale-session',
        reason: 'refused',
      }),
    ).toBe(false);
  });

  it('classifies Vy suggestion errors and preserves finite positive retryAfterSeconds', () => {
    expect(classifyMeetingLinkSuggestionError({ reason: 'ai-budget' })).toEqual({ kind: 'budget' });
    expect(classifyMeetingLinkSuggestionError({ reason: 'auth' })).toEqual({ kind: 'auth' });
    expect(
      classifyMeetingLinkSuggestionError({ reason: 'rate-limited', retryAfterSeconds: 42 }),
    ).toEqual({ kind: 'rate-limited', retryAfterSeconds: 42 });
    expect(
      classifyMeetingLinkSuggestionError({ reason: 'rate-limited', retryAfterSeconds: 12.2 }),
    ).toEqual({ kind: 'rate-limited', retryAfterSeconds: 13 });
    expect(
      classifyMeetingLinkSuggestionError({ reason: 'rate-limited', retryAfterSeconds: 0 }),
    ).toEqual({ kind: 'rate-limited', retryAfterSeconds: null });
    expect(
      classifyMeetingLinkSuggestionError({ reason: 'rate-limited', retryAfterSeconds: -5 }),
    ).toEqual({ kind: 'rate-limited', retryAfterSeconds: null });
    expect(
      classifyMeetingLinkSuggestionError({ reason: 'rate-limited', retryAfterSeconds: Number.NaN }),
    ).toEqual({ kind: 'rate-limited', retryAfterSeconds: null });
    expect(
      classifyMeetingLinkSuggestionError({
        reason: 'rate-limited',
        retryAfterSeconds: Number.POSITIVE_INFINITY,
      }),
    ).toEqual({ kind: 'rate-limited', retryAfterSeconds: null });
    expect(classifyMeetingLinkSuggestionError({ reason: 'refused' })).toEqual({ kind: 'failed' });
    expect(classifyMeetingLinkSuggestionError(null)).toEqual({ kind: 'failed' });
  });
});

describe('MeetingLinksCard tenant/session wipe and fail-closed user binding', () => {
  it('wipes picker, search/filter text, dismissed suggestions, and customer-name feedback when boundUserId drops to null', async () => {
    vi.useFakeTimers();
    const props = makeBaseProps();
    queryHarness.links.data = {
      links: [],
      crmUnavailable: false,
      projectsUnavailable: false,
    };
    queryHarness.linkTargets.data = {
      parties: [{ id: PARTY_1, name: 'Khách hàng Bí Mật' }],
      projects: [{ id: PROJECT_1, name: 'Dự án Nội Bộ' }],
    };
    queryHarness.projects.data = [{ id: PROJECT_1, name: 'Dự án Nội Bộ', status: 'active' }];
    queryHarness.suggestions.data = {
      tainted: true,
      ai: 'off',
      parties: [{ partyId: PARTY_2, name: 'Công ty An Khang', mentions: 2, invited: true }],
      deals: [],
    };
    actionsMock.addMeetingLink.mockResolvedValue({
      ok: true,
      value: {
        id: LINK_1,
        meetingId: MEETING_1,
        kind: 'party',
        targetId: PARTY_1,
        label: 'Khách hàng Bí Mật',
        createdBy: USER_A,
        createdAt: '2026-12-18T08:00:00.000Z',
      },
    });

    let tree = renderCard(props);

    // 1. Open picker, type search query, and add recent party to populate feedback Banner.
    const addBtn = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.SecondaryButton &&
        el.props['label'] === translateVi('meetings.detail.links.addButton'),
      'addButton',
    );
    pressElement(addBtn);
    tree = renderCard(props);

    const partyInput = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.TextInput &&
        el.props['accessibilityLabel'] === translateVi('meetings.detail.links.partySearchLabel'),
      'partySearchInput',
    );
    changeText(partyInput, 'Bí Mật');
    tree = renderCard(props);
    vi.advanceTimersByTime(350);
    tree = renderCard(props);

    const partyRow = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.Pressable &&
        typeof el.props['accessibilityLabel'] === 'string' &&
        (el.props['accessibilityLabel'] as string).includes('Khách hàng Bí Mật'),
      'recentPartyRow',
    );
    pressElement(partyRow);
    await flushMicrotasks();
    tree = renderCard(props);
    const infoBannersBeforeWipe = findAllElements(
      tree,
      (el) => el.type === stubComponents.Banner && el.props['tone'] === 'info',
    );
    expect(infoBannersBeforeWipe).toHaveLength(1);
    expect(collectText(infoBannersBeforeWipe[0]).join(' ')).toContain('Khách hàng Bí Mật');

    // Type again into party search and project filter, request suggestions and dismiss one.
    const partyInput2 = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.TextInput &&
        el.props['accessibilityLabel'] === translateVi('meetings.detail.links.partySearchLabel'),
      'partySearchInput2',
    );
    changeText(partyInput2, 'Khách nhạy cảm');
    tree = renderCard(props);

    const projectTab = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.ChoiceChip &&
        el.props['label'] === translateVi('meetings.detail.links.tab.project'),
      'projectTab',
    );
    pressElement(projectTab);
    tree = renderCard(props);

    const projectInput = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.TextInput &&
        el.props['accessibilityLabel'] === translateVi('meetings.detail.links.projectSearchLabel'),
      'projectFilterInput',
    );
    changeText(projectInput, 'Nội Bộ');
    tree = renderCard(props);

    const vyBtn = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.SecondaryButton &&
        el.props['label'] === translateVi('meetings.detail.links.vy.button'),
      'vyButton',
    );
    pressElement(vyBtn);
    tree = renderCard(props);

    const dismissBtn = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.SecondaryButton &&
        el.props['label'] === translateVi('meetings.detail.links.vy.dismissAction'),
      'dismissSuggestionButton',
    );
    pressElement(dismissBtn);
    tree = renderCard(props);
    expect(collectText(tree).join(' ')).not.toContain('Công ty An Khang');

    // 2. Simulate mid-switch where boundUserId drops to null while props.userId is still USER_A.
    runtimeHarness.boundUserId = null;
    runtimeHarness.emitSessionChange();
    tree = renderCard(props);

    // Picker closed, suggestions reset, feedback Banner with customer name wiped.
    const allTextAfterWipe = collectText(tree).join(' ');
    expect(findAllElements(tree, (el) => el.type === stubComponents.Banner)).toHaveLength(0);
    expect(allTextAfterWipe).not.toContain('Khách hàng Bí Mật');
    expect(allTextAfterWipe).toContain(translateVi('meetings.detail.links.addButton'));
    expect(allTextAfterWipe).toContain(translateVi('meetings.detail.links.vy.button'));

    // Re-activate session and reopen picker + suggestions -> drafts and dismissedKeys were wiped.
    runtimeHarness.boundUserId = USER_A;
    runtimeHarness.epoch += 1;
    const reopenAdd = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.SecondaryButton &&
        el.props['label'] === translateVi('meetings.detail.links.addButton'),
      'reopenAddButton',
    );
    pressElement(reopenAdd);
    tree = renderCard(props);

    const partyInputAfter = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.TextInput &&
        el.props['accessibilityLabel'] === translateVi('meetings.detail.links.partySearchLabel'),
      'partySearchInputAfter',
    );
    expect(partyInputAfter.props['value']).toBe('');

    const projectTabAfter = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.ChoiceChip &&
        el.props['label'] === translateVi('meetings.detail.links.tab.project'),
      'projectTabAfter',
    );
    pressElement(projectTabAfter);
    tree = renderCard(props);

    const projectInputAfter = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.TextInput &&
        el.props['accessibilityLabel'] === translateVi('meetings.detail.links.projectSearchLabel'),
      'projectFilterInputAfter',
    );
    expect(projectInputAfter.props['value']).toBe('');

    const vyBtnAfter = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.SecondaryButton &&
        el.props['label'] === translateVi('meetings.detail.links.vy.button'),
      'vyButtonAfter',
    );
    pressElement(vyBtnAfter);
    tree = renderCard(props);
    expect(collectText(tree).join(' ')).toContain('Công ty An Khang');
  });
});

describe('MeetingLinksCard cache purge, unbound sessions and stale callbacks (#11470)', () => {
  const CARD_BUCKETS = [
    'link-party-deals',
    'link-party-search',
    'link-projects',
    'link-suggestions',
    'link-targets',
    'links',
  ];
  const bucketsOf = (fn: ReturnType<typeof vi.fn>) =>
    fn.mock.calls
      .map((call) => String((call[0] as { queryKey: readonly unknown[] }).queryKey[1]))
      .sort();

  const drifts: Array<[string, () => void]> = [
    ['sign-out', () => { runtimeHarness.sessionState = { status: 'signed-out' } as SessionState; }],
    ['offline read-only', () => {
      runtimeHarness.sessionState = {
        status: 'active', serverUrl: SERVER_URL, orgSlug: ORG_ALPHA, readOnly: true,
      } as SessionState;
    }],
    ['org switch', () => {
      runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER_URL, orgSlug: 'org-beta' };
    }],
    ['user switch', () => { runtimeHarness.boundUserId = USER_B; }],
    ['epoch bump', () => { runtimeHarness.epoch += 1; }],
  ];

  it.each(drifts)('cancels and removes all 6 card caches on %s', (_name, drift) => {
    renderCard(makeBaseProps());
    runtimeHarness.emitSessionChange();
    expect(queryHarness.cancelQueries).not.toHaveBeenCalled();
    expect(queryHarness.removeQueries).not.toHaveBeenCalled();

    drift();
    runtimeHarness.emitSessionChange();
    expect(bucketsOf(queryHarness.cancelQueries)).toEqual(CARD_BUCKETS);
    expect(bucketsOf(queryHarness.removeQueries)).toEqual(CARD_BUCKETS);
  });

  it('keeps the caches on a plain unmount and purges them when the session is gone by then', () => {
    renderCard(makeBaseProps());
    unmountDriver();
    expect(queryHarness.removeQueries).not.toHaveBeenCalled();

    resetHookDriver();
    renderCard(makeBaseProps());
    runtimeHarness.boundUserId = USER_B;
    unmountDriver();
    expect(bucketsOf(queryHarness.removeQueries)).toEqual(CARD_BUCKETS);
  });

  it('enables no query while unbound and starts once the silent bindUser lands', () => {
    vi.useFakeTimers();
    const props = makeBaseProps();
    queryHarness.links.data = { links: [], crmUnavailable: false, projectsUnavailable: false };
    runtimeHarness.boundUserId = null;
    pressElement(
      findFirstElement(
        renderCard(props),
        (el) =>
          el.type === stubComponents.SecondaryButton &&
          el.props['label'] === translateVi('meetings.detail.links.addButton'),
        'addButtonUnbound',
      ),
    );
    renderCard(props);
    expect(queryHarness.registered.size).toBe(6);
    for (const [bucket, reg] of queryHarness.registered) {
      expect(reg.enabled, bucket).toBe(false);
    }

    runtimeHarness.boundUserId = USER_A.toUpperCase();
    hookDriver.dirty = false;
    vi.advanceTimersByTime(300);
    expect(hookDriver.dirty).toBe(true);
    renderCard(props);
    expect(queryHarness.registered.get('links')?.enabled).toBe(true);
    expect(queryHarness.registered.get('link-targets')?.enabled).toBe(true);
  });

  it('never enables a query without a user ID, even when nobody is bound', () => {
    runtimeHarness.boundUserId = null;
    renderCard(makeBaseProps({ userId: null }));
    for (const reg of queryHarness.registered.values()) expect(reg.enabled).toBe(false);
  });

  it.each([
    ['auth', 'onScopeRevoked'],
    ['not-found', 'onMeetingNotFound'],
  ] as const)('fires the %s callback only for an error of the live scope and epoch', async (reason, name) => {
    const props = makeBaseProps();
    renderCard(props);
    actionsMock.loadMeetingLinks.mockResolvedValue({ ok: false, reason });
    const thrown: unknown = await queryHarness.registered
      .get('links')
      ?.queryFn({ signal: new AbortController().signal })
      .catch((err: unknown) => err);
    expect(thrown).toMatchObject({ reason, epoch: 1 });

    queryHarness.links.isError = true;
    // Unstamped, other-scope and older-epoch errors stay silent.
    queryHarness.links.error = Object.assign(new Error(reason), { reason });
    renderCard(props);
    queryHarness.links.error = Object.assign(new Error(reason), { reason, scope: 'other', epoch: 1 });
    renderCard(props);
    queryHarness.links.error = Object.assign(new Error(reason), thrown, { epoch: 0 });
    renderCard(props);
    expect(props[name]).not.toHaveBeenCalled();

    queryHarness.links.error = thrown as MockQueryError;
    renderCard(props);
    renderCard(props);
    expect(props[name]).toHaveBeenCalledTimes(1);
  });

  it('shows invisible-only names as unnamed in the row, the remove label and the confirm dialog', () => {
    queryHarness.links.data = {
      links: [makeResolvedLink({ displayName: '\u200b\u202e\u2066' })],
      crmUnavailable: false,
      projectsUnavailable: false,
    };
    const tree = renderCard(makeBaseProps());
    const unnamed = translateVi('meetings.detail.links.unnamed');
    expect(collectText(tree)).toContain(unnamed);
    const remove = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.Pressable &&
        String(el.props['accessibilityLabel']).includes(unnamed),
      'removeUnnamed',
    );
    pressElement(remove);
    expect(alertHarness.calls[0]?.message).toContain(unnamed);
    expect(alertHarness.calls[0]?.message).not.toMatch(/[\u200b\u202e\u2066]/);
  });

  it('announces error banners as assertive alerts and caps the shown wait at one day', () => {
    queryHarness.links.isError = true;
    queryHarness.links.error = Object.assign(new Error('rate-limited'), {
      reason: 'rate-limited' as const,
      retryAfterSeconds: 9_999_999,
    });
    const tree = renderCard(makeBaseProps());
    const banner = findFirstElement(tree, (el) => el.type === stubComponents.Banner, 'errorBanner');
    expect(banner.props['accessibilityRole']).toBe('alert');
    expect(banner.props['accessibilityLiveRegion']).toBe('assertive');
    expect(collectText(banner).join(' ')).toBe(
      translateVi('meetings.detail.error.rateLimitedWait', { seconds: '86400' }),
    );
  });
});

describe('MeetingLinksCard Alert.alert lock and epoch fencing', () => {
  it('prevents stacked remove dialogs on rapid double-tap and releases alertOpenRef on Cancel, onDismiss, session switch, and unmount', async () => {
    const props = makeBaseProps();
    queryHarness.links.data = {
      links: [makeResolvedLink()],
      crmUnavailable: false,
      projectsUnavailable: false,
    };
    actionsMock.removeMeetingLink.mockResolvedValue({ ok: true, value: { id: LINK_1 } });

    let tree = renderCard(props);
    const getRemoveBtn = () =>
      findFirstElement(
        tree,
        (el) =>
          el.type === stubComponents.Pressable &&
          typeof el.props['accessibilityLabel'] === 'string' &&
          (el.props['accessibilityLabel'] as string).includes('Công ty Hoa Sen'),
        'removeButton',
      );

    const removeBtn = getRemoveBtn();

    // Rapid double-tap opens at most one Alert.alert.
    pressElement(removeBtn);
    pressElement(removeBtn);
    expect(alertHarness.calls).toHaveLength(1);
    const firstAlert = alertHarness.calls[0];
    expect(firstAlert?.options?.cancelable).toBe(true);
    expect(typeof firstAlert?.options?.onDismiss).toBe('function');

    // Cancel releases alertOpenRef so a subsequent tap can open again.
    const cancelBtn = firstAlert?.buttons.find((b) => b.style === 'cancel');
    expect(typeof cancelBtn?.onPress).toBe('function');
    cancelBtn?.onPress?.();

    pressElement(removeBtn);
    expect(alertHarness.calls).toHaveLength(2);

    // onDismiss (Android back / outside tap) also releases alertOpenRef.
    alertHarness.calls[1]?.options?.onDismiss?.();
    pressElement(removeBtn);
    expect(alertHarness.calls).toHaveLength(3);

    // Session epoch bump while Alert is open: stale Confirm must NOT execute removeMeetingLink,
    // and session wipe releases alertOpenRef for the new session.
    const staleAlert = alertHarness.calls[2];
    runtimeHarness.epoch = 2;
    runtimeHarness.emitSessionChange();
    tree = renderCard(props);

    const staleConfirm = staleAlert?.buttons.find((b) => b.style === 'destructive');
    staleConfirm?.onPress?.();
    await flushMicrotasks();
    expect(actionsMock.removeMeetingLink).not.toHaveBeenCalled();

    // New session can open a fresh Alert cleanly.
    const removeBtn2 = getRemoveBtn();
    pressElement(removeBtn2);
    expect(alertHarness.calls).toHaveLength(4);

    // Unmount while Alert is open: stale Confirm must NOT execute removeMeetingLink.
    const alertBeforeUnmount = alertHarness.calls[3];
    unmountDriver();
    alertBeforeUnmount?.buttons.find((b) => b.style === 'destructive')?.onPress?.();
    await flushMicrotasks();
    expect(actionsMock.removeMeetingLink).not.toHaveBeenCalled();
  });
});

describe('MeetingLinksCard monotonic opSeqRef fencing and epoch-gated onKernelError', () => {
  it('prevents a stale handleAddLink from clearing a newer live mutation lock/spinner on the same meeting', async () => {
    const props = makeBaseProps();
    queryHarness.links.data = {
      links: [],
      crmUnavailable: false,
      projectsUnavailable: false,
    };
    queryHarness.linkTargets.data = {
      parties: [
        { id: PARTY_1, name: 'Công ty Một' },
        { id: PARTY_2, name: 'Công ty Hai' },
      ],
      projects: [],
    };

    const firstAdd = createDeferred<{ ok: true; value: unknown }>();
    const secondAdd = createDeferred<{ ok: true; value: unknown }>();
    actionsMock.addMeetingLink
      .mockImplementationOnce(() => firstAdd.promise)
      .mockImplementationOnce(() => secondAdd.promise);

    let tree = renderCard(props);
    const openPicker = () => {
      const addBtn = findFirstElement(
        tree,
        (el) =>
          el.type === stubComponents.SecondaryButton &&
          el.props['label'] === translateVi('meetings.detail.links.addButton'),
        'openPickerButton',
      );
      pressElement(addBtn);
      tree = renderCard(props);
    };

    openPicker();
    const party1Btn = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.Pressable &&
        typeof el.props['accessibilityLabel'] === 'string' &&
        (el.props['accessibilityLabel'] as string).includes('Công ty Một'),
      'party1Row',
    );
    pressElement(party1Btn);
    tree = renderCard(props);
    expect(actionsMock.addMeetingLink).toHaveBeenCalledTimes(1);

    // Session re-auth bumps epoch on the same meeting scope -> wipes lock/spinner and bumps opSeqRef.
    runtimeHarness.epoch = 2;
    runtimeHarness.emitSessionChange();
    tree = renderCard(props);

    // Reopen picker in epoch 2 and start a second live add mutation.
    openPicker();
    const party2Btn = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.Pressable &&
        typeof el.props['accessibilityLabel'] === 'string' &&
        (el.props['accessibilityLabel'] as string).includes('Công ty Hai'),
      'party2Row',
    );
    pressElement(party2Btn);
    tree = renderCard(props);
    expect(actionsMock.addMeetingLink).toHaveBeenCalledTimes(2);

    // Stale first add finishes now -> MUST NOT clear second add's spinner or actingRef lock!
    firstAdd.resolve({
      ok: true,
      value: {
        id: LINK_1,
        meetingId: MEETING_1,
        kind: 'party',
        targetId: PARTY_1,
        label: 'Công ty Một',
        createdBy: USER_A,
        createdAt: '2026-12-18T08:00:00.000Z',
      },
    });
    await flushMicrotasks();
    tree = renderCard(props);

    // Second add spinner must still be active, and tapping party 1 must still be blocked by lock.
    const linkingSpinners = findAllElements(
      tree,
      (el) =>
        el.type === stubComponents.ActivityIndicator &&
        el.props['accessibilityLabel'] === translateVi('meetings.detail.links.linking'),
    );
    expect(linkingSpinners).toHaveLength(1);

    const party1BtnStillLocked = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.Pressable &&
        typeof el.props['accessibilityLabel'] === 'string' &&
        (el.props['accessibilityLabel'] as string).includes('Công ty Một'),
      'party1RowStillLocked',
    );
    pressElement(party1BtnStillLocked);
    expect(actionsMock.addMeetingLink).toHaveBeenCalledTimes(2);

    // Finish second live mutation -> spinner clears cleanly.
    secondAdd.resolve({
      ok: true,
      value: {
        id: LINK_2,
        meetingId: MEETING_1,
        kind: 'party',
        targetId: PARTY_2,
        label: 'Công ty Hai',
        createdBy: USER_A,
        createdAt: '2026-12-18T08:01:00.000Z',
      },
    });
    await flushMicrotasks();
    tree = renderCard(props);
    const spinnersAfterSecond = findAllElements(
      tree,
      (el) =>
        el.type === stubComponents.ActivityIndicator &&
        el.props['accessibilityLabel'] === translateVi('meetings.detail.links.linking'),
    );
    expect(spinnersAfterSecond).toHaveLength(0);
  });

  it('prevents a stale handleExecuteRemoveLink from clearing a newer live remove lock/spinner', async () => {
    const props = makeBaseProps();
    queryHarness.links.data = {
      links: [
        makeResolvedLink({ id: LINK_1, targetId: PARTY_1, displayName: 'Khách Một' }),
        makeResolvedLink({ id: LINK_2, targetId: PARTY_2, displayName: 'Khách Hai' }),
      ],
      crmUnavailable: false,
      projectsUnavailable: false,
    };

    const firstRemove = createDeferred<{ ok: true; value: { id: string } }>();
    const secondRemove = createDeferred<{ ok: true; value: { id: string } }>();
    actionsMock.removeMeetingLink
      .mockImplementationOnce(() => firstRemove.promise)
      .mockImplementationOnce(() => secondRemove.promise);

    let tree = renderCard(props);
    const pressRemoveFor = (name: string) => {
      const btn = findFirstElement(
        tree,
        (el) =>
          el.type === stubComponents.Pressable &&
          typeof el.props['accessibilityLabel'] === 'string' &&
          (el.props['accessibilityLabel'] as string).includes(name),
        `removeButton:${name}`,
      );
      pressElement(btn);
      const latestAlert = alertHarness.calls[alertHarness.calls.length - 1];
      latestAlert?.buttons.find((b) => b.style === 'destructive')?.onPress?.();
      tree = renderCard(props);
    };

    pressRemoveFor('Khách Một');
    expect(actionsMock.removeMeetingLink).toHaveBeenCalledTimes(1);

    // Epoch bump clears spinner/lock and bumps opSeqRef.
    runtimeHarness.epoch = 2;
    runtimeHarness.emitSessionChange();
    tree = renderCard(props);

    pressRemoveFor('Khách Hai');
    expect(actionsMock.removeMeetingLink).toHaveBeenCalledTimes(2);

    // Stale first remove settles -> MUST NOT clear second remove's spinner.
    firstRemove.resolve({ ok: true, value: { id: LINK_1 } });
    await flushMicrotasks();
    tree = renderCard(props);

    const removingSpinners = findAllElements(
      tree,
      (el) =>
        el.type === stubComponents.ActivityIndicator &&
        el.props['accessibilityLabel'] === translateVi('meetings.detail.links.removing'),
    );
    expect(removingSpinners).toHaveLength(1);

    secondRemove.resolve({ ok: true, value: { id: LINK_2 } });
    await flushMicrotasks();
    tree = renderCard(props);

    const spinnersDone = findAllElements(
      tree,
      (el) =>
        el.type === stubComponents.ActivityIndicator &&
        el.props['accessibilityLabel'] === translateVi('meetings.detail.links.removing'),
    );
    expect(spinnersDone).toHaveLength(0);
  });

  it('gates all 8 onKernelError callbacks (6 queries + 2 mutations) on isSameTenantEpoch', async () => {
    const props = makeBaseProps();
    queryHarness.links.data = {
      links: [makeResolvedLink()],
      crmUnavailable: false,
      projectsUnavailable: false,
    };
    queryHarness.linkTargets.data = {
      parties: [{ id: PARTY_2, name: 'Công ty Hai' }],
      projects: [],
    };
    renderCard(props);

    const queryChecks: Array<{
      bucket: string;
      mockFn: ReturnType<typeof vi.fn>;
      okValue: unknown;
    }> = [
      {
        bucket: 'links',
        mockFn: actionsMock.loadMeetingLinks,
        okValue: { ok: true, value: { links: [], crmUnavailable: false, projectsUnavailable: false } },
      },
      {
        bucket: 'link-targets',
        mockFn: actionsMock.loadMeetingLinkTargets,
        okValue: { parties: [], projects: [] },
      },
      {
        bucket: 'link-party-search',
        mockFn: actionsMock.searchMeetingParties,
        okValue: { ok: true, value: [] },
      },
      {
        bucket: 'link-party-deals',
        mockFn: actionsMock.loadMeetingPartyDeals,
        okValue: { ok: true, value: [] },
      },
      {
        bucket: 'link-projects',
        mockFn: actionsMock.loadMeetingLinkableProjects,
        okValue: { ok: true, value: [] },
      },
      {
        bucket: 'link-suggestions',
        mockFn: actionsMock.loadMeetingLinkSuggestions,
        okValue: { ok: true, value: { tainted: true, ai: 'off', parties: [], deals: [] } },
      },
    ];

    for (const check of queryChecks) {
      const reg = queryHarness.registered.get(check.bucket);
      expect(reg, `registered query ${check.bucket}`).toBeDefined();

      // 1. Stale epoch during in-flight request -> onKernelError suppressed, throws stale-session.
      runtimeHarness.epoch = 10;
      runtimeHarness.boundUserId = USER_A;
      runtimeHarness.reportKernelError.mockClear();
      check.mockFn.mockImplementationOnce(
        async (deps: { onKernelError?: (err: unknown) => void }) => {
          runtimeHarness.epoch = 11;
          deps.onKernelError?.(new Error('401-stale'));
          return check.okValue;
        },
      );
      await expect(
        reg?.queryFn({ signal: new AbortController().signal }),
      ).rejects.toThrow('stale-session');
      expect(runtimeHarness.reportKernelError, `${check.bucket} stale epoch`).not.toHaveBeenCalled();

      // 2. Fail-closed boundUserId === null during in-flight request -> suppressed.
      runtimeHarness.epoch = 12;
      runtimeHarness.boundUserId = USER_A;
      runtimeHarness.reportKernelError.mockClear();
      check.mockFn.mockImplementationOnce(
        async (deps: { onKernelError?: (err: unknown) => void }) => {
          runtimeHarness.boundUserId = null;
          deps.onKernelError?.(new Error('401-null-bound'));
          return check.okValue;
        },
      );
      await expect(
        reg?.queryFn({ signal: new AbortController().signal }),
      ).rejects.toThrow('stale-session');
      expect(runtimeHarness.reportKernelError, `${check.bucket} null bound`).not.toHaveBeenCalled();

      // 3. Matching live epoch -> forwards to session.reportKernelError.
      runtimeHarness.epoch = 13;
      runtimeHarness.boundUserId = USER_A;
      runtimeHarness.reportKernelError.mockClear();
      check.mockFn.mockImplementationOnce(
        async (deps: { onKernelError?: (err: unknown) => void }) => {
          deps.onKernelError?.(new Error('401-live'));
          return check.okValue;
        },
      );
      await reg?.queryFn({ signal: new AbortController().signal });
      expect(runtimeHarness.reportKernelError, `${check.bucket} live`).toHaveBeenCalledTimes(1);
    }

    // 7. handleAddLink onKernelError gating (stale suppressed, live forwarded).
    runtimeHarness.epoch = 20;
    runtimeHarness.boundUserId = USER_A;
    runtimeHarness.reportKernelError.mockClear();
    let tree = renderCard(props);
    const addBtn = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.SecondaryButton &&
        el.props['label'] === translateVi('meetings.detail.links.addButton'),
      'addButtonForKernelError',
    );
    pressElement(addBtn);
    tree = renderCard(props);

    actionsMock.addMeetingLink.mockImplementationOnce(
      async (deps: { onKernelError?: (err: unknown) => void }) => {
        runtimeHarness.epoch = 21;
        deps.onKernelError?.(new Error('401-stale-add'));
        return { ok: false, reason: 'auth' };
      },
    );
    const partyBtn = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.Pressable &&
        typeof el.props['accessibilityLabel'] === 'string' &&
        (el.props['accessibilityLabel'] as string).includes('Công ty Hai'),
      'party2RowForKernelError',
    );
    pressElement(partyBtn);
    await flushMicrotasks();
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

    runtimeHarness.epoch = 21;
    runtimeHarness.boundUserId = USER_A;
    runtimeHarness.reportKernelError.mockClear();
    actionsMock.addMeetingLink.mockImplementationOnce(
      async (deps: { onKernelError?: (err: unknown) => void }) => {
        deps.onKernelError?.(new Error('401-live-add'));
        return { ok: false, reason: 'auth' };
      },
    );
    pressElement(partyBtn);
    await flushMicrotasks();
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    // 8. handleExecuteRemoveLink onKernelError gating (stale suppressed, live forwarded).
    runtimeHarness.epoch = 22;
    runtimeHarness.emitSessionChange();
    runtimeHarness.reportKernelError.mockClear();
    tree = renderCard(props);

    actionsMock.removeMeetingLink.mockImplementationOnce(
      async (deps: { onKernelError?: (err: unknown) => void }) => {
        runtimeHarness.boundUserId = null;
        deps.onKernelError?.(new Error('401-stale-remove'));
        return { ok: false, reason: 'auth' };
      },
    );
    const removeBtn = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.Pressable &&
        typeof el.props['accessibilityLabel'] === 'string' &&
        (el.props['accessibilityLabel'] as string).includes('Công ty Hoa Sen'),
      'removeRowForStaleKernelError',
    );
    pressElement(removeBtn);
    alertHarness.calls[alertHarness.calls.length - 1]?.buttons
      .find((b) => b.style === 'destructive')
      ?.onPress?.();
    await flushMicrotasks();
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

    runtimeHarness.boundUserId = USER_A;
    runtimeHarness.epoch = 23;
    runtimeHarness.emitSessionChange();
    runtimeHarness.reportKernelError.mockClear();
    tree = renderCard(props);

    actionsMock.removeMeetingLink.mockImplementationOnce(
      async (deps: { onKernelError?: (err: unknown) => void }) => {
        deps.onKernelError?.(new Error('401-live-remove'));
        return { ok: false, reason: 'auth' };
      },
    );
    const removeBtnLive = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.Pressable &&
        typeof el.props['accessibilityLabel'] === 'string' &&
        (el.props['accessibilityLabel'] as string).includes('Công ty Hoa Sen'),
      'removeRowForLiveKernelError',
    );
    pressElement(removeBtnLive);
    alertHarness.calls[alertHarness.calls.length - 1]?.buttons
      .find((b) => b.style === 'destructive')
      ?.onPress?.();
    await flushMicrotasks();
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
  });
});

describe('MeetingLinksCard metered Vy lock, retry locks, rate-limited countdown, and stale-session suppression', () => {
  it('blocks double-tap duplicate metered Vy suggestion refetches and retry refetches', async () => {
    const props = makeBaseProps();
    const vyDeferred = createDeferred<{ data: undefined; error: null }>();
    queryHarness.suggestions.refetch.mockImplementationOnce(() => vyDeferred.promise);
    queryHarness.links.data = {
      links: [],
      crmUnavailable: false,
      projectsUnavailable: false,
    };

    let tree = renderCard(props);

    // First tap enables suggestions query (does not call refetch yet).
    const firstVyBtn = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.SecondaryButton &&
        el.props['label'] === translateVi('meetings.detail.links.vy.button'),
      'firstVyButton',
    );
    pressElement(firstVyBtn);
    pressElement(firstVyBtn);
    tree = renderCard(props);
    expect(queryHarness.suggestions.refetch).toHaveBeenCalledTimes(0);

    // Refresh button: rapid double-tap fires only ONE metered refetch while in flight.
    const refreshVyBtn = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.SecondaryButton &&
        el.props['label'] === translateVi('meetings.detail.links.vy.refreshButton'),
      'refreshVyButton',
    );
    pressElement(refreshVyBtn);
    pressElement(refreshVyBtn);
    expect(queryHarness.suggestions.refetch).toHaveBeenCalledTimes(1);

    // Once resolved, lock releases and a new tap works.
    vyDeferred.resolve({ data: undefined, error: null });
    await flushMicrotasks();
    pressElement(refreshVyBtn);
    expect(queryHarness.suggestions.refetch).toHaveBeenCalledTimes(2);

    // linksQuery retry button: locks rapid double-taps and disables while isFetching.
    const linksRetryDeferred = createDeferred<{ data: undefined; error: null }>();
    queryHarness.links.isError = true;
    queryHarness.links.error = Object.assign(new Error('refused'), { reason: 'refused' as const });
    queryHarness.links.refetch.mockImplementationOnce(() => linksRetryDeferred.promise);
    tree = renderCard(props);

    const linksRetryBtn = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.SecondaryButton &&
        el.props['label'] === translateVi('meetings.detail.links.retry'),
      'linksRetryButton',
    );
    expect(linksRetryBtn.props['disabled']).toBe(false);
    pressElement(linksRetryBtn);
    pressElement(linksRetryBtn);
    expect(queryHarness.links.refetch).toHaveBeenCalledTimes(1);

    queryHarness.links.isFetching = true;
    tree = renderCard(props);
    const linksRetryFetching = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.SecondaryButton &&
        el.props['label'] === translateVi('meetings.detail.links.retry'),
      'linksRetryButtonFetching',
    );
    expect(linksRetryFetching.props['disabled']).toBe(true);
    expect(linksRetryFetching.props['busy']).toBe(true);

    linksRetryDeferred.resolve({ data: undefined, error: null });
    await flushMicrotasks();

    // projectsQuery retry button: locks rapid double-taps and disables while isFetching.
    queryHarness.links.isError = false;
    queryHarness.links.error = null;
    queryHarness.links.isFetching = false;
    const projectsRetryDeferred = createDeferred<{ data: undefined; error: null }>();
    queryHarness.projects.isError = true;
    queryHarness.projects.error = Object.assign(new Error('refused'), {
      reason: 'refused' as const,
    });
    queryHarness.projects.refetch.mockImplementationOnce(() => projectsRetryDeferred.promise);
    tree = renderCard(props);

    const addBtn = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.SecondaryButton &&
        el.props['label'] === translateVi('meetings.detail.links.addButton'),
      'addButtonForProjectsRetry',
    );
    pressElement(addBtn);
    tree = renderCard(props);

    const projectTab = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.ChoiceChip &&
        el.props['label'] === translateVi('meetings.detail.links.tab.project'),
      'projectTabForRetry',
    );
    pressElement(projectTab);
    tree = renderCard(props);

    const projectRetryBtn = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.SecondaryButton &&
        el.props['label'] === translateVi('meetings.detail.links.retry'),
      'projectsRetryButton',
    );
    pressElement(projectRetryBtn);
    pressElement(projectRetryBtn);
    expect(queryHarness.projects.refetch).toHaveBeenCalledTimes(1);

    queryHarness.projects.isFetching = true;
    tree = renderCard(props);
    const projectRetryFetching = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.SecondaryButton &&
        el.props['label'] === translateVi('meetings.detail.links.retry'),
      'projectsRetryButtonFetching',
    );
    expect(projectRetryFetching.props['disabled']).toBe(true);
    expect(projectRetryFetching.props['busy']).toBe(true);

    projectsRetryDeferred.resolve({ data: undefined, error: null });
    await flushMicrotasks();
  });

  it('renders retry-after countdown for rate-limited suggestions instead of generic failedNotice', () => {
    const props = makeBaseProps();
    queryHarness.links.data = {
      links: [],
      crmUnavailable: false,
      projectsUnavailable: false,
    };
    queryHarness.suggestions.isError = true;
    queryHarness.suggestions.error = Object.assign(new Error('rate-limited'), {
      reason: 'rate-limited' as const,
      retryAfterSeconds: 42,
    });

    let tree = renderCard(props);
    const vyBtn = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.SecondaryButton &&
        el.props['label'] === translateVi('meetings.detail.links.vy.button'),
      'vyButtonRateLimited',
    );
    pressElement(vyBtn);
    tree = renderCard(props);

    const text = collectText(tree).join(' ');
    expect(text).toContain(translateVi('meetings.detail.error.rateLimitedWait', { seconds: '42' }));
    expect(text).not.toContain(translateVi('meetings.detail.links.vy.failedNotice'));
  });

  it('suppresses stale-session error banners across links, suggestions, party search, deals, and projects', () => {
    vi.useFakeTimers();
    const props = makeBaseProps();
    const staleErr = new Error('stale-session');

    // 1. linksQuery stale-session: no danger banner, no retry button, no callbacks.
    queryHarness.links.isError = true;
    queryHarness.links.error = staleErr;
    let tree = renderCard(props);

    expect(
      findAllElements(tree, (el) => el.type === stubComponents.Banner && el.props['tone'] === 'danger'),
    ).toHaveLength(0);
    expect(
      findAllElements(
        tree,
        (el) =>
          el.type === stubComponents.SecondaryButton &&
          el.props['label'] === translateVi('meetings.detail.links.retry'),
      ),
    ).toHaveLength(0);
    expect(props.onScopeRevoked).not.toHaveBeenCalled();
    expect(props.onMeetingNotFound).not.toHaveBeenCalled();

    // 2. suggestionsQuery stale-session: no warning banner.
    queryHarness.links.isError = false;
    queryHarness.links.error = null;
    queryHarness.links.data = {
      links: [makeResolvedLink()],
      crmUnavailable: false,
      projectsUnavailable: false,
    };
    queryHarness.suggestions.isError = true;
    queryHarness.suggestions.error = staleErr;
    tree = renderCard(props);

    const vyBtn = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.SecondaryButton &&
        el.props['label'] === translateVi('meetings.detail.links.vy.button'),
      'vyButtonStale',
    );
    pressElement(vyBtn);
    tree = renderCard(props);
    expect(
      findAllElements(tree, (el) => el.type === stubComponents.Banner && el.props['tone'] === 'warn'),
    ).toHaveLength(0);

    // 3. partySearchQuery stale-session: no danger banner and no bogus empty-matches text.
    queryHarness.partySearch.isError = true;
    queryHarness.partySearch.error = staleErr;
    const addBtn = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.SecondaryButton &&
        el.props['label'] === translateVi('meetings.detail.links.addButton'),
      'addButtonStale',
    );
    pressElement(addBtn);
    tree = renderCard(props);

    const searchInput = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.TextInput &&
        el.props['accessibilityLabel'] === translateVi('meetings.detail.links.partySearchLabel'),
      'searchInputStale',
    );
    changeText(searchInput, 'Hoa');
    tree = renderCard(props);
    vi.advanceTimersByTime(350);
    tree = renderCard(props);

    expect(
      findAllElements(tree, (el) => el.type === stubComponents.Banner && el.props['tone'] === 'danger'),
    ).toHaveLength(0);
    expect(collectText(tree).join(' ')).not.toContain(
      translateVi('meetings.detail.links.partyNoMatches'),
    );

    // 4. partyDealsQuery stale-session: no danger banner and no bogus dealEmpty text.
    queryHarness.partyDeals.isError = true;
    queryHarness.partyDeals.error = staleErr;
    const dealTab = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.ChoiceChip &&
        el.props['label'] === translateVi('meetings.detail.links.tab.deal'),
      'dealTabStale',
    );
    pressElement(dealTab);
    tree = renderCard(props);

    expect(
      findAllElements(tree, (el) => el.type === stubComponents.Banner && el.props['tone'] === 'danger'),
    ).toHaveLength(0);
    expect(collectText(tree).join(' ')).not.toContain(translateVi('meetings.detail.links.dealEmpty'));

    // 5. projectsQuery stale-session: no danger banner, no retry button, no stale fallback projects.
    queryHarness.linkTargets.data = {
      parties: [],
      projects: [{ id: PROJECT_1, name: 'Dự án Cũ' }],
    };
    queryHarness.projects.isError = true;
    queryHarness.projects.error = staleErr;
    const projectTab = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.ChoiceChip &&
        el.props['label'] === translateVi('meetings.detail.links.tab.project'),
      'projectTabStale',
    );
    pressElement(projectTab);
    tree = renderCard(props);

    expect(
      findAllElements(tree, (el) => el.type === stubComponents.Banner && el.props['tone'] === 'danger'),
    ).toHaveLength(0);
    expect(collectText(tree).join(' ')).not.toContain('Dự án Cũ');
    expect(
      findAllElements(
        tree,
        (el) =>
          el.type === stubComponents.SecondaryButton &&
          el.props['label'] === translateVi('meetings.detail.links.retry'),
      ),
    ).toHaveLength(0);
  });
});

describe('MeetingLinksCard inline linking spinner a11y and static source hygiene', () => {
  it('renders accessibilityLabel on all four inline linking ActivityIndicators', async () => {
    vi.useFakeTimers();
    const props = makeBaseProps();
    queryHarness.links.data = {
      links: [makeResolvedLink()],
      crmUnavailable: false,
      projectsUnavailable: false,
    };
    queryHarness.partySearch.data = [
      { id: PARTY_2, name: 'Công ty Tìm Kiếm', kind: 'organization', taxCode: '0312345678' },
    ];
    queryHarness.linkTargets.data = {
      parties: [{ id: PARTY_2, name: 'Công ty Gần Đây' }],
      projects: [],
    };
    queryHarness.partyDeals.data = [
      {
        id: DEAL_1,
        title: 'Gói Pro 2026',
        partyId: PARTY_1,
        partyName: 'Công ty Hoa Sen',
        stageKind: 'open',
      },
    ];
    queryHarness.projects.data = [{ id: PROJECT_1, name: 'Dự án Mobile', status: 'active' }];

    const pending1 = createDeferred<{ ok: false; reason: 'refused' }>();
    const pending2 = createDeferred<{ ok: false; reason: 'refused' }>();
    const pending3 = createDeferred<{ ok: false; reason: 'refused' }>();
    actionsMock.addMeetingLink
      .mockImplementationOnce(() => pending1.promise)
      .mockImplementationOnce(() => pending2.promise)
      .mockImplementationOnce(() => pending3.promise);

    let tree = renderCard(props);
    const addBtn = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.SecondaryButton &&
        el.props['label'] === translateVi('meetings.detail.links.addButton'),
      'addButtonA11y',
    );
    pressElement(addBtn);
    tree = renderCard(props);

    const searchInput = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.TextInput &&
        el.props['accessibilityLabel'] === translateVi('meetings.detail.links.partySearchLabel'),
      'searchInputA11y',
    );
    changeText(searchInput, 'Tìm');
    tree = renderCard(props);
    vi.advanceTimersByTime(350);
    tree = renderCard(props);

    // Triggering add for PARTY_2 activates both searched-party and recent-party inline spinners.
    const searchedRow = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.Pressable &&
        typeof el.props['accessibilityLabel'] === 'string' &&
        (el.props['accessibilityLabel'] as string).includes('Công ty Tìm Kiếm'),
      'searchedPartyRowA11y',
    );
    pressElement(searchedRow);
    tree = renderCard(props);

    const partySpinners = findAllElements(
      tree,
      (el) => el.type === stubComponents.ActivityIndicator,
    );
    expect(partySpinners).toHaveLength(2);
    for (const spinner of partySpinners) {
      expect(spinner.props['accessibilityLabel']).toBe(
        translateVi('meetings.detail.links.linking'),
      );
    }
    pending1.resolve({ ok: false, reason: 'refused' });
    await flushMicrotasks();
    tree = renderCard(props);

    // Deal inline spinner.
    const dealTab = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.ChoiceChip &&
        el.props['label'] === translateVi('meetings.detail.links.tab.deal'),
      'dealTabA11y',
    );
    pressElement(dealTab);
    tree = renderCard(props);

    const dealRow = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.Pressable &&
        typeof el.props['accessibilityLabel'] === 'string' &&
        (el.props['accessibilityLabel'] as string).includes('Gói Pro 2026'),
      'dealRowA11y',
    );
    pressElement(dealRow);
    tree = renderCard(props);

    const dealSpinners = findAllElements(
      tree,
      (el) => el.type === stubComponents.ActivityIndicator,
    );
    expect(dealSpinners).toHaveLength(1);
    expect(dealSpinners[0]?.props['accessibilityLabel']).toBe(
      translateVi('meetings.detail.links.linking'),
    );
    pending2.resolve({ ok: false, reason: 'refused' });
    await flushMicrotasks();
    tree = renderCard(props);

    // Project inline spinner.
    const projectTab = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.ChoiceChip &&
        el.props['label'] === translateVi('meetings.detail.links.tab.project'),
      'projectTabA11y',
    );
    pressElement(projectTab);
    tree = renderCard(props);

    const projectRow = findFirstElement(
      tree,
      (el) =>
        el.type === stubComponents.Pressable &&
        typeof el.props['accessibilityLabel'] === 'string' &&
        (el.props['accessibilityLabel'] as string).includes('Dự án Mobile'),
      'projectRowA11y',
    );
    pressElement(projectRow);
    tree = renderCard(props);

    const projectSpinners = findAllElements(
      tree,
      (el) => el.type === stubComponents.ActivityIndicator,
    );
    expect(projectSpinners).toHaveLength(1);
    expect(projectSpinners[0]?.props['accessibilityLabel']).toBe(
      translateVi('meetings.detail.links.linking'),
    );
    pending3.resolve({ ok: false, reason: 'refused' });
    await flushMicrotasks();
  });

  it('enforces static source hygiene, SPDX headers, strict user binding, and full spinner a11y', () => {
    const cardSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingLinksCard.tsx'),
      'utf8',
    );
    const testSrc = readFileSync(join(MOBILE_ROOT, 'test/meeting-links-card.test.ts'), 'utf8');

    const forbiddenContract = ['@ludy', 'kernel-contract'].join('/');
    expect(cardSrc.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(testSrc.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(cardSrc).not.toContain(forbiddenContract);
    expect(testSrc).not.toContain(forbiddenContract);
    expect(cardSrc).not.toMatch(/[\u2014\u2013]/);
    expect(cardSrc).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
    expect(cardSrc).not.toMatch(/bound === null \|\| bound === userId/);
    expect(cardSrc).toContain('isStrictMeetingLinksUserMatch(');
    expect(cardSrc).toContain('opSeqRef');
    expect(cardSrc).toContain('alertOpenRef');
    expect(cardSrc).toContain('vyRefetchingRef');
    expect(cardSrc).toContain('cancelable: true');
    expect(cardSrc).toContain('onDismiss:');

    // Every JSX <ActivityIndicator ... /> in MeetingLinksCard.tsx must declare accessibilityLabel.
    const indicatorTags = cardSrc.match(/<ActivityIndicator[\s\S]*?\/>/g) ?? [];
    expect(indicatorTags.length).toBeGreaterThanOrEqual(10);
    for (const tag of indicatorTags) {
      expect(tag).toContain('accessibilityLabel=');
    }

    // All 8 onKernelError callbacks must gate reportKernelError on mount, scope, tenant and epoch.
    const kernelErrorBlocks = cardSrc.match(/onKernelError:\s*\(err\)\s*=>\s*\{[\s\S]*?\}/g) ?? [];
    expect(kernelErrorBlocks).toHaveLength(8);
    for (const block of kernelErrorBlocks) {
      expect(block).toMatch(/isSameTenantEpoch\((?:currentScope|activeScope), startEpoch\)/);
    }
  });
});
