// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for SpeakerRenameModal hardening (#11525):
// 1. Strict non-null/non-blank userId binding on render, queries, and submit.
// 2. Full TanStack Query cancelQueries + removeQueries purge on logout, org/user switch,
//    meetingsCache.epoch() bump, revocation, not-found, and unmount (even when closed).
// 3. Stale scopeRef.current race elimination via direct currentScope capture in queryFn.
// 4. Hermes-safe Unicode hygiene for option.name, targetLabel, pendingMerge, and chip a11y,
//    plus finite numeric guards for affectedLineCount and retryAfterSeconds.
// 5. Alert & live-region accessibility for validationError, submitError, pendingMerge, and loading.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { DeterministicSpeakerQuickPicks } from '../src/screens/meetings/actions.ts';
import type { MeetingSpeakerSuggestion } from '../src/screens/meetings/model.ts';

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

interface MockQueryState<T> {
  data: T | undefined;
  isPending: boolean;
  isFetching: boolean;
  isError: boolean;
  error: Error | null;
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
  registeredSuggestions: null as RegisteredQuery | null,
  registeredQuickPicks: null as RegisteredQuery | null,
  cancelQueries: vi.fn(
    async (_opts?: { queryKey?: readonly unknown[]; exact?: boolean }): Promise<void> => {},
  ),
  removeQueries: vi.fn(
    (_opts?: { queryKey?: readonly unknown[]; exact?: boolean }): void => {},
  ),
  suggestions: {
    data: undefined as readonly MeetingSpeakerSuggestion[] | undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null as Error | null,
  } as MockQueryState<readonly MeetingSpeakerSuggestion[]>,
  quickPicks: {
    data: undefined as DeterministicSpeakerQuickPicks | undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null as Error | null,
  } as MockQueryState<DeterministicSpeakerQuickPicks>,
}));

const actionsMock = vi.hoisted(() => ({
  loadMeetingSpeakerSuggestions: vi.fn(),
  loadDeterministicSpeakerQuickPicks: vi.fn(),
  renameMeetingSpeaker: vi.fn(),
}));

