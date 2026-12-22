// SPDX-License-Identifier: AGPL-3.0-only
// Hardening regression tests for Mobile AskVyMeetingCard (#11446):
// 1. Strict live userId binding on askStatusQuery.enabled, cache purge on unmount & scope changes, and offline-safe session.subscribe.
// 2. Hermes-safe Unicode text hygiene via hermes-unicode.ts on sentences, plain hits, speaker chips, and onJumpToCitation payloads.
// 3. Finite numeric bounds (estimateTokens, dropped, retryAfterSeconds), sentence.sources deduplication/bounds, and clamped startSeconds.
// 4. Alert accessibility semantics (<View accessibilityRole="alert" accessibilityLiveRegion="polite">) and status/polite info notices.
// 5. Synchronous tap lock on onRetryTranscript (retryingTranscriptRef, disabled, rejection/throw safety, mount/scope fencing).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { MeetingActionFailureReason } from '../src/screens/meetings/actions.ts';
import {
  ASK_QUESTION_MIN,
  type MeetingAskAnswer,
  type MeetingAskLines,
  type MeetingAskStatus,
  type MeetingSearchHit,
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

const queryClientMock = vi.hoisted(() => ({
  removeQueries: vi.fn(),
}));

const queryHarness = vi.hoisted(() => ({
  registeredStatus: null as RegisteredQuery | null,
  statusState: {
    data: undefined as MeetingAskStatus | undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => ({ data: undefined, error: null })),
  } as MockQueryState<MeetingAskStatus>,
}));

const actionsMock = vi.hoisted(() => ({
  loadMeetingAskStatus: vi.fn(),
  askVyOverMeetingTranscript: vi.fn(),
  searchMeetingAskLines: vi.fn(),
}));

const stubComponents = vi.hoisted(() => {
  const ActivityIndicator = (props: Record<string, unknown>) => props;
  const Pressable = (props: Record<string, unknown>) => props;
  const Text = (props: Record<string, unknown>) => props;
  const TextInput = (props: Record<string, unknown>) => props;
  const View = (props: Record<string, unknown>) => props;
  const Banner = (props: Record<string, unknown>) => props;
  const Body = (props: Record<string, unknown>) => props;
  const PrimaryButton = (props: Record<string, unknown>) => props;
  const SecondaryButton = (props: Record<string, unknown>) => props;
  const SectionHeading = (props: Record<string, unknown>) => props;
  const set = new Set<unknown>([
    ActivityIndicator,
    Pressable,
    Text,
    TextInput,
    View,
    Banner,
    Body,
    PrimaryButton,
    SecondaryButton,
    SectionHeading,
  ]);
  return {
    ActivityIndicator,
    Pressable,
    Text,
    TextInput,
    View,
    Banner,
    Body,
    PrimaryButton,
    SecondaryButton,
    SectionHeading,
    set,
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
    useQueryClient: () => queryClientMock,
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
  loadMeetingAskStatus: (...args: unknown[]) => actionsMock.loadMeetingAskStatus(...args),
  askVyOverMeetingTranscript: (...args: unknown[]) => actionsMock.askVyOverMeetingTranscript(...args),
  searchMeetingAskLines: (...args: unknown[]) => actionsMock.searchMeetingAskLines(...args),
}));

const {
  AskVyMeetingCard,
  clampCitationStartSeconds,
  dedupeSentenceSourceIndices,
  safeAskEstimateTokens,
  safeDroppedSentenceCount,
  sanitizeAskVySpeakerLabel,
} = await import('../src/screens/meetings/AskVyMeetingCard.tsx');

type CardProps = Parameters<typeof AskVyMeetingCard>[0];

const t = createTranslator('vi');
const MOBILE_ROOT = join(import.meta.dirname, '..');
const SERVER_A = 'https://api.example.test';
const SERVER_B = 'https://api-2.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const SEG_1 = '00000000-0000-4000-8000-000000000301';
const SEG_2 = '00000000-0000-4000-8000-000000000302';

function makeHit(overrides: Partial<MeetingSearchHit> = {}): MeetingSearchHit {
  return {
    meetingId: MEETING_1,
    meetingTitle: 'Họp báo giá quý 1',
    heldAt: '2026-12-18T09:00:00.000Z',
    segmentId: SEG_1,
    startSeconds: 45,
    speakerLabel: 'Trần Thị Lan',
    text: 'Thống nhất chiết khấu 10% cho đơn đầu tiên.',
    stage: 'published',
    ...overrides,
  };
}

function makeStatus(overrides: Partial<MeetingAskStatus> = {}): MeetingAskStatus {
  return {
    enabled: true,
    reason: null,
    estimate: {
      inputTokens: 6800,
      outputTokens: 600,
      cost: '120',
    },
    ...overrides,
  };
}

function makeAnswer(overrides: Partial<MeetingAskAnswer> = {}): MeetingAskAnswer {
  const source = makeHit();
  return {
    state: 'answered',
    errorCode: null,
    sentences: [{ text: 'Hai bên thống nhất chiết khấu 10% cho đơn đầu tiên.', sources: [0] }],
    sources: [source],
    hits: [],
    dropped: 0,
    ...overrides,
  };
}

function makePlainLines(lines: MeetingSearchHit[] = [makeHit()]): MeetingAskLines {
  return { lines };
}

