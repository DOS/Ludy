// SPDX-License-Identifier: AGPL-3.0-only
// Wave 96 hardening tests for Mobile MeetingNotesCard (#11415):
// 1. Strict fail-closed userId binding (isStrictlyBoundNotesUser) and missing/mismatched userId rejection.
// 2. Immediate TanStack Query cache purge (notes, summary-status, notes-enhance-preview prefix) on
//    session/epoch invalidation, scope change, !aiEnabled, and auth/module-disabled/not-found failures.
// 3. Fenced onScopeRevoked / onMeetingNotFound in query-error effect and fenced mutation onKernelError
//    callbacks (unmount, scope switch, superseded A->B->A action, epoch bump).
// 4. Hermes-safe Unicode hygiene on bookmark.snippet, preview section heading, and Vy preview line.text,
//    plus finite non-negative seek guards (isValidSeekSeconds) across all seek surfaces.
// 5. Screen-reader alert wrappers (accessibilityRole="alert" + accessibilityLiveRegion="polite") on all
//    5 error/feedback Banner blocks without modifying ui/parts.tsx, plus aiEnabled={false} & static checks.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { MeetingActionFailureReason } from '../src/screens/meetings/actions.ts';
import {
  hasLoneSurrogate,
  hasStrippedDisplayChar,
} from '../src/screens/meetings/hermes-unicode.ts';
import type {
  MeetingNotes,
  MeetingNotesPreview,
  MeetingSummaryStatus,
  MinutesTemplateCopy,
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

function makeQueryState<T>(): MockQueryState<T> {
  return {
    data: undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => ({ isError: false, data: undefined, error: null })),
  };
}

function makeReasonError(
  reason: MeetingActionFailureReason,
  options: { retryAfterSeconds?: number | null; epoch?: number; scope?: string } = {},
): MockQueryError {
  return Object.assign(new Error(reason), {
    reason,
    retryAfterSeconds: options.retryAfterSeconds ?? null,
    ...(options.epoch !== undefined ? { epoch: options.epoch } : {}),
    ...(options.scope !== undefined ? { scope: options.scope } : {}),
  });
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
    async (_opts?: { queryKey?: readonly unknown[]; exact?: boolean }): Promise<void> => {},
  );
  const cancelQueries = vi.fn(
    async (_opts?: { queryKey?: readonly unknown[]; exact?: boolean }): Promise<void> => {},
  );
  const removeQueries = vi.fn(
    (_opts?: { queryKey?: readonly unknown[]; exact?: boolean }): void => {},
  );
  const setQueryData = vi.fn((_queryKey: readonly unknown[], _updater: unknown): void => {});
  return {
    registered: new Map<string, RegisteredQuery>(),
    invalidateQueries,
    cancelQueries,
    removeQueries,
    setQueryData,
    queryClient: {
      invalidateQueries,
      cancelQueries,
      removeQueries,
      setQueryData,
    },
    notes: {
      data: undefined as MeetingNotes | undefined,
      isPending: false,
      isFetching: false,
      isError: false,
      error: null as MockQueryError | null,
      refetch: vi.fn(async () => ({ isError: false, data: undefined, error: null })),
    } as MockQueryState<MeetingNotes>,
    summaryStatus: {
      data: undefined as MeetingSummaryStatus | undefined,
      isPending: false,
      isFetching: false,
      isError: false,
      error: null as MockQueryError | null,
      refetch: vi.fn(async () => ({ isError: false, data: undefined, error: null })),
    } as MockQueryState<MeetingSummaryStatus>,
    preview: {
      data: undefined as MeetingNotesPreview | undefined,
      isPending: false,
      isFetching: false,
      isError: false,
      error: null as MockQueryError | null,
      refetch: vi.fn(async () => ({ isError: false, data: undefined, error: null })),
    } as MockQueryState<MeetingNotesPreview>,
  };
});

const actionsMock = vi.hoisted(() => ({
  loadMeetingNotes: vi.fn(),
  saveMeetingNotes: vi.fn(),
  loadMeetingSummaryStatus: vi.fn(),
  enhanceMeetingNotesWithVy: vi.fn(),
  loadMeetingNotesEnhancePreview: vi.fn(),
  copyMeetingVySummaryToDraft: vi.fn(),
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
      const bucket = typeof options.queryKey[1] === 'string' ? options.queryKey[1] : 'unknown';
      queryHarness.registered.set(bucket, {
        queryKey: options.queryKey,
        queryFn: options.queryFn,
        enabled: options.enabled !== false,
      });
      switch (bucket) {
        case 'notes':
          return queryHarness.notes;
        case 'summary-status':
          return queryHarness.summaryStatus;
        case 'notes-enhance-preview':
          return queryHarness.preview;
        default:
          return makeQueryState();
      }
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
  loadMeetingNotes: actionsMock.loadMeetingNotes,
  saveMeetingNotes: actionsMock.saveMeetingNotes,
  loadMeetingSummaryStatus: actionsMock.loadMeetingSummaryStatus,
  enhanceMeetingNotesWithVy: actionsMock.enhanceMeetingNotesWithVy,
  loadMeetingNotesEnhancePreview: actionsMock.loadMeetingNotesEnhancePreview,
  copyMeetingVySummaryToDraft: actionsMock.copyMeetingVySummaryToDraft,
}));

import {
  isStrictlyBoundNotesUser,
  isValidSeekSeconds,
  MeetingNotesCard,
  type MeetingNotesCardProps,
} from '../src/screens/meetings/MeetingNotesCard.tsx';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const t = createTranslator('vi');