const stubComponents = vi.hoisted(() => {
  const ActivityIndicator = (_props: Record<string, unknown>): ReactNode => null;
  const Modal = (_props: Record<string, unknown>): ReactNode => null;
  const Pressable = (_props: Record<string, unknown>): ReactNode => null;
  const ScrollView = (_props: Record<string, unknown>): ReactNode => null;
  const Text = (_props: Record<string, unknown>): ReactNode => null;
  const TextInput = (_props: Record<string, unknown>): ReactNode => null;
  const View = (_props: Record<string, unknown>): ReactNode => null;
  const Banner = (_props: Record<string, unknown>): ReactNode => null;
  const Body = (_props: Record<string, unknown>): ReactNode => null;
  const LinkButton = (_props: Record<string, unknown>): ReactNode => null;
  const PrimaryButton = (_props: Record<string, unknown>): ReactNode => null;
  const SecondaryButton = (_props: Record<string, unknown>): ReactNode => null;
  const Title = (_props: Record<string, unknown>): ReactNode => null;
  return {
    ActivityIndicator,
    Modal,
    Pressable,
    ScrollView,
    Text,
    TextInput,
    View,
    Banner,
    Body,
    LinkButton,
    PrimaryButton,
    SecondaryButton,
    Title,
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
  const mockQueryClient = {
    cancelQueries: queryHarness.cancelQueries,
    removeQueries: queryHarness.removeQueries,
  };
  return {
    ...actual,
    useQueryClient: () => mockQueryClient,
    useQuery: (options: {
      queryKey: readonly unknown[];
      queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
      enabled?: boolean;
    }) => {
      const kind = options.queryKey[1];
      if (kind === 'speaker-suggestions') {
        queryHarness.registeredSuggestions = {
          queryKey: options.queryKey,
          queryFn: options.queryFn,
          enabled: options.enabled !== false,
        };
        return queryHarness.suggestions;
      }
      queryHarness.registeredQuickPicks = {
        queryKey: options.queryKey,
        queryFn: options.queryFn,
        enabled: options.enabled !== false,
      };
      return queryHarness.quickPicks;
    },
  };
});

vi.mock('react-native', () => ({
  ActivityIndicator: stubComponents.ActivityIndicator,
  Modal: stubComponents.Modal,
  Pressable: stubComponents.Pressable,
  ScrollView: stubComponents.ScrollView,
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
  Banner: stubComponents.Banner,
  Body: stubComponents.Body,
  LinkButton: stubComponents.LinkButton,
  PrimaryButton: stubComponents.PrimaryButton,
  SecondaryButton: stubComponents.SecondaryButton,
  Title: stubComponents.Title,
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
  loadMeetingSpeakerSuggestions: actionsMock.loadMeetingSpeakerSuggestions,
  loadDeterministicSpeakerQuickPicks: actionsMock.loadDeterministicSpeakerQuickPicks,
  renameMeetingSpeaker: actionsMock.renameMeetingSpeaker,
}));

import {
  isBoundTo,
  safeAffectedLineCount,
  safeRetryAfterSeconds,
  SpeakerRenameModal,
  type SpeakerRenameModalProps,
} from '../src/screens/meetings/SpeakerRenameModal.tsx';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const t = createTranslator('vi');

const SERVER_URL = 'https://api.example.test';
const ORG_ALPHA = 'org-alpha';
const ORG_BETA = 'org-beta';
const USER_A = '00000000-0000-4000-8000-000000000101';
const USER_B = '00000000-0000-4000-8000-000000000102';
const MEETING_A = '00000000-0000-4000-8000-000000000201';
const MEETING_B = '00000000-0000-4000-8000-000000000202';
const MEETING_C = '00000000-0000-4000-8000-000000000203';
const RUN_1 = '00000000-0000-4000-8000-000000000301';
const RUN_2 = '00000000-0000-4000-8000-000000000302';

const stubSet = new Set<unknown>(Object.values(stubComponents));

function makeProps(overrides: Partial<SpeakerRenameModalProps> = {}): SpeakerRenameModalProps {
  return {
    visible: true,
    meetingId: MEETING_A,
    targetLabel: 'Nguoi noi 1',
    affectedLineCount: 4,
    existingLabels: ['Nguoi noi 1', 'Chi Lan'],
    recorderUserId: USER_A,
    readers: [],
    summaryRunId: RUN_1,
    serverUrl: SERVER_URL,
    orgSlug: ORG_ALPHA,
    userId: USER_A,
    role: 'member',
    isRecorder: true,
    aiEnabled: true,
    isReadOnly: false,
    onClose: vi.fn(),
    onRenamed: vi.fn(),
    onLabelGone: vi.fn(),
    onScopeRevoked: vi.fn(),
    onMeetingNotFound: vi.fn(),
    ...overrides,
  };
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

function renderOnceRaw(props: SpeakerRenameModalProps): ReactNode {
  hookDriver.stateCursor = 0;
  hookDriver.refCursor = 0;
  hookDriver.memoCursor = 0;
  hookDriver.effectCursor = 0;
  hookDriver.dirty = false;
  return SpeakerRenameModal(props);
}

function renderModal(props: SpeakerRenameModalProps): ReactNode {
  let tree: ReactNode = null;
  for (let pass = 0; pass < 8; pass += 1) {
    tree = renderOnceRaw(props);
    flushEffects();
    if (!hookDriver.dirty) {
      break;
    }
  }
  return tree;
}

function unmountModal() {
  for (const record of hookDriver.effects) {
    if (record && typeof record.cleanup === 'function') {
      record.cleanup();
    }
  }
  hookDriver.effects = [];
  hookDriver.pendingEffects = [];
}

function resetHookDriver() {
  unmountModal();
  hookDriver.states = [];
  hookDriver.stateCursor = 0;
  hookDriver.refs = [];
  hookDriver.refCursor = 0;
  hookDriver.memos = [];
  hookDriver.memoCursor = 0;
  hookDriver.effectCursor = 0;
  hookDriver.dirty = false;
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function expandNode(node: ReactNode): ReactNode {
  if (isValidElement(node) && typeof node.type === 'function' && !stubSet.has(node.type)) {
    const fn = node.type as (props: Record<string, unknown>) => ReactNode;
    return fn(node.props as Record<string, unknown>);
  }
  return node;
}

function findElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (node === null || node === undefined || typeof node === 'boolean') return out;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out);
    return out;
  }
  if (isValidElement(node)) {
    const expanded = expandNode(node);
    if (expanded !== node) {
      findElements(expanded, predicate, out);
      return out;
    }
    const el = node as ReactElement<Record<string, unknown>>;
    if (predicate(el)) out.push(el);
    if (el.props && 'children' in el.props) {
      findElements(el.props.children as ReactNode, predicate, out);
    }
  }
  return out;
}

function collectText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(' ');
  if (isValidElement(node)) {
    const expanded = expandNode(node);
    if (expanded !== node) return collectText(expanded);
    const props = node.props as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof props.label === 'string') parts.push(props.label);
    if ('children' in props) parts.push(collectText(props.children as ReactNode));
    return parts.filter((part) => part.length > 0).join(' ');
  }
  return '';
}

function findModal(tree: ReactNode): ReactElement<Record<string, unknown>> {
  const modals = findElements(tree, (el) => el.type === stubComponents.Modal);
  expect(modals).toHaveLength(1);
  return modals[0]!;
}

function findTextInput(tree: ReactNode): ReactElement<Record<string, unknown>> {
  const inputs = findElements(tree, (el) => el.type === stubComponents.TextInput);
  expect(inputs).toHaveLength(1);
  return inputs[0]!;
}

