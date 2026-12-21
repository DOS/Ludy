// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral and regression tests for Mobile AskVyMeetingCard (#10321, Refs #9459):
// 1. Zero render-phase ref.current mutations (Concurrent/StrictMode discarded-render safety + callback refs).
// 2. Strict boundUserId fail-closed check (userId !== null && bound === userId), session-epoch wipe, and unmount seq/lock teardown.
// 3. Conversation state wipe and askStatusQueryKey eviction on access/transcript loss (role=viewer, !hasTranscript) and session invalidation.
// 4. Mounted-guarded onScopeRevoked in status queryFn, Retry button busy/disabled + same-tick lock, handleClear same-tick race guard, and unique PlainHitsList keys.
// 5. AI-off plain transcript search fallback and mobile guardrails (SPDX, zero em dashes, zero forbidden coworker chat strings).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { MeetingActionDeps, MeetingActionFailureReason } from '../src/screens/meetings/actions.ts';
import type {
  MeetingAskAnswer,
  MeetingAskLines,
  MeetingAskStatus,
  MeetingSearchHit,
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

const { AskVyMeetingCard } = await import('../src/screens/meetings/AskVyMeetingCard.tsx');

type CardProps = Parameters<typeof AskVyMeetingCard>[0];

const t = createTranslator('vi');
const MOBILE_ROOT = join(import.meta.dirname, '..');
const SERVER = 'https://api.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const SEG_1 = '00000000-0000-4000-8000-000000000301';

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
    serverUrl: SERVER,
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
  onElement: (el: ReactElement<Record<string, unknown>>) => void,
): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) visitTree(child, onElement);
    return;
  }
  if (!isValidElement(node)) return;
  const el = node as ReactElement<Record<string, unknown>>;
  if (typeof el.type === 'function' && !stubComponents.set.has(el.type)) {
    const rendered = (el.type as (props: Record<string, unknown>) => ReactNode)(el.props);
    visitTree(rendered, onElement);
    return;
  }
  onElement(el);
  if ('children' in el.props) {
    visitTree(el.props['children'] as ReactNode, onElement);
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

  function renderOnce(props: CardProps, commitEffects: boolean): ReactNode {
    const prevStates = commitEffects ? null : hookDriver.states.slice();
    const prevMemos = commitEffects ? null : hookDriver.memos.slice();
    const prevDirty = hookDriver.dirty;

    if (commitEffects) {
      latestProps = props;
    }
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.pendingEffects = [];
    hookDriver.dirty = false;

    const tree = AskVyMeetingCard(props);

    if (!commitEffects) {
      // Discard uncommitted render work just like React Concurrent/StrictMode does.
      hookDriver.pendingEffects = [];
      hookDriver.dirty = prevDirty;
      if (prevStates) hookDriver.states = prevStates;
      if (prevMemos) hookDriver.memos = prevMemos;
      return tree;
    }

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
    let tree = renderOnce(props, true);
    let safety = 0;
    while (hookDriver.dirty && safety < 25) {
      safety += 1;
      tree = renderOnce(props, true);
    }
    return tree;
  }

  function flush(): ReactNode {
    if (!latestProps) throw new Error('Card has not been rendered yet');
    return render(latestProps);
  }

  function renderDiscarded(props: CardProps): ReactNode {
    return renderOnce(props, false);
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
    renderDiscarded,
    flush,
    unmount,
    tree: () => latestTree,
  };
}

