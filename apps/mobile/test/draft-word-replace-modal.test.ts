// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral and regression tests for Mobile DraftWordReplaceModal hardening (#10488, Refs #9709):
// 1. Strict fail-closed user binding (bound === userId with non-empty userId) in session subscriber,
//    epoch guards, and lookalikesStatusQuery enabled gate.
// 2. Immediate sensitive-state wipe (inputs, preview matches, selection, Vy look-alikes, banners,
//    idempotency key rotation, query removal) on session invalidation and unmount, with onClose
//    invoked only when visible === true.
// 3. Fenced onKernelError across all 4 network call sites (lookalikes status, preview, replace, Vy).
// 4. Synchronous actingRef locks on close/select/toggle/input handlers and fenced catch-safe onReplaced.
// 5. Synchronous vyStatus.available guard, scoped lookalikesStatusQueryKey invalidation after Vy calls,
//    and fenced lookalikesStatusQuery.error effect.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type {
  MeetingActionDeps,
  MeetingActionFailureReason,
  MeetingActionOutcome,
} from '../src/screens/meetings/actions.ts';
import type {
  MeetingTranscriptSegment,
  MeetingTranscriptWordLookalike,
  MeetingTranscriptWordLookalikesAnswer,
  MeetingTranscriptWordLookalikesStatus,
  MeetingTranscriptWordMatches,
  MeetingTranscriptWordReplaced,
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
  scope?: string;
  epoch?: number;
};

interface MockQueryState {
  data: MeetingTranscriptWordLookalikesStatus | undefined;
  error: MockQueryError | null;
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
  callbacks: [] as MemoRecord[],
  callbackCursor: 0,
  effects: [] as Array<EffectRecord | undefined>,
  effectCursor: 0,
  pendingEffects: [] as PendingEffect[],
  dirty: false,
}));

const cryptoHarness = vi.hoisted(() => ({
  counter: 0,
  randomBytes(length: number): Uint8Array {
    this.counter += 1;
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i += 1) {
      out[i] = (this.counter + i) & 0xff;
    }
    return out;
  },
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
    evictMeeting: vi.fn(async (_params: unknown): Promise<void> => {}),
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
  const state: MockQueryState = {
    data: undefined,
    error: null,
  };
  return {
    registered: null as RegisteredQuery | null,
    invalidateQueries,
    cancelQueries,
    removeQueries,
    client: {
      invalidateQueries,
      cancelQueries,
      removeQueries,
    },
    state,
  };
});

const actionsMock = vi.hoisted(() => ({
  loadWordLookalikesStatus: vi.fn<
    (
      deps: MeetingActionDeps,
      input: unknown,
    ) => Promise<MeetingActionOutcome<MeetingTranscriptWordLookalikesStatus>>
  >(),
  previewDraftWordMatches: vi.fn<
    (
      deps: MeetingActionDeps,
      input: unknown,
    ) => Promise<MeetingActionOutcome<MeetingTranscriptWordMatches>>
  >(),
  replaceDraftTranscriptWord: vi.fn<
    (
      deps: MeetingActionDeps,
      input: unknown,
    ) => Promise<MeetingActionOutcome<MeetingTranscriptWordReplaced>>
  >(),
  fetchWordLookalikeSuggestions: vi.fn<
    (
      deps: MeetingActionDeps,
      input: unknown,
    ) => Promise<MeetingActionOutcome<MeetingTranscriptWordLookalikesAnswer>>
  >(),
}));

const modelMock = vi.hoisted(() => ({
  invalidateMeetingQueriesAfterWordReplace: vi.fn<(...args: unknown[]) => Promise<void>>(),
}));

const stubComponents = vi.hoisted(() => {
  const ActivityIndicator = (_props: Record<string, unknown>): ReactNode => null;
  const Modal = (_props: Record<string, unknown>): ReactNode => null;
  const Pressable = (_props: Record<string, unknown>): ReactNode => null;
  const ScrollView = (_props: Record<string, unknown>): ReactNode => null;
  const Text = (_props: Record<string, unknown>): ReactNode => null;
  const TextInput = (_props: Record<string, unknown>): ReactNode => null;
  const View = (_props: Record<string, unknown>): ReactNode => null;
  const Badge = (_props: Record<string, unknown>): ReactNode => null;
  const Banner = (_props: Record<string, unknown>): ReactNode => null;
  const Body = (_props: Record<string, unknown>): ReactNode => null;
  const LinkButton = (_props: Record<string, unknown>): ReactNode => null;
  const PrimaryButton = (_props: Record<string, unknown>): ReactNode => null;
  const SecondaryButton = (_props: Record<string, unknown>): ReactNode => null;
  const SectionHeading = (_props: Record<string, unknown>): ReactNode => null;
  const Title = (_props: Record<string, unknown>): ReactNode => null;
  return {
    ActivityIndicator,
    Modal,
    Pressable,
    ScrollView,
    Text,
    TextInput,
    View,
    Badge,
    Banner,
    Body,
    LinkButton,
    PrimaryButton,
    SecondaryButton,
    SectionHeading,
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
    useCallback: (<T extends (...args: never[]) => unknown>(
      fn: T,
      deps: readonly unknown[] | undefined,
    ) => {
      const idx = hookDriver.callbackCursor++;
      const existing = hookDriver.callbacks[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        hookDriver.callbacks[idx] = { deps, value: fn };
        return fn;
      }
      return existing.value as T;
    }) as unknown as typeof actual.useCallback,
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
    useQueryClient: () => queryHarness.client,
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
  Modal: stubComponents.Modal,
  Pressable: stubComponents.Pressable,
  ScrollView: stubComponents.ScrollView,
  Text: stubComponents.Text,
  TextInput: stubComponents.TextInput,
  View: stubComponents.View,
}));