function findPrimaryButtonByLabel(
  tree: ReactNode,
  label: string,
): ReactElement<Record<string, unknown>> {
  const matches = findElements(
    tree,
    (el) => el.type === stubComponents.PrimaryButton && el.props.label === label,
  );
  expect(matches).toHaveLength(1);
  return matches[0]!;
}

function expectedSuggestionsKey(
  opts: {
    serverUrl?: string;
    orgSlug?: string;
    userId?: string | null;
    meetingId?: string;
    summaryRunId?: string | null;
  } = {},
) {
  return [
    'meetings',
    'speaker-suggestions',
    opts.serverUrl ?? SERVER_URL,
    opts.orgSlug ?? ORG_ALPHA,
    opts.userId ?? USER_A,
    opts.meetingId ?? MEETING_A,
    opts.summaryRunId ?? RUN_1,
  ] as const;
}

function expectedQuickPicksKey(
  opts: {
    serverUrl?: string;
    orgSlug?: string;
    userId?: string | null;
    meetingId?: string;
  } = {},
) {
  return [
    'meetings',
    'speaker-links',
    opts.serverUrl ?? SERVER_URL,
    opts.orgSlug ?? ORG_ALPHA,
    opts.userId ?? USER_A,
    opts.meetingId ?? MEETING_A,
  ] as const;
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

  queryHarness.registeredSuggestions = null;
  queryHarness.registeredQuickPicks = null;
  queryHarness.cancelQueries.mockReset();
  queryHarness.cancelQueries.mockResolvedValue(undefined);
  queryHarness.removeQueries.mockReset();
  queryHarness.suggestions = {
    data: [],
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
  };
  queryHarness.quickPicks = {
    data: { attendeeNames: [], contactNames: [] },
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
  };

  actionsMock.loadMeetingSpeakerSuggestions.mockReset();
  actionsMock.loadDeterministicSpeakerQuickPicks.mockReset();
  actionsMock.renameMeetingSpeaker.mockReset();
});

afterEach(() => {
  resetHookDriver();
});

describe('SpeakerRenameModal pure hardening helpers (#11525)', () => {
  it('enforces strict non-null, non-blank userId equality in isBoundTo', () => {
    expect(isBoundTo(USER_A, USER_A)).toBe(true);
    expect(isBoundTo(null, USER_A)).toBe(false);
    expect(isBoundTo(USER_A, null)).toBe(false);
    expect(isBoundTo(null, null)).toBe(false);
    expect(isBoundTo('', '')).toBe(false);
    expect(isBoundTo('   ', '   ')).toBe(false);
    expect(isBoundTo('\t\n ', '\t\n ')).toBe(false);
    expect(isBoundTo(USER_B, USER_A)).toBe(false);
  });

  it('guards affectedLineCount against non-finite, negative, fractional, and zero values', () => {
    expect(safeAffectedLineCount(5)).toBe(5);
    expect(safeAffectedLineCount(4.9)).toBe(4);
    expect(safeAffectedLineCount(0)).toBe(1);
    expect(safeAffectedLineCount(-7)).toBe(1);
    expect(safeAffectedLineCount(Number.NaN)).toBe(1);
    expect(safeAffectedLineCount(Number.POSITIVE_INFINITY)).toBe(1);
    expect(safeAffectedLineCount(Number.NEGATIVE_INFINITY)).toBe(1);
    expect(safeAffectedLineCount(undefined)).toBe(1);
  });

  it('guards retryAfterSeconds against non-finite and non-positive values and ceils positives', () => {
    expect(safeRetryAfterSeconds(10)).toBe(10);
    expect(safeRetryAfterSeconds(2.1)).toBe(3);
    expect(safeRetryAfterSeconds(0.1)).toBe(1);
    expect(safeRetryAfterSeconds(0)).toBeNull();
    expect(safeRetryAfterSeconds(-3)).toBeNull();
    expect(safeRetryAfterSeconds(Number.NaN)).toBeNull();
    expect(safeRetryAfterSeconds(Number.POSITIVE_INFINITY)).toBeNull();
    expect(safeRetryAfterSeconds(Number.NEGATIVE_INFINITY)).toBeNull();
    expect(safeRetryAfterSeconds(null)).toBeNull();
    expect(safeRetryAfterSeconds(undefined)).toBeNull();
  });
});