function makeQueryError(
  reason: MeetingActionFailureReason,
  retryAfterSeconds: number | null = null,
): MockQueryError {
  return Object.assign(new Error(reason), {
    reason,
    retryAfterSeconds,
  });
}

function makeProps(overrides: Partial<CardProps> = {}): CardProps {
  return {
    meetingId: MEETING_1,
    serverUrl: SERVER_A,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'member',
    locale: 'vi',
    aiEnabled: true,
    isReadOnly: false,
    hasTranscript: true,
    canPlayAudio: true,
    transcriptSignature: 'published:1:abc123',
    citationNotice: null,
    onDismissCitationNotice: vi.fn(),
    onRetryTranscript: vi.fn(),
    onJumpToCitation: vi.fn(),
    onScopeRevoked: vi.fn(),
    onMeetingNotFound: vi.fn(),
    ...overrides,
  };
}

function visitTree(
  node: ReactNode,
  onElement: (el: ReactElement<Record<string, unknown>>, ancestors: ReactElement<Record<string, unknown>>[]) => void,
  ancestors: ReactElement<Record<string, unknown>>[] = [],
): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) visitTree(child, onElement, ancestors);
    return;
  }
  if (!isValidElement(node)) return;
  const el = node as ReactElement<Record<string, unknown>>;
  if (typeof el.type === 'function' && !stubComponents.set.has(el.type)) {
    const rendered = (el.type as (props: Record<string, unknown>) => ReactNode)(el.props);
    visitTree(rendered, onElement, ancestors);
    return;
  }
  onElement(el, ancestors);
  if ('children' in el.props) {
    visitTree(el.props['children'] as ReactNode, onElement, [...ancestors, el]);
  }
}

function findElementsByType(
  node: ReactNode,
  component: unknown,
): Array<ReactElement<Record<string, unknown>>> {
  const out: Array<ReactElement<Record<string, unknown>>> = [];
  visitTree(node, (el) => {
    if (el.type === component) out.push(el);
  });
  return out;
}

function findPrimaryButton(node: ReactNode): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.PrimaryButton)[0];
}

function findSecondaryButtonByLabel(
  node: ReactNode,
  label: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.SecondaryButton).find(
    (el) => el.props['label'] === label,
  );
}

function findTextInput(node: ReactNode): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.TextInput)[0];
}

function findBodyTexts(node: ReactNode): string[] {
  return findElementsByType(node, stubComponents.Body)
    .map((el) => el.props['children'])
    .filter((child): child is string => typeof child === 'string');
}

function findTextStrings(node: ReactNode): string[] {
  return findElementsByType(node, stubComponents.Text)
    .map((el) => el.props['children'])
    .filter((child): child is string => typeof child === 'string');
}

function findBannerWrappers(
  node: ReactNode,
): Array<{
  banner: ReactElement<Record<string, unknown>>;
  parentView: ReactElement<Record<string, unknown>> | undefined;
  bodyTexts: string[];
}> {
  const out: Array<{
    banner: ReactElement<Record<string, unknown>>;
    parentView: ReactElement<Record<string, unknown>> | undefined;
    bodyTexts: string[];
  }> = [];
  const bannerType: unknown = stubComponents.Banner;
  const viewType: unknown = stubComponents.View;
  visitTree(node, (el, ancestors) => {
    if ((el.type as unknown) === bannerType) {
      const parentView = [...ancestors].reverse().find((anc) => (anc.type as unknown) === viewType);
      out.push({
        banner: el,
        parentView,
        bodyTexts: findBodyTexts(el.props['children'] as ReactNode),
      });
    }
  });
  return out;
}

function getQuestionValue(node: ReactNode): string {
  const input = findTextInput(node);
  if (!input) throw new Error('Expected TextInput to be rendered');
  return String(input.props['value'] ?? '');
}

function setQuestionValue(node: ReactNode, next: string): void {
  const input = findTextInput(node);
  if (!input) throw new Error('Expected TextInput to be rendered');
  const onChangeText = input.props['onChangeText'];
  if (typeof onChangeText !== 'function') throw new Error('Expected TextInput.onChangeText');
  (onChangeText as (value: string) => void)(next);
}

function pressElement(el: ReactElement<Record<string, unknown>> | undefined): void {
  if (!el) throw new Error('Expected interactive element to be present');
  const onPress = el.props['onPress'];
  if (typeof onPress !== 'function') throw new Error('Expected element onPress');
  (onPress as () => void)();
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

    const tree = AskVyMeetingCard(props);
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
    return tree;
  }

  function flush(): ReactNode {
    if (!latestProps) throw new Error('Card has not been rendered yet');
    return render(latestProps);
  }

  function unmount(): void {
    for (const rec of hookDriver.effects) {
      if (rec && typeof rec.cleanup === 'function') {
        rec.cleanup();
      }
    }
    hookDriver.effects = [];
    hookDriver.pendingEffects = [];
    hookDriver.dirty = false;
  }

  return {
    render,
    flush,
    unmount,
    tree: () => latestTree,
  };
}

async function flushMicrotasks(ticks = 8): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