vi.mock('../src/platform/crypto.ts', () => ({
  deviceCrypto: {
    randomBytes: (length: number) => cryptoHarness.randomBytes(length),
    sha256: async (data: Uint8Array) => data,
  },
}));

vi.mock('../src/runtime.ts', async () => {
  const { createTranslator: makeTranslator } = await import('../src/i18n.ts');
  const translate = makeTranslator('vi');
  return {
    clientFor: (serverUrl: string) => runtimeHarness.clientFor(serverUrl),
    meetingsCache: {
      epoch: () => runtimeHarness.epoch,
      evictMeeting: (params: unknown) => runtimeHarness.evictMeeting(params),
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
  LinkButton: stubComponents.LinkButton,
  PrimaryButton: stubComponents.PrimaryButton,
  SecondaryButton: stubComponents.SecondaryButton,
  SectionHeading: stubComponents.SectionHeading,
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
    warning: '#b45309',
    warningBg: '#fef3c7',
    danger: '#dc2626',
  }),
}));

vi.mock('../src/screens/meetings/actions.ts', () => ({
  loadWordLookalikesStatus: (deps: MeetingActionDeps, input: unknown) =>
    actionsMock.loadWordLookalikesStatus(deps, input),
  previewDraftWordMatches: (deps: MeetingActionDeps, input: unknown) =>
    actionsMock.previewDraftWordMatches(deps, input),
  replaceDraftTranscriptWord: (deps: MeetingActionDeps, input: unknown) =>
    actionsMock.replaceDraftTranscriptWord(deps, input),
  fetchWordLookalikeSuggestions: (deps: MeetingActionDeps, input: unknown) =>
    actionsMock.fetchWordLookalikeSuggestions(deps, input),
}));

vi.mock('../src/screens/meetings/model.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/screens/meetings/model.ts')>();
  return {
    ...actual,
    invalidateMeetingQueriesAfterWordReplace: (...args: unknown[]) =>
      modelMock.invalidateMeetingQueriesAfterWordReplace(...args),
  };
});

const { DraftWordReplaceModal } = await import(
  '../src/screens/meetings/DraftWordReplaceModal.tsx'
);

type ModalProps = Parameters<typeof DraftWordReplaceModal>[0];

const t = createTranslator('vi');
const SERVER = 'https://api.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const SEG_1 = '00000000-0000-4000-8000-000000000301';
const SEG_2 = '00000000-0000-4000-8000-000000000302';
const MOBILE_ROOT = join(import.meta.dirname, '..');

function makeSegments(): MeetingTranscriptSegment[] {
  return [
    {
      id: SEG_1,
      startSeconds: 12,
      endSeconds: 18,
      speakerLabel: 'Anh Nam',
      text: 'Chốt hợp đồng với Crôp tuần này',
      stage: 'draft',
      corrected: false,
      source: 'ludy',
    },
    {
      id: SEG_2,
      startSeconds: 30,
      endSeconds: 36,
      speakerLabel: 'Chị Lan',
      text: 'Bên Crốp cũng cần bản báo giá',
      stage: 'draft',
      corrected: false,
      source: 'ludy',
    },
  ];
}

function makeAvailableStatus(
  overrides: Partial<MeetingTranscriptWordLookalikesStatus> = {},
): MeetingTranscriptWordLookalikesStatus {
  return {
    meetingId: MEETING_1,
    available: true,
    reason: null,
    estimate: { inputTokens: 800, outputTokens: 120, cost: '10.0' },
    ...overrides,
  };
}

function makePreviewMatches(): MeetingTranscriptWordMatches {
  return {
    matches: [
      { segmentId: SEG_1, version: 'v1', occurrences: 1 },
      { segmentId: SEG_2, version: 'v2', occurrences: 1 },
    ],
    capped: false,
  };
}

function makeVySuggestion(
  overrides: Partial<MeetingTranscriptWordLookalike> = {},
): MeetingTranscriptWordLookalike {
  return {
    token: 'Crốp',
    matches: [{ segmentId: SEG_2, version: 'v2', occurrences: 1 }],
    capped: false,
    ...overrides,
  };
}

function makeVyAnswer(
  overrides: Partial<MeetingTranscriptWordLookalikesAnswer> = {},
): MeetingTranscriptWordLookalikesAnswer {
  return {
    state: 'ready',
    errorCode: null,
    suggestions: [makeVySuggestion()],
    dropped: 0,
    ...overrides,
  };
}