describe('SpeakerRenameModal strict userId binding on render, queries, and submit (#11525)', () => {
  it.each([
    { label: 'null userId', propUserId: null, boundUserId: USER_A },
    { label: 'blank userId', propUserId: '   ', boundUserId: '   ' },
    { label: 'unbound session', propUserId: USER_A, boundUserId: null },
    { label: 'blank boundUserId', propUserId: USER_A, boundUserId: ' \t ' },
    { label: 'mismatched userId', propUserId: USER_A, boundUserId: USER_B },
  ])('fails closed when $label', async ({ propUserId, boundUserId }) => {
    runtimeHarness.boundUserId = boundUserId;
    const props = makeProps({ userId: propUserId, visible: true });
    const tree = renderModal(props);

    expect(findModal(tree).props.visible).toBe(false);
    expect(queryHarness.registeredSuggestions?.enabled).toBe(false);
    expect(queryHarness.registeredQuickPicks?.enabled).toBe(false);

    const ac = new AbortController();
    await expect(
      queryHarness.registeredSuggestions!.queryFn({ signal: ac.signal }),
    ).rejects.toThrow('stale-session');
    await expect(
      queryHarness.registeredQuickPicks!.queryFn({ signal: ac.signal }),
    ).rejects.toThrow('stale-session');
    expect(actionsMock.loadMeetingSpeakerSuggestions).not.toHaveBeenCalled();
    expect(actionsMock.loadDeterministicSpeakerQuickPicks).not.toHaveBeenCalled();

    (findTextInput(tree).props.onChangeText as (v: string) => void)('Anh Minh');
    const updated = renderModal(props);
    await (findPrimaryButtonByLabel(updated, t('meetings.detail.speaker.saveButton')).props
      .onPress as () => void)();
    await flushMicrotasks();

    expect(actionsMock.renameMeetingSpeaker).not.toHaveBeenCalled();
  });

  it('fails closed in handleSubmit pre-flight if session becomes unbound or switches org before re-render', async () => {
    const props = makeProps({ visible: true });
    let tree = renderModal(props);
    expect(findModal(tree).props.visible).toBe(true);

    (findTextInput(tree).props.onChangeText as (v: string) => void)('Anh Minh');
    tree = renderModal(props);

    // Session switches org before React re-renders the button handler.
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER_URL,
      orgSlug: ORG_BETA,
    };

    (findPrimaryButtonByLabel(tree, t('meetings.detail.speaker.saveButton')).props
      .onPress as () => void)();
    await flushMicrotasks();

    expect(actionsMock.renameMeetingSpeaker).not.toHaveBeenCalled();
  });
});