async function flushMicrotasks(ticks = 6): Promise<void> {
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
    serverUrl: SERVER,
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

describe('Mobile AskVyMeetingCard hardening (#10321)', () => {
  let driver = createCardDriver();

  beforeEach(() => {
    resetAllHarnesses();
    driver = createCardDriver();
  });

  afterEach(() => {
    driver.unmount();
  });

  it('does not corrupt committed scopeRef or transcriptSignatureRef during a discarded Concurrent/StrictMode render', async () => {
    const deferred = createDeferred<{ ok: true; value: MeetingAskAnswer }>();
    actionsMock.askVyOverMeetingTranscript.mockReturnValueOnce(deferred.promise);

    const props = makeProps({ meetingId: MEETING_1, transcriptSignature: 'published:1:sig-a' });
    let tree = driver.render(props);
    setQuestionValue(tree, 'Chiết khấu đã chốt bao nhiêu phần trăm?');
    tree = driver.flush();

    pressElement(findPrimaryButton(tree));
    tree = driver.flush();
    expect(actionsMock.askVyOverMeetingTranscript).toHaveBeenCalledTimes(1);

    // Simulate a React Concurrent/StrictMode render with a different meeting & transcript that gets discarded before commit.
    driver.renderDiscarded(
      makeProps({ meetingId: MEETING_2, transcriptSignature: 'published:2:sig-b' }),
    );

    // Resolve the in-flight ask on the committed scope; because refs were never mutated during render, the answer lands cleanly.
    deferred.resolve({ ok: true, value: makeAnswer() });
    await flushMicrotasks();
    tree = driver.flush();

    expect(findBodyTexts(tree)).toContain('Hai bên thống nhất chiết khấu 10% cho đơn đầu tiên.');
    expect(findPrimaryButton(tree)?.props['busy']).toBe(false);
  });

  it('invokes latest committed callback refs (onScopeRevoked, onMeetingNotFound, onDismissCitationNotice) across prop updates', async () => {
    const deferredNotFound = createDeferred<{ ok: false; reason: MeetingActionFailureReason }>();
    actionsMock.askVyOverMeetingTranscript.mockReturnValueOnce(deferredNotFound.promise);

    const oldRevoked = vi.fn();
    const newRevoked = vi.fn();
    const oldNotFound = vi.fn();
    const newNotFound = vi.fn();
    const oldDismiss = vi.fn();
    const newDismiss = vi.fn();

    let tree = driver.render(
      makeProps({
        onScopeRevoked: oldRevoked,
        onMeetingNotFound: oldNotFound,
        onDismissCitationNotice: oldDismiss,
      }),
    );
    setQuestionValue(tree, 'Chiết khấu đã chốt bao nhiêu phần trăm?');
    tree = driver.flush();
    pressElement(findPrimaryButton(tree));
    tree = driver.flush();

    const initialReg = queryHarness.registeredStatus;
    if (!initialReg) throw new Error('Expected askStatusQuery to be registered');

    // Update callbacks while the request is in flight.
    driver.render(
      makeProps({
        onScopeRevoked: newRevoked,
        onMeetingNotFound: newNotFound,
        onDismissCitationNotice: newDismiss,
      }),
    );

    deferredNotFound.resolve({ ok: false, reason: 'not-found' });
    await flushMicrotasks();
    driver.flush();

    expect(oldNotFound).not.toHaveBeenCalled();
    expect(newNotFound).toHaveBeenCalledTimes(1);

    // Older queryFn closure still invokes latest committed onScopeRevokedRef.
    actionsMock.loadMeetingAskStatus.mockResolvedValueOnce({ ok: false, reason: 'module-disabled' });
    await expect(initialReg.queryFn({ signal: new AbortController().signal })).rejects.toThrow('module-disabled');
    expect(oldRevoked).not.toHaveBeenCalled();
    expect(newRevoked).toHaveBeenCalledTimes(1);

    // Clear uses latest onDismissCitationNoticeRef.
    newDismiss.mockClear();
    oldDismiss.mockClear();
    tree = driver.flush();
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.ask.clear')));
    expect(oldDismiss).not.toHaveBeenCalled();
    expect(newDismiss).toHaveBeenCalledTimes(1);
  });

  it('fails closed when boundUserId is null or mismatched and evicts askStatusQueryKey on session invalidation', async () => {
    actionsMock.askVyOverMeetingTranscript.mockResolvedValueOnce({ ok: true, value: makeAnswer() });

    const onDismiss = vi.fn();
    let tree = driver.render(makeProps({ onDismissCitationNotice: onDismiss }));
    setQuestionValue(tree, 'Chiết khấu đã chốt bao nhiêu phần trăm?');
    tree = driver.flush();
    pressElement(findPrimaryButton(tree));
    await flushMicrotasks();
    tree = driver.flush();
    expect(findBodyTexts(tree)).toContain('Hai bên thống nhất chiết khấu 10% cho đơn đầu tiên.');

    // Unbinding boundUserId to null MUST invalidate the session (no permissive bound === null allowance).
    queryClientMock.removeQueries.mockClear();
    onDismiss.mockClear();
    runtimeHarness.boundUserId = null;
    runtimeHarness.emitSessionChange();
    tree = driver.flush();

    expect(getQuestionValue(tree)).toBe('');
    expect(findBodyTexts(tree)).not.toContain('Hai bên thống nhất chiết khấu 10% cho đơn đầu tiên.');
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(queryClientMock.removeQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'ask-status', SERVER, ORG_A, USER_1, 'ai1'],
      exact: true,
    });

    // Submitting while boundUserId is null fails closed without calling Vy or plain search.
    actionsMock.askVyOverMeetingTranscript.mockClear();
    actionsMock.searchMeetingAskLines.mockClear();
    setQuestionValue(tree, 'Chiết khấu đã chốt bao nhiêu phần trăm?');
    tree = driver.flush();
    pressElement(findPrimaryButton(tree));
    await flushMicrotasks();
    expect(actionsMock.askVyOverMeetingTranscript).not.toHaveBeenCalled();
    expect(actionsMock.searchMeetingAskLines).not.toHaveBeenCalled();

    // Status queryFn also rejects stale-session when boundUserId is null or belongs to USER_2.
    const reg = queryHarness.registeredStatus;
    if (!reg) throw new Error('Expected askStatusQuery to be registered');
    await expect(reg.queryFn({ signal: new AbortController().signal })).rejects.toThrow('stale-session');
    expect(actionsMock.loadMeetingAskStatus).not.toHaveBeenCalled();

    runtimeHarness.boundUserId = USER_2;
    await expect(reg.queryFn({ signal: new AbortController().signal })).rejects.toThrow('stale-session');
    expect(actionsMock.loadMeetingAskStatus).not.toHaveBeenCalled();
  });

  it('disables askStatusQuery, avoids infinite checking spinner, and blocks submission when userId prop is null', async () => {
    runtimeHarness.boundUserId = null;
    queryHarness.statusState.data = undefined;
    queryHarness.statusState.isPending = true;
    let tree = driver.render(makeProps({ userId: null }));
    expect(queryHarness.registeredStatus?.enabled).toBe(false);
    expect(findElementsByType(tree, stubComponents.ActivityIndicator)).toHaveLength(0);
    expect(findPrimaryButton(tree)?.props['disabled']).toBe(true);

    setQuestionValue(tree, 'Chiết khấu đã chốt bao nhiêu phần trăm?');
    tree = driver.flush();
    pressElement(findPrimaryButton(tree));
    await flushMicrotasks();
    expect(actionsMock.askVyOverMeetingTranscript).not.toHaveBeenCalled();
    expect(actionsMock.searchMeetingAskLines).not.toHaveBeenCalled();
  });

  it('wipes conversation state and discards in-flight Vy/plain responses when meetingsCache.epoch() changes', async () => {
    const deferredVy = createDeferred<{ ok: true; value: MeetingAskAnswer }>();
    actionsMock.askVyOverMeetingTranscript.mockReturnValueOnce(deferredVy.promise);

    let tree = driver.render(makeProps());
    setQuestionValue(tree, 'Chiết khấu đã chốt bao nhiêu phần trăm?');
    tree = driver.flush();
    pressElement(findPrimaryButton(tree));
    tree = driver.flush();

    // Bump meetingsCache epoch and notify session subscribers (even though org/user look unchanged).
    runtimeHarness.epoch = 2;
    runtimeHarness.emitSessionChange();
    tree = driver.flush();

    expect(getQuestionValue(tree)).toBe('');
    expect(queryClientMock.removeQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'ask-status', SERVER, ORG_A, USER_1, 'ai1'],
      exact: true,
    });

    // Late resolution from epoch 1 is discarded.
    deferredVy.resolve({ ok: true, value: makeAnswer() });
    await flushMicrotasks();
    tree = driver.flush();
    expect(findBodyTexts(tree)).not.toContain('Hai bên thống nhất chiết khấu 10% cho đơn đầu tiên.');

    // A new ask at epoch 2 succeeds and survives a benign session event at epoch 2.
    actionsMock.askVyOverMeetingTranscript.mockResolvedValueOnce({ ok: true, value: makeAnswer() });
    setQuestionValue(tree, 'Chiết khấu mới là bao nhiêu?');
    tree = driver.flush();
    pressElement(findPrimaryButton(tree));
    await flushMicrotasks();
    tree = driver.flush();
    expect(findBodyTexts(tree)).toContain('Hai bên thống nhất chiết khấu 10% cho đơn đầu tiên.');

    runtimeHarness.emitSessionChange();
    tree = driver.flush();
    expect(findBodyTexts(tree)).toContain('Hai bên thống nhất chiết khấu 10% cho đơn đầu tiên.');

    // Also verify mid-flight plain-search response is discarded when boundUserId or epoch changes.
    queryHarness.statusState.data = undefined;
    const deferredPlain = createDeferred<{ ok: true; value: MeetingAskLines }>();
    actionsMock.searchMeetingAskLines.mockReturnValueOnce(deferredPlain.promise);

    tree = driver.render(makeProps({ aiEnabled: false }));
    setQuestionValue(tree, 'chiết khấu quý 1');
    tree = driver.flush();
    pressElement(findPrimaryButton(tree));
    tree = driver.flush();

    runtimeHarness.epoch = 3;
    deferredPlain.resolve({ ok: true, value: makePlainLines() });
    await flushMicrotasks();
    tree = driver.flush();
    expect(findBodyTexts(tree)).not.toContain('Thống nhất chiết khấu 10% cho đơn đầu tiên.');
  });

  it('bumps requestSeqRef, clears actingRef, and blocks stale callbacks/kernel errors on unmount', async () => {
    const deferredAsk = createDeferred<{ ok: false; reason: MeetingActionFailureReason }>();
    let capturedDeps: MeetingActionDeps | null = null;
    actionsMock.askVyOverMeetingTranscript.mockImplementationOnce((deps: MeetingActionDeps) => {
      capturedDeps = deps;
      return deferredAsk.promise;
    });

    const onScopeRevoked = vi.fn();
    const onMeetingNotFound = vi.fn();
    let tree = driver.render(makeProps({ onScopeRevoked, onMeetingNotFound }));
    setQuestionValue(tree, 'Chiết khấu đã chốt bao nhiêu phần trăm?');
    tree = driver.flush();
    pressElement(findPrimaryButton(tree));
    tree = driver.flush();

    // Unmount while the Vy ask is still pending.
    driver.unmount();

    // Any late onKernelError or auth revocation after unmount must be ignored.
    expect(capturedDeps).not.toBeNull();
    if (capturedDeps) {
      (capturedDeps as MeetingActionDeps).onKernelError?.(new Error('late-401'));
    }
    deferredAsk.resolve({ ok: false, reason: 'auth' });
    await flushMicrotasks();

    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
    expect(onScopeRevoked).not.toHaveBeenCalled();
    expect(onMeetingNotFound).not.toHaveBeenCalled();
  });

  it('clears cached answers, errors, in-flight asks, and status query when hasTranscript becomes false or role becomes viewer', async () => {
    actionsMock.askVyOverMeetingTranscript.mockResolvedValueOnce({ ok: true, value: makeAnswer() });

    const onDismiss = vi.fn();
    let tree = driver.render(makeProps({ onDismissCitationNotice: onDismiss }));
    setQuestionValue(tree, 'Chiết khấu đã chốt bao nhiêu phần trăm?');
    tree = driver.flush();
    pressElement(findPrimaryButton(tree));
    await flushMicrotasks();
    tree = driver.flush();
    expect(findBodyTexts(tree)).toContain('Hai bên thống nhất chiết khấu 10% cho đơn đầu tiên.');

    // Losing hasTranscript while mounted returns null, wipes conversation state, and evicts status query.
    queryClientMock.removeQueries.mockClear();
    onDismiss.mockClear();
    tree = driver.render(makeProps({ hasTranscript: false, onDismissCitationNotice: onDismiss }));
    expect(tree).toBeNull();
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(queryClientMock.removeQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'ask-status', SERVER, ORG_A, USER_1, 'ai1'],
      exact: true,
    });

    // Regaining hasTranscript does NOT flash back the prior answer or question.
    tree = driver.render(makeProps({ hasTranscript: true, onDismissCitationNotice: onDismiss }));
    expect(getQuestionValue(tree)).toBe('');
    expect(findBodyTexts(tree)).not.toContain('Hai bên thống nhất chiết khấu 10% cho đơn đầu tiên.');

    // Now start an in-flight ask, then demote role to viewer while mounted.
    const deferred = createDeferred<{ ok: true; value: MeetingAskAnswer }>();
    actionsMock.askVyOverMeetingTranscript.mockReturnValueOnce(deferred.promise);
    setQuestionValue(tree, 'Ai phụ trách gửi hợp đồng?');
    tree = driver.flush();
    pressElement(findPrimaryButton(tree));
    tree = driver.flush();

    queryClientMock.removeQueries.mockClear();
    tree = driver.render(makeProps({ role: 'viewer', onDismissCitationNotice: onDismiss }));
    expect(tree).toBeNull();
    expect(queryClientMock.removeQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'ask-status', SERVER, ORG_A, USER_1, 'ai1'],
      exact: true,
    });

    // In-flight answer resolving after demotion is discarded and never flashes when role returns to member.
    deferred.resolve({ ok: true, value: makeAnswer() });
    await flushMicrotasks();
    tree = driver.render(makeProps({ role: 'member', onDismissCitationNotice: onDismiss }));
    expect(getQuestionValue(tree)).toBe('');
    expect(findBodyTexts(tree)).not.toContain('Hai bên thống nhất chiết khấu 10% cho đơn đầu tiên.');
  });

  it('guards onScopeRevoked in askStatusQuery.queryFn against firing after unmount or stale session', async () => {
    const deferredStatus = createDeferred<{ ok: false; reason: MeetingActionFailureReason }>();
    actionsMock.loadMeetingAskStatus.mockReturnValueOnce(deferredStatus.promise);

    const onScopeRevoked = vi.fn();
    driver.render(makeProps({ onScopeRevoked }));
    const reg = queryHarness.registeredStatus;
    if (!reg) throw new Error('Expected askStatusQuery to be registered');

    const pending = reg.queryFn({ signal: new AbortController().signal });
    // Unmount before loadMeetingAskStatus resolves with auth failure.
    driver.unmount();
    deferredStatus.resolve({ ok: false, reason: 'auth' });

    await expect(pending).rejects.toThrow('stale-session');
    expect(onScopeRevoked).not.toHaveBeenCalled();

    // Also verify org switch mid-flight prevents onScopeRevoked.
    resetAllHarnesses();
    driver = createCardDriver();
    const deferredOrgSwitch = createDeferred<{ ok: false; reason: MeetingActionFailureReason }>();
    actionsMock.loadMeetingAskStatus.mockReturnValueOnce(deferredOrgSwitch.promise);

    const onScopeRevoked2 = vi.fn();
    driver.render(makeProps({ onScopeRevoked: onScopeRevoked2 }));
    const reg2 = queryHarness.registeredStatus;
    if (!reg2) throw new Error('Expected askStatusQuery to be registered');

    const pending2 = reg2.queryFn({ signal: new AbortController().signal });
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    deferredOrgSwitch.resolve({ ok: false, reason: 'module-disabled' });

    await expect(pending2).rejects.toThrow('stale-session');
    expect(onScopeRevoked2).not.toHaveBeenCalled();
  });

  it('locks the status Retry button during isFetching or asking and blocks same-tick double taps', async () => {
    const deferredRefetch = createDeferred<{ data: undefined; error: null }>();
    queryHarness.statusState = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: makeQueryError('refused'),
      refetch: vi.fn(() => deferredRefetch.promise),
    };

    let tree = driver.render(makeProps());
    const retryBtn = findSecondaryButtonByLabel(tree, t('meetings.prep.retry'));
    expect(retryBtn).toBeDefined();
    expect(retryBtn?.props['disabled']).toBe(false);
    expect(retryBtn?.props['busy']).toBe(false);

    // Two same-tick taps before React Query flips isFetching only invoke refetch once.
    pressElement(retryBtn);
    pressElement(retryBtn);
    expect(queryHarness.statusState.refetch).toHaveBeenCalledTimes(1);

    // While isFetching is true, button renders busy + disabled and ignores presses.
    queryHarness.statusState.isFetching = true;
    tree = driver.flush();
    const busyRetryBtn = findSecondaryButtonByLabel(tree, t('meetings.prep.retry'));
    expect(busyRetryBtn?.props['disabled']).toBe(true);
    expect(busyRetryBtn?.props['busy']).toBe(true);
    pressElement(busyRetryBtn);
    expect(queryHarness.statusState.refetch).toHaveBeenCalledTimes(1);

    // After refetch resolves and isFetching clears, Retry unlocks.
    deferredRefetch.resolve({ data: undefined, error: null });
    await flushMicrotasks();
    queryHarness.statusState.isFetching = false;
    tree = driver.flush();

    // While a plain-search fallback ask is in flight (asking === true), Retry also locks with busy + disabled.
    const deferredPlain = createDeferred<{ ok: true; value: MeetingAskLines }>();
    actionsMock.searchMeetingAskLines.mockReturnValueOnce(deferredPlain.promise);
    setQuestionValue(tree, 'Chiết khấu đã chốt bao nhiêu phần trăm?');
    tree = driver.flush();
    pressElement(findPrimaryButton(tree));
    tree = driver.flush();

    const askingRetryBtn = findSecondaryButtonByLabel(tree, t('meetings.prep.retry'));
    expect(askingRetryBtn?.props['disabled']).toBe(true);
    expect(askingRetryBtn?.props['busy']).toBe(true);
    pressElement(askingRetryBtn);
    expect(queryHarness.statusState.refetch).toHaveBeenCalledTimes(1);

    deferredPlain.resolve({ ok: true, value: makePlainLines() });
    await flushMicrotasks();
  });

  it('guards handleClear with actingRef.current || asking so a same-tick Clear tap cannot cancel a just-dispatched Vy ask', async () => {
    const deferredVy = createDeferred<{ ok: true; value: MeetingAskAnswer }>();
    actionsMock.askVyOverMeetingTranscript.mockReturnValueOnce(deferredVy.promise);

    const onDismiss = vi.fn();
    let tree = driver.render(makeProps({ onDismissCitationNotice: onDismiss }));
    setQuestionValue(tree, 'Chiết khấu đã chốt bao nhiêu phần trăm?');
    tree = driver.flush();

    // Capture both buttons from the same committed render before asking flips to true.
    const submitBtn = findPrimaryButton(tree);
    const clearBtn = findSecondaryButtonByLabel(tree, t('meetings.detail.ask.clear'));
    expect(clearBtn).toBeDefined();
    expect(clearBtn?.props['disabled']).toBe(false);

    onDismiss.mockClear();
    // Same-tick tap: Submit sets actingRef.current = true synchronously, then Clear fires from stale closure where asking is still false.
    pressElement(submitBtn);
    pressElement(clearBtn);

    // Clear must NOT have cancelled the request or cleared the question text; only Submit called onDismissCitationNotice once.
    expect(onDismiss).toHaveBeenCalledTimes(1);
    tree = driver.flush();
    expect(getQuestionValue(tree)).toBe('Chiết khấu đã chốt bao nhiêu phần trăm?');

    // Resolving the Vy ask delivers the answer cleanly.
    deferredVy.resolve({ ok: true, value: makeAnswer() });
    await flushMicrotasks();
    tree = driver.flush();
    expect(findBodyTexts(tree)).toContain('Hai bên thống nhất chiết khấu 10% cho đơn đầu tiên.');

    // Once idle, Clear works normally.
    onDismiss.mockClear();
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.ask.clear')));
    tree = driver.flush();
    expect(getQuestionValue(tree)).toBe('');
    expect(findBodyTexts(tree)).not.toContain('Hai bên thống nhất chiết khấu 10% cho đơn đầu tiên.');
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('keys PlainHitsList rows by segmentId-index to avoid duplicate React key collisions and preserves AI-off plain search + 48px citation chips', async () => {
    const hitA = makeHit({ segmentId: SEG_1, startSeconds: 15, text: 'Dòng đầu về chiết khấu.' });
    const hitB = makeHit({ segmentId: SEG_1, startSeconds: 30, text: 'Dòng hai về chiết khấu.' });
    actionsMock.searchMeetingAskLines.mockResolvedValueOnce({
      ok: true,
      value: makePlainLines([hitA, hitB]),
    });

    const onJumpToCitation = vi.fn();
    let tree = driver.render(makeProps({ aiEnabled: false, onJumpToCitation }));
    expect(queryHarness.registeredStatus?.enabled).toBe(false);

    setQuestionValue(tree, 'chiết khấu');
    tree = driver.flush();
    pressElement(findPrimaryButton(tree));
    await flushMicrotasks();
    tree = driver.flush();

    expect(actionsMock.askVyOverMeetingTranscript).not.toHaveBeenCalled();
    expect(actionsMock.searchMeetingAskLines).toHaveBeenCalledTimes(1);

    const viewKeys = findElementsByType(tree, stubComponents.View)
      .map((el) => el.key)
      .filter((key): key is string => typeof key === 'string' && key.startsWith(`${SEG_1}-`));
    expect(viewKeys).toEqual([`${SEG_1}-0`, `${SEG_1}-1`]);

    const chips = findElementsByType(tree, stubComponents.Pressable);
    expect(chips).toHaveLength(2);
    for (const chip of chips) {
      const style = chip.props['style'] as Record<string, unknown>;
      expect(style['minHeight']).toBe(48);
      expect(style['minWidth']).toBe(48);
    }

    pressElement(chips[1]);
    expect(onJumpToCitation).toHaveBeenCalledWith({
      segmentId: SEG_1,
      startSeconds: 30,
      speakerLabel: 'Trần Thị Lan',
    });
  });

  it('upholds mobile guardrails in AskVyMeetingCard.tsx (SPDX, zero render-phase ref writes, zero em dashes, single Vy coworker)', () => {
    const source = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'meetings', 'AskVyMeetingCard.tsx'),
      'utf8',
    );
    const firstLine = source.split('\n')[0] ?? '';
    expect(firstLine).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
    expect(source).not.toContain('\u2014');

    const bannedContractPkg = ['@ludy', 'kernel-contract'].join('/');
    expect(source).not.toContain(bannedContractPkg);

    // No synchronous render-phase ref.current assignments right after useRef declarations.
    expect(source).not.toMatch(/scopeRef\.current\s*=\s*`\$\{serverUrl\}/);
    expect(source).not.toMatch(/useRef\([^)]*\);\s*\n\s*[A-Za-z0-9_]+Ref\.current\s*=/);

    // Preserves strict binding and epoch checks, removes permissive bound === null check.
    expect(source).not.toContain('bound === null || bound === userId');
    expect(source).toContain('userId !== null');
    expect(source).toContain('bound === userId');
    expect(source).toContain('sessionEpochRef');
    expect(source).toContain('meetingsCache.epoch() === sessionEpochRef.current');
    expect(source).toContain('removeQueries({ queryKey: askStatusQueryKey, exact: true })');
    expect(source).toContain('if (actingRef.current || asking) return;');
    expect(source).toContain('key={`${hit.segmentId}-${index}`}');

    // Preserves existing source markers and forbids non-Vy coworker chat buttons.
    expect(source).toContain('shouldResetAskVyForTranscriptChange');
    expect(source).toContain('clearAnswersAndInFlight');
    expect(source).toContain('isSameTenantEpoch');
    expect(source).toContain('requestSeqRef');
    expect(source).toContain('session.subscribe');
    expect(source).toContain('minHeight: 48');
    expect(source).toContain('minWidth: 48');
    for (const forbidden of ['Hỏi Ly', 'Hỏi Uy', 'Hỏi Dy', 'Hỏi My', 'Hỏi Ty', 'Ask Ly', 'Ask Uy', 'Ask Dy', 'Ask My', 'Ask Ty']) {
      expect(source).not.toContain(forbidden);
    }
  });
});