function resetAllHarnesses(): void {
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
    serverUrl: SERVER_A,
    orgSlug: ORG_A,
  };
  runtimeHarness.boundUserId = USER_1;
  runtimeHarness.listeners.clear();
  runtimeHarness.reportKernelError.mockReset();
  runtimeHarness.clientFor.mockClear();

  queryClientMock.removeQueries.mockReset();

  queryHarness.registeredStatus = null;
  queryHarness.statusState = {
    data: makeStatus(),
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => ({ data: undefined, error: null })),
  };

  actionsMock.loadMeetingAskStatus.mockReset();
  actionsMock.askVyOverMeetingTranscript.mockReset();
  actionsMock.searchMeetingAskLines.mockReset();
}

describe('AskVyMeetingCard pure hardening helpers (#11446)', () => {
  it('clamps citation startSeconds to finite non-negative integers', () => {
    expect(clampCitationStartSeconds(45)).toBe(45);
    expect(clampCitationStartSeconds(45.95)).toBe(45);
    expect(clampCitationStartSeconds(0)).toBe(0);
    expect(Object.is(clampCitationStartSeconds(-0), 0)).toBe(true);
    expect(clampCitationStartSeconds(-12.3)).toBe(0);
    expect(clampCitationStartSeconds(Number.NaN)).toBe(0);
    expect(clampCitationStartSeconds(Number.POSITIVE_INFINITY)).toBe(0);
    expect(clampCitationStartSeconds(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(clampCitationStartSeconds(undefined)).toBe(0);
    expect(clampCitationStartSeconds('45')).toBe(0);
  });

  it('scrubs speaker labels using Hermes-safe Unicode hygiene', () => {
    const poisoned = `\u202ETr\u0007a\u0302\u0300n\u200B Th\u0085\u0069\u0323\uFEFF Lan\uD800`;
    expect(sanitizeAskVySpeakerLabel(poisoned)).toBe('Trần Th ị Lan');
    expect(sanitizeAskVySpeakerLabel('\u202ETrần\u200B Thị\u0007 Lan\uD800\uDC01\uDC00')).toBe(
      'Trần Thị Lan\uD800\uDC01',
    );
    expect(sanitizeAskVySpeakerLabel('\u202E\u200B\u0000\uD800')).toBe('');
    expect(sanitizeAskVySpeakerLabel(null)).toBe('');
  });

  it('guards estimateTokens against non-finite, negative, or overflowing values', () => {
    expect(safeAskEstimateTokens({ inputTokens: 6800, outputTokens: 600 })).toBe(7400);
    expect(safeAskEstimateTokens({ inputTokens: 0, outputTokens: 0 })).toBe(0);
    expect(safeAskEstimateTokens({ inputTokens: 12.7, outputTokens: 3.8 })).toBe(16);
    expect(safeAskEstimateTokens({ inputTokens: Number.NaN, outputTokens: 100 })).toBeNull();
    expect(safeAskEstimateTokens({ inputTokens: 100, outputTokens: Number.POSITIVE_INFINITY })).toBeNull();
    expect(safeAskEstimateTokens({ inputTokens: -1, outputTokens: 100 })).toBeNull();
    expect(safeAskEstimateTokens({ inputTokens: 1e308, outputTokens: 1e308 })).toBeNull();
    expect(safeAskEstimateTokens(null)).toBeNull();
  });

  it('guards dropped sentence counts to finite non-negative integers', () => {
    expect(safeDroppedSentenceCount(0)).toBe(0);
    expect(safeDroppedSentenceCount(3)).toBe(3);
    expect(safeDroppedSentenceCount(2.9)).toBe(2);
    expect(safeDroppedSentenceCount(0.5)).toBe(0);
    expect(safeDroppedSentenceCount(-2)).toBe(0);
    expect(safeDroppedSentenceCount(Number.NaN)).toBe(0);
    expect(safeDroppedSentenceCount(Number.POSITIVE_INFINITY)).toBe(0);
    expect(safeDroppedSentenceCount(undefined)).toBe(0);
  });

  it('deduplicates and bounds sentence.sources indices', () => {
    expect(
      dedupeSentenceSourceIndices(
        [0, 1, 0, -1, 2, 1.5, Number.NaN, Number.POSITIVE_INFINITY, -0, 1],
        2,
      ),
    ).toEqual([0, 1]);
    expect(dedupeSentenceSourceIndices([0, 1], 0)).toEqual([]);
    expect(dedupeSentenceSourceIndices(null, 3)).toEqual([]);
  });
});

describe('AskVyMeetingCard hardening behaviors (#11446)', () => {
  let driver = createCardDriver();

  beforeEach(() => {
    resetAllHarnesses();
    driver = createCardDriver();
  });

  afterEach(() => {
    driver.unmount();
  });

  it('purges askStatusQueryKey on unmount and on serverUrl/orgSlug/userId/meetingId scope changes', () => {
    driver.render(makeProps());
    queryClientMock.removeQueries.mockClear();

    // Switching meetingId purges prior key.
    driver.render(makeProps({ meetingId: MEETING_2 }));
    expect(queryClientMock.removeQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'ask-status', SERVER_A, ORG_A, USER_1, 'ai1'],
      exact: true,
    });

    // Switching orgSlug purges ORG_A key.
    queryClientMock.removeQueries.mockClear();
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_B };
    driver.render(makeProps({ meetingId: MEETING_2, orgSlug: ORG_B }));
    expect(queryClientMock.removeQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'ask-status', SERVER_A, ORG_A, USER_1, 'ai1'],
      exact: true,
    });

    // Switching userId purges USER_1 key.
    queryClientMock.removeQueries.mockClear();
    runtimeHarness.boundUserId = USER_2;
    driver.render(makeProps({ meetingId: MEETING_2, orgSlug: ORG_B, userId: USER_2 }));
    expect(queryClientMock.removeQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'ask-status', SERVER_A, ORG_B, USER_1, 'ai1'],
      exact: true,
    });

    // Switching serverUrl purges SERVER_A key.
    queryClientMock.removeQueries.mockClear();
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER_B, orgSlug: ORG_B };
    driver.render(
      makeProps({
        meetingId: MEETING_2,
        serverUrl: SERVER_B,
        orgSlug: ORG_B,
        userId: USER_2,
      }),
    );
    expect(queryClientMock.removeQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'ask-status', SERVER_A, ORG_B, USER_2, 'ai1'],
      exact: true,
    });

    // Unmounting purges the active scope's key.
    queryClientMock.removeQueries.mockClear();
    driver.unmount();
    expect(queryClientMock.removeQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'ask-status', SERVER_B, ORG_B, USER_2, 'ai1'],
      exact: true,
    });
  });

  it('gates askStatusQuery.enabled on live strict user binding and avoids infinite spinner when unbound or mismatched', () => {
    queryHarness.statusState.data = undefined;
    queryHarness.statusState.isPending = true;

    // Active matching session enables status query.
    let tree = driver.render(makeProps());
    expect(queryHarness.registeredStatus?.enabled).toBe(true);
    expect(findElementsByType(tree, stubComponents.ActivityIndicator)).toHaveLength(1);

    // Unbound boundUserId disables query and removes spinner.
    runtimeHarness.boundUserId = null;
    tree = driver.render(makeProps());
    expect(queryHarness.registeredStatus?.enabled).toBe(false);
    expect(findElementsByType(tree, stubComponents.ActivityIndicator)).toHaveLength(0);
    expect(findPrimaryButton(tree)?.props['disabled']).toBe(true);

    // Mismatched boundUserId disables query.
    runtimeHarness.boundUserId = USER_2;
    tree = driver.render(makeProps());
    expect(queryHarness.registeredStatus?.enabled).toBe(false);
    expect(findElementsByType(tree, stubComponents.ActivityIndicator)).toHaveLength(0);

    // Session readOnly disables query even if isReadOnly prop has not updated yet.
    runtimeHarness.boundUserId = USER_1;
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      readOnly: true,
    };
    tree = driver.render(makeProps({ isReadOnly: false }));
    expect(queryHarness.registeredStatus?.enabled).toBe(false);
    expect(findElementsByType(tree, stubComponents.ActivityIndicator)).toHaveLength(0);

    // Locked session disables query.
    runtimeHarness.sessionState = { status: 'locked', serverUrl: SERVER_A };
    tree = driver.render(makeProps({ isReadOnly: false }));
    expect(queryHarness.registeredStatus?.enabled).toBe(false);

    // Whitespace-only userId fails closed even if boundUserId also equals whitespace.
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_A };
    runtimeHarness.boundUserId = '   ';
    tree = driver.render(makeProps({ userId: '   ' }));
    expect(queryHarness.registeredStatus?.enabled).toBe(false);
  });

  it('preserves rendered answers on legitimate offline readOnly transitions while still wiping on revocation/mismatch/epoch bump', async () => {
    actionsMock.askVyOverMeetingTranscript.mockResolvedValueOnce({ ok: true, value: makeAnswer() });

    const onDismiss = vi.fn();
    let tree = driver.render(makeProps({ onDismissCitationNotice: onDismiss }));
    setQuestionValue(tree, 'Chiết khấu đã chốt bao nhiêu phần trăm?');
    tree = driver.flush();
    pressElement(findPrimaryButton(tree));
    await flushMicrotasks();
    tree = driver.flush();
    expect(findBodyTexts(tree)).toContain('Hai bên thống nhất chiết khấu 10% cho đơn đầu tiên.');

    // Transition to legitimate offline read-only for the same tenant/user/epoch.
    queryClientMock.removeQueries.mockClear();
    onDismiss.mockClear();
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      readOnly: true,
    };
    runtimeHarness.emitSessionChange();
    tree = driver.render(makeProps({ isReadOnly: true, onDismissCitationNotice: onDismiss }));

    // Existing answer and question stay readable offline; no spurious wipe or cache purge.
    expect(getQuestionValue(tree)).toBe('Chiết khấu đã chốt bao nhiêu phần trăm?');
    expect(findBodyTexts(tree)).toContain('Hai bên thống nhất chiết khấu 10% cho đơn đầu tiên.');
    expect(onDismiss).not.toHaveBeenCalled();
    expect(queryClientMock.removeQueries).not.toHaveBeenCalled();

    // Unrelated session notification while offline read-only also preserves state.
    runtimeHarness.emitSessionChange();
    tree = driver.flush();
    expect(getQuestionValue(tree)).toBe('Chiết khấu đã chốt bao nhiêu phần trăm?');
    expect(findBodyTexts(tree)).toContain('Hai bên thống nhất chiết khấu 10% cho đơn đầu tiên.');

    // Tenant/user mismatch while offline immediately purges cache and wipes conversation state.
    runtimeHarness.boundUserId = USER_2;
    runtimeHarness.emitSessionChange();
    tree = driver.flush();

    expect(getQuestionValue(tree)).toBe('');
    expect(findBodyTexts(tree)).not.toContain('Hai bên thống nhất chiết khấu 10% cho đơn đầu tiên.');
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(queryClientMock.removeQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'ask-status', SERVER_A, ORG_A, USER_1, 'ai1'],
      exact: true,
    });
  });

  it('cancels in-flight online requests on offline readOnly transition without wiping typed question', async () => {
    const deferred = createDeferred<{ ok: true; value: MeetingAskAnswer }>();
    actionsMock.askVyOverMeetingTranscript.mockReturnValueOnce(deferred.promise);

    let tree = driver.render(makeProps());
    setQuestionValue(tree, 'Chiết khấu đã chốt bao nhiêu phần trăm?');
    tree = driver.flush();
    pressElement(findPrimaryButton(tree));
    tree = driver.flush();
    expect(findPrimaryButton(tree)?.props['busy']).toBe(true);

    // Go offline while request is in flight: cancels spinner/lock, preserves typed question.
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      readOnly: true,
    };
    runtimeHarness.emitSessionChange();
    tree = driver.flush();
    expect(findPrimaryButton(tree)?.props['busy']).toBe(false);
    expect(getQuestionValue(tree)).toBe('Chiết khấu đã chốt bao nhiêu phần trăm?');

    // Late online resolution is discarded cleanly.
    deferred.resolve({ ok: true, value: makeAnswer() });
    await flushMicrotasks();
    tree = driver.flush();
    expect(findBodyTexts(tree)).not.toContain('Hai bên thống nhất chiết khấu 10% cho đơn đầu tiên.');
  });

  it('scrubs BiDi, controls, zero-width, and lone surrogates from Vy sentences, plain hits, chips, and onJumpToCitation', async () => {
    const dirtySource = makeHit({
      segmentId: SEG_1,
      startSeconds: 65.9,
      speakerLabel: '\u202ETrần\u0007 Thị\u200B Lan\uD800',
      text: '\u202EChốt\u0007 chiết\u200B khấu\u0085 10%\uFEFF\uD800',
    });
    const secondSource = makeHit({
      segmentId: SEG_2,
      startSeconds: Number.NaN,
      speakerLabel: 'Nguyễn Văn An',
      text: 'Giao hàng tuần sau.',
    });
    actionsMock.askVyOverMeetingTranscript.mockResolvedValueOnce({
      ok: true,
      value: makeAnswer({
        sentences: [
          {
            text: '\u202EHai bên\u0007 thống nhất\u200B chiết khấu\uFEFF 10%.\uD800',
            sources: [0, 0, -1, 99, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1, 0],
          },
        ],
        sources: [dirtySource, secondSource],
        dropped: 2.9,
      }),
    });

    const onJumpToCitation = vi.fn();
    let tree = driver.render(makeProps({ onJumpToCitation }));
    setQuestionValue(tree, 'Chiết khấu đã chốt bao nhiêu phần trăm?');
    tree = driver.flush();
    pressElement(findPrimaryButton(tree));
    await flushMicrotasks();
    tree = driver.flush();

    // Sentence text scrubbed cleanly; dropped floored to 2.
    expect(findBodyTexts(tree)).toContain('Hai bên thống nhất chiết khấu 10%.');
    expect(findTextStrings(tree)).toContain(t('meetings.detail.ask.dropped', { count: '2' }));

    // Duplicate & out-of-range citation indices deduplicated to [0, 1].
    const chips = findElementsByType(tree, stubComponents.Pressable);
    expect(chips).toHaveLength(2);
    const chipTexts = chips.flatMap((chip) => findTextStrings(chip));
    expect(chipTexts).toEqual(['[01:05] Trần Thị Lan', '[00:00] Nguyễn Văn An']);
    for (const chip of chips) {
      const a11yLabel = String(chip.props['accessibilityLabel'] ?? '');
      expect(a11yLabel).not.toContain('\u202E');
      expect(a11yLabel).not.toContain('\u0007');
      expect(a11yLabel).not.toContain('\u200B');
      expect(a11yLabel).not.toContain('\uD800');
    }

    // onJumpToCitation receives clamped integer startSeconds and scrubbed speakerLabel.
    pressElement(chips[0]);
    expect(onJumpToCitation).toHaveBeenNthCalledWith(1, {
      segmentId: SEG_1,
      startSeconds: 65,
      speakerLabel: 'Trần Thị Lan',
    });
    pressElement(chips[1]);
    expect(onJumpToCitation).toHaveBeenNthCalledWith(2, {
      segmentId: SEG_2,
      startSeconds: 0,
      speakerLabel: 'Nguyễn Văn An',
    });

    // AI-off plain search also scrubs hit.text, speaker chip, and clamps startSeconds.
    onJumpToCitation.mockClear();
    actionsMock.searchMeetingAskLines.mockResolvedValueOnce({
      ok: true,
      value: makePlainLines([
        makeHit({
          segmentId: SEG_1,
          startSeconds: -15,
          speakerLabel: '\u202EPhạm\u200B Minh\uDC00',
          text: '\u202EDòng\u0007 thuần\u200B sạch\uD800',
        }),
      ]),
    });

    tree = driver.render(makeProps({ aiEnabled: false, onJumpToCitation }));
    setQuestionValue(tree, 'chiết khấu');
    tree = driver.flush();
    pressElement(findPrimaryButton(tree));
    await flushMicrotasks();
    tree = driver.flush();

    expect(findBodyTexts(tree)).toContain('Dòng thuần sạch');
    const plainChips = findElementsByType(tree, stubComponents.Pressable);
    expect(plainChips).toHaveLength(1);
    expect(findTextStrings(plainChips[0])).toEqual(['[00:00] Phạm Minh']);
    pressElement(plainChips[0]);
    expect(onJumpToCitation).toHaveBeenCalledWith({
      segmentId: SEG_1,
      startSeconds: 0,
      speakerLabel: 'Phạm Minh',
    });
  });

  it('never renders NaN or Infinity for non-finite estimateTokens, dropped counts, or retryAfterSeconds', async () => {
    queryHarness.statusState.data = makeStatus({
      estimate: {
        inputTokens: Number.NaN,
        outputTokens: Number.POSITIVE_INFINITY,
        cost: null,
      },
    });
    actionsMock.askVyOverMeetingTranscript.mockResolvedValueOnce({
      ok: true,
      value: makeAnswer({
        dropped: Number.POSITIVE_INFINITY,
      }),
    });

    let tree = driver.render(makeProps());
    for (const text of [...findBodyTexts(tree), ...findTextStrings(tree)]) {
      expect(text).not.toContain('NaN');
      expect(text).not.toContain('Infinity');
    }

    setQuestionValue(tree, 'Chiết khấu đã chốt bao nhiêu phần trăm?');
    tree = driver.flush();
    pressElement(findPrimaryButton(tree));
    await flushMicrotasks();
    tree = driver.flush();

    for (const text of [...findBodyTexts(tree), ...findTextStrings(tree)]) {
      expect(text).not.toContain('NaN');
      expect(text).not.toContain('Infinity');
    }

    // Non-finite status retryAfterSeconds falls back to generic rate-limited copy.
    queryHarness.statusState = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: makeQueryError('rate-limited', Number.POSITIVE_INFINITY),
      refetch: vi.fn(async () => ({ data: undefined, error: null })),
    };
    tree = driver.render(makeProps());
    expect(findBodyTexts(tree)).toContain(t('meetings.detail.error.rateLimited'));
    for (const text of findBodyTexts(tree)) {
      expect(text).not.toContain('Infinity');
      expect(text).not.toContain('NaN');
    }

    // Non-finite submit ask-busy retryAfterSeconds falls back cleanly without rendering NaN/Infinity.
    queryHarness.statusState = {
      data: makeStatus(),
      isPending: false,
      isFetching: false,
      isError: false,
      error: null,
      refetch: vi.fn(async () => ({ data: undefined, error: null })),
    };
    actionsMock.askVyOverMeetingTranscript.mockResolvedValueOnce({
      ok: false,
      reason: 'ask-busy',
      retryAfterSeconds: Number.NaN,
    });
    tree = driver.render(makeProps());
    setQuestionValue(tree, 'Chiết khấu đã chốt bao nhiêu phần trăm?');
    tree = driver.flush();
    pressElement(findPrimaryButton(tree));
    await flushMicrotasks();
    tree = driver.flush();
    expect(findBodyTexts(tree)).toContain(t('meetings.detail.ask.error.busy'));
    for (const text of findBodyTexts(tree)) {
      expect(text).not.toContain('Infinity');
      expect(text).not.toContain('NaN');
    }
  });

  it('wraps all error/warning Banners in alert+polite Views and non-error loading/info notices in status+polite Views', async () => {
    // 1. Offline warning banner -> alert + polite
    let tree = driver.render(makeProps({ isReadOnly: true }));
    let banners = findBannerWrappers(tree);
    expect(banners).toHaveLength(1);
    expect(banners[0]?.parentView?.props['accessibilityRole']).toBe('alert');
    expect(banners[0]?.parentView?.props['accessibilityLiveRegion']).toBe('polite');

    // 2. Status checking loading notice -> role="status" + polite (not alert)
    queryHarness.statusState = {
      data: undefined,
      isPending: true,
      isFetching: true,
      isError: false,
      error: null,
      refetch: vi.fn(async () => ({ data: undefined, error: null })),
    };
    tree = driver.render(makeProps({ isReadOnly: false }));
    const statusViews = findElementsByType(tree, stubComponents.View).filter(
      (v) => v.props['role'] === 'status' && v.props['accessibilityLiveRegion'] === 'polite',
    );
    expect(statusViews.length).toBeGreaterThanOrEqual(1);

    // 3. Status error banner -> alert + polite
    queryHarness.statusState = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: makeQueryError('refused'),
      refetch: vi.fn(async () => ({ data: undefined, error: null })),
    };
    tree = driver.render(makeProps());
    banners = findBannerWrappers(tree);
    expect(banners[0]?.parentView?.props['accessibilityRole']).toBe('alert');
    expect(banners[0]?.parentView?.props['accessibilityLiveRegion']).toBe('polite');

    // 4. Blocked reason info banner -> role="status" + polite
    queryHarness.statusState = {
      data: makeStatus({ enabled: false, reason: 'budget' }),
      isPending: false,
      isFetching: false,
      isError: false,
      error: null,
      refetch: vi.fn(async () => ({ data: undefined, error: null })),
    };
    tree = driver.render(makeProps());
    banners = findBannerWrappers(tree);
    expect(banners[0]?.parentView?.props['role']).toBe('status');
    expect(banners[0]?.parentView?.props['accessibilityLiveRegion']).toBe('polite');
    expect(banners[0]?.parentView?.props['accessibilityRole']).toBeUndefined();

    // 5. Validation error banner -> alert + polite
    queryHarness.statusState.data = makeStatus();
    tree = driver.render(makeProps());
    setQuestionValue(tree, 'a');
    tree = driver.flush();
    pressElement(findPrimaryButton(tree));
    tree = driver.flush();
    banners = findBannerWrappers(tree);
    expect(
      banners.some((b) =>
        b.bodyTexts.includes(
          t('meetings.detail.ask.validation.tooShort', { min: String(ASK_QUESTION_MIN) }),
        ),
      ),
    ).toBe(true);
    for (const b of banners) {
      expect(b.parentView?.props['accessibilityRole']).toBe('alert');
      expect(b.parentView?.props['accessibilityLiveRegion']).toBe('polite');
    }

    // 6. Submit error banner -> alert + polite
    actionsMock.askVyOverMeetingTranscript.mockResolvedValueOnce({ ok: false, reason: 'ask-busy', retryAfterSeconds: 12 });
    setQuestionValue(tree, 'Chiết khấu đã chốt bao nhiêu phần trăm?');
    tree = driver.flush();
    pressElement(findPrimaryButton(tree));
    await flushMicrotasks();
    tree = driver.flush();
    banners = findBannerWrappers(tree);
    expect(banners).toHaveLength(1);
    expect(banners[0]?.parentView?.props['accessibilityRole']).toBe('alert');
    expect(banners[0]?.parentView?.props['accessibilityLiveRegion']).toBe('polite');

    // 7. askAnswer.state === 'failed' banner -> alert + polite
    actionsMock.askVyOverMeetingTranscript.mockResolvedValueOnce({
      ok: true,
      value: makeAnswer({
        state: 'failed',
        errorCode: 'AI_BUDGET_EXHAUSTED',
        sentences: [],
        sources: [],
        hits: [],
      }),
    });
    pressElement(findPrimaryButton(tree));
    await flushMicrotasks();
    tree = driver.flush();
    banners = findBannerWrappers(tree);
    expect(banners).toHaveLength(1);
    expect(banners[0]?.parentView?.props['accessibilityRole']).toBe('alert');
    expect(banners[0]?.parentView?.props['accessibilityLiveRegion']).toBe('polite');

    // 8. citationNotice: error & offline -> alert+polite; loading & empty -> status+polite
    for (const kind of ['error', 'offline'] as const) {
      tree = driver.render(makeProps({ citationNotice: { kind } }));
      const noticeBanner = findBannerWrappers(tree).at(-1);
      expect(noticeBanner?.parentView?.props['accessibilityRole']).toBe('alert');
      expect(noticeBanner?.parentView?.props['accessibilityLiveRegion']).toBe('polite');
    }
    for (const kind of ['loading', 'empty'] as const) {
      tree = driver.render(makeProps({ citationNotice: { kind } }));
      const noticeBanner = findBannerWrappers(tree).at(-1);
      expect(noticeBanner?.parentView?.props['role']).toBe('status');
      expect(noticeBanner?.parentView?.props['accessibilityLiveRegion']).toBe('polite');
      expect(noticeBanner?.parentView?.props['accessibilityRole']).toBeUndefined();
    }
  });

  it('guards reloadTranscript with synchronous retryingTranscriptRef lock, rejection handling, and scope/unmount fencing', async () => {
    const deferred1 = createDeferred<void>();
    const onRetryTranscript = vi.fn(() => deferred1.promise);

    let tree = driver.render(
      makeProps({
        citationNotice: { kind: 'error' },
        onRetryTranscript,
      }),
    );

    const reloadBtn = findSecondaryButtonByLabel(tree, t('meetings.detail.ask.reloadTranscript'));
    expect(reloadBtn).toBeDefined();
    expect(reloadBtn?.props['disabled']).toBe(false);
    expect(reloadBtn?.props['busy']).toBe(false);

    // Same-tick rapid taps invoke onRetryTranscript only once.
    pressElement(reloadBtn);
    pressElement(reloadBtn);
    expect(onRetryTranscript).toHaveBeenCalledTimes(1);

    // Re-rendered button shows busy + disabled while in flight.
    tree = driver.flush();
    const busyBtn = findSecondaryButtonByLabel(tree, t('meetings.detail.ask.reloadTranscript'));
    expect(busyBtn?.props['disabled']).toBe(true);
    expect(busyBtn?.props['busy']).toBe(true);
    pressElement(busyBtn);
    expect(onRetryTranscript).toHaveBeenCalledTimes(1);

    // Rejecting promise is swallowed cleanly (no unhandled rejection) and unlocks button.
    deferred1.reject(new Error('network-down'));
    await flushMicrotasks();
    tree = driver.flush();
    const unlockedBtn = findSecondaryButtonByLabel(tree, t('meetings.detail.ask.reloadTranscript'));
    expect(unlockedBtn?.props['disabled']).toBe(false);
    expect(unlockedBtn?.props['busy']).toBe(false);

    // Synchronous throw also unlocks cleanly.
    const throwingRetry = vi.fn(() => {
      throw new Error('sync-boom');
    });
    tree = driver.render(
      makeProps({
        citationNotice: { kind: 'empty' },
        onRetryTranscript: throwingRetry,
      }),
    );
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.ask.reloadTranscript')));
    tree = driver.flush();
    expect(throwingRetry).toHaveBeenCalledTimes(1);
    expect(
      findSecondaryButtonByLabel(tree, t('meetings.detail.ask.reloadTranscript'))?.props['disabled'],
    ).toBe(false);

    // While asking === true, reloadTranscript is disabled and ignores taps.
    const deferredAsk = createDeferred<{ ok: true; value: MeetingAskAnswer }>();
    actionsMock.askVyOverMeetingTranscript.mockReturnValueOnce(deferredAsk.promise);
    const retryWhileAsking = vi.fn();
    tree = driver.render(
      makeProps({
        citationNotice: { kind: 'error' },
        onRetryTranscript: retryWhileAsking,
      }),
    );
    setQuestionValue(tree, 'Chiết khấu đã chốt bao nhiêu phần trăm?');
    tree = driver.flush();
    pressElement(findPrimaryButton(tree));
    tree = driver.flush();
    const disabledWhileAsking = findSecondaryButtonByLabel(
      tree,
      t('meetings.detail.ask.reloadTranscript'),
    );
    expect(disabledWhileAsking?.props['disabled']).toBe(true);
    pressElement(disabledWhileAsking);
    expect(retryWhileAsking).not.toHaveBeenCalled();

    deferredAsk.resolve({ ok: true, value: makeAnswer() });
    await flushMicrotasks();
    tree = driver.flush();

    // Scope switch while a transcript retry is pending fences stale finally from unlocking new scope's lock.
    const staleDeferred = createDeferred<void>();
    const newScopeDeferred = createDeferred<void>();
    const scopedRetry = vi
      .fn<() => Promise<void>>()
      .mockReturnValueOnce(staleDeferred.promise)
      .mockReturnValueOnce(newScopeDeferred.promise);

    tree = driver.render(
      makeProps({
        meetingId: MEETING_1,
        citationNotice: { kind: 'error' },
        onRetryTranscript: scopedRetry,
      }),
    );
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.ask.reloadTranscript')));
    tree = driver.flush();
    expect(scopedRetry).toHaveBeenCalledTimes(1);

    // Switch to MEETING_2 and start a new retry.
    tree = driver.render(
      makeProps({
        meetingId: MEETING_2,
        citationNotice: { kind: 'error' },
        onRetryTranscript: scopedRetry,
      }),
    );
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.ask.reloadTranscript')));
    tree = driver.flush();
    expect(scopedRetry).toHaveBeenCalledTimes(2);
    expect(
      findSecondaryButtonByLabel(tree, t('meetings.detail.ask.reloadTranscript'))?.props['disabled'],
    ).toBe(true);

    // Stale promise from MEETING_1 resolves -> MUST NOT unlock MEETING_2's active lock.
    staleDeferred.resolve();
    await flushMicrotasks();
    tree = driver.flush();
    expect(
      findSecondaryButtonByLabel(tree, t('meetings.detail.ask.reloadTranscript'))?.props['disabled'],
    ).toBe(true);

    // Unmount while MEETING_2's retry is pending -> settling afterward does not throw or dirty state.
    driver.unmount();
    newScopeDeferred.resolve();
    await flushMicrotasks();
  });

  it('enforces zero Hermes-forbidden regex tokens, SPDX headers, and Vy-only guardrails', () => {
    const sourcePath = join(MOBILE_ROOT, 'src', 'screens', 'meetings', 'AskVyMeetingCard.tsx');
    const testPath = join(MOBILE_ROOT, 'test', 'ask-vy-meeting-card-hardening.test.ts');
    const forbiddenRegexTokens = [
      ['\\', 'p{'].join(''),
      ['\\', 'P{'].join(''),
      ['(', '?<='].join(''),
      ['(', '?<!'].join(''),
    ];
    for (const filePath of [sourcePath, testPath]) {
      const content = readFileSync(filePath, 'utf8');
      expect(content.split('\n')[0]).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
      expect(content).not.toContain('\u2014');
      for (const token of forbiddenRegexTokens) {
        expect(content, `${filePath} must not contain ${token}`).not.toContain(token);
      }
    }
    const source = readFileSync(sourcePath, 'utf8');
    expect(source).toContain('sanitizeHermesDisplayLine');
    expect(source).toContain('retryingTranscriptRef');
    expect(source).toContain('accessibilityRole="alert"');
    expect(source).toContain('accessibilityLiveRegion="polite"');
  });
});