describe('SpeakerRenameModal TanStack Query cache purge (#11525)', () => {
  it('purges both speaker query keys when closed on logout, org switch, user switch, and epoch bump without calling onClose', () => {
    const props = makeProps({ visible: false });
    renderModal(props);
    expect(runtimeHarness.listeners.size).toBe(1);

    const suggestionsKey = expectedSuggestionsKey();
    const quickPicksKey = expectedQuickPicksKey();

    // 1. Logout while closed
    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();
    runtimeHarness.sessionState = { status: 'signed-out', notice: null };
    runtimeHarness.emitSessionChange();

    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({
      queryKey: suggestionsKey,
      exact: true,
    });
    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({
      queryKey: quickPicksKey,
      exact: true,
    });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: suggestionsKey,
      exact: true,
    });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: quickPicksKey,
      exact: true,
    });
    expect(props.onClose).not.toHaveBeenCalled();

    // 2. Org switch while closed
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER_URL,
      orgSlug: ORG_BETA,
    };
    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();
    runtimeHarness.emitSessionChange();

    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: suggestionsKey,
      exact: true,
    });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: quickPicksKey,
      exact: true,
    });
    expect(props.onClose).not.toHaveBeenCalled();

    // 3. User switch while closed
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER_URL,
      orgSlug: ORG_ALPHA,
    };
    runtimeHarness.boundUserId = USER_B;
    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();
    runtimeHarness.emitSessionChange();

    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({
      queryKey: suggestionsKey,
      exact: true,
    });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: quickPicksKey,
      exact: true,
    });
    expect(props.onClose).not.toHaveBeenCalled();

    // 4. Epoch bump while closed (even with active matching session)
    runtimeHarness.boundUserId = USER_A;
    runtimeHarness.epoch = 2;
    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();
    runtimeHarness.emitSessionChange();

    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({
      queryKey: suggestionsKey,
      exact: true,
    });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: quickPicksKey,
      exact: true,
    });
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it('purges both query keys and resets state BEFORE calling onClose when open and session ends', () => {
    const callOrder: string[] = [];
    queryHarness.cancelQueries.mockImplementation(async (opts) => {
      callOrder.push(`cancel:${String(opts?.queryKey?.[1])}`);
    });
    queryHarness.removeQueries.mockImplementation((opts) => {
      callOrder.push(`remove:${String(opts?.queryKey?.[1])}`);
    });
    const onClose = vi.fn(() => {
      callOrder.push('onClose');
    });

    const props = makeProps({ visible: true, onClose });
    let tree = renderModal(props);
    (findTextInput(tree).props.onChangeText as (v: string) => void)('Anh Minh');
    tree = renderModal(props);
    expect(findTextInput(tree).props.value).toBe('Anh Minh');

    callOrder.length = 0;
    runtimeHarness.sessionState = { status: 'signed-out', notice: null };
    runtimeHarness.emitSessionChange();

    expect(callOrder).toEqual([
      'cancel:speaker-suggestions',
      'remove:speaker-suggestions',
      'cancel:speaker-links',
      'remove:speaker-links',
      'onClose',
    ]);

    tree = renderModal(props);
    expect(findTextInput(tree).props.value).toBe('');
  });

  it.each([
    { reason: 'module-disabled' as const, callbackName: 'onScopeRevoked' as const },
    { reason: 'auth' as const, callbackName: 'onScopeRevoked' as const },
    { reason: 'not-found' as const, callbackName: 'onMeetingNotFound' as const },
  ])(
    'purges both query keys and resets modal state BEFORE callbacks on vySuggestionsQuery $reason',
    async ({ reason, callbackName }) => {
      const order: string[] = [];
      queryHarness.cancelQueries.mockImplementation(async (opts) => {
        order.push(`cancel:${String(opts?.queryKey?.[1])}`);
      });
      queryHarness.removeQueries.mockImplementation((opts) => {
        order.push(`remove:${String(opts?.queryKey?.[1])}`);
      });
      const onClose = vi.fn(() => order.push('onClose'));
      const onScopeRevoked = vi.fn(() => order.push('onScopeRevoked'));
      const onMeetingNotFound = vi.fn(() => order.push('onMeetingNotFound'));

      const props = makeProps({ visible: true, onClose, onScopeRevoked, onMeetingNotFound });
      let tree = renderModal(props);
      (findTextInput(tree).props.onChangeText as (v: string) => void)('Anh Minh');
      tree = renderModal(props);

      actionsMock.loadMeetingSpeakerSuggestions.mockResolvedValueOnce({ ok: false, reason });
      order.length = 0;

      const ac = new AbortController();
      await expect(
        queryHarness.registeredSuggestions!.queryFn({ signal: ac.signal }),
      ).rejects.toThrow(reason);

      expect(order).toEqual([
        'cancel:speaker-suggestions',
        'remove:speaker-suggestions',
        'cancel:speaker-links',
        'remove:speaker-links',
        'onClose',
        callbackName,
      ]);

      tree = renderModal(props);
      expect(findTextInput(tree).props.value).toBe('');
    },
  );

  it.each([
    { reason: 'module-disabled' as const, callbackName: 'onScopeRevoked' as const },
    { reason: 'auth' as const, callbackName: 'onScopeRevoked' as const },
    { reason: 'not-found' as const, callbackName: 'onMeetingNotFound' as const },
  ])(
    'purges both query keys and resets modal state BEFORE callbacks on handleSubmit $reason',
    async ({ reason, callbackName }) => {
      const order: string[] = [];
      queryHarness.cancelQueries.mockImplementation(async (opts) => {
        order.push(`cancel:${String(opts?.queryKey?.[1])}`);
      });
      queryHarness.removeQueries.mockImplementation((opts) => {
        order.push(`remove:${String(opts?.queryKey?.[1])}`);
      });
      const onClose = vi.fn(() => order.push('onClose'));
      const onScopeRevoked = vi.fn(() => order.push('onScopeRevoked'));
      const onMeetingNotFound = vi.fn(() => order.push('onMeetingNotFound'));

      const props = makeProps({ visible: true, onClose, onScopeRevoked, onMeetingNotFound });
      let tree = renderModal(props);
      (findTextInput(tree).props.onChangeText as (v: string) => void)('Anh Minh');
      tree = renderModal(props);

      actionsMock.renameMeetingSpeaker.mockResolvedValueOnce({ ok: false, reason });
      order.length = 0;

      (findPrimaryButtonByLabel(tree, t('meetings.detail.speaker.saveButton')).props
        .onPress as () => void)();
      await flushMicrotasks();

      expect(order).toEqual([
        'cancel:speaker-suggestions',
        'remove:speaker-suggestions',
        'cancel:speaker-links',
        'remove:speaker-links',
        'onClose',
        callbackName,
      ]);

      tree = renderModal(props);
      expect(findTextInput(tree).props.value).toBe('');
    },
  );

  it('purges previous tenant query keys on org/user/run switch, permission loss, and unmount', () => {
    const propsA = makeProps({ visible: true, orgSlug: ORG_ALPHA, summaryRunId: RUN_1 });
    renderModal(propsA);

    // Switch summaryRunId within same meeting -> purges old suggestions key
    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();
    const propsRun2 = makeProps({ visible: true, orgSlug: ORG_ALPHA, summaryRunId: RUN_2 });
    renderModal(propsRun2);
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: expectedSuggestionsKey({ summaryRunId: RUN_1 }),
      exact: true,
    });

    // Switch orgSlug -> purges previous org's both keys
    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER_URL,
      orgSlug: ORG_BETA,
    };
    const propsB = makeProps({ visible: true, orgSlug: ORG_BETA, summaryRunId: RUN_2 });
    renderModal(propsB);
    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({
      queryKey: expectedSuggestionsKey({ orgSlug: ORG_ALPHA, summaryRunId: RUN_2 }),
      exact: true,
    });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: expectedQuickPicksKey({ orgSlug: ORG_ALPHA }),
      exact: true,
    });

    // Switch userId -> purges previous user's both keys
    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();
    runtimeHarness.boundUserId = USER_B;
    const propsUserB = makeProps({
      visible: true,
      orgSlug: ORG_BETA,
      userId: USER_B,
      summaryRunId: RUN_2,
    });
    renderModal(propsUserB);
    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({
      queryKey: expectedSuggestionsKey({ orgSlug: ORG_BETA, userId: USER_A, summaryRunId: RUN_2 }),
      exact: true,
    });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: expectedQuickPicksKey({ orgSlug: ORG_BETA, userId: USER_A }),
      exact: true,
    });

    // Permission loss (viewer / read-only) -> purges current user's both keys
    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();
    renderModal(
      makeProps({
        visible: true,
        orgSlug: ORG_BETA,
        userId: USER_B,
        summaryRunId: RUN_2,
        role: 'viewer',
        isReadOnly: true,
      }),
    );
    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({
      queryKey: expectedSuggestionsKey({ orgSlug: ORG_BETA, userId: USER_B, summaryRunId: RUN_2 }),
      exact: true,
    });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: expectedQuickPicksKey({ orgSlug: ORG_BETA, userId: USER_B }),
      exact: true,
    });

    // Unmount -> purges latest org/user's both keys even if cancelQueries rejects
    queryHarness.cancelQueries.mockReset();
    queryHarness.cancelQueries.mockRejectedValue(new Error('cancel-boom'));
    queryHarness.removeQueries.mockClear();
    unmountModal();

    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: expectedSuggestionsKey({ orgSlug: ORG_BETA, userId: USER_B, summaryRunId: RUN_2 }),
      exact: true,
    });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: expectedQuickPicksKey({ orgSlug: ORG_BETA, userId: USER_B }),
      exact: true,
    });
  });
});