const SERVER_URL = 'https://api.example.test';
const ORG_ALPHA = 'org-alpha';
const ORG_BETA = 'org-beta';
const USER_A = '00000000-0000-4000-8000-000000000101';
const USER_B = '00000000-0000-4000-8000-000000000102';
const MEETING_A = '00000000-0000-4000-8000-000000000201';
const MEETING_B = '00000000-0000-4000-8000-000000000202';
const RUN_1 = '00000000-0000-4000-8000-000000000901';
const RUN_2 = '00000000-0000-4000-8000-000000000902';

function makePreview(over: Partial<MeetingNotesPreview> = {}): MeetingNotesPreview {
  return {
    meetingId: MEETING_A,
    runId: RUN_1,
    template: 'general',
    dropped: 0,
    enhanced: {
      sections: [
        {
          key: 'summary',
          lines: [
            { text: '[01:15] Chốt giá với khách hàng', own: true, seconds: 75 },
            { text: 'Khách đề nghị gửi báo giá trước thứ Sáu', own: false, seconds: 90 },
          ],
        },
      ],
    },
    ...over,
  };
}

function makeBaseProps(over: Partial<MeetingNotesCardProps> = {}): MeetingNotesCardProps {
  return {
    meetingId: MEETING_A,
    serverUrl: SERVER_URL,
    orgSlug: ORG_ALPHA,
    userId: USER_A,
    role: 'member',
    isRecorder: true,
    aiEnabled: true,
    hasTranscript: true,
    minutesTemplate: null,
    canSeekAudio: true,
    isReadOnly: false,
    isDetailPending: false,
    hasLiveDetail: true,
    onSeekTo: vi.fn(),
    onCopiedToDraft: vi.fn(async () => ({ results: {} })),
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

function renderCardNullable(props: MeetingNotesCardProps): ReactElement | null {
  let tree: ReactElement | null = null;
  for (let pass = 0; pass < 12; pass += 1) {
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.dirty = false;
    tree = MeetingNotesCard(props);
    flushEffects();
    if (!hookDriver.dirty) {
      break;
    }
  }
  return tree;
}

function renderCard(props: MeetingNotesCardProps): ReactElement {
  const tree = renderCardNullable(props);
  if (!tree) {
    throw new Error('Expected MeetingNotesCard to render non-null tree');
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

function findButtonByLabel(
  node: ReactNode,
  component: unknown,
  label: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findAllElements(node, (el) => el.type === component && el.props['label'] === label)[0];
}

function findAlertViews(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findAllElements(
    node,
    (el) =>
      el.type === stubComponents.View &&
      el.props['accessibilityRole'] === 'alert' &&
      el.props['accessibilityLiveRegion'] === 'polite',
  );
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

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function expectCardQueriesPurged(
  serverUrl = SERVER_URL,
  orgSlug = ORG_ALPHA,
  userId: string = USER_A,
  meetingId = MEETING_A,
) {
  expect(queryHarness.removeQueries).toHaveBeenCalledWith({
    queryKey: ['meetings', 'notes', serverUrl, orgSlug, userId, meetingId],
    exact: true,
  });
  expect(queryHarness.removeQueries).toHaveBeenCalledWith({
    queryKey: ['meetings', 'summary-status', serverUrl, orgSlug, userId, meetingId],
    exact: true,
  });
  expect(queryHarness.removeQueries).toHaveBeenCalledWith({
    queryKey: ['meetings', 'notes-enhance-preview', serverUrl, orgSlug, userId, meetingId],
  });
}

describe('MeetingNotesCard hardening (#11415)', () => {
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

    queryHarness.registered.clear();
    queryHarness.invalidateQueries.mockReset().mockResolvedValue(undefined);
    queryHarness.cancelQueries.mockReset().mockResolvedValue(undefined);
    queryHarness.removeQueries.mockReset();
    queryHarness.setQueryData.mockReset();

    queryHarness.notes = {
      data: {
        meetingId: MEETING_A,
        body: '[01:15] Chốt giá với khách hàng',
        updatedAt: '2026-12-18T08:00:00.000Z',
      },
      isPending: false,
      isFetching: false,
      isError: false,
      error: null,
      refetch: vi.fn(async () => ({ isError: false, data: queryHarness.notes.data, error: null })),
    };
    queryHarness.summaryStatus = {
      data: { meetingId: MEETING_A, enabled: true, reason: null },
      isPending: false,
      isFetching: false,
      isError: false,
      error: null,
      refetch: vi.fn(async () => ({
        isError: false,
        data: queryHarness.summaryStatus.data,
        error: null,
      })),
    };
    queryHarness.preview = {
      data: makePreview(),
      isPending: false,
      isFetching: false,
      isError: false,
      error: null,
      refetch: vi.fn(async () => ({ isError: false, data: queryHarness.preview.data, error: null })),
    };

    for (const fn of Object.values(actionsMock)) {
      fn.mockReset();
    }
  });

  afterEach(() => {
    resetHookDriver();
  });

  describe('1. strict fail-closed userId binding helpers and query gating', () => {
    it('enforces exact non-empty userId equality in isStrictlyBoundNotesUser', () => {
      expect(isStrictlyBoundNotesUser(USER_A, USER_A)).toBe(true);
      expect(isStrictlyBoundNotesUser(null, USER_A)).toBe(false);
      expect(isStrictlyBoundNotesUser(USER_A, null)).toBe(false);
      expect(isStrictlyBoundNotesUser(null, null)).toBe(false);
      expect(isStrictlyBoundNotesUser(undefined, undefined)).toBe(false);
      expect(isStrictlyBoundNotesUser('', '')).toBe(false);
      expect(isStrictlyBoundNotesUser('   ', '   ')).toBe(false);
      expect(isStrictlyBoundNotesUser(USER_B, USER_A)).toBe(false);
      expect(isStrictlyBoundNotesUser(` ${USER_A} `, USER_A)).toBe(false);
    });

    it('fails closed (returns null, disables queries, purges caches, rejects queryFn) when props.userId is null or blank', async () => {
      for (const badUserId of [null, '', '   '] as Array<string | null>) {
        resetHookDriver();
        queryHarness.registered.clear();
        queryHarness.removeQueries.mockReset();
        runtimeHarness.boundUserId = null;

        const tree = renderCardNullable(makeBaseProps({ userId: badUserId }));
        expect(tree, `userId=${String(badUserId)}`).toBeNull();

        for (const bucket of ['notes', 'summary-status', 'notes-enhance-preview']) {
          const reg = queryHarness.registered.get(bucket);
          expect(reg, bucket).toBeDefined();
          expect(reg?.enabled, `${bucket}:enabled`).toBe(false);
          await expect(
            reg!.queryFn({ signal: new AbortController().signal }),
          ).rejects.toThrow('stale-session');
        }
        expectCardQueriesPurged(SERVER_URL, ORG_ALPHA, badUserId ?? '', MEETING_A);
      }
      expect(actionsMock.loadMeetingNotes).not.toHaveBeenCalled();
      expect(actionsMock.loadMeetingSummaryStatus).not.toHaveBeenCalled();
      expect(actionsMock.loadMeetingNotesEnhancePreview).not.toHaveBeenCalled();
    });

    it('wipes drafts/preview, purges all 3 query targets, and rejects mutations when boundUserId becomes null or mismatched, then re-enables on valid rebind', async () => {
      const props = makeBaseProps();
      let tree = renderCard(props);

      // Phase A: open preview and verify boundUserId -> null wipes preview directly (without prior text edit)
      actionsMock.enhanceMeetingNotesWithVy.mockResolvedValueOnce({
        ok: true,
        value: { meetingId: MEETING_A, runId: RUN_1, state: 'ready', errorCode: null },
      });
      pressElement(
        findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.notes.vy.enhanceButton'))!,
      );
      await flushMicrotasks();
      tree = renderCard(props);
      expect(collectText(tree)).toContain(t('meetings.detail.notes.vy.previewHeading'));

      queryHarness.removeQueries.mockClear();
      runtimeHarness.boundUserId = null;
      runtimeHarness.emitSessionChange();
      tree = renderCard(props);

      expect(collectText(tree)).not.toContain(t('meetings.detail.notes.vy.previewHeading'));
      expectCardQueriesPurged();
      expect(queryHarness.registered.get('notes')?.enabled).toBe(false);
      expect(queryHarness.registered.get('summary-status')?.enabled).toBe(false);
      expect(queryHarness.registered.get('notes-enhance-preview')?.enabled).toBe(false);

      // Re-bind to USER_A -> queries re-enable reactively
      runtimeHarness.boundUserId = USER_A;
      runtimeHarness.emitSessionChange();
      tree = renderCard(props);
      expect(queryHarness.registered.get('notes')?.enabled).toBe(true);
      expect(queryHarness.registered.get('summary-status')?.enabled).toBe(true);

      // Phase B: type draft, then switch to mismatched USER_B -> wipes draft, fails closed, and purges again
      changeText(
        findFirstElement(tree, (el) => el.type === stubComponents.TextInput, 'TextInput'),
        'Ghi chú riêng chưa lưu',
      );
      tree = renderCard(props);
      expect(
        findFirstElement(tree, (el) => el.type === stubComponents.TextInput, 'TextInput').props['value'],
      ).toBe('Ghi chú riêng chưa lưu');

      queryHarness.removeQueries.mockClear();
      runtimeHarness.boundUserId = USER_B;
      runtimeHarness.emitSessionChange();
      tree = renderCard(props);
      expect(
        findFirstElement(tree, (el) => el.type === stubComponents.TextInput, 'TextInput').props['value'],
      ).toBe(queryHarness.notes.data?.body);
      expect(collectText(tree)).not.toContain('Ghi chú riêng chưa lưu');
      expectCardQueriesPurged();
      expect(queryHarness.registered.get('notes')?.enabled).toBe(false);
      await expect(
        queryHarness.registered.get('notes')!.queryFn({ signal: new AbortController().signal }),
      ).rejects.toThrow('stale-session');
    });
  });

  describe('2. query cache purge across revocation, not-found, scope change, and AI-off', () => {
    it('purges notes, summary-status, and notes-enhance-preview prefix and fails closed without duplicate callbacks on queryFn auth/module-disabled/not-found errors', async () => {
      const reasons: Array<'auth' | 'module-disabled' | 'not-found'> = [
        'auth',
        'module-disabled',
        'not-found',
      ];
      const buckets: Array<'notes' | 'summary-status' | 'notes-enhance-preview'> = [
        'notes',
        'summary-status',
        'notes-enhance-preview',
      ];
      for (const reason of reasons) {
        for (const bucket of buckets) {
          resetHookDriver();
          queryHarness.removeQueries.mockReset();
          queryHarness.notes = {
            ...makeQueryState<MeetingNotes>(),
            data: {
              meetingId: MEETING_A,
              body: '[01:15] Chốt giá với khách hàng',
              updatedAt: '2026-12-18T08:00:00.000Z',
            },
          };
          queryHarness.summaryStatus = {
            ...makeQueryState<MeetingSummaryStatus>(),
            data: { meetingId: MEETING_A, enabled: true, reason: null },
          };
          queryHarness.preview = {
            ...makeQueryState<MeetingNotesPreview>(),
            data: makePreview(),
          };
          const props = makeBaseProps();
          let tree = renderCard(props);

          if (bucket === 'notes-enhance-preview') {
            actionsMock.enhanceMeetingNotesWithVy.mockResolvedValueOnce({
              ok: true,
              value: { meetingId: MEETING_A, runId: RUN_1, state: 'ready', errorCode: null },
            });
            pressElement(
              findButtonByLabel(
                tree,
                stubComponents.PrimaryButton,
                t('meetings.detail.notes.vy.enhanceButton'),
              )!,
            );
            await flushMicrotasks();
            tree = renderCard(props);
          }

          queryHarness.removeQueries.mockClear();
          if (bucket === 'notes') {
            actionsMock.loadMeetingNotes.mockResolvedValueOnce({ ok: false, reason });
          } else if (bucket === 'summary-status') {
            actionsMock.loadMeetingSummaryStatus.mockResolvedValueOnce({ ok: false, reason });
          } else {
            actionsMock.loadMeetingNotesEnhancePreview.mockResolvedValueOnce({ ok: false, reason });
          }

          let caught: MockQueryError | null = null;
          try {
            await queryHarness.registered
              .get(bucket)!
              .queryFn({ signal: new AbortController().signal });
          } catch (err) {
            caught = err as MockQueryError;
          }
          expect(caught?.reason, `${bucket}:${reason}:reason`).toBe(reason);
          expectCardQueriesPurged();

          // Re-render even if TanStack Query also commits the error -> fails closed (null), disables all 3 queries, and deduplicates callback
          if (bucket === 'notes') {
            queryHarness.notes = { ...makeQueryState<MeetingNotes>(), isError: true, error: caught };
          } else if (bucket === 'summary-status') {
            queryHarness.summaryStatus = {
              ...makeQueryState<MeetingSummaryStatus>(),
              isError: true,
              error: caught,
            };
          } else {
            queryHarness.preview = {
              ...makeQueryState<MeetingNotesPreview>(),
              isError: true,
              error: caught,
            };
          }
          const closedTree = renderCardNullable(props);
          expect(closedTree, `${bucket}:${reason}:closedNull`).toBeNull();
          expect(queryHarness.registered.get('notes')?.enabled).toBe(false);
          expect(queryHarness.registered.get('summary-status')?.enabled).toBe(false);
          expect(queryHarness.registered.get('notes-enhance-preview')?.enabled).toBe(false);
          if (reason === 'not-found') {
            expect(props.onMeetingNotFound, `${bucket}:${reason}:notFoundOnce`).toHaveBeenCalledTimes(1);
            expect(props.onScopeRevoked, `${bucket}:${reason}:noRevoked`).not.toHaveBeenCalled();
          } else {
            expect(props.onScopeRevoked, `${bucket}:${reason}:revokedOnce`).toHaveBeenCalledTimes(1);
            expect(props.onMeetingNotFound, `${bucket}:${reason}:noNotFound`).not.toHaveBeenCalled();
          }
        }
      }
    });

    it('purges all 3 query targets on mutation auth/module-disabled/not-found failures and avoids summary-status invalidation on fail-closed enhance', async () => {
      const reasons: Array<'auth' | 'module-disabled' | 'not-found'> = [
        'auth',
        'module-disabled',
        'not-found',
      ];

      for (const reason of reasons) {
        // A. handleSaveNotes
        resetHookDriver();
        queryHarness.removeQueries.mockReset();
        const propsSave = makeBaseProps();
        let tree = renderCard(propsSave);
        changeText(
          findFirstElement(tree, (el) => el.type === stubComponents.TextInput, 'TextInput'),
          'Nội dung thử lưu',
        );
        tree = renderCard(propsSave);
        actionsMock.saveMeetingNotes.mockResolvedValueOnce({ ok: false, reason });
        pressElement(
          findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.notes.saveButton'))!,
        );
        await flushMicrotasks();
        expectCardQueriesPurged();
        if (reason === 'not-found') {
          expect(propsSave.onMeetingNotFound).toHaveBeenCalledTimes(1);
        } else {
          expect(propsSave.onScopeRevoked).toHaveBeenCalledTimes(1);
        }

        // B. handleEnhanceWithVy (must NOT call invalidateQueries on fail-closed reason)
        resetHookDriver();
        queryHarness.removeQueries.mockReset();
        queryHarness.invalidateQueries.mockReset();
        const propsEnhance = makeBaseProps();
        tree = renderCard(propsEnhance);
        actionsMock.enhanceMeetingNotesWithVy.mockResolvedValueOnce({ ok: false, reason });
        pressElement(
          findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.notes.vy.enhanceButton'))!,
        );
        await flushMicrotasks();
        expectCardQueriesPurged();
        expect(queryHarness.invalidateQueries).not.toHaveBeenCalled();
        if (reason === 'not-found') {
          expect(propsEnhance.onMeetingNotFound).toHaveBeenCalledTimes(1);
        } else {
          expect(propsEnhance.onScopeRevoked).toHaveBeenCalledTimes(1);
        }

        // C. handleCopyPreviewToDraft
        resetHookDriver();
        queryHarness.removeQueries.mockReset();
        const propsCopy = makeBaseProps();
        tree = renderCard(propsCopy);
        actionsMock.enhanceMeetingNotesWithVy.mockResolvedValueOnce({
          ok: true,
          value: { meetingId: MEETING_A, runId: RUN_1, state: 'ready', errorCode: null },
        });
        pressElement(
          findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.notes.vy.enhanceButton'))!,
        );
        await flushMicrotasks();
        tree = renderCard(propsCopy);
        actionsMock.copyMeetingVySummaryToDraft.mockResolvedValueOnce({ ok: false, reason });
        pressElement(
          findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.notes.vy.copyButton'))!,
        );
        await flushMicrotasks();
        expectCardQueriesPurged();
        if (reason === 'not-found') {
          expect(propsCopy.onMeetingNotFound).toHaveBeenCalledTimes(1);
        } else {
          expect(propsCopy.onScopeRevoked).toHaveBeenCalledTimes(1);
        }
      }
    });

    it('purges previous scope queries on scope switch and purges only Vy queries when aiEnabled flips false', () => {
      const propsA = makeBaseProps({ meetingId: MEETING_A });
      renderCard(propsA);
      queryHarness.removeQueries.mockClear();

      // Switch meeting scope A -> B purges A's queries
      renderCard(makeBaseProps({ meetingId: MEETING_B }));
      expectCardQueriesPurged(SERVER_URL, ORG_ALPHA, USER_A, MEETING_A);

      // Flipping aiEnabled -> false purges summary-status and preview prefix, NOT notes
      queryHarness.removeQueries.mockClear();
      renderCard(makeBaseProps({ meetingId: MEETING_B, aiEnabled: false }));
      expect(queryHarness.removeQueries).toHaveBeenCalledWith({
        queryKey: ['meetings', 'summary-status', SERVER_URL, ORG_ALPHA, USER_A, MEETING_B],
        exact: true,
      });
      expect(queryHarness.removeQueries).toHaveBeenCalledWith({
        queryKey: ['meetings', 'notes-enhance-preview', SERVER_URL, ORG_ALPHA, USER_A, MEETING_B],
      });
      expect(queryHarness.removeQueries).not.toHaveBeenCalledWith({
        queryKey: ['meetings', 'notes', SERVER_URL, ORG_ALPHA, USER_A, MEETING_B],
        exact: true,
      });
    });
  });

  describe('3. fenced revocation and mutation onKernelError callbacks', () => {
    it('suppresses onScopeRevoked and onMeetingNotFound in query-error effect after tenant switch, boundUserId invalidation, or epoch bump', () => {
      const staleContexts: Array<{
        name: string;
        reason: 'auth' | 'module-disabled' | 'not-found';
        setup: () => MockQueryError;
      }> = [
        {
          name: 'org switch (auth)',
          reason: 'auth',
          setup: () => {
            runtimeHarness.sessionState = {
              status: 'active',
              serverUrl: SERVER_URL,
              orgSlug: ORG_BETA,
            };
            return makeReasonError('auth');
          },
        },
        {
          name: 'boundUserId null (module-disabled)',
          reason: 'module-disabled',
          setup: () => {
            runtimeHarness.boundUserId = null;
            return makeReasonError('module-disabled');
          },
        },
        {
          name: 'signed-out (not-found)',
          reason: 'not-found',
          setup: () => {
            runtimeHarness.sessionState = { status: 'signed-out', notice: null };
            return makeReasonError('not-found');
          },
        },
        {
          name: 'epoch bump after queryFn error (auth)',
          reason: 'auth',
          setup: () => {
            runtimeHarness.epoch = 2;
            return makeReasonError('auth', { epoch: 1 });
          },
        },
        {
          name: 'epoch bump after queryFn error (not-found)',
          reason: 'not-found',
          setup: () => {
            runtimeHarness.epoch = 2;
            return makeReasonError('not-found', { epoch: 1 });
          },
        },
      ];

      for (const ctx of staleContexts) {
        resetHookDriver();
        runtimeHarness.epoch = 1;
        runtimeHarness.sessionState = {
          status: 'active',
          serverUrl: SERVER_URL,
          orgSlug: ORG_ALPHA,
        };
        runtimeHarness.boundUserId = USER_A;

        const err = ctx.setup();
        queryHarness.notes = {
          ...makeQueryState<MeetingNotes>(),
          isError: true,
          error: err,
        };
        const props = makeBaseProps();
        const tree = renderCardNullable(props);
        expect(tree, `${ctx.name}:failClosedNull`).toBeNull();
        expect(props.onScopeRevoked, `${ctx.name}:noRevoked`).not.toHaveBeenCalled();
        expect(props.onMeetingNotFound, `${ctx.name}:noNotFound`).not.toHaveBeenCalled();
      }
    });

    it('fences handleSaveNotes, handleEnhanceWithVy, and handleCopyPreviewToDraft onKernelError behind isActionCurrent (unmount, scope change, superseded action)', async () => {
      // 1. Save onKernelError suppressed after unmount
      {
        const deferred = createDeferred<{ ok: false; reason: 'refused' }>();
        let capturedOnKernelError: ((err: unknown) => void) | undefined;
        actionsMock.saveMeetingNotes.mockImplementationOnce(
          (deps: { onKernelError: (err: unknown) => void }) => {
            capturedOnKernelError = deps.onKernelError;
            return deferred.promise;
          },
        );
        const props = makeBaseProps();
        let tree = renderCard(props);
        changeText(
          findFirstElement(tree, (el) => el.type === stubComponents.TextInput, 'TextInput'),
          'Nháp bị unmount',
        );
        tree = renderCard(props);
        pressElement(
          findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.notes.saveButton'))!,
        );
        unmountDriver();
        capturedOnKernelError?.(new Error('late save 401'));
        expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
        deferred.resolve({ ok: false, reason: 'refused' });
        await flushMicrotasks();
      }

      // 2. Enhance onKernelError suppressed when superseded by A -> B -> A newer Enhance
      {
        resetHookDriver();
        runtimeHarness.reportKernelError.mockReset();
        const enhance1 = createDeferred<{ ok: false; reason: 'refused' }>();
        const enhance2 = createDeferred<{ ok: true; value: { meetingId: string; runId: string; state: 'ready'; errorCode: null } }>();
        let onKernelError1: ((err: unknown) => void) | undefined;
        let onKernelError2: ((err: unknown) => void) | undefined;
        actionsMock.enhanceMeetingNotesWithVy
          .mockImplementationOnce((deps: { onKernelError: (err: unknown) => void }) => {
            onKernelError1 = deps.onKernelError;
            return enhance1.promise;
          })
          .mockImplementationOnce((deps: { onKernelError: (err: unknown) => void }) => {
            onKernelError2 = deps.onKernelError;
            return enhance2.promise;
          });

        const propsA = makeBaseProps({ meetingId: MEETING_A });
        const propsB = makeBaseProps({ meetingId: MEETING_B });

        let tree = renderCard(propsA);
        pressElement(
          findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.notes.vy.enhanceButton'))!,
        );

        // Switch A -> B -> A and launch Enhance_2
        renderCard(propsB);
        tree = renderCard(propsA);
        pressElement(
          findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.notes.vy.enhanceButton'))!,
        );

        // Superseded Enhance_1's onKernelError MUST be suppressed even though scope is back on A
        onKernelError1?.(new Error('stale enhance1 error'));
        expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

        // Active Enhance_2's onKernelError IS allowed
        const liveErr = new Error('live enhance2 error');
        onKernelError2?.(liveErr);
        expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
        expect(runtimeHarness.reportKernelError).toHaveBeenCalledWith(liveErr);

        enhance1.resolve({ ok: false, reason: 'refused' });
        enhance2.resolve({
          ok: true,
          value: { meetingId: MEETING_A, runId: RUN_2, state: 'ready', errorCode: null },
        });
        await flushMicrotasks();
      }

      // 3. Copy-to-Draft onKernelError suppressed after scope switch
      {
        resetHookDriver();
        runtimeHarness.reportKernelError.mockReset();
        actionsMock.enhanceMeetingNotesWithVy.mockResolvedValueOnce({
          ok: true,
          value: { meetingId: MEETING_A, runId: RUN_1, state: 'ready', errorCode: null },
        });
        const copyDeferred = createDeferred<{ ok: false; reason: 'refused' }>();
        let capturedCopyError: ((err: unknown) => void) | undefined;
        actionsMock.copyMeetingVySummaryToDraft.mockImplementationOnce(
          (deps: { onKernelError: (err: unknown) => void }) => {
            capturedCopyError = deps.onKernelError;
            return copyDeferred.promise;
          },
        );

        const propsA = makeBaseProps({ meetingId: MEETING_A });
        let tree = renderCard(propsA);
        pressElement(
          findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.notes.vy.enhanceButton'))!,
        );
        await flushMicrotasks();
        tree = renderCard(propsA);

        pressElement(
          findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.notes.vy.copyButton'))!,
        );

        // Navigate to Meeting B while Copy is in flight
        renderCard(makeBaseProps({ meetingId: MEETING_B }));
        capturedCopyError?.(new Error('late copy error'));
        expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

        copyDeferred.resolve({ ok: false, reason: 'refused' });
        await flushMicrotasks();
      }
    });
  });

  describe('4. Hermes-safe Unicode text hygiene and finite seek guards', () => {
    it('validates seek timestamps strictly via isValidSeekSeconds', () => {
      expect(isValidSeekSeconds(0)).toBe(true);
      expect(isValidSeekSeconds(12.5)).toBe(true);
      expect(isValidSeekSeconds(3600)).toBe(true);
      expect(isValidSeekSeconds(-0.01)).toBe(false);
      expect(isValidSeekSeconds(-1)).toBe(false);
      expect(isValidSeekSeconds(Number.NaN)).toBe(false);
      expect(isValidSeekSeconds(Number.POSITIVE_INFINITY)).toBe(false);
      expect(isValidSeekSeconds(Number.NEGATIVE_INFINITY)).toBe(false);
      expect(isValidSeekSeconds(null)).toBe(false);
      expect(isValidSeekSeconds(undefined)).toBe(false);
      expect(isValidSeekSeconds('75')).toBe(false);
    });

    it('strips control, BiDi, zero-width, tag, and lone-surrogate chars from bookmark snippets, preview headings, and preview lines', async () => {
      const loneHigh = String.fromCharCode(0xd800);
      const loneLow = String.fromCharCode(0xdc00);
      const tagChar = String.fromCodePoint(0xe0041);

      queryHarness.notes = {
        ...makeQueryState<MeetingNotes>(),
        data: {
          meetingId: MEETING_A,
          body: `[01:15] \u202EChốt\u200B giá\u0007 ${loneHigh}hôm nay${tagChar}\n[02:00] \u202E\u200B\u0007${loneLow}`,
          updatedAt: '2026-12-18T08:00:00.000Z',
        },
      };

      const dirtyTemplate: MinutesTemplateCopy = {
        name: 'Chung',
        hash: '0123456789abcdef0123456789abcdef',
        sections: [
          {
            key: 'summary',
            title: `\u202ETóm\u200B tắt\u0007 ${loneHigh}cuộc họp${tagChar}`,
            hint: '',
          },
        ],
      };

      queryHarness.preview = {
        ...makeQueryState<MeetingNotesPreview>(),
        data: makePreview({
          template: 'custom',
          enhanced: {
            sections: [
              {
                key: 'summary',
                lines: [
                  {
                    text: `\u202E[01:15] Chốt\u200B giá\u0007 ${loneHigh}khách hàng${loneLow}`,
                    own: true,
                    seconds: 75,
                  },
                  {
                    text: `\u2066Gửi\uFEFF báo giá\u0008 ${tagChar}thứ Sáu`,
                    own: false,
                    seconds: 90,
                  },
                ],
              },
              {
                key: `\u202EKế\u200B hoạch\u0007${loneLow}`,
                lines: [{ text: 'Theo dõi hợp đồng', own: false, seconds: 105 }],
              },
            ],
          },
        }),
      };

      actionsMock.enhanceMeetingNotesWithVy.mockResolvedValueOnce({
        ok: true,
        value: { meetingId: MEETING_A, runId: RUN_1, state: 'ready', errorCode: null },
      });

      const onSeekTo = vi.fn();
      const props = makeBaseProps({ minutesTemplate: dirtyTemplate, onSeekTo });
      let tree = renderCard(props);

      pressElement(
        findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.notes.vy.enhanceButton'))!,
      );
      await flushMicrotasks();
      tree = renderCard(props);

      const renderedTexts = findAllElements(tree, (el) => el.type === stubComponents.Text).flatMap(
        (el) => collectText(el),
      );
      const joined = renderedTexts.join(' | ');

      expect(joined).toContain('Chốt giá hôm nay');
      expect(joined).toContain('Tóm tắt cuộc họp');
      expect(joined).toContain('Kế hoạch');
      expect(joined).toContain('[01:15] Chốt giá khách hàng');
      expect(joined).toContain('Gửi báo giá thứ Sáu');

      for (const piece of renderedTexts) {
        expect(hasStrippedDisplayChar(piece), `stripped:${JSON.stringify(piece)}`).toBe(false);
        expect(hasLoneSurrogate(piece), `surrogate:${JSON.stringify(piece)}`).toBe(false);
      }

      // Bookmark [02:00] whose snippet was 100% invisible/control chars omits the snippet Text
      const bm2 = findFirstElement(
        tree,
        (el) =>
          el.type === stubComponents.Pressable &&
          el.props['accessibilityLabel'] ===
            t('meetings.detail.notes.seekBookmarkA11y', { time: '[02:00]' }),
        'Bookmark [02:00]',
      );
      expect(collectText(bm2)).toEqual(['[02:00]']);

      // Valid seek calls still work
      pressElement(bm2);
      expect(onSeekTo).toHaveBeenCalledWith(120);
    });

    it('blocks non-finite and negative seek timestamps from rendering seek chips or calling onSeekTo', async () => {
      queryHarness.preview = {
        ...makeQueryState<MeetingNotesPreview>(),
        data: makePreview({
          dropped: Number.NaN,
          enhanced: {
            sections: [
              {
                key: 'summary',
                lines: [
                  { text: 'Âm giây', own: false, seconds: -10 },
                  { text: 'Giây không hợp lệ', own: false, seconds: Number.NaN },
                  { text: 'Vô cực dương', own: false, seconds: Number.POSITIVE_INFINITY },
                  { text: 'Vô cực âm', own: false, seconds: Number.NEGATIVE_INFINITY },
                  { text: 'Hợp lệ 0 giây', own: false, seconds: 0 },
                ],
              },
            ],
          },
        }),
      };

      actionsMock.enhanceMeetingNotesWithVy.mockResolvedValueOnce({
        ok: true,
        value: { meetingId: MEETING_A, runId: RUN_1, state: 'ready', errorCode: null },
      });

      const onSeekTo = vi.fn();
      const props = makeBaseProps({ onSeekTo });
      let tree = renderCard(props);

      pressElement(
        findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.notes.vy.enhanceButton'))!,
      );
      await flushMicrotasks();
      tree = renderCard(props);

      // Only the 00:00 valid line seek chip should be rendered across ALL preview line seek buttons
      const [seekLinePrefix = '', seekLineSuffix = ''] = t('meetings.detail.notes.vy.seekLineA11y', {
        time: '__TIME__',
      }).split('__TIME__');
      const lineSeekButtons = findAllElements(
        tree,
        (el) =>
          el.type === stubComponents.Pressable &&
          typeof el.props['accessibilityLabel'] === 'string' &&
          el.props['accessibilityLabel'].startsWith(seekLinePrefix) &&
          el.props['accessibilityLabel'].endsWith(seekLineSuffix),
      );
      expect(lineSeekButtons).toHaveLength(1);
      expect(lineSeekButtons[0]?.props['accessibilityLabel']).toBe(
        t('meetings.detail.notes.vy.seekLineA11y', { time: '00:00' }),
      );
      pressElement(lineSeekButtons[0]!);
      expect(onSeekTo).toHaveBeenCalledTimes(1);
      expect(onSeekTo).toHaveBeenCalledWith(0);

      // NaN dropped count must not render a dropped notice
      expect(collectText(tree).join(' ')).not.toContain('NaN');
    });
  });

  describe('5. alert a11y wrappers across all 5 error/feedback banners', () => {
    it('wraps notesQuery error banner in accessibilityRole="alert" + accessibilityLiveRegion="polite"', () => {
      queryHarness.notes = {
        ...makeQueryState<MeetingNotes>(),
        isError: true,
        error: makeReasonError('refused'),
      };
      const tree = renderCard(makeBaseProps());
      const alerts = findAlertViews(tree);
      expect(alerts).toHaveLength(1);
      expect(findAllElements(alerts[0], (el) => el.type === stubComponents.Banner)).toHaveLength(1);
    });

    it('wraps saveFeedback, summaryStatusQuery error, vyFeedback, and previewQuery error banners in alert live regions', async () => {
      // 1) saveFeedback + summaryStatusQuery error
      queryHarness.summaryStatus = {
        ...makeQueryState<MeetingSummaryStatus>(),
        isError: true,
        error: makeReasonError('rate-limited', { retryAfterSeconds: 30 }),
      };
      const props1 = makeBaseProps();
      let tree = renderCard(props1);
      changeText(
        findFirstElement(tree, (el) => el.type === stubComponents.TextInput, 'TextInput'),
        'Cập nhật ghi chú lỗi',
      );
      tree = renderCard(props1);
      actionsMock.saveMeetingNotes.mockResolvedValueOnce({ ok: false, reason: 'refused' });
      pressElement(
        findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.notes.saveButton'))!,
      );
      await flushMicrotasks();
      tree = renderCard(props1);

      const alerts1 = findAlertViews(tree);
      expect(alerts1).toHaveLength(2);
      for (const alert of alerts1) {
        expect(findAllElements(alert, (el) => el.type === stubComponents.Banner)).toHaveLength(1);
      }

      // 2) vyFeedback + previewQuery error (static tainted warn banner is NOT an alert)
      resetHookDriver();
      queryHarness.summaryStatus = {
        ...makeQueryState<MeetingSummaryStatus>(),
        data: { meetingId: MEETING_A, enabled: true, reason: null },
      };
      queryHarness.preview = {
        ...makeQueryState<MeetingNotesPreview>(),
        isError: true,
        error: makeReasonError('refused'),
      };
      actionsMock.enhanceMeetingNotesWithVy.mockResolvedValueOnce({
        ok: true,
        value: { meetingId: MEETING_A, runId: RUN_1, state: 'ready', errorCode: null },
      });

      const props2 = makeBaseProps();
      tree = renderCard(props2);
      pressElement(
        findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.notes.vy.enhanceButton'))!,
      );
      await flushMicrotasks();
      tree = renderCard(props2);

      // previewQuery error banner is wrapped in 1 alert (tainted disclaimer banner is outside alert)
      const previewAlerts = findAlertViews(tree);
      expect(previewAlerts).toHaveLength(1);
      expect(collectText(previewAlerts[0]).join(' ')).not.toContain(
        t('meetings.detail.notes.vy.taintedBanner'),
      );

      // Trigger vyFeedback via failed enhance
      resetHookDriver();
      queryHarness.summaryStatus = {
        ...makeQueryState<MeetingSummaryStatus>(),
        data: { meetingId: MEETING_A, enabled: true, reason: null },
      };
      actionsMock.enhanceMeetingNotesWithVy.mockResolvedValueOnce({
        ok: false,
        reason: 'summary-busy',
        retryAfterSeconds: 20,
      });
      const props3 = makeBaseProps();
      tree = renderCard(props3);
      pressElement(
        findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.notes.vy.enhanceButton'))!,
      );
      await flushMicrotasks();
      tree = renderCard(props3);

      const vyAlerts = findAlertViews(tree);
      expect(vyAlerts).toHaveLength(1);
      expect(collectText(vyAlerts[0]).join(' ')).toContain('20');
    });
  });

  describe('6. aiEnabled={false} core functionality & Hermes/Wave-96 static guardrails', () => {
    it('keeps core rough notes editing, sanitized bookmarks, seek, and error alert working with aiEnabled={false}', async () => {
      queryHarness.notes = {
        ...makeQueryState<MeetingNotes>(),
        data: {
          meetingId: MEETING_A,
          body: '[00:45] \u202EĐiểm\u200B chốt ngân sách',
          updatedAt: '2026-12-18T08:00:00.000Z',
        },
      };
      actionsMock.saveMeetingNotes.mockResolvedValueOnce({
        ok: true,
        value: { meetingId: MEETING_A, saved: true, updatedAt: '2026-12-18T08:05:00.000Z' },
      });

      const onSeekTo = vi.fn();
      const props = makeBaseProps({ aiEnabled: false, onSeekTo });
      let tree = renderCard(props);

      expect(collectText(tree).join(' ')).toContain('Điểm chốt ngân sách');
      const bm = findFirstElement(
        tree,
        (el) =>
          el.type === stubComponents.Pressable &&
          el.props['accessibilityLabel'] ===
            t('meetings.detail.notes.seekBookmarkA11y', { time: '[00:45]' }),
        'Bookmark [00:45]',
      );
      pressElement(bm);
      expect(onSeekTo).toHaveBeenCalledWith(45);

      changeText(
        findFirstElement(tree, (el) => el.type === stubComponents.TextInput, 'TextInput'),
        '[00:45] Điểm chốt ngân sách Q2',
      );
      tree = renderCard(props);
      pressElement(
        findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.notes.saveButton'))!,
      );
      await flushMicrotasks();
      tree = renderCard(props);

      expect(actionsMock.saveMeetingNotes).toHaveBeenCalledTimes(1);
      expect(findAlertViews(tree)).toHaveLength(1);
      expect(actionsMock.enhanceMeetingNotesWithVy).not.toHaveBeenCalled();
    });

    it('enforces Hermes-safe regex ban, strict binding markers, alert wrapper count, and Vy boundaries on MeetingNotesCard.tsx', () => {
      const src = readFileSync(
        join(MOBILE_ROOT, 'src/screens/meetings/MeetingNotesCard.tsx'),
        'utf8',
      );
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
      expect(src).not.toContain('@ludy/kernel-contract');
      expect(src).not.toMatch(/[\u2014\u2013]/);
      expect(src).not.toMatch(/\\p\{/);
      expect(src).not.toMatch(/\\P\{/);
      expect(src).not.toContain('(?<=');
      expect(src).not.toContain('(?<!');
      expect(src).not.toMatch(/Hỏi (Ly|Uy|Dy|My|Ty)/);
      expect(src).not.toContain('bound === null || bound === userId');
      expect(src).toContain("from './hermes-unicode.ts'");
      expect(src).toContain('export function isStrictlyBoundNotesUser(');
      expect(src).toContain('export function isValidSeekSeconds(');
      expect(src).toContain('purgeCardQueries(');
      expect(src).toContain('removeQueries(');

      const alertMatches = src.match(/accessibilityRole="alert"\s+accessibilityLiveRegion="polite"/g);
      expect(alertMatches).toHaveLength(5);
    });
  });
});
