// SPDX-License-Identifier: AGPL-3.0-only
// Regression and behavioral tests for Mobile DraftWordReplaceModal hardening (#11610, Wave 108):
// 1. Hermes-safe text hygiene on rendered transcript lines, speaker labels, previewState.from,
//    candidate.token, and targetWord (display text + accessibilityLabel).
// 2. Strict non-blank tenant scope (serverUrl, orgSlug, userId) and uniform cache purge
//    (cancelQueries + removeQueries on lookalikesStatusQueryKey, plus clearRevokedMeetingsQueries
//    on module-disabled/auth) across lookalikesStatusQuery.error, runPreview, handleConfirmReplace,
//    and handleAskVyLookalikes.
// 3. Finite numeric bounds for vyEstimateTokens, match.occurrences, replaced counts, and retryAfterSeconds,
//    plus NFC-normalized Vy suggestion deduplication, dismiss normalization, and 20-item cap.
// 4. Screen-reader alert accessibility on validationError, submitError, vyError, and appliedBanner,
//    plus >= 48px touch targets, busy disabled guards, and 100% AI-off deterministic replace.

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
import {
  hasLoneSurrogate,
  hasStrippedDisplayChar,
} from '../src/screens/meetings/hermes-unicode.ts';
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

interface RemoveQueriesCall {
  queryKey?: readonly unknown[];
  exact?: boolean;
  predicate?: (query: { queryKey: readonly unknown[] }) => boolean;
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
  };
});