describe('SpeakerRenameModal stale scopeRef.current race elimination (#11525)', () => {
  it('captures currentScope directly in queryFn before useEffect flushes and succeeds once committed', async () => {
    const propsA = makeProps({ meetingId: MEETING_A, targetLabel: 'Nguoi noi 1' });
    renderModal(propsA);

    // Render scopeB WITHOUT flushing effects yet so scopeRef.current is still scopeA.
    const propsB = makeProps({ meetingId: MEETING_B, targetLabel: 'Nguoi noi 2' });
    renderOnceRaw(propsB);

    const suggestionsDeferred = createDeferred<{
      ok: true;
      value: { suggestions: MeetingSpeakerSuggestion[] };
    }>();
    const quickPicksDeferred = createDeferred<DeterministicSpeakerQuickPicks>();
    actionsMock.loadMeetingSpeakerSuggestions.mockReturnValueOnce(suggestionsDeferred.promise);
    actionsMock.loadDeterministicSpeakerQuickPicks.mockReturnValueOnce(quickPicksDeferred.promise);

    const ac = new AbortController();
    const suggestionsPromise = queryHarness.registeredSuggestions!.queryFn({ signal: ac.signal });
    const quickPicksPromise = queryHarness.registeredQuickPicks!.queryFn({ signal: ac.signal });

    // Commit effects now (scopeRef.current updates to scopeB) before network resolves.
    flushEffects();

    suggestionsDeferred.resolve({
      ok: true,
      value: {
        suggestions: [{ label: 'Nguoi noi 2', name: 'Anh Tuan', seconds: 42 }],
      },
    });
    quickPicksDeferred.resolve({
      attendeeNames: ['Anh Tuan'],
      contactNames: ['Chi Hoa'],
    });

    await expect(suggestionsPromise).resolves.toEqual([
      { label: 'Nguoi noi 2', name: 'Anh Tuan', seconds: 42 },
    ]);
    await expect(quickPicksPromise).resolves.toEqual({
      attendeeNames: ['Anh Tuan'],
      contactNames: ['Chi Hoa'],
    });
  });

  it('discards results and fences onKernelError if scope changes again while query is in flight', async () => {
    const propsB = makeProps({ meetingId: MEETING_B, targetLabel: 'Nguoi noi 2' });
    renderModal(propsB);

    let capturedOnKernelError: ((err: unknown) => void) | undefined;
    const suggestionsDeferred = createDeferred<{
      ok: true;
      value: { suggestions: MeetingSpeakerSuggestion[] };
    }>();
    actionsMock.loadMeetingSpeakerSuggestions.mockImplementationOnce(
      (deps: { onKernelError?: (err: unknown) => void }) => {
        capturedOnKernelError = deps.onKernelError;
        return suggestionsDeferred.promise;
      },
    );

    const ac = new AbortController();
    const promise = queryHarness.registeredSuggestions!.queryFn({ signal: ac.signal });

    // Switch to MEETING_C before MEETING_B resolves.
    renderModal(makeProps({ meetingId: MEETING_C, targetLabel: 'Nguoi noi 3' }));

    capturedOnKernelError?.(new Error('late-401'));
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

    suggestionsDeferred.resolve({
      ok: true,
      value: { suggestions: [{ label: 'Nguoi noi 2', name: 'Leaked', seconds: 10 }] },
    });

    await expect(promise).rejects.toThrow('stale-session');
  });
});