function makeProps(overrides: Partial<ModalProps> = {}): ModalProps {
  return {
    visible: true,
    meetingId: MEETING_1,
    segments: makeSegments(),
    transcriptStage: 'draft',
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'member',
    locale: 'vi',
    isRecorder: true,
    aiEnabled: true,
    isReadOnly: false,
    accessRevoked: false,
    onClose: vi.fn(),
    onReplaced: vi.fn(async (): Promise<void> => {}),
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

function collectText(node: ReactNode): string[] {
  const out: string[] = [];
  const visit = (cur: ReactNode) => {
    if (typeof cur === 'string') {
      out.push(cur);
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

function modalElement(tree: ReactNode): ReactElement<Record<string, unknown>> {
  const found = findElementsByType(tree, stubComponents.Modal)[0];
  if (!found) throw new Error('Expected Modal element');
  return found;
}

function closeButton(tree: ReactNode): ReactElement<Record<string, unknown>> {
  const found = findElementsByType(tree, stubComponents.LinkButton)[0];
  if (!found) throw new Error('Expected close LinkButton');
  return found;
}

function textInputs(tree: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(tree, stubComponents.TextInput);
}

function fromTextInput(tree: ReactNode): ReactElement<Record<string, unknown>> {
  const found = textInputs(tree)[0];
  if (!found) throw new Error('Expected from TextInput');
  return found;
}

function toTextInput(tree: ReactNode): ReactElement<Record<string, unknown>> {
  const found = textInputs(tree)[1];
  if (!found) throw new Error('Expected to TextInput');
  return found;
}

function previewButton(tree: ReactNode): ReactElement<Record<string, unknown>> {
  const found = findElementsByType(tree, stubComponents.PrimaryButton)[0];
  if (!found) throw new Error('Expected preview PrimaryButton');
  return found;
}

function confirmReplaceButton(tree: ReactNode): ReactElement<Record<string, unknown>> {
  const primaries = findElementsByType(tree, stubComponents.PrimaryButton);
  const found = primaries[1];
  if (!found) throw new Error('Expected confirm replace PrimaryButton');
  return found;
}

function askVyButton(tree: ReactNode): ReactElement<Record<string, unknown>> {
  const idleLabel = t('meetings.detail.wordReplace.vyButton');
  const loadingLabel = t('meetings.detail.wordReplace.vyLoading');
  const found = findElementsByType(tree, stubComponents.SecondaryButton).find(
    (el) => el.props['label'] === idleLabel || el.props['label'] === loadingLabel,
  );
  if (!found) throw new Error('Expected Ask Vy SecondaryButton');
  return found;
}

function previewVyCandidateButton(tree: ReactNode): ReactElement<Record<string, unknown>> {
  const label = t('meetings.detail.wordReplace.vyPreviewCandidate');
  const found = findElementsByType(tree, stubComponents.SecondaryButton).find(
    (el) => el.props['label'] === label,
  );
  if (!found) throw new Error('Expected Vy preview candidate SecondaryButton');
  return found;
}

function checkboxPressables(tree: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(tree, stubComponents.Pressable).filter(
    (el) => el.props['accessibilityRole'] === 'checkbox',
  );
}

function infoBanners(tree: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(tree, stubComponents.Banner).filter(
    (el) => el.props['tone'] === 'info',
  );
}

function createModalDriver() {
  let latestProps: ModalProps | null = null;
  let tree: ReactNode = null;

  function runSinglePass(props: ModalProps): ReactNode {
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.callbackCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.pendingEffects = [];
    hookDriver.dirty = false;
    const output = DraftWordReplaceModal(props);
    const toRun = hookDriver.pendingEffects.splice(0);
    for (const pending of toRun) {
      const prev = hookDriver.effects[pending.idx];
      if (prev && typeof prev.cleanup === 'function') {
        prev.cleanup();
      }
      const cleanup = pending.effect();
      hookDriver.effects[pending.idx] = { deps: pending.deps, cleanup };
    }
    return output;
  }

  function render(props: ModalProps): ReactNode {
    latestProps = props;
    let guard = 0;
    do {
      tree = runSinglePass(props);
      guard += 1;
      if (guard > 20) {
        throw new Error('Render loop exceeded 20 passes');
      }
    } while (hookDriver.dirty);
    return tree;
  }

  function rerender(overrides: Partial<ModalProps> = {}): ReactNode {
    if (!latestProps) throw new Error('Call render() first');
    return render({ ...latestProps, ...overrides });
  }

  function flush(): ReactNode {
    if (!latestProps) throw new Error('Call render() first');
    return render(latestProps);
  }

  function unmount(): void {
    for (let i = hookDriver.effects.length - 1; i >= 0; i -= 1) {
      const rec = hookDriver.effects[i];
      if (rec && typeof rec.cleanup === 'function') {
        rec.cleanup();
      }
    }
    hookDriver.effects = [];
    hookDriver.pendingEffects = [];
  }

  return { render, rerender, flush, unmount, currentTree: () => tree };
}

function resetHarnesses(): void {
  hookDriver.states = [];
  hookDriver.stateCursor = 0;
  hookDriver.refs = [];
  hookDriver.refCursor = 0;
  hookDriver.memos = [];
  hookDriver.memoCursor = 0;
  hookDriver.callbacks = [];
  hookDriver.callbackCursor = 0;
  hookDriver.effects = [];
  hookDriver.effectCursor = 0;
  hookDriver.pendingEffects = [];
  hookDriver.dirty = false;

  cryptoHarness.counter = 0;

  runtimeHarness.epoch = 1;
  runtimeHarness.sessionState = {
    status: 'active',
    serverUrl: SERVER,
    orgSlug: ORG_A,
  };
  runtimeHarness.boundUserId = USER_1;
  runtimeHarness.listeners.clear();
  runtimeHarness.reportKernelError.mockReset();
  runtimeHarness.evictMeeting.mockReset();
  runtimeHarness.evictMeeting.mockResolvedValue(undefined);
  runtimeHarness.clientFor.mockClear();

  queryHarness.registered = null;
  queryHarness.invalidateQueries.mockReset();
  queryHarness.invalidateQueries.mockResolvedValue(undefined);
  queryHarness.cancelQueries.mockReset();
  queryHarness.cancelQueries.mockResolvedValue(undefined);
  queryHarness.removeQueries.mockReset();
  queryHarness.state.data = makeAvailableStatus();
  queryHarness.state.error = null;

  actionsMock.loadWordLookalikesStatus.mockReset();
  actionsMock.loadWordLookalikesStatus.mockResolvedValue({
    ok: true,
    value: makeAvailableStatus(),
  });
  actionsMock.previewDraftWordMatches.mockReset();
  actionsMock.previewDraftWordMatches.mockResolvedValue({
    ok: true,
    value: makePreviewMatches(),
  });
  actionsMock.replaceDraftTranscriptWord.mockReset();
  actionsMock.replaceDraftTranscriptWord.mockResolvedValue({
    ok: true,
    value: { meetingId: MEETING_1, segments: 2, occurrences: 2 },
  });
  actionsMock.fetchWordLookalikeSuggestions.mockReset();
  actionsMock.fetchWordLookalikeSuggestions.mockResolvedValue({
    ok: true,
    value: makeVyAnswer(),
  });

  modelMock.invalidateMeetingQueriesAfterWordReplace.mockReset();
  modelMock.invalidateMeetingQueriesAfterWordReplace.mockResolvedValue(undefined);
}

async function flushMicrotasks(ticks = 30): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

describe('DraftWordReplaceModal hardening (#10488)', () => {
  let driver: ReturnType<typeof createModalDriver>;

  beforeEach(() => {
    resetHarnesses();
    driver = createModalDriver();
  });

  afterEach(() => {
    driver.unmount();
  });

  it('1. fails closed on null/blank userId and unbound/mismatched session for query, preview, replace, Vy, and cache eviction', async () => {
    // Null userId keeps modal closed and status query disabled
    let tree = driver.render(makeProps({ userId: null }));
    expect(modalElement(tree).props['visible']).toBe(false);
    expect(queryHarness.registered?.enabled).toBe(false);

    // Blank whitespace userId keeps modal closed and status query disabled
    tree = driver.rerender({ userId: '   ' });
    expect(modalElement(tree).props['visible']).toBe(false);
    expect(queryHarness.registered?.enabled).toBe(false);

    // Valid userId with unbound session (boundUserId === null) disables status query and blocks all RPCs
    runtimeHarness.boundUserId = null;
    tree = driver.rerender({ userId: USER_1 });
    expect(modalElement(tree).props['visible']).toBe(true);
    expect(queryHarness.registered?.enabled).toBe(false);

    let thrown: unknown = null;
    try {
      await queryHarness.registered?.queryFn({ signal: new AbortController().signal });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as MockQueryError).isStaleSession).toBe(true);
    expect(actionsMock.loadWordLookalikesStatus).not.toHaveBeenCalled();

    // Type words and attempt preview & Vy while session is unbound -> fail closed with 0 RPCs
    (fromTextInput(tree).props['onChangeText'] as (v: string) => void)('Crôp');
    (toTextInput(tree).props['onChangeText'] as (v: string) => void)('Crove');
    tree = driver.flush();
    (previewButton(tree).props['onPress'] as () => void)();
    (askVyButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    expect(actionsMock.previewDraftWordMatches).not.toHaveBeenCalled();
    expect(actionsMock.fetchWordLookalikeSuggestions).not.toHaveBeenCalled();

    // Mismatched bound user (USER_2 !== USER_1) also disables status query and fails closed
    runtimeHarness.boundUserId = USER_2;
    tree = driver.flush();
    expect(queryHarness.registered?.enabled).toBe(false);
    (previewButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    expect(actionsMock.previewDraftWordMatches).not.toHaveBeenCalled();

    // Now bind USER_1, load preview, start replace, then unbind session mid-flight:
    // cache eviction, query invalidation, and onReplaced MUST NOT commit!
    runtimeHarness.boundUserId = USER_1;
    const onReplaced = vi.fn(async (): Promise<void> => {});
    tree = driver.rerender({ onReplaced });
    expect(queryHarness.registered?.enabled).toBe(true);

    (previewButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    tree = driver.flush();
    expect(checkboxPressables(tree)).toHaveLength(2);

    const replaceDeferred = createDeferred<MeetingActionOutcome<MeetingTranscriptWordReplaced>>();
    actionsMock.replaceDraftTranscriptWord.mockReturnValueOnce(replaceDeferred.promise);
    (confirmReplaceButton(tree).props['onPress'] as () => void)();
    expect(actionsMock.replaceDraftTranscriptWord).toHaveBeenCalledTimes(1);

    // Mid-flight teardown sets boundUserId to null
    runtimeHarness.boundUserId = null;
    replaceDeferred.resolve({
      ok: true,
      value: { meetingId: MEETING_1, segments: 2, occurrences: 2 },
    });
    await flushMicrotasks();
    expect(runtimeHarness.evictMeeting).not.toHaveBeenCalled();
    expect(modelMock.invalidateMeetingQueriesAfterWordReplace).not.toHaveBeenCalled();
    expect(onReplaced).not.toHaveBeenCalled();
  });

  it('2. immediately wipes sensitive draft/preview/Vy state on session invalidation, rotates idempotencyKey, and calls onClose only when visible', async () => {
    const onClose = vi.fn();
    let tree = driver.render(makeProps({ visible: true, onClose }));

    // Populate inputs, preview matches, selection, and Vy look-alike suggestions
    (fromTextInput(tree).props['onChangeText'] as (v: string) => void)('Crôp');
    (toTextInput(tree).props['onChangeText'] as (v: string) => void)('Crove');
    tree = driver.flush();
    (previewButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    tree = driver.flush();
    (askVyButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    tree = driver.flush();

    expect(fromTextInput(tree).props['value']).toBe('Crôp');
    expect(toTextInput(tree).props['value']).toBe('Crove');
    expect(checkboxPressables(tree)).toHaveLength(2);
    expect(collectText(tree).join(' ')).toContain('Crốp');

    const randomCallsBeforeSignOut = cryptoHarness.counter;

    // Sign out while visible === true -> wipes all sensitive state, removes query, rotates key, calls onClose
    runtimeHarness.sessionState = { status: 'signed-out', notice: null };
    runtimeHarness.boundUserId = null;
    runtimeHarness.emitSessionChange();
    tree = driver.flush();

    expect(fromTextInput(tree).props['value']).toBe('');
    expect(toTextInput(tree).props['value']).toBe('');
    expect(checkboxPressables(tree)).toHaveLength(0);
    expect(collectText(tree).join(' ')).not.toContain('Crốp');
    expect(cryptoHarness.counter).toBeGreaterThan(randomCallsBeforeSignOut);
    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'word-lookalikes-status', SERVER, ORG_A, USER_1, MEETING_1],
      exact: true,
    });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'word-lookalikes-status', SERVER, ORG_A, USER_1, MEETING_1],
      exact: true,
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Restore valid session while modal is CLOSED (visible === false), then flip readOnly/org switch:
    // must wipe and rotate key WITHOUT firing spurious onClose()
    onClose.mockClear();
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    runtimeHarness.boundUserId = USER_1;
    driver.rerender({ visible: false, onClose });
    const randomCallsBeforeHiddenInvalidation = cryptoHarness.counter;

    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: ORG_B,
    };
    runtimeHarness.emitSessionChange();

    expect(cryptoHarness.counter).toBeGreaterThan(randomCallsBeforeHiddenInvalidation);
    expect(onClose).not.toHaveBeenCalled();

    // Unmount wipes refs/rotates key cleanly and unsubscribes from session
    const randomCallsBeforeUnmount = cryptoHarness.counter;
    driver.unmount();
    expect(cryptoHarness.counter).toBeGreaterThan(randomCallsBeforeUnmount);
    expect(runtimeHarness.listeners.size).toBe(0);
  });

  it('3. fences onKernelError across all 4 network call sites against cross-tenant/unbound/aborted poisoning', async () => {
    let tree = driver.render(makeProps({ visible: true }));
    const err401 = Object.assign(new Error('Unauthorized'), { status: 401 });

    // Site 1: lookalikesStatusQuery
    let capturedStatusOnErr: ((err: unknown) => void) | undefined;
    const statusDeferred = createDeferred<
      MeetingActionOutcome<MeetingTranscriptWordLookalikesStatus>
    >();
    actionsMock.loadWordLookalikesStatus.mockImplementationOnce((deps) => {
      capturedStatusOnErr = deps.onKernelError;
      return statusDeferred.promise;
    });
    const statusAbort = new AbortController();
    const statusPromise = queryHarness.registered?.queryFn({ signal: statusAbort.signal });
    expect(capturedStatusOnErr).toBeTypeOf('function');

    // Same readable session -> forwarded
    capturedStatusOnErr?.(err401);
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    // Aborted signal -> blocked
    statusAbort.abort();
    capturedStatusOnErr?.(err401);
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
    statusDeferred.resolve({ ok: true, value: makeAvailableStatus() });
    await statusPromise?.catch(() => undefined);

    // Site 2: runPreview
    let capturedPreviewOnErr: ((err: unknown) => void) | undefined;
    const previewDeferred = createDeferred<MeetingActionOutcome<MeetingTranscriptWordMatches>>();
    actionsMock.previewDraftWordMatches.mockImplementationOnce((deps) => {
      capturedPreviewOnErr = deps.onKernelError;
      return previewDeferred.promise;
    });
    (fromTextInput(tree).props['onChangeText'] as (v: string) => void)('Crôp');
    (toTextInput(tree).props['onChangeText'] as (v: string) => void)('Crove');
    tree = driver.flush();
    (previewButton(tree).props['onPress'] as () => void)();
    expect(capturedPreviewOnErr).toBeTypeOf('function');

    // Org switch mid-flight -> stale 401 blocked
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    capturedPreviewOnErr?.(err401);
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    // Restore org to settle preview cleanly for site 3
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    previewDeferred.resolve({ ok: true, value: makePreviewMatches() });
    await flushMicrotasks();
    tree = driver.flush();

    // Site 3: handleConfirmReplace
    let capturedReplaceOnErr: ((err: unknown) => void) | undefined;
    const replaceDeferred = createDeferred<MeetingActionOutcome<MeetingTranscriptWordReplaced>>();
    actionsMock.replaceDraftTranscriptWord.mockImplementationOnce((deps) => {
      capturedReplaceOnErr = deps.onKernelError;
      return replaceDeferred.promise;
    });
    (confirmReplaceButton(tree).props['onPress'] as () => void)();
    expect(capturedReplaceOnErr).toBeTypeOf('function');

    // Epoch bump mid-flight -> stale 401 blocked
    runtimeHarness.epoch = 2;
    capturedReplaceOnErr?.(err401);
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    // Unbound user mid-flight -> blocked
    runtimeHarness.epoch = 1;
    runtimeHarness.boundUserId = null;
    capturedReplaceOnErr?.(err401);
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    // Restore user and verify same-session error DOES forward
    runtimeHarness.boundUserId = USER_1;
    capturedReplaceOnErr?.(err401);
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(2);
    replaceDeferred.resolve({ ok: false, reason: 'offline' });
    await flushMicrotasks();
    tree = driver.flush();

    // Site 4: handleAskVyLookalikes
    let capturedVyOnErr: ((err: unknown) => void) | undefined;
    const vyDeferred = createDeferred<
      MeetingActionOutcome<MeetingTranscriptWordLookalikesAnswer>
    >();
    actionsMock.fetchWordLookalikeSuggestions.mockImplementationOnce((deps) => {
      capturedVyOnErr = deps.onKernelError;
      return vyDeferred.promise;
    });
    (askVyButton(tree).props['onPress'] as () => void)();
    expect(capturedVyOnErr).toBeTypeOf('function');

    // User switch mid-flight -> blocked
    runtimeHarness.boundUserId = USER_2;
    capturedVyOnErr?.(err401);
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(2);
    runtimeHarness.boundUserId = USER_1;
    vyDeferred.resolve({ ok: true, value: makeVyAnswer() });
    await flushMicrotasks();
  });

  it('4. enforces synchronous actingRef locks on close/select/toggle and completes cleanup even when onReplaced throws', async () => {
    const onClose = vi.fn();
    const onReplaced = vi.fn(async (): Promise<void> => {
      throw new Error('parent refresh boom');
    });
    let tree = driver.render(makeProps({ visible: true, onClose, onReplaced }));

    // Load preview and Vy answer so checkboxes, Vy candidate button, and confirm button are all mounted
    (fromTextInput(tree).props['onChangeText'] as (v: string) => void)('Crôp');
    (toTextInput(tree).props['onChangeText'] as (v: string) => void)('Crove');
    tree = driver.flush();
    (previewButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    tree = driver.flush();
    (askVyButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    tree = driver.flush();

    const firstCheckbox = checkboxPressables(tree)[0];
    if (!firstCheckbox) throw new Error('Expected first checkbox');
    expect((firstCheckbox.props['accessibilityState'] as { checked: boolean }).checked).toBe(true);

    // Start handleConfirmReplace WITHOUT flushing React re-render yet:
    // actingRef.current is synchronously true while React state applying is still false!
    const replaceDeferred = createDeferred<MeetingActionOutcome<MeetingTranscriptWordReplaced>>();
    actionsMock.replaceDraftTranscriptWord.mockReturnValueOnce(replaceDeferred.promise);

    const staleCloseHandler = closeButton(tree).props['onPress'] as () => void;
    const staleModalRequestClose = modalElement(tree).props['onRequestClose'] as () => void;
    const staleToggleHandler = firstCheckbox.props['onPress'] as () => void;
    const staleSelectVyHandler = previewVyCandidateButton(tree).props['onPress'] as () => void;

    (confirmReplaceButton(tree).props['onPress'] as () => void)();

    // Same-tick taps BEFORE re-render must ALL be blocked synchronously by actingRef
    staleCloseHandler();
    staleModalRequestClose();
    staleToggleHandler();
    staleSelectVyHandler();
    expect(onClose).not.toHaveBeenCalled();

    // Flush to confirm selection and inputs were NOT mutated by the blocked same-tick taps
    tree = driver.flush();
    expect(fromTextInput(tree).props['value']).toBe('Crôp');
    const firstCheckboxWhileApplying = checkboxPressables(tree)[0];
    if (!firstCheckboxWhileApplying) throw new Error('Expected first checkbox while applying');
    expect(
      (firstCheckboxWhileApplying.props['accessibilityState'] as { checked: boolean }).checked,
    ).toBe(true);

    // Resolve replace -> onReplaced rejects, yet cleanup (appliedBanner, preview/Vy wipe, unlock) MUST complete
    replaceDeferred.resolve({
      ok: true,
      value: { meetingId: MEETING_1, segments: 2, occurrences: 2 },
    });
    await flushMicrotasks();
    tree = driver.flush();

    expect(onReplaced).toHaveBeenCalledWith({ segments: 2, occurrences: 2 });
    expect(runtimeHarness.evictMeeting).toHaveBeenCalledTimes(1);
    expect(modelMock.invalidateMeetingQueriesAfterWordReplace).toHaveBeenCalledTimes(1);
    expect(checkboxPressables(tree)).toHaveLength(0);
    expect(
      infoBanners(tree).some((b) =>
        collectText(b).join(' ').includes(
          t('meetings.detail.wordReplace.appliedSuccess', { occurrences: '2', segments: '2' }),
        ),
      ),
    ).toBe(true);

    // Modal is cleanly unlocked after throwing onReplaced -> close now works
    (closeButton(tree).props['onPress'] as () => void)();
    expect(onClose).toHaveBeenCalledTimes(1);

    // Mid-replace read-only flip still evicts offline cache and removes cached meeting data,
    // while fencing onReplaced behind isSameTenantEpoch
    onReplaced.mockClear();
    runtimeHarness.evictMeeting.mockClear();
    modelMock.invalidateMeetingQueriesAfterWordReplace.mockClear();
    (fromTextInput(tree).props['onChangeText'] as (v: string) => void)('Crôp');
    (toTextInput(tree).props['onChangeText'] as (v: string) => void)('Crove');
    tree = driver.flush();
    (previewButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    tree = driver.flush();

    const offlineReplaceDeferred = createDeferred<
      MeetingActionOutcome<MeetingTranscriptWordReplaced>
    >();
    actionsMock.replaceDraftTranscriptWord.mockReturnValueOnce(offlineReplaceDeferred.promise);
    (confirmReplaceButton(tree).props['onPress'] as () => void)();

    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: ORG_A,
      readOnly: true,
    };
    offlineReplaceDeferred.resolve({
      ok: true,
      value: { meetingId: MEETING_1, segments: 1, occurrences: 1 },
    });
    await flushMicrotasks();

    expect(runtimeHarness.evictMeeting).toHaveBeenCalledTimes(1);
    expect(modelMock.invalidateMeetingQueriesAfterWordReplace).toHaveBeenCalledWith(
      queryHarness.client,
      expect.objectContaining({
        serverUrl: SERVER,
        orgSlug: ORG_A,
        userId: USER_1,
        meetingId: MEETING_1,
        removeCachedMeetingData: true,
      }),
    );
    expect(onReplaced).not.toHaveBeenCalled();
  });

  it('5. guards handleAskVyLookalikes on vyStatus.available, invalidates status query after Vy runs, and fences status query errors', async () => {
    const onClose = vi.fn();
    const onScopeRevoked = vi.fn();
    const onMeetingNotFound = vi.fn();
    let tree = driver.render(
      makeProps({ visible: true, onClose, onScopeRevoked, onMeetingNotFound }),
    );

    (fromTextInput(tree).props['onChangeText'] as (v: string) => void)('Crôp');
    (toTextInput(tree).props['onChangeText'] as (v: string) => void)('Crove');
    tree = driver.flush();

    // Capture Ask Vy handler while status is available, then flip status to unavailable (budget exhausted)
    const capturedAskVyPress = askVyButton(tree).props['onPress'] as () => void;
    queryHarness.state.data = makeAvailableStatus({
      available: false,
      reason: 'budget',
      estimate: null,
    });
    tree = driver.flush();

    // Invoking captured handler synchronously after status flipped unavailable must NOT call Vy RPC
    capturedAskVyPress();
    await flushMicrotasks();
    expect(actionsMock.fetchWordLookalikeSuggestions).not.toHaveBeenCalled();

    // Restore available status, run Vy look-alikes -> must invalidate lookalikesStatusQueryKey with exact: true
    queryHarness.state.data = makeAvailableStatus();
    tree = driver.flush();
    (askVyButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    tree = driver.flush();

    expect(actionsMock.fetchWordLookalikeSuggestions).toHaveBeenCalledTimes(1);
    expect(queryHarness.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'word-lookalikes-status', SERVER, ORG_A, USER_1, MEETING_1],
      exact: true,
    });

    // Tapping Vy candidate loads preview with EVERY line starting unticked (human confirmation required)
    (previewVyCandidateButton(tree).props['onPress'] as () => void)();
    tree = driver.flush();
    const vyCheckboxes = checkboxPressables(tree);
    expect(vyCheckboxes).toHaveLength(1);
    const firstVyCheckbox = vyCheckboxes[0];
    if (!firstVyCheckbox) throw new Error('Expected first Vy checkbox');
    expect((firstVyCheckbox.props['accessibilityState'] as { checked: boolean }).checked).toBe(
      false,
    );
    expect(actionsMock.replaceDraftTranscriptWord).not.toHaveBeenCalled();

    // Mid-flight session change during Vy run suppresses stale status invalidation
    queryHarness.invalidateQueries.mockClear();
    const vyDeferred = createDeferred<
      MeetingActionOutcome<MeetingTranscriptWordLookalikesAnswer>
    >();
    actionsMock.fetchWordLookalikeSuggestions.mockReturnValueOnce(vyDeferred.promise);
    (fromTextInput(tree).props['onChangeText'] as (v: string) => void)('Crôp');
    tree = driver.flush();
    (askVyButton(tree).props['onPress'] as () => void)();
    runtimeHarness.boundUserId = USER_2;
    vyDeferred.resolve({ ok: true, value: makeVyAnswer() });
    await flushMicrotasks();
    expect(queryHarness.invalidateQueries).not.toHaveBeenCalled();

    // lookalikesStatusQuery.error effect ignores errors when modal is closed (visible === false)
    runtimeHarness.boundUserId = USER_1;
    const authErr: MockQueryError = Object.assign(new Error('auth'), {
      reason: 'auth' as const,
      scope: `${SERVER}:${ORG_A}:${USER_1}:${MEETING_1}`,
      epoch: 1,
    });
    queryHarness.state.error = authErr;
    driver.rerender({ visible: false, onClose, onScopeRevoked, onMeetingNotFound });
    expect(onClose).not.toHaveBeenCalled();
    expect(onScopeRevoked).not.toHaveBeenCalled();

    // Also ignores errors while open if session is unbound or mismatched
    runtimeHarness.boundUserId = null;
    driver.rerender({ visible: true, onClose, onScopeRevoked, onMeetingNotFound });
    expect(onClose).not.toHaveBeenCalled();
    expect(onScopeRevoked).not.toHaveBeenCalled();

    // Ignores stale-epoch errors even when open and validly bound
    runtimeHarness.boundUserId = USER_1;
    runtimeHarness.epoch = 2;
    const staleEpochAuthErr: MockQueryError = Object.assign(new Error('auth'), {
      reason: 'auth' as const,
      scope: `${SERVER}:${ORG_A}:${USER_1}:${MEETING_1}`,
      epoch: 1,
    });
    queryHarness.state.error = staleEpochAuthErr;
    driver.flush();
    expect(onClose).not.toHaveBeenCalled();
    expect(onScopeRevoked).not.toHaveBeenCalled();

    // Fires once when open, validly bound, and matching current scope + epoch
    runtimeHarness.epoch = 1;
    const matchingAuthErr: MockQueryError = Object.assign(new Error('auth'), {
      reason: 'auth' as const,
      scope: `${SERVER}:${ORG_A}:${USER_1}:${MEETING_1}`,
      epoch: 1,
    });
    queryHarness.state.error = matchingAuthErr;
    driver.flush();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);

    const notFoundErr: MockQueryError = Object.assign(new Error('not-found'), {
      reason: 'not-found' as const,
      scope: `${SERVER}:${ORG_A}:${USER_1}:${MEETING_1}`,
      epoch: 1,
    });
    queryHarness.state.error = notFoundErr;
    driver.flush();
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(onMeetingNotFound).toHaveBeenCalledTimes(1);
  });

  it('6. keeps deterministic exact-word preview/replace working 100% with AI off and preserves SPDX/static hygiene', async () => {
    const onReplaced = vi.fn(async (): Promise<void> => {});
    let tree = driver.render(makeProps({ aiEnabled: false, onReplaced }));

    expect(queryHarness.registered?.enabled).toBe(false);
    (fromTextInput(tree).props['onChangeText'] as (v: string) => void)('Crôp');
    (toTextInput(tree).props['onChangeText'] as (v: string) => void)('Crove');
    tree = driver.flush();

    (previewButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    tree = driver.flush();
    expect(checkboxPressables(tree)).toHaveLength(2);

    (confirmReplaceButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    tree = driver.flush();

    expect(actionsMock.loadWordLookalikesStatus).not.toHaveBeenCalled();
    expect(actionsMock.fetchWordLookalikeSuggestions).not.toHaveBeenCalled();
    expect(actionsMock.replaceDraftTranscriptWord).toHaveBeenCalledTimes(1);
    expect(runtimeHarness.evictMeeting).toHaveBeenCalledTimes(1);
    expect(modelMock.invalidateMeetingQueriesAfterWordReplace).toHaveBeenCalledTimes(1);
    expect(onReplaced).toHaveBeenCalledWith({ segments: 2, occurrences: 2 });

    // Static hygiene: SPDX header, zero em dashes, strict user binding helper present
    const modalSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/DraftWordReplaceModal.tsx'),
      'utf8',
    );
    expect(modalSrc.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(modalSrc).not.toMatch(/[\u2014\u2013]/);
    expect(modalSrc).toContain('hasMatchingBoundUser');
    expect(modalSrc).not.toContain('bound === null || bound === userId');
  });
});
