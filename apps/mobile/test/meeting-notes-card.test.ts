// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral, pure-helper, and regression tests for Mobile MeetingNotesCard (#10276):
// 1. Complete session.subscribe and scope-change teardown wipe (strict isStrictlyBoundNotesUser fail-closed binding, #11415).
// 2. Monotonic sequence action lock (actionSeqRef + activeActionIdRef) across Save, Reload, Retries, Enhance, and Copy-to-Draft.
// 3. Guarded onCopiedToDraft() refresh so server copy always dismisses enhanceRunId and surfaces a warn banner on refresh failure.
// 4. Query error recovery, locked retries, stale-session banner suppression, and fail-closed gating across all 3 queries.
// 5. Stale preview invalidation on rough-notes edit, preview error Retry button, busy-disabled Dismiss, aiEnabled={false}, and source hygiene.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { MeetingActionFailureReason } from '../src/screens/meetings/actions.ts';
import type {
  MeetingNotes,
  MeetingNotesPreview,
  MeetingSummaryStatus,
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
  retryAfterSeconds: number | null = null,
): MockQueryError {
  return Object.assign(new Error(reason), { reason, retryAfterSeconds });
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
  isFailClosedNotesQueryReason,
  isStaleSessionQueryError,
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

function findBannersByTone(
  node: ReactNode,
  tone: 'info' | 'warn' | 'danger',
): Array<ReactElement<Record<string, unknown>>> {
  return findAllElements(
    node,
    (el) => el.type === stubComponents.Banner && el.props['tone'] === tone,
  );
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

describe('MeetingNotesCard (#10276)', () => {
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

  describe('pure classification helpers', () => {
    it('classifies internal stale-session query sentinel strictly', () => {
      expect(isStaleSessionQueryError(new Error('stale-session'))).toBe(true);
      expect(
        isStaleSessionQueryError(Object.assign(new Error('stale-session'), { reason: 'refused' as const })),
      ).toBe(false);
      expect(isStaleSessionQueryError(makeReasonError('refused'))).toBe(false);
      expect(isStaleSessionQueryError(null)).toBe(false);
      expect(isStaleSessionQueryError(undefined)).toBe(false);
    });

    it('classifies fail-closed query reasons strictly', () => {
      expect(isFailClosedNotesQueryReason('auth')).toBe(true);
      expect(isFailClosedNotesQueryReason('module-disabled')).toBe(true);
      expect(isFailClosedNotesQueryReason('not-found')).toBe(true);
      expect(isFailClosedNotesQueryReason('refused')).toBe(false);
      expect(isFailClosedNotesQueryReason('rate-limited')).toBe(false);
      expect(isFailClosedNotesQueryReason('summary-busy')).toBe(false);
      expect(isFailClosedNotesQueryReason(null)).toBe(false);
      expect(isFailClosedNotesQueryReason(undefined)).toBe(false);
    });
  });

  describe('1. complete session teardown wipe & boundUserId compatibility', () => {
    it('wipes draft, feedback, enhanceRunId, staleConflict, busy states, and in-flight action tokens across all session invalidation modes', async () => {
      const scenarios: Array<{ name: string; invalidate: () => void }> = [
        {
          name: 'signed-out',
          invalidate: () => {
            runtimeHarness.sessionState = { status: 'signed-out', notice: null };
          },
        },
        {
          name: 'locked',
          invalidate: () => {
            runtimeHarness.sessionState = { status: 'locked', serverUrl: SERVER_URL };
          },
        },
        {
          name: 'read-only',
          invalidate: () => {
            runtimeHarness.sessionState = {
              status: 'active',
              serverUrl: SERVER_URL,
              orgSlug: ORG_ALPHA,
              readOnly: true,
            };
          },
        },
        {
          name: 'org switch',
          invalidate: () => {
            runtimeHarness.sessionState = {
              status: 'active',
              serverUrl: SERVER_URL,
              orgSlug: ORG_BETA,
            };
          },
        },
        {
          name: 'server switch',
          invalidate: () => {
            runtimeHarness.sessionState = {
              status: 'active',
              serverUrl: 'https://other.example.test',
              orgSlug: ORG_ALPHA,
            };
          },
        },
        {
          name: 'user switch',
          invalidate: () => {
            runtimeHarness.boundUserId = USER_B;
          },
        },
        {
          name: 'epoch bump',
          invalidate: () => {
            runtimeHarness.epoch += 1;
          },
        },
      ];

      for (const scenario of scenarios) {
        // Phase A: wipe draft, staleConflict, saveFeedback, and busy reloadingNotes + in-flight token
        resetHookDriver();
        runtimeHarness.epoch = 1;
        runtimeHarness.sessionState = {
          status: 'active',
          serverUrl: SERVER_URL,
          orgSlug: ORG_ALPHA,
        };
        runtimeHarness.boundUserId = USER_A;
        runtimeHarness.listeners.clear();
        queryHarness.setQueryData.mockReset();

        const propsA = makeBaseProps();
        let tree = renderCard(propsA);

        const input = findFirstElement(tree, (el) => el.type === stubComponents.TextInput, 'TextInput');
        changeText(input, 'Ghi chú bí mật chưa lưu');
        tree = renderCard(propsA);

        actionsMock.saveMeetingNotes.mockResolvedValueOnce({
          ok: false,
          reason: 'notes-stale',
        });
        const saveBtn = findButtonByLabel(
          tree,
          stubComponents.SecondaryButton,
          t('meetings.detail.notes.saveButton'),
        );
        expect(saveBtn, `${scenario.name}:save`).toBeDefined();
        pressElement(saveBtn!);
        await flushMicrotasks();
        tree = renderCard(propsA);
        expect(collectText(tree), `${scenario.name}:stale`).toContain(
          t('meetings.detail.notes.error.stale'),
        );

        const reloadDeferred = createDeferred<{
          isError: boolean;
          data: MeetingNotes | undefined;
          error: MockQueryError | null;
        }>();
        queryHarness.notes.refetch.mockReturnValueOnce(reloadDeferred.promise);
        const reloadBtn = findButtonByLabel(
          tree,
          stubComponents.SecondaryButton,
          t('meetings.detail.notes.reloadLatest'),
        );
        expect(reloadBtn, `${scenario.name}:reload`).toBeDefined();
        pressElement(reloadBtn!);
        tree = renderCard(propsA);
        expect(
          findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.notes.reloadLatest'))
            ?.props['busy'],
          `${scenario.name}:reloadBusy`,
        ).toBe(true);

        scenario.invalidate();
        runtimeHarness.emitSessionChange();
        tree = renderCard(propsA);

        const afterInput = findFirstElement(
          tree,
          (el) => el.type === stubComponents.TextInput,
          'TextInput after wipe',
        );
        expect(afterInput.props['value'], `${scenario.name}:draftWiped`).toBe(
          queryHarness.notes.data?.body,
        );
        expect(collectText(tree), `${scenario.name}:noDraftText`).not.toContain(
          'Ghi chú bí mật chưa lưu',
        );
        expect(collectText(tree), `${scenario.name}:noSaveFeedback`).not.toContain(
          t('meetings.detail.notes.error.stale'),
        );
        expect(
          findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.notes.reloadLatest')),
          `${scenario.name}:noStaleConflict`,
        ).toBeUndefined();

        reloadDeferred.resolve({
          isError: true,
          data: undefined,
          error: makeReasonError('refused'),
        });
        await flushMicrotasks();
        tree = renderCard(propsA);
        expect(findBannersByTone(tree, 'danger'), `${scenario.name}:noLateReloadError`).toHaveLength(0);

        // Phase B: wipe enhanceRunId, vyFeedback, and busy copyingPreview + in-flight token
        resetHookDriver();
        runtimeHarness.epoch = 1;
        runtimeHarness.sessionState = {
          status: 'active',
          serverUrl: SERVER_URL,
          orgSlug: ORG_ALPHA,
        };
        runtimeHarness.boundUserId = USER_A;
        runtimeHarness.listeners.clear();

        const onCopiedToDraft = vi.fn(async () => ({ results: {} }));
        const propsB = makeBaseProps({ onCopiedToDraft });
        tree = renderCard(propsB);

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
        tree = renderCard(propsB);
        expect(collectText(tree), `${scenario.name}:previewOpen`).toContain(
          t('meetings.detail.notes.vy.previewHeading'),
        );

        // Populate vyFeedback while keeping enhanceRunId open, then invalidate immediately
        actionsMock.copyMeetingVySummaryToDraft.mockResolvedValueOnce({
          ok: false,
          reason: 'draft-exists',
        });
        pressElement(
          findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.notes.vy.copyButton'))!,
        );
        await flushMicrotasks();
        tree = renderCard(propsB);
        expect(collectText(tree), `${scenario.name}:vyFeedbackSet`).toContain(
          t('meetings.detail.notes.vy.draftExistsWarn'),
        );

        scenario.invalidate();
        runtimeHarness.emitSessionChange();
        tree = renderCard(propsB);

        expect(collectText(tree), `${scenario.name}:previewWiped`).not.toContain(
          t('meetings.detail.notes.vy.previewHeading'),
        );
        expect(collectText(tree), `${scenario.name}:vyFeedbackWiped`).not.toContain(
          t('meetings.detail.notes.vy.draftExistsWarn'),
        );

        // Phase C: wipe in-flight copyingPreview busy flag and invalidate action token
        resetHookDriver();
        runtimeHarness.epoch = 1;
        runtimeHarness.sessionState = {
          status: 'active',
          serverUrl: SERVER_URL,
          orgSlug: ORG_ALPHA,
        };
        runtimeHarness.boundUserId = USER_A;
        runtimeHarness.listeners.clear();

        const onCopiedToDraftC = vi.fn(async () => ({ results: {} }));
        const propsC = makeBaseProps({ onCopiedToDraft: onCopiedToDraftC });
        tree = renderCard(propsC);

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
        tree = renderCard(propsC);

        const copyDeferred = createDeferred<{
          ok: true;
          value: { meetingId: string; decisions: number; items: number; dropped: number };
        }>();
        actionsMock.copyMeetingVySummaryToDraft.mockReturnValueOnce(copyDeferred.promise);
        pressElement(
          findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.notes.vy.copyButton'))!,
        );
        tree = renderCard(propsC);
        expect(
          findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.notes.vy.copying'))
            ?.props['busy'],
          `${scenario.name}:copyBusy`,
        ).toBe(true);

        scenario.invalidate();
        runtimeHarness.emitSessionChange();
        tree = renderCard(propsC);

        expect(
          findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.notes.vy.copying')),
          `${scenario.name}:copyBusyWiped`,
        ).toBeUndefined();

        copyDeferred.resolve({
          ok: true,
          value: { meetingId: MEETING_A, decisions: 1, items: 1, dropped: 0 },
        });
        await flushMicrotasks();
        tree = renderCard(propsC);
        expect(onCopiedToDraftC, `${scenario.name}:noLateCopyRefresh`).not.toHaveBeenCalled();
        expect(findBannersByTone(tree, 'info'), `${scenario.name}:noLateCopyBanner`).toHaveLength(0);
      }
    });

    it('fails closed when boundUserId is null by wiping active edits, purging queries, and rejecting queryFn (#11415)', async () => {
      const props = makeBaseProps();
      let tree = renderCard(props);

      const input = findFirstElement(tree, (el) => el.type === stubComponents.TextInput, 'TextInput');
      changeText(input, 'Ghi chú riêng phải xóa khi boundUserId là null');
      tree = renderCard(props);
      expect(
        findFirstElement(tree, (el) => el.type === stubComponents.TextInput, 'TextInput').props['value'],
      ).toBe('Ghi chú riêng phải xóa khi boundUserId là null');

      queryHarness.removeQueries.mockClear();
      runtimeHarness.boundUserId = null;
      runtimeHarness.emitSessionChange();
      tree = renderCard(props);

      const afterInput = findFirstElement(tree, (el) => el.type === stubComponents.TextInput, 'TextInput');
      expect(afterInput.props['value']).toBe(queryHarness.notes.data?.body);
      expect(collectText(tree)).not.toContain('Ghi chú riêng phải xóa khi boundUserId là null');
      expect(queryHarness.removeQueries).toHaveBeenCalledWith({
        queryKey: ['meetings', 'notes', SERVER_URL, ORG_ALPHA, USER_A, MEETING_A],
        exact: true,
      });
      expect(queryHarness.removeQueries).toHaveBeenCalledWith({
        queryKey: ['meetings', 'summary-status', SERVER_URL, ORG_ALPHA, USER_A, MEETING_A],
        exact: true,
      });
      expect(queryHarness.removeQueries).toHaveBeenCalledWith({
        queryKey: ['meetings', 'notes-enhance-preview', SERVER_URL, ORG_ALPHA, USER_A, MEETING_A],
      });

      const registered = queryHarness.registered.get('notes');
      expect(registered).toBeDefined();
      expect(registered?.enabled).toBe(false);
      await expect(
        registered!.queryFn({ signal: new AbortController().signal }),
      ).rejects.toThrow('stale-session');
      expect(actionsMock.loadMeetingNotes).not.toHaveBeenCalled();
    });

    it('invalidates in-flight action tokens on unmount so late completions do not write cache or callbacks', async () => {
      const saveDeferred = createDeferred<
        { ok: true; value: { meetingId: string; saved: boolean; updatedAt: string | null } } | { ok: false; reason: MeetingActionFailureReason }
      >();
      actionsMock.saveMeetingNotes.mockReturnValueOnce(saveDeferred.promise);

      const props = makeBaseProps();
      let tree = renderCard(props);
      const input = findFirstElement(tree, (el) => el.type === stubComponents.TextInput, 'TextInput');
      changeText(input, 'Bản nháp trước khi unmount');
      tree = renderCard(props);

      const saveBtn = findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.notes.saveButton'),
      );
      pressElement(saveBtn!);
      unmountDriver();

      saveDeferred.resolve({
        ok: true,
        value: { meetingId: MEETING_A, saved: true, updatedAt: '2026-12-18T09:00:00.000Z' },
      });
      await flushMicrotasks();

      expect(queryHarness.setQueryData).not.toHaveBeenCalled();
      expect(props.onScopeRevoked).not.toHaveBeenCalled();
    });
  });

  describe('2. monotonic sequence action lock across A->B->A and double taps', () => {
    it('prevents an older A->B->A Save finally from clearing the lock or busy flag of a newer Save on A', async () => {
      const save1Deferred = createDeferred<
        { ok: true; value: { meetingId: string; saved: boolean; updatedAt: string | null } }
      >();
      const save2Deferred = createDeferred<
        { ok: true; value: { meetingId: string; saved: boolean; updatedAt: string | null } }
      >();
      actionsMock.saveMeetingNotes
        .mockReturnValueOnce(save1Deferred.promise)
        .mockReturnValueOnce(save2Deferred.promise);

      const propsA = makeBaseProps({ meetingId: MEETING_A });
      const propsB = makeBaseProps({ meetingId: MEETING_B });

      // Start Save_1 on Meeting A
      let tree = renderCard(propsA);
      changeText(
        findFirstElement(tree, (el) => el.type === stubComponents.TextInput, 'TextInput A1'),
        'Ghi chú cũ trên A',
      );
      tree = renderCard(propsA);
      pressElement(
        findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.notes.saveButton'))!,
      );
      tree = renderCard(propsA);
      expect(actionsMock.saveMeetingNotes).toHaveBeenCalledTimes(1);

      // Navigate A -> B -> A
      renderCard(propsB);
      tree = renderCard(propsA);

      // Start Save_2 on Meeting A
      changeText(
        findFirstElement(tree, (el) => el.type === stubComponents.TextInput, 'TextInput A2'),
        'Ghi chú mới trên A',
      );
      tree = renderCard(propsA);
      pressElement(
        findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.notes.saveButton'))!,
      );
      tree = renderCard(propsA);
      expect(actionsMock.saveMeetingNotes).toHaveBeenCalledTimes(2);
      expect(
        findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.notes.saving'))?.props[
          'busy'
        ],
      ).toBe(true);

      // Resolve older Save_1 while Save_2 is still in flight
      save1Deferred.resolve({
        ok: true,
        value: { meetingId: MEETING_A, saved: true, updatedAt: '2026-12-18T08:01:00.000Z' },
      });
      await flushMicrotasks();
      tree = renderCard(propsA);

      // Save_2 MUST still be busy and locked, and Save_1 must not clobber cache or feedback
      expect(queryHarness.setQueryData).not.toHaveBeenCalled();
      expect(collectText(tree)).not.toContain(t('meetings.detail.notes.savedSuccess'));
      const savingBtn = findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.notes.saving'),
      );
      expect(savingBtn).toBeDefined();
      expect(savingBtn?.props['busy']).toBe(true);

      // A third tap while Save_2 is still locked must be ignored synchronously
      pressElement(savingBtn!);
      expect(actionsMock.saveMeetingNotes).toHaveBeenCalledTimes(2);

      // Now resolve Save_2 -> updates cache, feedback, and releases busy lock
      save2Deferred.resolve({
        ok: true,
        value: { meetingId: MEETING_A, saved: true, updatedAt: '2026-12-18T08:02:00.000Z' },
      });
      await flushMicrotasks();
      tree = renderCard(propsA);

      expect(queryHarness.setQueryData).toHaveBeenCalledTimes(1);
      expect(queryHarness.setQueryData).toHaveBeenCalledWith(
        ['meetings', 'notes', SERVER_URL, ORG_ALPHA, USER_A, MEETING_A],
        {
          meetingId: MEETING_A,
          body: 'Ghi chú mới trên A',
          updatedAt: '2026-12-18T08:02:00.000Z',
        },
      );
      expect(collectText(tree)).toContain(t('meetings.detail.notes.savedSuccess'));
      expect(
        findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.notes.saving')),
      ).toBeUndefined();
    });

    it('prevents an older A->B->A Enhance finally from unlocking a newer Enhance or showing a stale runId', async () => {
      const enhance1 = createDeferred<
        { ok: true; value: { meetingId: string; runId: string; state: 'ready'; errorCode: null } }
      >();
      const enhance2 = createDeferred<
        { ok: true; value: { meetingId: string; runId: string; state: 'ready'; errorCode: null } }
      >();
      actionsMock.enhanceMeetingNotesWithVy
        .mockReturnValueOnce(enhance1.promise)
        .mockReturnValueOnce(enhance2.promise);

      const propsA = makeBaseProps({ meetingId: MEETING_A });
      const propsB = makeBaseProps({ meetingId: MEETING_B });

      let tree = renderCard(propsA);
      pressElement(
        findButtonByLabel(
          tree,
          stubComponents.PrimaryButton,
          t('meetings.detail.notes.vy.enhanceButton'),
        )!,
      );
      tree = renderCard(propsA);

      // A -> B -> A
      renderCard(propsB);
      tree = renderCard(propsA);

      pressElement(
        findButtonByLabel(
          tree,
          stubComponents.PrimaryButton,
          t('meetings.detail.notes.vy.enhanceButton'),
        )!,
      );
      tree = renderCard(propsA);
      expect(actionsMock.enhanceMeetingNotesWithVy).toHaveBeenCalledTimes(2);

      // Older Enhance_1 finishes -> must not set RUN_1 and must not unlock Enhance_2
      enhance1.resolve({
        ok: true,
        value: { meetingId: MEETING_A, runId: RUN_1, state: 'ready', errorCode: null },
      });
      await flushMicrotasks();
      tree = renderCard(propsA);

      expect(collectText(tree)).not.toContain(t('meetings.detail.notes.vy.previewHeading'));
      const enhancingBtn = findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        t('meetings.detail.notes.vy.enhancing'),
      );
      expect(enhancingBtn?.props['busy']).toBe(true);

      // Newer Enhance_2 finishes -> sets RUN_2 and unlocks
      enhance2.resolve({
        ok: true,
        value: { meetingId: MEETING_A, runId: RUN_2, state: 'ready', errorCode: null },
      });
      await flushMicrotasks();
      tree = renderCard(propsA);

      expect(collectText(tree)).toContain(t('meetings.detail.notes.vy.previewHeading'));
      expect(queryHarness.registered.get('notes-enhance-preview')?.queryKey[6]).toBe(RUN_2);
    });

    it('blocks synchronous double-tap on Save before React re-renders', async () => {
      const deferred = createDeferred<
        { ok: true; value: { meetingId: string; saved: boolean; updatedAt: string | null } }
      >();
      actionsMock.saveMeetingNotes.mockReturnValueOnce(deferred.promise);

      const props = makeBaseProps();
      let tree = renderCard(props);
      changeText(
        findFirstElement(tree, (el) => el.type === stubComponents.TextInput, 'TextInput'),
        'Nội dung mới',
      );
      tree = renderCard(props);

      const saveBtn = findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.notes.saveButton'),
      )!;
      pressElement(saveBtn);
      pressElement(saveBtn);
      expect(actionsMock.saveMeetingNotes).toHaveBeenCalledTimes(1);

      deferred.resolve({
        ok: true,
        value: { meetingId: MEETING_A, saved: true, updatedAt: '2026-12-18T08:05:00.000Z' },
      });
      await flushMicrotasks();
    });

    it('gates onKernelError behind tenant/session epoch across queries and mutations', async () => {
      const saveDeferred = createDeferred<{ ok: false; reason: 'refused' }>();
      let capturedOnKernelError: ((err: unknown) => void) | undefined;
      actionsMock.saveMeetingNotes.mockImplementationOnce((deps: { onKernelError: (err: unknown) => void }) => {
        capturedOnKernelError = deps.onKernelError;
        return saveDeferred.promise;
      });

      const props = makeBaseProps();
      let tree = renderCard(props);
      changeText(
        findFirstElement(tree, (el) => el.type === stubComponents.TextInput, 'TextInput'),
        'Thử lỗi kernel',
      );
      tree = renderCard(props);
      pressElement(
        findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.notes.saveButton'))!,
      );

      // Bump epoch before kernel error fires -> must NOT report stale error to new session
      runtimeHarness.epoch += 1;
      capturedOnKernelError?.(new Error('401 stale'));
      expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

      saveDeferred.resolve({ ok: false, reason: 'refused' });
      await flushMicrotasks();
    });
  });

  describe('3. guarded onCopiedToDraft() refresh', () => {
    it('dismisses enhanceRunId and shows warn banner without unhandled rejection when onCopiedToDraft throws', async () => {
      const onCopiedToDraft = vi.fn(async () => {
        throw new Error('transient refresh error');
      });
      actionsMock.enhanceMeetingNotesWithVy.mockResolvedValueOnce({
        ok: true,
        value: { meetingId: MEETING_A, runId: RUN_1, state: 'ready', errorCode: null },
      });
      actionsMock.copyMeetingVySummaryToDraft.mockResolvedValueOnce({
        ok: true,
        value: { meetingId: MEETING_A, decisions: 1, items: 1, dropped: 0 },
      });

      const props = makeBaseProps({ onCopiedToDraft });
      let tree = renderCard(props);

      pressElement(
        findButtonByLabel(
          tree,
          stubComponents.PrimaryButton,
          t('meetings.detail.notes.vy.enhanceButton'),
        )!,
      );
      await flushMicrotasks();
      tree = renderCard(props);
      expect(collectText(tree)).toContain(t('meetings.detail.notes.vy.previewHeading'));

      pressElement(
        findButtonByLabel(
          tree,
          stubComponents.PrimaryButton,
          t('meetings.detail.notes.vy.copyButton'),
        )!,
      );
      await flushMicrotasks();
      tree = renderCard(props);

      expect(onCopiedToDraft).toHaveBeenCalledTimes(1);
      expect(collectText(tree)).not.toContain(t('meetings.detail.notes.vy.previewHeading'));
      const warnBanners = findBannersByTone(tree, 'warn');
      expect(warnBanners).toHaveLength(1);
      const warnText = collectText(warnBanners[0]).join(' ');
      expect(warnText).toContain(t('meetings.detail.notes.vy.copiedSuccess'));
      expect(warnText).toContain(t('meetings.detail.loadError'));
    });

    it('dismisses enhanceRunId and shows warn banner when onCopiedToDraft resolves to null (failed parent refetch)', async () => {
      const onCopiedToDraft = vi.fn(async () => null);
      actionsMock.enhanceMeetingNotesWithVy.mockResolvedValueOnce({
        ok: true,
        value: { meetingId: MEETING_A, runId: RUN_1, state: 'ready', errorCode: null },
      });
      actionsMock.copyMeetingVySummaryToDraft.mockResolvedValueOnce({
        ok: true,
        value: { meetingId: MEETING_A, decisions: 1, items: 1, dropped: 0 },
      });

      const props = makeBaseProps({ onCopiedToDraft });
      let tree = renderCard(props);

      pressElement(
        findButtonByLabel(
          tree,
          stubComponents.PrimaryButton,
          t('meetings.detail.notes.vy.enhanceButton'),
        )!,
      );
      await flushMicrotasks();
      tree = renderCard(props);

      pressElement(
        findButtonByLabel(
          tree,
          stubComponents.PrimaryButton,
          t('meetings.detail.notes.vy.copyButton'),
        )!,
      );
      await flushMicrotasks();
      tree = renderCard(props);

      expect(collectText(tree)).not.toContain(t('meetings.detail.notes.vy.previewHeading'));
      const warnBanners = findBannersByTone(tree, 'warn');
      expect(warnBanners).toHaveLength(1);
      expect(collectText(warnBanners[0]).join(' ')).toContain(t('meetings.detail.loadError'));
    });

    it('shows info copiedSuccess banner when onCopiedToDraft succeeds normally', async () => {
      const onCopiedToDraft = vi.fn(async () => ({ results: {} }));
      actionsMock.enhanceMeetingNotesWithVy.mockResolvedValueOnce({
        ok: true,
        value: { meetingId: MEETING_A, runId: RUN_1, state: 'ready', errorCode: null },
      });
      actionsMock.copyMeetingVySummaryToDraft.mockResolvedValueOnce({
        ok: true,
        value: { meetingId: MEETING_A, decisions: 1, items: 1, dropped: 0 },
      });

      const props = makeBaseProps({ onCopiedToDraft });
      let tree = renderCard(props);

      pressElement(
        findButtonByLabel(
          tree,
          stubComponents.PrimaryButton,
          t('meetings.detail.notes.vy.enhanceButton'),
        )!,
      );
      await flushMicrotasks();
      tree = renderCard(props);

      pressElement(
        findButtonByLabel(
          tree,
          stubComponents.PrimaryButton,
          t('meetings.detail.notes.vy.copyButton'),
        )!,
      );
      await flushMicrotasks();
      tree = renderCard(props);

      expect(collectText(tree)).not.toContain(t('meetings.detail.notes.vy.previewHeading'));
      const infoBanners = findBannersByTone(tree, 'info');
      expect(infoBanners).toHaveLength(1);
      expect(collectText(infoBanners[0]).join(' ')).toContain(
        t('meetings.detail.notes.vy.copiedSuccess'),
      );
    });
  });

  describe('4. query error recovery, locked retries, stale-session suppression, and fail-closed gating', () => {
    it('surfaces danger banner + locked Retry on summaryStatusQuery.isError and prevents duplicate taps or stale-session retries', async () => {
      queryHarness.summaryStatus = {
        data: undefined,
        isPending: false,
        isFetching: false,
        isError: true,
        error: makeReasonError('rate-limited', 45),
        refetch: vi.fn(),
      };
      const refetchDeferred = createDeferred<{
        isError: boolean;
        data: MeetingSummaryStatus | undefined;
        error: MockQueryError | null;
      }>();
      queryHarness.summaryStatus.refetch.mockReturnValueOnce(refetchDeferred.promise);

      const props = makeBaseProps();
      let tree = renderCard(props);

      // Danger banner with rate-limit countdown + Retry button rendered
      const dangerBanners = findBannersByTone(tree, 'danger');
      expect(dangerBanners).toHaveLength(1);
      expect(collectText(dangerBanners[0]).join(' ')).toContain('45');

      const retryBtn = findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.notes.retry'),
      );
      expect(retryBtn).toBeDefined();

      // Synchronous double tap calls refetch only once
      pressElement(retryBtn!);
      pressElement(retryBtn!);
      expect(queryHarness.summaryStatus.refetch).toHaveBeenCalledTimes(1);

      tree = renderCard(props);
      expect(
        findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.notes.retry'))
          ?.props['busy'],
      ).toBe(true);

      refetchDeferred.resolve({
        isError: false,
        data: { meetingId: MEETING_A, enabled: true, reason: null },
        error: null,
      });
      await flushMicrotasks();
      tree = renderCard(props);

      // When session is invalid, Retry refuses to fire
      runtimeHarness.sessionState = { status: 'locked', serverUrl: SERVER_URL };
      const retryAfterUnlock = findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.notes.retry'),
      );
      expect(retryAfterUnlock).toBeDefined();
      pressElement(retryAfterUnlock!);
      expect(queryHarness.summaryStatus.refetch).toHaveBeenCalledTimes(1);
    });

    it('locks notesQuery Retry behind monotonic action lock and session check', async () => {
      const refetchDeferred = createDeferred<{
        isError: boolean;
        data: MeetingNotes | undefined;
        error: MockQueryError | null;
      }>();
      queryHarness.notes = {
        data: undefined,
        isPending: false,
        isFetching: false,
        isError: true,
        error: makeReasonError('refused'),
        refetch: vi.fn().mockReturnValueOnce(refetchDeferred.promise),
      };

      const props = makeBaseProps();
      let tree = renderCard(props);

      const retryBtn = findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.notes.retry'),
      );
      expect(retryBtn).toBeDefined();
      pressElement(retryBtn!);
      pressElement(retryBtn!);
      expect(queryHarness.notes.refetch).toHaveBeenCalledTimes(1);

      tree = renderCard(props);
      expect(
        findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.notes.retry'))
          ?.props['busy'],
      ).toBe(true);

      refetchDeferred.resolve({ isError: false, data: undefined, error: null });
      await flushMicrotasks();
      tree = renderCard(props);

      // Invalid session blocks retry
      runtimeHarness.boundUserId = USER_B;
      pressElement(
        findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.notes.retry'))!,
      );
      expect(queryHarness.notes.refetch).toHaveBeenCalledTimes(1);
    });

    it('suppresses spurious red error banners on stale-session across notesQuery, summaryStatusQuery, and previewQuery', async () => {
      // 1. notesQuery stale-session
      queryHarness.notes = {
        ...makeQueryState<MeetingNotes>(),
        isError: true,
        error: new Error('stale-session'),
      };
      let tree = renderCard(makeBaseProps());
      expect(findBannersByTone(tree, 'danger')).toHaveLength(0);
      expect(findAllElements(tree, (el) => el.type === stubComponents.TextInput)).toHaveLength(0);

      // 2. summaryStatusQuery stale-session
      resetHookDriver();
      queryHarness.notes = {
        ...makeQueryState<MeetingNotes>(),
        data: { meetingId: MEETING_A, body: 'Ghi chú', updatedAt: '2026-12-18T08:00:00.000Z' },
      };
      queryHarness.summaryStatus = {
        ...makeQueryState<MeetingSummaryStatus>(),
        isError: true,
        error: new Error('stale-session'),
      };
      tree = renderCard(makeBaseProps());
      expect(findBannersByTone(tree, 'danger')).toHaveLength(0);
      expect(
        findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.notes.vy.enhanceButton')),
      ).toBeUndefined();

      // 3. previewQuery stale-session
      resetHookDriver();
      queryHarness.summaryStatus = {
        ...makeQueryState<MeetingSummaryStatus>(),
        data: { meetingId: MEETING_A, enabled: true, reason: null },
      };
      queryHarness.preview = {
        ...makeQueryState<MeetingNotesPreview>(),
        isError: true,
        error: new Error('stale-session'),
      };
      actionsMock.enhanceMeetingNotesWithVy.mockResolvedValueOnce({
        ok: true,
        value: { meetingId: MEETING_A, runId: RUN_1, state: 'ready', errorCode: null },
      });
      const props = makeBaseProps();
      tree = renderCard(props);
      pressElement(
        findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.notes.vy.enhanceButton'))!,
      );
      await flushMicrotasks();
      tree = renderCard(props);
      expect(findBannersByTone(tree, 'danger')).toHaveLength(0);
      expect(collectText(tree)).not.toContain(t('meetings.detail.notes.vy.previewError'));
    });

    it('fails closed (returns null) and notifies parent on auth, module-disabled, and not-found from any of the 3 queries', () => {
      const queryBuckets: Array<'notes' | 'summaryStatus' | 'preview'> = [
        'notes',
        'summaryStatus',
        'preview',
      ];
      const reasons: Array<'auth' | 'module-disabled' | 'not-found'> = [
        'auth',
        'module-disabled',
        'not-found',
      ];

      for (const bucket of queryBuckets) {
        for (const reason of reasons) {
          resetHookDriver();
          queryHarness.notes = {
            ...makeQueryState<MeetingNotes>(),
            data: { meetingId: MEETING_A, body: 'Ghi chú', updatedAt: '2026-12-18T08:00:00.000Z' },
          };
          queryHarness.summaryStatus = {
            ...makeQueryState<MeetingSummaryStatus>(),
            data: { meetingId: MEETING_A, enabled: true, reason: null },
          };
          queryHarness.preview = {
            ...makeQueryState<MeetingNotesPreview>(),
            data: makePreview(),
          };
          queryHarness[bucket] = {
            ...makeQueryState(),
            isError: true,
            error: makeReasonError(reason),
          } as never;

          const props = makeBaseProps();
          const tree = renderCardNullable(props);
          expect(tree, `${bucket}:${reason}`).toBeNull();
          if (reason === 'not-found') {
            expect(props.onMeetingNotFound, `${bucket}:${reason}`).toHaveBeenCalledTimes(1);
            expect(props.onScopeRevoked, `${bucket}:${reason}`).not.toHaveBeenCalled();
          } else {
            expect(props.onScopeRevoked, `${bucket}:${reason}`).toHaveBeenCalledTimes(1);
            expect(props.onMeetingNotFound, `${bucket}:${reason}`).not.toHaveBeenCalled();
          }
        }
      }
    });

    it('throws stale-session pre-flight in all 3 queryFns when session is already invalid', async () => {
      renderCard(makeBaseProps());
      runtimeHarness.sessionState = { status: 'signed-out', notice: null };

      for (const bucket of ['notes', 'summary-status', 'notes-enhance-preview']) {
        const reg = queryHarness.registered.get(bucket);
        expect(reg, bucket).toBeDefined();
        await expect(
          reg!.queryFn({ signal: new AbortController().signal }),
        ).rejects.toThrow('stale-session');
      }
      expect(actionsMock.loadMeetingNotes).not.toHaveBeenCalled();
      expect(actionsMock.loadMeetingSummaryStatus).not.toHaveBeenCalled();
      expect(actionsMock.loadMeetingNotesEnhancePreview).not.toHaveBeenCalled();
    });
  });

  describe('5. stale preview invalidation on edit, preview Retry, and busy-disabled Dismiss', () => {
    it('clears enhanceRunId immediately when user edits rough notes in onChangeText', async () => {
      actionsMock.enhanceMeetingNotesWithVy.mockResolvedValueOnce({
        ok: true,
        value: { meetingId: MEETING_A, runId: RUN_1, state: 'ready', errorCode: null },
      });

      const props = makeBaseProps();
      let tree = renderCard(props);

      pressElement(
        findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.notes.vy.enhanceButton'))!,
      );
      await flushMicrotasks();
      tree = renderCard(props);
      expect(collectText(tree)).toContain(t('meetings.detail.notes.vy.previewHeading'));

      // Edit rough notes -> stale preview immediately dismissed
      const input = findFirstElement(tree, (el) => el.type === stubComponents.TextInput, 'TextInput');
      changeText(input, '[01:15] Chốt giá với khách hàng (đã sửa)');
      tree = renderCard(props);

      expect(collectText(tree)).not.toContain(t('meetings.detail.notes.vy.previewHeading'));
      expect(queryHarness.registered.get('notes-enhance-preview')?.enabled).toBe(false);
    });

    it('renders locked Retry button on previewQuery.isError and disables Dismiss while busy', async () => {
      actionsMock.enhanceMeetingNotesWithVy.mockResolvedValueOnce({
        ok: true,
        value: { meetingId: MEETING_A, runId: RUN_1, state: 'ready', errorCode: null },
      });
      const previewRefetch = createDeferred<{
        isError: boolean;
        data: MeetingNotesPreview | undefined;
        error: MockQueryError | null;
      }>();
      queryHarness.preview = {
        data: undefined,
        isPending: false,
        isFetching: false,
        isError: true,
        error: makeReasonError('refused'),
        refetch: vi.fn().mockReturnValueOnce(previewRefetch.promise),
      };

      const props = makeBaseProps();
      let tree = renderCard(props);
      pressElement(
        findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.notes.vy.enhanceButton'))!,
      );
      await flushMicrotasks();
      tree = renderCard(props);

      const retryBtn = findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.notes.retry'),
      );
      const dismissBtn = findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.notes.vy.dismissPreview'),
      );
      expect(retryBtn).toBeDefined();
      expect(dismissBtn).toBeDefined();
      expect(dismissBtn?.props['disabled']).toBe(false);

      // Start locked preview retry (double tap ignored)
      pressElement(retryBtn!);
      pressElement(retryBtn!);
      expect(queryHarness.preview.refetch).toHaveBeenCalledTimes(1);

      tree = renderCard(props);
      const busyRetry = findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.notes.retry'),
      );
      const busyDismiss = findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.notes.vy.dismissPreview'),
      );
      expect(busyRetry?.props['busy']).toBe(true);
      expect(busyDismiss?.props['disabled']).toBe(true);

      // Pressing Dismiss while busy must NOT clear enhanceRunId
      pressElement(busyDismiss!);
      tree = renderCard(props);
      expect(collectText(tree)).toContain(t('meetings.detail.notes.vy.previewHeading'));

      // Finish retry -> Dismiss re-enables and works
      previewRefetch.resolve({ isError: true, data: undefined, error: makeReasonError('refused') });
      await flushMicrotasks();
      tree = renderCard(props);

      const readyDismiss = findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.notes.vy.dismissPreview'),
      );
      expect(readyDismiss?.props['disabled']).toBe(false);
      pressElement(readyDismiss!);
      tree = renderCard(props);
      expect(collectText(tree)).not.toContain(t('meetings.detail.notes.vy.previewHeading'));
    });

    it('disables Dismiss while Copy-to-Draft is busy on loaded preview', async () => {
      actionsMock.enhanceMeetingNotesWithVy.mockResolvedValueOnce({
        ok: true,
        value: { meetingId: MEETING_A, runId: RUN_1, state: 'ready', errorCode: null },
      });
      const copyDeferred = createDeferred<{
          ok: true;
          value: { meetingId: string; decisions: number; items: number; dropped: number };
        }>();
      actionsMock.copyMeetingVySummaryToDraft.mockReturnValueOnce(copyDeferred.promise);

      const props = makeBaseProps();
      let tree = renderCard(props);
      pressElement(
        findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.notes.vy.enhanceButton'))!,
      );
      await flushMicrotasks();
      tree = renderCard(props);

      pressElement(
        findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.notes.vy.copyButton'))!,
      );
      tree = renderCard(props);

      const busyDismiss = findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.detail.notes.vy.dismissPreview'),
      );
      expect(busyDismiss?.props['disabled']).toBe(true);
      pressElement(busyDismiss!);
      tree = renderCard(props);
      expect(collectText(tree)).toContain(t('meetings.detail.notes.vy.previewHeading'));

      copyDeferred.resolve({
          ok: true,
          value: { meetingId: MEETING_A, decisions: 1, items: 1, dropped: 0 },
        });
      await flushMicrotasks();
    });
  });

  describe('6. aiEnabled={false} core flow, bookmark seek, and source guardrails', () => {
    it('supports rough notes editing, saving, bookmark seek, and error retry 100% with aiEnabled={false}', async () => {
      actionsMock.saveMeetingNotes.mockResolvedValueOnce({
        ok: true,
        value: { meetingId: MEETING_A, saved: true, updatedAt: '2026-12-18T08:10:00.000Z' },
      });

      const onSeekTo = vi.fn();
      const props = makeBaseProps({ aiEnabled: false, onSeekTo });
      let tree = renderCard(props);

      expect(queryHarness.registered.get('summary-status')?.enabled).toBe(false);
      expect(queryHarness.registered.get('notes-enhance-preview')?.enabled).toBe(false);
      expect(collectText(tree)).toContain(t('meetings.detail.notes.vy.aiOffHint'));
      expect(
        findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.notes.vy.enhanceButton')),
      ).toBeUndefined();

      // Tap [01:15] bookmark chip -> seeks audio to 75s
      const bookmarkChip = findFirstElement(
        tree,
        (el) =>
          el.type === stubComponents.Pressable &&
          el.props['accessibilityRole'] === 'button' &&
          el.props['accessibilityLabel'] ===
            t('meetings.detail.notes.seekBookmarkA11y', { time: '[01:15]' }),
        'Bookmark chip [01:15]',
      );
      pressElement(bookmarkChip);
      expect(onSeekTo).toHaveBeenCalledWith(75);

      // Edit and save rough notes with AI off
      const input = findFirstElement(tree, (el) => el.type === stubComponents.TextInput, 'TextInput');
      changeText(input, '[01:15] Chốt giá + lịch giao hàng');
      tree = renderCard(props);

      pressElement(
        findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.notes.saveButton'))!,
      );
      await flushMicrotasks();
      tree = renderCard(props);

      expect(actionsMock.saveMeetingNotes).toHaveBeenCalledTimes(1);
      expect(collectText(tree)).toContain(t('meetings.detail.notes.savedSuccess'));
    });

    it('preserves MeetingNotesCard static source markers, SPDX header, and mobile guardrails', () => {
      const src = readFileSync(
        join(MOBILE_ROOT, 'src/screens/meetings/MeetingNotesCard.tsx'),
        'utf8',
      );
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
      expect(src).not.toContain('@ludy/kernel-contract');
      expect(src).not.toMatch(/[\u2014\u2013]/);
      expect(src).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(src).not.toMatch(/Hỏi (Ly|Uy|Dy|My|Ty)/);
      expect(src).toContain('minHeight: 48');
      expect(src).toContain('accessibilityRole="button"');
      expect(src).toContain('accessibilityLabel={');
      expect(src).toContain('accessibilityState={{');
      expect(src).toContain('isSameTenantSessionEpoch(');
      expect(src).toContain('isSameTenantEpoch(');
      expect(src).toContain('isStrictlyBoundNotesUser(');
      expect(src).not.toContain('bound === null || bound === userId');
      expect(src).not.toContain('scopeRef.current = `${');
      expect(src).not.toContain('actingRef');
    });
  });
});