const queryHarness = vi.hoisted(() => {
  const invalidateQueries = vi.fn(
    async (_opts?: { queryKey?: readonly unknown[]; exact?: boolean }): Promise<void> => {},
  );
  const cancelQueries = vi.fn(
    async (_opts?: { queryKey?: readonly unknown[]; exact?: boolean }): Promise<void> => {},
  );
  const removeQueries = vi.fn((_opts?: RemoveQueriesCall): void => {});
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

const {
  DraftWordReplaceModal,
  VY_SUGGESTIONS_MAX,
  computeVyEstimateTokens,
  hasMatchingBoundUser,
  hasValidDraftWordReplaceScope,
  normalizeNonNegativeInt,
  normalizeVySuggestionKey,
  selectVisibleVySuggestions,
} = await import('../src/screens/meetings/DraftWordReplaceModal.tsx');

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
const STATUS_KEY = ['meetings', 'word-lookalikes-status', SERVER, ORG_A, USER_1, MEETING_1];
const MOBILE_ROOT = join(import.meta.dirname, '..');

function makeSegments(overrides?: Partial<MeetingTranscriptSegment>[]): MeetingTranscriptSegment[] {
  const base: MeetingTranscriptSegment[] = [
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
  if (!overrides) return base;
  return base.map((seg, i) => ({ ...seg, ...overrides[i] }));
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

function makePreviewMatches(
  overrides: Partial<MeetingTranscriptWordMatches> = {},
): MeetingTranscriptWordMatches {
  return {
    matches: [
      { segmentId: SEG_1, version: 'v1', occurrences: 1 },
      { segmentId: SEG_2, version: 'v2', occurrences: 1 },
    ],
    capped: false,
    ...overrides,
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

function fromTextInput(tree: ReactNode): ReactElement<Record<string, unknown>> {
  const found = findElementsByType(tree, stubComponents.TextInput)[0];
  if (!found) throw new Error('Expected from TextInput');
  return found;
}

function toTextInput(tree: ReactNode): ReactElement<Record<string, unknown>> {
  const found = findElementsByType(tree, stubComponents.TextInput)[1];
  if (!found) throw new Error('Expected to TextInput');
  return found;
}

function previewButton(tree: ReactNode): ReactElement<Record<string, unknown>> {
  const found = findElementsByType(tree, stubComponents.PrimaryButton)[0];
  if (!found) throw new Error('Expected preview PrimaryButton');
  return found;
}

function confirmReplaceButton(tree: ReactNode): ReactElement<Record<string, unknown>> {
  const found = findElementsByType(tree, stubComponents.PrimaryButton)[1];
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

function previewVyCandidateButtons(tree: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  const label = t('meetings.detail.wordReplace.vyPreviewCandidate');
  return findElementsByType(tree, stubComponents.SecondaryButton).filter(
    (el) => el.props['label'] === label,
  );
}

function dismissVyCandidateButtons(tree: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  const label = t('meetings.detail.wordReplace.vyDismissCandidate');
  return findElementsByType(tree, stubComponents.SecondaryButton).filter(
    (el) => el.props['label'] === label,
  );
}

function checkboxPressables(tree: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(tree, stubComponents.Pressable).filter(
    (el) => el.props['accessibilityRole'] === 'checkbox',
  );
}

function bannersByTone(
  tree: ReactNode,
  tone: 'info' | 'warn' | 'danger',
): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(tree, stubComponents.Banner).filter((el) => el.props['tone'] === tone);
}

function hasRevokedMeetingsPurge(serverUrl: string, orgSlug: string): boolean {
  return queryHarness.removeQueries.mock.calls.some((args) => {
    const opts = args[0];
    if (!opts || !Array.isArray(opts.queryKey) || opts.queryKey[0] !== 'meetings') return false;
    if (typeof opts.predicate !== 'function') return false;
    const matchesTarget = opts.predicate({
      queryKey: ['meetings', 'detail', serverUrl, orgSlug, USER_1, MEETING_1],
    });
    const matchesOtherOrg = opts.predicate({
      queryKey: ['meetings', 'detail', serverUrl, ORG_B, USER_1, MEETING_1],
    });
    return matchesTarget && !matchesOtherOrg;
  });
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

  return { render, rerender, flush, unmount };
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

describe('DraftWordReplaceModal pure helpers and static invariants (#11610)', () => {
  it('enforces SPDX header, Hermes-safe regexes, zero @ludy/kernel-contract import, and zero em/en dashes', () => {
    const src = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/DraftWordReplaceModal.tsx'),
      'utf8',
    );
    expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(src).not.toMatch(/\\p\{|\\P\{|\(\?<=|\(\?<!/);
    expect(src).not.toContain('@ludy/kernel-contract');
    expect(src).not.toMatch(/[\u2014\u2013]/);
    expect(src).toContain("from './hermes-unicode.ts'");
    expect(src).toContain('clearRevokedMeetingsQueries');
  });

  it('requires non-blank serverUrl, orgSlug, and userId in scope and bound-user checks', () => {
    expect(hasValidDraftWordReplaceScope({ serverUrl: SERVER, orgSlug: ORG_A, userId: USER_1 })).toBe(
      true,
    );
    expect(hasValidDraftWordReplaceScope({ serverUrl: '   ', orgSlug: ORG_A, userId: USER_1 })).toBe(
      false,
    );
    expect(hasValidDraftWordReplaceScope({ serverUrl: SERVER, orgSlug: '', userId: USER_1 })).toBe(
      false,
    );
    expect(hasValidDraftWordReplaceScope({ serverUrl: SERVER, orgSlug: ORG_A, userId: ' ' })).toBe(
      false,
    );
    expect(hasValidDraftWordReplaceScope({ serverUrl: SERVER, orgSlug: ORG_A, userId: null })).toBe(
      false,
    );

    expect(hasMatchingBoundUser(USER_1, USER_1, SERVER, ORG_A)).toBe(true);
    expect(hasMatchingBoundUser(USER_1, USER_1, '  ', ORG_A)).toBe(false);
    expect(hasMatchingBoundUser(USER_1, USER_1, SERVER, '  ')).toBe(false);
    expect(hasMatchingBoundUser(USER_2, USER_1, SERVER, ORG_A)).toBe(false);
    expect(hasMatchingBoundUser(null, USER_1, SERVER, ORG_A)).toBe(false);
  });

  it('bounds Vy token estimates and non-negative integer counts safely', () => {
    expect(computeVyEstimateTokens({ inputTokens: 800, outputTokens: 120, cost: '10' })).toBe(920);
    expect(computeVyEstimateTokens({ inputTokens: 0, outputTokens: 0, cost: null })).toBe(0);
    expect(computeVyEstimateTokens({ inputTokens: Number.NaN, outputTokens: 10, cost: null })).toBe(
      null,
    );
    expect(
      computeVyEstimateTokens({ inputTokens: 10, outputTokens: Number.POSITIVE_INFINITY, cost: null }),
    ).toBe(null);
    expect(computeVyEstimateTokens({ inputTokens: -1, outputTokens: 10, cost: null })).toBe(null);
    expect(
      computeVyEstimateTokens({
        inputTokens: Number.MAX_SAFE_INTEGER,
        outputTokens: 10,
        cost: null,
      }),
    ).toBe(null);
    expect(computeVyEstimateTokens(null)).toBe(null);

    expect(normalizeNonNegativeInt(5)).toBe(5);
    expect(normalizeNonNegativeInt(0)).toBe(0);
    expect(normalizeNonNegativeInt(3.9)).toBe(3);
    expect(normalizeNonNegativeInt(-2)).toBe(0);
    expect(normalizeNonNegativeInt(Number.NaN)).toBe(0);
    expect(normalizeNonNegativeInt(Number.POSITIVE_INFINITY)).toBe(0);
    expect(normalizeNonNegativeInt(Number.MAX_SAFE_INTEGER + 100)).toBe(0);
    expect(normalizeNonNegativeInt('3')).toBe(0);
  });

  it('deduplicates Vy suggestions by NFC-normalized sanitized token, normalizes dismiss keys, and caps at 20', () => {
    const nfd = 'Cro\u0302\u0301p';
    const nfc = 'Cr\u1ed1p';
    const bidi = `\u202E${nfc}\u200B\u0007`;
    expect(normalizeVySuggestionKey(nfd)).toBe(nfc);
    expect(normalizeVySuggestionKey(bidi)).toBe(nfc);
    expect(normalizeVySuggestionKey('\u202E\u200B  \uD800')).toBe('');

    const rawSuggestions: MeetingTranscriptWordLookalike[] = [
      makeVySuggestion({ token: '\u202E\u200B   ' }),
      makeVySuggestion({ token: nfd }),
      makeVySuggestion({ token: nfc }),
      makeVySuggestion({ token: bidi }),
      ...Array.from({ length: 24 }, (_, idx) => makeVySuggestion({ token: `Token${idx + 1}` })),
    ];

    const visible = selectVisibleVySuggestions(rawSuggestions, new Set());
    expect(visible).toHaveLength(VY_SUGGESTIONS_MAX);
    expect(visible[0]?.key).toBe(nfc);
    expect(new Set(visible.map((item) => item.key)).size).toBe(VY_SUGGESTIONS_MAX);

    // Dismissing with NFD suppresses NFC and BiDi variants too.
    const afterDismiss = selectVisibleVySuggestions(rawSuggestions, new Set([nfd]));
    expect(afterDismiss.some((item) => item.key === nfc)).toBe(false);
    expect(afterDismiss).toHaveLength(VY_SUGGESTIONS_MAX);

    // Non-finite cap fails closed to [].
    expect(selectVisibleVySuggestions(rawSuggestions, new Set(), Number.NaN)).toEqual([]);
  });
});

describe('DraftWordReplaceModal behavioral hardening (#11610)', () => {
  let driver: ReturnType<typeof createModalDriver>;

  beforeEach(() => {
    resetHarnesses();
    driver = createModalDriver();
  });

  afterEach(() => {
    driver.unmount();
  });

  it('1. scrubs BiDi overrides, controls, invisible fillers, and lone surrogates from transcript lines, speaker labels, previewState.from, Vy tokens, and targetWord', async () => {
    const spoofedSegments = makeSegments([
      {
        speakerLabel: '\u202EAnh\u0007 Nam\u200B',
        text: 'Chốt \u202ECrôp\u0000 tuần\uD800 này',
      },
      {
        speakerLabel: '\u202E\u200B\uFEFF',
        text: 'Bên\u0007 Crốp\u2066 cần báo giá',
      },
    ]);
    const spoofedToken = '\u202ECr\u1ed1p\u200B\u0007';
    actionsMock.fetchWordLookalikeSuggestions.mockResolvedValueOnce({
      ok: true,
      value: makeVyAnswer({
        suggestions: [makeVySuggestion({ token: spoofedToken })],
      }),
    });

    let tree = driver.render(makeProps({ segments: spoofedSegments }));
    (fromTextInput(tree).props['onChangeText'] as (v: string) => void)('Crôp');
    (toTextInput(tree).props['onChangeText'] as (v: string) => void)('Crove');
    tree = driver.flush();

    (previewButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    tree = driver.flush();

    (askVyButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    tree = driver.flush();

    // Update target word with BiDi/ZWSP after Vy suggestions arrive to verify targetWord scrubbing.
    (toTextInput(tree).props['onChangeText'] as (v: string) => void)('\u202ECrove\u200B');
    tree = driver.flush();

    const renderedItems = collectText(tree);
    for (const txt of renderedItems) {
      expect(hasStrippedDisplayChar(txt)).toBe(false);
      expect(hasLoneSurrogate(txt)).toBe(false);
    }
    const allRenderedText = renderedItems.join('\n');
    expect(allRenderedText).toContain('Anh Nam');
    expect(allRenderedText).toContain('Chốt Crôp tuần này');
    expect(allRenderedText).toContain('Bên Crốp cần báo giá');
    expect(allRenderedText).toContain('Crốp');
    expect(allRenderedText).toContain('Crove');

    // Invisible-only speaker label on segment 2 is omitted cleanly.
    const secondCheckbox = checkboxPressables(tree)[1];
    if (!secondCheckbox) throw new Error('Expected second checkbox');
    const secondCheckboxTexts = collectText(secondCheckbox);
    expect(secondCheckboxTexts.every((txt) => txt.trim().length > 0)).toBe(true);

    // Vy button accessibilityLabels scrub candidate.token and targetWord.
    const previewCandidateBtn = previewVyCandidateButtons(tree)[0];
    const dismissCandidateBtn = dismissVyCandidateButtons(tree)[0];
    if (!previewCandidateBtn || !dismissCandidateBtn) {
      throw new Error('Expected Vy candidate buttons');
    }
    const previewA11y = String(previewCandidateBtn.props['accessibilityLabel'] ?? '');
    const dismissA11y = String(dismissCandidateBtn.props['accessibilityLabel'] ?? '');
    expect(hasStrippedDisplayChar(previewA11y)).toBe(false);
    expect(hasLoneSurrogate(previewA11y)).toBe(false);
    expect(previewA11y).toContain('Crốp');
    expect(previewA11y).toContain('Crove');
    expect(hasStrippedDisplayChar(dismissA11y)).toBe(false);
    expect(hasLoneSurrogate(dismissA11y)).toBe(false);
    expect(dismissA11y).toContain('Crốp');

    // Selecting spoofed Vy candidate scrubs previewState.from in vyCandidateLoadedNotice.
    (previewCandidateBtn.props['onPress'] as () => void)();
    tree = driver.flush();
    const noticeItems = collectText(bannersByTone(tree, 'warn')[0]);
    for (const txt of noticeItems) {
      expect(hasStrippedDisplayChar(txt)).toBe(false);
      expect(hasLoneSurrogate(txt)).toBe(false);
    }
    expect(noticeItems.join(' ')).toContain('Crốp');

    // Empty preview for spoofed from token scrubs previewState.from in previewEmpty copy.
    actionsMock.fetchWordLookalikeSuggestions.mockResolvedValueOnce({
      ok: true,
      value: makeVyAnswer({
        suggestions: [makeVySuggestion({ token: spoofedToken, matches: [] })],
      }),
    });
    (fromTextInput(tree).props['onChangeText'] as (v: string) => void)('Crôp');
    (toTextInput(tree).props['onChangeText'] as (v: string) => void)('Crove');
    tree = driver.flush();
    (askVyButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    tree = driver.flush();
    const emptyCandidateBtn = previewVyCandidateButtons(tree)[0];
    if (!emptyCandidateBtn) throw new Error('Expected empty Vy candidate button');
    (emptyCandidateBtn.props['onPress'] as () => void)();
    tree = driver.flush();
    const emptyItems = collectText(tree);
    for (const txt of emptyItems) {
      expect(hasStrippedDisplayChar(txt)).toBe(false);
      expect(hasLoneSurrogate(txt)).toBe(false);
    }
    expect(emptyItems.join('\n')).toContain(
      t('meetings.detail.wordReplace.previewEmpty', { word: 'Crốp' }),
    );
  });

  it('2. fails closed on blank serverUrl/orgSlug and purges lookalikesStatusQueryKey (+ revoked meetings scope) across all 4 handlers', async () => {
    // Blank serverUrl or orgSlug fails closed even if sessionState matches the blank string.
    runtimeHarness.sessionState = { status: 'active', serverUrl: '   ', orgSlug: ORG_A };
    let tree = driver.render(makeProps({ serverUrl: '   ' }));
    expect(modalElement(tree).props['visible']).toBe(false);
    expect(queryHarness.registered?.enabled).toBe(false);
    await expect(
      queryHarness.registered?.queryFn({ signal: new AbortController().signal }),
    ).rejects.toMatchObject({ isStaleSession: true });

    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: '  ' };
    tree = driver.rerender({ serverUrl: SERVER, orgSlug: '  ' });
    expect(modalElement(tree).props['visible']).toBe(false);
    expect(queryHarness.registered?.enabled).toBe(false);

    // Restore valid tenant scope for purge tests.
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    const onClose = vi.fn();
    const onScopeRevoked = vi.fn();
    const onMeetingNotFound = vi.fn();
    tree = driver.rerender({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      onClose,
      onScopeRevoked,
      onMeetingNotFound,
    });

    // Handler A: lookalikesStatusQuery.error effect (module-disabled, auth, not-found)
    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();
    queryHarness.state.error = Object.assign(new Error('module-disabled'), {
      reason: 'module-disabled' as const,
      scope: `${SERVER}:${ORG_A}:${USER_1}:${MEETING_1}`,
      epoch: 1,
    });
    driver.flush();
    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({ queryKey: STATUS_KEY, exact: true });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({ queryKey: STATUS_KEY, exact: true });
    expect(hasRevokedMeetingsPurge(SERVER, ORG_A)).toBe(true);
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);

    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();
    queryHarness.state.error = Object.assign(new Error('not-found'), {
      reason: 'not-found' as const,
      scope: `${SERVER}:${ORG_A}:${USER_1}:${MEETING_1}`,
      epoch: 1,
    });
    driver.flush();
    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({ queryKey: STATUS_KEY, exact: true });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({ queryKey: STATUS_KEY, exact: true });
    expect(hasRevokedMeetingsPurge(SERVER, ORG_A)).toBe(false);
    expect(onMeetingNotFound).toHaveBeenCalledTimes(1);

    queryHarness.state.error = null;
    tree = driver.flush();

    // Handler B: runPreview (auth + not-found)
    (fromTextInput(tree).props['onChangeText'] as (v: string) => void)('Crôp');
    (toTextInput(tree).props['onChangeText'] as (v: string) => void)('Crove');
    tree = driver.flush();

    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();
    actionsMock.previewDraftWordMatches.mockResolvedValueOnce({ ok: false, reason: 'auth' });
    (previewButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({ queryKey: STATUS_KEY, exact: true });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({ queryKey: STATUS_KEY, exact: true });
    expect(hasRevokedMeetingsPurge(SERVER, ORG_A)).toBe(true);
    expect(onScopeRevoked).toHaveBeenCalledTimes(2);

    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();
    actionsMock.previewDraftWordMatches.mockResolvedValueOnce({ ok: false, reason: 'not-found' });
    (previewButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({ queryKey: STATUS_KEY, exact: true });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({ queryKey: STATUS_KEY, exact: true });
    expect(hasRevokedMeetingsPurge(SERVER, ORG_A)).toBe(false);
    expect(onMeetingNotFound).toHaveBeenCalledTimes(2);

    // Load a valid preview so confirmReplaceButton is mounted.
    (previewButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    tree = driver.flush();

    // Handler C: handleConfirmReplace (module-disabled + not-found)
    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();
    actionsMock.replaceDraftTranscriptWord.mockResolvedValueOnce({
      ok: false,
      reason: 'module-disabled',
    });
    (confirmReplaceButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({ queryKey: STATUS_KEY, exact: true });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({ queryKey: STATUS_KEY, exact: true });
    expect(hasRevokedMeetingsPurge(SERVER, ORG_A)).toBe(true);
    expect(onScopeRevoked).toHaveBeenCalledTimes(3);

    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();
    actionsMock.replaceDraftTranscriptWord.mockResolvedValueOnce({
      ok: false,
      reason: 'not-found',
    });
    (confirmReplaceButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({ queryKey: STATUS_KEY, exact: true });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({ queryKey: STATUS_KEY, exact: true });
    expect(hasRevokedMeetingsPurge(SERVER, ORG_A)).toBe(false);
    expect(onMeetingNotFound).toHaveBeenCalledTimes(3);

    // Handler D: handleAskVyLookalikes (module-disabled + not-found + cross-tenant fence)
    // Simulate production onScopeRevoked bumping meetingsCache.epoch() synchronously (clearScope)
    // to prove purgeLookalikesStatusQuery runs BEFORE onScopeRevoked rather than being skipped in finally.
    const onScopeRevokedWithEpochBump = vi.fn(() => {
      runtimeHarness.epoch += 1;
    });
    tree = driver.rerender({ onScopeRevoked: onScopeRevokedWithEpochBump });
    (fromTextInput(tree).props['onChangeText'] as (v: string) => void)('Crôp');
    (toTextInput(tree).props['onChangeText'] as (v: string) => void)('Crove');
    tree = driver.flush();

    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();
    queryHarness.invalidateQueries.mockClear();
    actionsMock.fetchWordLookalikeSuggestions.mockResolvedValueOnce({
      ok: false,
      reason: 'module-disabled',
    });
    (askVyButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({ queryKey: STATUS_KEY, exact: true });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({ queryKey: STATUS_KEY, exact: true });
    expect(hasRevokedMeetingsPurge(SERVER, ORG_A)).toBe(true);
    expect(queryHarness.invalidateQueries).not.toHaveBeenCalled();
    expect(onScopeRevokedWithEpochBump).toHaveBeenCalledTimes(1);

    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();
    queryHarness.invalidateQueries.mockClear();
    actionsMock.fetchWordLookalikeSuggestions.mockResolvedValueOnce({
      ok: false,
      reason: 'not-found',
    });
    (askVyButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    expect(queryHarness.cancelQueries).toHaveBeenCalledWith({ queryKey: STATUS_KEY, exact: true });
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({ queryKey: STATUS_KEY, exact: true });
    expect(hasRevokedMeetingsPurge(SERVER, ORG_A)).toBe(false);
    expect(queryHarness.invalidateQueries).not.toHaveBeenCalled();
    expect(onMeetingNotFound).toHaveBeenCalledTimes(4);

    // Mid-flight org switch must NOT purge the new tenant's cache.
    queryHarness.cancelQueries.mockClear();
    queryHarness.removeQueries.mockClear();
    const previewDeferred = createDeferred<MeetingActionOutcome<MeetingTranscriptWordMatches>>();
    actionsMock.previewDraftWordMatches.mockReturnValueOnce(previewDeferred.promise);
    (previewButton(tree).props['onPress'] as () => void)();
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    previewDeferred.resolve({ ok: false, reason: 'auth' });
    await flushMicrotasks();
    expect(queryHarness.cancelQueries).not.toHaveBeenCalled();
    expect(queryHarness.removeQueries).not.toHaveBeenCalled();
  });

  it('3. normalizes non-finite Vy token estimates, match occurrences, and retryAfterSeconds, and deduplicates/caps/dismisses NFC Vy suggestions', async () => {
    queryHarness.state.data = makeAvailableStatus({
      estimate: { inputTokens: Number.NaN, outputTokens: 120, cost: '10.0' },
    });
    actionsMock.previewDraftWordMatches.mockResolvedValueOnce({
      ok: true,
      value: makePreviewMatches({
        matches: [
          { segmentId: SEG_1, version: 'v1', occurrences: Number.NaN },
          { segmentId: SEG_2, version: 'v2', occurrences: -3 },
        ],
      }),
    });

    const nfd = 'Cro\u0302\u0301p';
    const nfc = 'Cr\u1ed1p';
    const manySuggestions: MeetingTranscriptWordLookalike[] = [
      makeVySuggestion({ token: nfd }),
      makeVySuggestion({ token: nfc }),
      makeVySuggestion({ token: `\u202E${nfc}\u200B` }),
      makeVySuggestion({ token: '\u202E\u200B' }),
      ...Array.from({ length: 24 }, (_, i) => makeVySuggestion({ token: `Word${i + 1}` })),
    ];
    actionsMock.fetchWordLookalikeSuggestions.mockResolvedValueOnce({
      ok: true,
      value: makeVyAnswer({ suggestions: manySuggestions }),
    });

    let tree = driver.render(makeProps());
    expect(collectText(tree).join(' ')).not.toContain('NaN');

    (fromTextInput(tree).props['onChangeText'] as (v: string) => void)('Crôp');
    (toTextInput(tree).props['onChangeText'] as (v: string) => void)('Crove');
    tree = driver.flush();

    (previewButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    tree = driver.flush();

    const boxes = checkboxPressables(tree);
    expect(boxes).toHaveLength(2);
    for (const box of boxes) {
      expect(String(box.props['accessibilityLabel'])).not.toMatch(/NaN|Infinity|-3/);
      expect(collectText(box).join(' ')).not.toMatch(/NaN|Infinity|-3/);
    }
    expect(collectText(tree).join(' ')).not.toMatch(/NaN|Infinity|-3/);

    // Ask Vy -> suggestions deduplicated across NFD/NFC/BiDi and capped at 20.
    (askVyButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    tree = driver.flush();

    expect(previewVyCandidateButtons(tree)).toHaveLength(VY_SUGGESTIONS_MAX);
    const firstDismiss = dismissVyCandidateButtons(tree)[0];
    if (!firstDismiss) throw new Error('Expected first dismiss button');
    expect(String(firstDismiss.props['accessibilityLabel'])).toContain(nfc);

    // Dismissing the NFC/NFD token hides all equivalent duplicates so it never reappears.
    (firstDismiss.props['onPress'] as () => void)();
    tree = driver.flush();
    const remainingDismissLabels = dismissVyCandidateButtons(tree).map((b) =>
      String(b.props['accessibilityLabel']),
    );
    expect(remainingDismissLabels.some((lbl) => lbl.includes(nfc))).toBe(false);

    // Non-finite retryAfterSeconds never renders NaN/Infinity in submitError.
    actionsMock.previewDraftWordMatches.mockResolvedValueOnce({
      ok: false,
      reason: 'rate-limited',
      retryAfterSeconds: Number.POSITIVE_INFINITY,
    });
    (previewButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    tree = driver.flush();
    const dangerText = collectText(bannersByTone(tree, 'danger')[0]).join(' ');
    expect(dangerText).not.toMatch(/NaN|Infinity/);
  });

  it('4. exposes alert/live-region accessibility on error and status banners, >= 48px touch targets, busy disabled guards, and AI-off replace', async () => {
    let tree = driver.render(makeProps());

    // validationError banner -> alert + assertive (bracket char rejected by validateWordTerm)
    actionsMock.previewDraftWordMatches.mockClear();
    (fromTextInput(tree).props['onChangeText'] as (v: string) => void)('[Crôp]');
    tree = driver.flush();
    (previewButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    tree = driver.flush();
    expect(actionsMock.previewDraftWordMatches).not.toHaveBeenCalled();
    const validationBanners = bannersByTone(tree, 'danger');
    expect(validationBanners).toHaveLength(1);
    expect(validationBanners[0]?.props['accessibilityRole']).toBe('alert');
    expect(validationBanners[0]?.props['accessibilityLiveRegion']).toBe('assertive');

    // submitError banner -> alert + assertive
    (fromTextInput(tree).props['onChangeText'] as (v: string) => void)('Crôp');
    (toTextInput(tree).props['onChangeText'] as (v: string) => void)('Crove');
    tree = driver.flush();
    actionsMock.previewDraftWordMatches.mockResolvedValueOnce({ ok: false, reason: 'offline' });
    (previewButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    tree = driver.flush();
    const submitBanners = bannersByTone(tree, 'danger');
    expect(submitBanners).toHaveLength(1);
    expect(submitBanners[0]?.props['accessibilityRole']).toBe('alert');
    expect(submitBanners[0]?.props['accessibilityLiveRegion']).toBe('assertive');

    // vyError banner -> alert + assertive
    actionsMock.fetchWordLookalikeSuggestions.mockResolvedValueOnce({
      ok: false,
      reason: 'rate-limited',
      retryAfterSeconds: 15,
    });
    (askVyButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    tree = driver.flush();
    const vyDangerBanners = bannersByTone(tree, 'danger');
    expect(vyDangerBanners.length).toBeGreaterThanOrEqual(2);
    for (const banner of vyDangerBanners) {
      expect(banner.props['accessibilityRole']).toBe('alert');
      expect(banner.props['accessibilityLiveRegion']).toBe('assertive');
    }

    // Load preview and Vy candidates so checkbox, close, and dismiss disabled guards can all be checked
    (previewButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    tree = driver.flush();
    (askVyButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    tree = driver.flush();
    const boxes = checkboxPressables(tree);
    expect(boxes).toHaveLength(2);
    for (const box of boxes) {
      const style = box.props['style'] as { minHeight?: number };
      expect(style.minHeight).toBeGreaterThanOrEqual(48);
    }

    // While replace is in flight, close button, checkboxes, and Vy dismiss button are disabled
    const replaceDeferred = createDeferred<MeetingActionOutcome<MeetingTranscriptWordReplaced>>();
    actionsMock.replaceDraftTranscriptWord.mockReturnValueOnce(replaceDeferred.promise);
    (confirmReplaceButton(tree).props['onPress'] as () => void)();
    tree = driver.flush();
    expect(closeButton(tree).props['disabled']).toBe(true);
    for (const box of checkboxPressables(tree)) {
      expect(box.props['disabled']).toBe(true);
    }
    for (const dismissBtn of dismissVyCandidateButtons(tree)) {
      expect(dismissBtn.props['disabled']).toBe(true);
    }

    // Resolve replace -> appliedBanner has polite live region
    replaceDeferred.resolve({
      ok: true,
      value: { meetingId: MEETING_1, segments: 2, occurrences: 2 },
    });
    await flushMicrotasks();
    tree = driver.flush();
    const appliedBanners = bannersByTone(tree, 'info');
    expect(
      appliedBanners.some((b) => b.props['accessibilityLiveRegion'] === 'polite'),
    ).toBe(true);

    // 100% AI-off deterministic flow works with zero Vy calls
    actionsMock.loadWordLookalikesStatus.mockClear();
    actionsMock.fetchWordLookalikeSuggestions.mockClear();
    tree = driver.rerender({ aiEnabled: false });
    expect(queryHarness.registered?.enabled).toBe(false);
    (fromTextInput(tree).props['onChangeText'] as (v: string) => void)('Crôp');
    (toTextInput(tree).props['onChangeText'] as (v: string) => void)('Crove');
    tree = driver.flush();
    (previewButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    tree = driver.flush();
    expect(checkboxPressables(tree)).toHaveLength(2);
    expect(actionsMock.loadWordLookalikesStatus).not.toHaveBeenCalled();
    expect(actionsMock.fetchWordLookalikeSuggestions).not.toHaveBeenCalled();
  });
});