describe('SpeakerRenameModal Hermes Unicode hygiene, numeric guards, and AI-off support (#11525)', () => {
  it('sanitizes targetLabel, suggestion chip labels/a11y, and pendingMerge while sending raw oldLabel', async () => {
    const taintedLabel = 'Nguye\u0302\u0303n\u202E\u200B\u0000\uD800 1\uFE0F';
    const taintedExisting = 'Chi\u0323\u202E Lan\u200B\uFE0F';
    const taintedVyName = 'Anh\u202E Minh\u200B\uFE0F';
    const taintedContact = 'Co\u0302\u200B Hoa\uFE0F';

    queryHarness.suggestions = {
      data: [
        { label: taintedLabel, name: taintedVyName, seconds: 65 },
        { label: taintedLabel, name: '\uFE0F\u200B', seconds: 5 },
      ],
      isPending: false,
      isFetching: false,
      isError: false,
      error: null,
    };
    queryHarness.quickPicks = {
      data: {
        attendeeNames: ['\uFE0F'],
        contactNames: [taintedContact],
      },
      isPending: false,
      isFetching: false,
      isError: false,
      error: null,
    };

    const props = makeProps({
      visible: true,
      targetLabel: taintedLabel,
      affectedLineCount: Number.NaN,
      existingLabels: [taintedLabel, taintedExisting],
    });
    let tree = renderModal(props);

    const allText = collectText(tree);
    expect(allText).toContain('Nguyễn 1');
    expect(allText).toContain(
      t('meetings.detail.speaker.modalSubtitle', { label: 'Nguyễn 1', count: '1' }),
    );
    expect(allText).not.toContain('NaN');
    expect(allText).not.toContain('\u202E');
    expect(allText).not.toContain('\u200B');
    expect(allText).not.toContain('\uFE0F');

    const chips = findElements(
      tree,
      (el) => el.type === stubComponents.Pressable && el.props.accessibilityRole === 'button',
    );
    const chipLabels = chips.map((chip) => String(chip.props.accessibilityLabel ?? ''));
    expect(chipLabels.some((lbl) => lbl.includes('Anh Minh') && lbl.includes('01:05'))).toBe(true);
    expect(chipLabels.some((lbl) => lbl.includes('Cô Hoa'))).toBe(true);
    expect(chipLabels.some((lbl) => lbl.includes('Chị Lan'))).toBe(true);
    for (const lbl of chipLabels) {
      expect(lbl).not.toContain('\u202E');
      expect(lbl).not.toContain('\u200B');
      expect(lbl).not.toContain('\uFE0F');
      expect(lbl).not.toMatch(/^\(/);
    }

    // Trigger merge confirmation with existing tainted speaker label -> pendingMerge body sanitized.
    const existingChip = chips.find((chip) =>
      String(chip.props.accessibilityLabel ?? '').includes('Chị Lan'),
    );
    expect(existingChip).toBeDefined();
    (existingChip!.props.onPress as () => void)();
    tree = renderModal(props);
    expect(findTextInput(tree).props.value).toBe('Chị Lan');

    actionsMock.renameMeetingSpeaker.mockResolvedValueOnce({
      ok: false,
      reason: 'speaker-name-taken',
    });
    (findPrimaryButtonByLabel(tree, t('meetings.detail.speaker.saveButton')).props
      .onPress as () => void)();
    await flushMicrotasks();
    tree = renderModal(props);

    const mergeAlerts = findElements(
      tree,
      (el) =>
        el.type === stubComponents.View &&
        el.props.accessibilityRole === 'alert' &&
        el.props.accessibilityLiveRegion === 'assertive',
    );
    expect(mergeAlerts).toHaveLength(1);
    const mergeText = collectText(mergeAlerts[0]);
    expect(mergeText).toContain('Nguyễn 1');
    expect(mergeText).toContain('Chị Lan');
    expect(mergeText).not.toContain('\u202E');
    expect(mergeText).not.toContain('\uFE0F');

    // Confirm merge -> sends raw oldLabel so kernel matches stored DB label.
    actionsMock.renameMeetingSpeaker.mockResolvedValueOnce({
      ok: true,
      value: { name: 'Chị Lan', lines: 2 },
    });
    (findPrimaryButtonByLabel(tree, t('meetings.detail.speaker.confirmMergeAction')).props
      .onPress as () => void)();
    await flushMicrotasks();

    expect(actionsMock.renameMeetingSpeaker).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        oldLabel: taintedLabel,
        newName: 'Chị Lan',
        confirmMerge: true,
      }),
    );
  });

  it('guards non-finite affectedLineCount and rate-limited retryAfterSeconds and works with aiEnabled=false', async () => {
    const props = makeProps({
      visible: true,
      aiEnabled: false,
      affectedLineCount: Number.POSITIVE_INFINITY,
    });
    let tree = renderModal(props);

    expect(queryHarness.registeredSuggestions?.enabled).toBe(false);
    expect(queryHarness.registeredQuickPicks?.enabled).toBe(true);
    expect(collectText(tree)).toContain(
      t('meetings.detail.speaker.modalSubtitle', { label: 'Nguoi noi 1', count: '1' }),
    );
    expect(collectText(tree)).not.toContain('Infinity');

    // Fractional retryAfterSeconds ceils cleanly to integer.
    (findTextInput(tree).props.onChangeText as (v: string) => void)('Anh Minh');
    tree = renderModal(props);
    actionsMock.renameMeetingSpeaker.mockResolvedValueOnce({
      ok: false,
      reason: 'rate-limited',
      retryAfterSeconds: 2.2,
    });
    (findPrimaryButtonByLabel(tree, t('meetings.detail.speaker.saveButton')).props
      .onPress as () => void)();
    await flushMicrotasks();
    tree = renderModal(props);
    expect(collectText(tree)).toContain(
      t('meetings.detail.error.rateLimitedWait', { seconds: '3' }),
    );

    // Non-finite retryAfterSeconds falls back to generic rate-limit copy (never NaN/Infinity).
    actionsMock.renameMeetingSpeaker.mockResolvedValueOnce({
      ok: false,
      reason: 'rate-limited',
      retryAfterSeconds: Number.NaN,
    });
    (findPrimaryButtonByLabel(tree, t('meetings.detail.speaker.saveButton')).props
      .onPress as () => void)();
    await flushMicrotasks();
    tree = renderModal(props);
    expect(collectText(tree)).toContain(t('meetings.detail.error.rateLimited'));
    expect(collectText(tree)).not.toContain('NaN');
  });
});

describe('SpeakerRenameModal alert and live-region accessibility (#11525)', () => {
  it('exposes assertive alert role on validationError and submitError banners and polite live region on loading row', async () => {
    queryHarness.quickPicks = {
      data: undefined,
      isPending: true,
      isFetching: true,
      isError: false,
      error: null,
    };
    const props = makeProps({ visible: true });
    let tree = renderModal(props);

    const politeRows = findElements(
      tree,
      (el) => el.type === stubComponents.View && el.props.accessibilityLiveRegion === 'polite',
    );
    expect(politeRows).toHaveLength(1);
    expect(collectText(politeRows[0])).toContain(t('meetings.detail.speaker.suggestionsLoading'));

    // Empty submit -> validationError Banner with alert + assertive.
    (findPrimaryButtonByLabel(tree, t('meetings.detail.speaker.saveButton')).props
      .onPress as () => void)();
    await flushMicrotasks();
    tree = renderModal(props);

    const validationAlerts = findElements(
      tree,
      (el) =>
        el.type === stubComponents.Banner &&
        el.props.tone === 'danger' &&
        el.props.accessibilityRole === 'alert' &&
        el.props.accessibilityLiveRegion === 'assertive',
    );
    expect(validationAlerts).toHaveLength(1);
    expect(collectText(validationAlerts[0])).toContain(t('meetings.detail.speaker.validation.empty'));

    // Submit failure -> submitError Banner with alert + assertive.
    (findTextInput(tree).props.onChangeText as (v: string) => void)('Anh Minh');
    tree = renderModal(props);
    actionsMock.renameMeetingSpeaker.mockResolvedValueOnce({
      ok: false,
      reason: 'refused',
    });
    (findPrimaryButtonByLabel(tree, t('meetings.detail.speaker.saveButton')).props
      .onPress as () => void)();
    await flushMicrotasks();
    tree = renderModal(props);

    const submitAlerts = findElements(
      tree,
      (el) =>
        el.type === stubComponents.Banner &&
        el.props.tone === 'danger' &&
        el.props.accessibilityRole === 'alert' &&
        el.props.accessibilityLiveRegion === 'assertive',
    );
    expect(submitAlerts).toHaveLength(1);
    expect(collectText(submitAlerts[0])).toContain(t('meetings.detail.error.refused'));
  });
});

describe('SpeakerRenameModal mobile source hygiene (#11525)', () => {
  it('uses hermes-unicode.ts with zero Hermes-forbidden regex tokens, zero kernel-contract imports, and zero em dashes', () => {
    const source = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'meetings', 'SpeakerRenameModal.tsx'),
      'utf8',
    );
    expect(source).toContain('./hermes-unicode.ts');
    expect(source).toContain('useQueryClient');
    expect(source).not.toContain('@ludy/kernel-contract');
    expect(source).not.toContain('\u2014');
    const forbiddenRegexTokens = [
      '\\' + 'p{',
      '\\' + 'P{',
      '(?' + '<=',
      '(?' + '<!',
    ];
    for (const token of forbiddenRegexTokens) {
      expect(source).not.toContain(token);
    }
  });
});
