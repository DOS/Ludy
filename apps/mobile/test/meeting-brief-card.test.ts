// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral and regression tests for Mobile MeetingBriefCard (#10289):
// 1. Strict user binding (userId !== null && bound === userId) failing closed when unbound.
// 2. Full session/epoch teardown wipe on sign-out, org-switch, offline, and meetingsCache.epoch() bump.
// 3. Independent factsQuery.error and statusQuery.error handling with separate dedupe refs.
// 4. Non-destructive Vy brief retry with pre-flight session/epoch guard.
// 5. Serialized, crash-safe copy/share with copyShareBusyRef, shareSeqRef, epoch/scope checks, and button disabling.
// 6. AI-off usability and mobile guardrail source-marker checks.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { SharePort } from '../src/platform/share.ts';
import type { MeetingActionFailureReason } from '../src/screens/meetings/actions.ts';
import {
  meetingBriefPageFactsKey,
  type MeetingBriefAnswer,
  type MeetingBriefFacts,
  type MeetingBriefStatus,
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
    refetch: vi.fn(async () => undefined),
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
  const removeQueries = vi.fn();
  const cancelQueries = vi.fn(async () => undefined);
  const qc = { removeQueries, cancelQueries };
  return {
    qc,
    registered: new Map<string, RegisteredQuery>(),
    removeQueries,
    cancelQueries,
    facts: {
      data: undefined as MeetingBriefFacts | undefined,
      isPending: false,
      isFetching: false,
      isError: false,
      error: null as MockQueryError | null,
      refetch: vi.fn(async () => undefined),
    } as MockQueryState<MeetingBriefFacts>,
    status: {
      data: undefined as MeetingBriefStatus | undefined,
      isPending: false,
      isFetching: false,
      isError: false,
      error: null as MockQueryError | null,
      refetch: vi.fn(async () => undefined),
    } as MockQueryState<MeetingBriefStatus>,
  };
});

const actionsMock = vi.hoisted(() => ({
  loadMeetingBriefFacts: vi.fn(),
  loadMeetingBriefStatus: vi.fn(),
  writeMeetingBrief: vi.fn(),
}));

const stubComponents = vi.hoisted(() => {
  const View = (_props: Record<string, unknown>): ReactNode => null;
  const Text = (_props: Record<string, unknown>): ReactNode => null;
  const ActivityIndicator = (_props: Record<string, unknown>): ReactNode => null;
  const Badge = (_props: Record<string, unknown>): ReactNode => null;
  const Banner = (_props: Record<string, unknown>): ReactNode => null;
  const Body = (_props: Record<string, unknown>): ReactNode => null;
  const LinkButton = (_props: Record<string, unknown>): ReactNode => null;
  const SecondaryButton = (_props: Record<string, unknown>): ReactNode => null;
  const SectionHeading = (_props: Record<string, unknown>): ReactNode => null;
  return {
    View,
    Text,
    ActivityIndicator,
    Badge,
    Banner,
    Body,
    LinkButton,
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
    useQueryClient: () => queryHarness.qc,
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
        case 'brief-facts':
          return queryHarness.facts;
        case 'brief-status':
          return queryHarness.status;
        default:
          return makeQueryState();
      }
    },
  };
});

vi.mock('react-native', () => ({
  ActivityIndicator: stubComponents.ActivityIndicator,
  Text: stubComponents.Text,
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
  LinkButton: stubComponents.LinkButton,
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
  loadMeetingBriefFacts: actionsMock.loadMeetingBriefFacts,
  loadMeetingBriefStatus: actionsMock.loadMeetingBriefStatus,
  writeMeetingBrief: actionsMock.writeMeetingBrief,
}));

import {
  MeetingBriefCard,
  type MeetingBriefCardProps,
} from '../src/screens/meetings/MeetingBriefCard.tsx';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const t = createTranslator('vi');

const SERVER_URL = 'https://api.example.test';
const ORG_ALPHA = 'org-alpha';
const ORG_BETA = 'org-beta';
const USER_A = '00000000-0000-4000-8000-000000000101';
const USER_B = '00000000-0000-4000-8000-000000000102';
const MEETING_A = '00000000-0000-4000-8000-000000000201';
const MEETING_PREV = '00000000-0000-4000-8000-000000000200';

function makeFacts(over: Partial<MeetingBriefFacts> = {}): MeetingBriefFacts {
  return {
    previous: {
      meetingId: MEETING_PREV,
      title: 'Hop chot ke hoach tuan truoc',
      startedAt: '2026-11-10T02:00:00Z',
    },
    decisions: ['Chot gia uu dai 10% cho don hang Q4'],
    items: [
      {
        id: '00000000-0000-4000-8000-000000000202',
        title: 'Gui hop dong mau truoc thu Sau',
        who: 'Lan',
        whoUserId: null,
        assigneeSeat: null,
        when: 'thu Sau',
        whenDate: '2026-11-20',
        assigned: false,
        taskStatus: null,
        due: null,
      },
    ],
    customer: { partyId: '00000000-0000-4000-8000-000000000301', name: 'Cong ty Minh Anh' },
    deals: [],
    supplier: null,
    receivable: null,
    sign: null,
    empty: false,
    ...over,
  };
}

function makeStatus(over: Partial<MeetingBriefStatus> = {}): MeetingBriefStatus {
  return {
    enabled: true,
    reason: null,
    estimate: {
      inputTokens: 400,
      outputTokens: 120,
      cost: '1500',
    },
    ...over,
  };
}

function makeWrittenAnswer(
  facts: MeetingBriefFacts,
  sentences: MeetingBriefAnswer['sentences'] = [
    { text: 'Buoi truoc da chot gia uu dai 10% cho don Q4.', facts: [1] },
  ],
): MeetingBriefAnswer {
  return {
    state: 'written',
    errorCode: null,
    sentences,
    dropped: 0,
    factsKey: meetingBriefPageFactsKey(facts),
  };
}

function makeSharePort(over: Partial<SharePort> = {}): SharePort {
  return {
    copyText: vi.fn(async () => true),
    shareText: vi.fn(async () => 'shared' as const),
    ...over,
  };
}

function makeBaseProps(over: Partial<MeetingBriefCardProps> = {}): MeetingBriefCardProps {
  return {
    meetingId: MEETING_A,
    meetingTitle: 'Hop giao ban Q4',
    serverUrl: SERVER_URL,
    orgSlug: ORG_ALPHA,
    userId: USER_A,
    role: 'member',
    locale: 'vi',
    aiEnabled: true,
    orgMembers: [],
    isReadOnly: false,
    hasLiveDetail: true,
    accessRevoked: false,
    sharePort: makeSharePort(),
    onOpenMeeting: vi.fn(),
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

function renderCardNullable(props: MeetingBriefCardProps): ReactElement | null {
  let tree: ReactElement | null = null;
  for (let pass = 0; pass < 12; pass += 1) {
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.dirty = false;
    tree = MeetingBriefCard(props);
    flushEffects();
    if (!hookDriver.dirty) {
      break;
    }
  }
  return tree;
}

function renderCard(props: MeetingBriefCardProps): ReactElement {
  const tree = renderCardNullable(props);
  if (!tree) {
    throw new Error('Expected MeetingBriefCard to render non-null tree');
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

function findSecondaryButton(
  node: ReactNode,
  label: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findAllElements(
    node,
    (el) => el.type === stubComponents.SecondaryButton && el.props['label'] === label,
  )[0];
}

function pressButton(node: ReactNode, label: string): void {
  const btn = findSecondaryButton(node, label);
  if (!btn) {
    throw new Error(`Expected SecondaryButton with label "${label}"`);
  }
  const onPress = btn.props['onPress'];
  if (typeof onPress !== 'function') {
    throw new Error(`SecondaryButton "${label}" has no onPress handler`);
  }
  (onPress as () => void)();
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

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

describe('MeetingBriefCard hardening (#10289)', () => {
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
    queryHarness.removeQueries.mockReset();
    queryHarness.cancelQueries.mockReset();
    queryHarness.facts = makeQueryState<MeetingBriefFacts>();
    queryHarness.status = makeQueryState<MeetingBriefStatus>();

    actionsMock.loadMeetingBriefFacts.mockReset();
    actionsMock.loadMeetingBriefStatus.mockReset();
    actionsMock.writeMeetingBrief.mockReset();
  });

  afterEach(() => {
    resetHookDriver();
  });

  describe('1. Strict user binding fails closed when unbound', () => {
    it('fails closed in factsQuery, statusQuery, Vy mutation, and copy/share when session.boundUserId() is null', async () => {
      const facts = makeFacts();
      queryHarness.facts.data = facts;
      queryHarness.status.data = makeStatus();
      runtimeHarness.boundUserId = null;

      const sharePort = makeSharePort();
      const props = makeBaseProps({ sharePort });
      const tree = renderCard(props);

      const factsReg = queryHarness.registered.get('brief-facts');
      const statusReg = queryHarness.registered.get('brief-status');
      expect(factsReg).toBeDefined();
      expect(statusReg).toBeDefined();

      const ac = new AbortController();
      await expect(factsReg!.queryFn({ signal: ac.signal })).rejects.toThrow('stale-session');
      await expect(statusReg!.queryFn({ signal: ac.signal })).rejects.toThrow('stale-session');
      expect(actionsMock.loadMeetingBriefFacts).not.toHaveBeenCalled();
      expect(actionsMock.loadMeetingBriefStatus).not.toHaveBeenCalled();

      pressButton(tree, t('meetings.detail.brief.vySubmit'));
      pressButton(tree, t('meetings.detail.brief.copyPrep'));
      pressButton(tree, t('meetings.detail.brief.sharePrep'));
      await flushMicrotasks();

      expect(actionsMock.writeMeetingBrief).not.toHaveBeenCalled();
      expect(sharePort.copyText).not.toHaveBeenCalled();
      expect(sharePort.shareText).not.toHaveBeenCalled();
    });

    it('disables queries and fails closed when userId prop is null even if boundUserId is also null', async () => {
      runtimeHarness.boundUserId = null;
      const props = makeBaseProps({ userId: null });
      renderCardNullable(props);

      const factsReg = queryHarness.registered.get('brief-facts');
      const statusReg = queryHarness.registered.get('brief-status');
      expect(factsReg?.enabled).toBe(false);
      expect(statusReg?.enabled).toBe(false);

      const ac = new AbortController();
      await expect(factsReg!.queryFn({ signal: ac.signal })).rejects.toThrow('stale-session');
      await expect(statusReg!.queryFn({ signal: ac.signal })).rejects.toThrow('stale-session');
      expect(actionsMock.loadMeetingBriefFacts).not.toHaveBeenCalled();
      expect(actionsMock.loadMeetingBriefStatus).not.toHaveBeenCalled();
    });

    it('fails closed when boundUserId belongs to a different user or becomes null mid-flight', async () => {
      const facts = makeFacts();
      queryHarness.facts.data = facts;
      queryHarness.status.data = makeStatus();

      const props = makeBaseProps({ userId: USER_A });
      renderCard(props);

      // Different bound user fails pre-flight.
      runtimeHarness.boundUserId = USER_B;
      const ac = new AbortController();
      await expect(
        queryHarness.registered.get('brief-facts')!.queryFn({ signal: ac.signal }),
      ).rejects.toThrow('stale-session');
      expect(actionsMock.loadMeetingBriefFacts).not.toHaveBeenCalled();

      // Valid at start, unbound mid-flight -> rejects stale-session and suppresses kernel error.
      runtimeHarness.boundUserId = USER_A;
      const deferred = createDeferred<{ ok: true; value: MeetingBriefFacts }>();
      actionsMock.loadMeetingBriefFacts.mockImplementationOnce(
        async (deps: { onKernelError: (err: unknown) => void }) => {
          runtimeHarness.boundUserId = null;
          deps.onKernelError(new Error('401'));
          return deferred.promise;
        },
      );

      const pending = queryHarness.registered.get('brief-facts')!.queryFn({ signal: ac.signal });
      deferred.resolve({ ok: true, value: facts });
      await expect(pending).rejects.toThrow('stale-session');
      expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
    });
  });

  describe('2. Full session and epoch teardown wipe via session.subscribe', () => {
    async function seedActiveCardWithState(props: MeetingBriefCardProps, facts: MeetingBriefFacts) {
      queryHarness.facts.data = facts;
      queryHarness.status.data = makeStatus();
      const firstAnswer = makeWrittenAnswer(facts);

      actionsMock.writeMeetingBrief
        .mockResolvedValueOnce({ ok: true, value: firstAnswer })
        .mockResolvedValueOnce({ ok: false, reason: 'refused' });

      let tree = renderCard(props);

      // Produce valid vyAnswer.
      pressButton(tree, t('meetings.detail.brief.vySubmit'));
      await flushMicrotasks();
      tree = renderCard(props);
      expect(collectText(tree)).toContain(firstAnswer.sentences[0]!.text);

      // Produce vyError alongside prior vyAnswer via failed retry.
      pressButton(tree, t('meetings.detail.brief.vyRetry'));
      await flushMicrotasks();
      tree = renderCard(props);
      expect(collectText(tree)).toContain(firstAnswer.sentences[0]!.text);
      expect(findBannersByTone(tree, 'danger').length).toBeGreaterThan(0);

      // Produce shareFeedback via copy.
      pressButton(tree, t('meetings.detail.brief.copyPrep'));
      await flushMicrotasks();
      tree = renderCard(props);
      expect(collectText(tree)).toContain(t('meetings.detail.brief.copiedPrep'));

      return { tree, firstAnswer };
    }

    it('wipes vyAnswer, vyError, shareFeedback, and cancels in-flight Vy and copy/share on sign-out', async () => {
      const facts = makeFacts();
      const vyDeferred = createDeferred<{ ok: true; value: MeetingBriefAnswer }>();
      const copyDeferred = createDeferred<boolean>();
      const sharePort = makeSharePort({
        copyText: vi
          .fn<SharePort['copyText']>()
          .mockResolvedValueOnce(true)
          .mockImplementationOnce(() => copyDeferred.promise),
      });
      const props = makeBaseProps({ sharePort });
      let { tree, firstAnswer } = await seedActiveCardWithState(props, facts);

      // Start an in-flight Vy retry and an in-flight Copy.
      actionsMock.writeMeetingBrief.mockImplementationOnce(() => vyDeferred.promise);
      pressButton(tree, t('meetings.detail.brief.vyRetry'));
      pressButton(tree, t('meetings.detail.brief.copyPrep'));
      tree = renderCard(props);
      expect(findSecondaryButton(tree, t('meetings.detail.brief.copyPrep'))?.props['disabled']).toBe(
        true,
      );

      // Sign out via session.subscribe.
      runtimeHarness.sessionState = { status: 'signed-out', notice: null };
      runtimeHarness.boundUserId = null;
      runtimeHarness.emitSessionChange();
      tree = renderCard(props);

      const textAfter = collectText(tree);
      expect(textAfter).not.toContain(firstAnswer.sentences[0]!.text);
      expect(textAfter).not.toContain(t('meetings.detail.brief.copiedPrep'));
      expect(findBannersByTone(tree, 'danger')).toHaveLength(0);
      expect(findSecondaryButton(tree, t('meetings.detail.brief.copyPrep'))?.props['disabled']).toBe(
        false,
      );

      // Resolving stale promises must not restore old data or feedback.
      vyDeferred.resolve({
        ok: true,
        value: makeWrittenAnswer(facts, [{ text: 'Stale sentence after signout', facts: [1] }]),
      });
      copyDeferred.resolve(true);
      await flushMicrotasks();
      tree = renderCard(props);

      const finalText = collectText(tree);
      expect(finalText).not.toContain('Stale sentence after signout');
      expect(finalText).not.toContain(t('meetings.detail.brief.copiedPrep'));
    });

    it('wipes vyAnswer, vyError, and shareFeedback immediately on org-switch', async () => {
      const facts = makeFacts();
      const props = makeBaseProps();
      const { firstAnswer } = await seedActiveCardWithState(props, facts);

      runtimeHarness.sessionState = {
        status: 'active',
        serverUrl: SERVER_URL,
        orgSlug: ORG_BETA,
      };
      runtimeHarness.emitSessionChange();
      const tree = renderCard(props);

      const textAfter = collectText(tree);
      expect(textAfter).not.toContain(firstAnswer.sentences[0]!.text);
      expect(textAfter).not.toContain(t('meetings.detail.brief.copiedPrep'));
      expect(findBannersByTone(tree, 'danger')).toHaveLength(0);
    });

    it('wipes vyAnswer, vyError, and shareFeedback immediately on offline transition', async () => {
      const facts = makeFacts();
      const props = makeBaseProps();
      const { firstAnswer } = await seedActiveCardWithState(props, facts);

      runtimeHarness.sessionState = {
        status: 'active',
        serverUrl: SERVER_URL,
        orgSlug: ORG_ALPHA,
        readOnly: true,
      };
      runtimeHarness.emitSessionChange();
      const tree = renderCard(props);

      const textAfter = collectText(tree);
      expect(textAfter).not.toContain(firstAnswer.sentences[0]!.text);
      expect(textAfter).not.toContain(t('meetings.detail.brief.copiedPrep'));
      expect(findBannersByTone(tree, 'danger')).toHaveLength(0);
    });

    it('tracks sessionEpochRef and wipes state plus releases locks on meetingsCache.epoch() bump', async () => {
      const facts = makeFacts();
      const vyDeferred = createDeferred<{ ok: true; value: MeetingBriefAnswer }>();
      const shareDeferred = createDeferred<'shared' | 'dismissed' | 'unavailable'>();
      const copyFn = vi
        .fn<SharePort['copyText']>()
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(true);
      const sharePort = makeSharePort({
        copyText: copyFn,
        shareText: vi.fn<SharePort['shareText']>().mockImplementationOnce(() => shareDeferred.promise),
      });
      const props = makeBaseProps({ sharePort });
      let { tree, firstAnswer } = await seedActiveCardWithState(props, facts);

      // Start concurrent Vy retry and Share before epoch bump.
      actionsMock.writeMeetingBrief.mockImplementationOnce(() => vyDeferred.promise);
      pressButton(tree, t('meetings.detail.brief.vyRetry'));
      pressButton(tree, t('meetings.detail.brief.sharePrep'));
      tree = renderCard(props);
      expect(
        findSecondaryButton(tree, t('meetings.detail.brief.sharePrep'))?.props['disabled'],
      ).toBe(true);

      // Bump epoch while staying active on the same tenant/user and notify subscribers.
      runtimeHarness.epoch = 2;
      runtimeHarness.emitSessionChange();
      tree = renderCard(props);

      const wipedText = collectText(tree);
      expect(wipedText).not.toContain(firstAnswer.sentences[0]!.text);
      expect(wipedText).not.toContain(t('meetings.detail.brief.copiedPrep'));
      expect(findBannersByTone(tree, 'danger')).toHaveLength(0);
      expect(
        findSecondaryButton(tree, t('meetings.detail.brief.sharePrep'))?.props['disabled'],
      ).toBe(false);

      // Start a brand-new Copy in epoch 2, then resolve the stale epoch 1 Share with 'unavailable'.
      const freshCopyDeferred = createDeferred<boolean>();
      copyFn.mockReset();
      copyFn.mockImplementationOnce(() => freshCopyDeferred.promise);
      pressButton(tree, t('meetings.detail.brief.copyPrep'));
      tree = renderCard(props);
      expect(findSecondaryButton(tree, t('meetings.detail.brief.copyPrep'))?.props['busy']).toBe(
        true,
      );

      // Stale epoch-1 share settling must NOT fall back to copyText and must NOT clear epoch-2 busy state.
      shareDeferred.resolve('unavailable');
      vyDeferred.resolve({
        ok: true,
        value: makeWrittenAnswer(facts, [{ text: 'Stale epoch-1 Vy output', facts: [1] }]),
      });
      await flushMicrotasks();
      tree = renderCard(props);

      expect(copyFn).toHaveBeenCalledTimes(1);
      expect(findSecondaryButton(tree, t('meetings.detail.brief.copyPrep'))?.props['busy']).toBe(
        true,
      );
      expect(collectText(tree)).not.toContain('Stale epoch-1 Vy output');

      // Epoch-2 Copy finishes cleanly.
      freshCopyDeferred.resolve(true);
      await flushMicrotasks();
      tree = renderCard(props);
      expect(collectText(tree)).toContain(t('meetings.detail.brief.copiedPrep'));
      expect(findSecondaryButton(tree, t('meetings.detail.brief.copyPrep'))?.props['disabled']).toBe(
        false,
      );
    });
  });

  describe('3. Independent factsQuery.error and statusQuery.error handling', () => {
    it('does not let a transient refused/rate-limited error on factsQuery shadow auth or module-disabled on statusQuery', () => {
      const facts = makeFacts();
      queryHarness.facts.data = facts;
      queryHarness.facts.error = makeReasonError('refused');
      queryHarness.status.error = makeReasonError('auth');

      const onScopeRevoked = vi.fn();
      const onMeetingNotFound = vi.fn();
      const props = makeBaseProps({ onScopeRevoked, onMeetingNotFound });
      renderCard(props);

      expect(onScopeRevoked).toHaveBeenCalledTimes(1);
      expect(onMeetingNotFound).not.toHaveBeenCalled();

      // Re-rendering with the same error references does not double-fire.
      renderCard(props);
      expect(onScopeRevoked).toHaveBeenCalledTimes(1);

      // Switching statusQuery.error to a fresh module-disabled error triggers onScopeRevoked again.
      queryHarness.facts.error = makeReasonError('rate-limited', 30);
      queryHarness.status.error = makeReasonError('module-disabled');
      renderCard(props);
      expect(onScopeRevoked).toHaveBeenCalledTimes(2);
    });

    it('does not let a transient refused error on factsQuery shadow not-found on statusQuery', () => {
      const facts = makeFacts();
      queryHarness.facts.data = facts;
      queryHarness.facts.error = makeReasonError('refused');
      queryHarness.status.error = makeReasonError('not-found');

      const onScopeRevoked = vi.fn();
      const onMeetingNotFound = vi.fn();
      const props = makeBaseProps({ onScopeRevoked, onMeetingNotFound });
      renderCard(props);

      expect(onMeetingNotFound).toHaveBeenCalledTimes(1);
      expect(onScopeRevoked).not.toHaveBeenCalled();
    });

    it('handles simultaneous revocation on factsQuery and not-found on statusQuery with separate dedupe refs', () => {
      const facts = makeFacts();
      queryHarness.facts.data = facts;
      queryHarness.facts.error = makeReasonError('auth');
      queryHarness.status.error = makeReasonError('not-found');

      const onScopeRevoked = vi.fn();
      const onMeetingNotFound = vi.fn();
      const props = makeBaseProps({ onScopeRevoked, onMeetingNotFound });
      renderCard(props);

      expect(onScopeRevoked).toHaveBeenCalledTimes(1);
      expect(onMeetingNotFound).toHaveBeenCalledTimes(1);

      // Clearing only factsQuery.error keeps statusQuery.error deduped.
      queryHarness.facts.error = null;
      renderCard(props);
      expect(onScopeRevoked).toHaveBeenCalledTimes(1);
      expect(onMeetingNotFound).toHaveBeenCalledTimes(1);
    });
  });

  describe('4. Non-destructive Vy brief retry', () => {
    it('keeps prior valid vyAnswer visible during and after a failed transport or model retry, then replaces on success', async () => {
      const facts = makeFacts();
      queryHarness.facts.data = facts;
      queryHarness.status.data = makeStatus();

      const firstAnswer = makeWrittenAnswer(facts, [
        { text: 'Tom tat lan 1: Da chot uu dai 10%.', facts: [1] },
      ]);
      const secondAnswer = makeWrittenAnswer(facts, [
        { text: 'Tom tat lan 2: Da cap nhat tinh trang hop dong.', facts: [1] },
      ]);

      const props = makeBaseProps();
      let tree = renderCard(props);

      // 1. Initial Vy run succeeds.
      actionsMock.writeMeetingBrief.mockResolvedValueOnce({ ok: true, value: firstAnswer });
      pressButton(tree, t('meetings.detail.brief.vySubmit'));
      await flushMicrotasks();
      tree = renderCard(props);
      expect(collectText(tree)).toContain(firstAnswer.sentences[0]!.text);

      // 2. Retry stays non-destructive while in flight and on rate-limited failure.
      const retryDeferred = createDeferred<{
        ok: false;
        reason: MeetingActionFailureReason;
        retryAfterSeconds?: number;
      }>();
      actionsMock.writeMeetingBrief.mockImplementationOnce(() => retryDeferred.promise);
      pressButton(tree, t('meetings.detail.brief.vyRetry'));
      tree = renderCard(props);
      expect(collectText(tree)).toContain(firstAnswer.sentences[0]!.text);

      retryDeferred.resolve({ ok: false, reason: 'rate-limited', retryAfterSeconds: 45 });
      await flushMicrotasks();
      tree = renderCard(props);

      const textAfterRateLimit = collectText(tree);
      expect(textAfterRateLimit).toContain(firstAnswer.sentences[0]!.text);
      expect(textAfterRateLimit).toContain(
        t('meetings.detail.error.rateLimitedWait', { seconds: '45' }),
      );

      // 3. Retry returning model state === 'failed' also preserves prior written vyAnswer alongside error.
      actionsMock.writeMeetingBrief.mockResolvedValueOnce({
        ok: true,
        value: {
          state: 'failed',
          errorCode: 'BRIEF_TIMEOUT',
          sentences: [],
          dropped: 0,
        },
      });
      pressButton(tree, t('meetings.detail.brief.vyRetry'));
      await flushMicrotasks();
      tree = renderCard(props);

      const textAfterModelFail = collectText(tree);
      expect(textAfterModelFail).toContain(firstAnswer.sentences[0]!.text);
      expect(textAfterModelFail).toContain(t('meetings.detail.brief.codes.BRIEF_TIMEOUT'));

      // 4. Subsequent successful retry clears vyError and replaces vyAnswer.
      actionsMock.writeMeetingBrief.mockResolvedValueOnce({ ok: true, value: secondAnswer });
      pressButton(tree, t('meetings.detail.brief.vyRetry'));
      await flushMicrotasks();
      tree = renderCard(props);

      const textAfterSuccess = collectText(tree);
      expect(textAfterSuccess).toContain(secondAnswer.sentences[0]!.text);
      expect(textAfterSuccess).not.toContain(firstAnswer.sentences[0]!.text);
      expect(findBannersByTone(tree, 'danger')).toHaveLength(0);
    });

    it('catches unexpected writeMeetingBrief rejection without unhandled promise rejection', async () => {
      const facts = makeFacts();
      queryHarness.facts.data = facts;
      queryHarness.status.data = makeStatus();

      actionsMock.writeMeetingBrief.mockRejectedValueOnce(new Error('boom'));
      const props = makeBaseProps();
      let tree = renderCard(props);

      pressButton(tree, t('meetings.detail.brief.vySubmit'));
      await flushMicrotasks();
      tree = renderCard(props);

      expect(findBannersByTone(tree, 'danger')).toHaveLength(1);
      expect(findSecondaryButton(tree, t('meetings.detail.brief.vySubmit'))?.props['disabled']).toBe(
        false,
      );
    });
  });

  describe('5. Serialized, crash-safe copy and share', () => {
    it('disables copy and share buttons while busy and prevents concurrent share/copy races', async () => {
      const facts = makeFacts();
      queryHarness.facts.data = facts;
      const copyDeferred = createDeferred<boolean>();
      const sharePort = makeSharePort({
        copyText: vi.fn<SharePort['copyText']>().mockImplementationOnce(() => copyDeferred.promise),
        shareText: vi.fn<SharePort['shareText']>(async () => 'shared'),
      });
      const props = makeBaseProps({ sharePort });
      let tree = renderCard(props);

      pressButton(tree, t('meetings.detail.brief.copyPrep'));
      tree = renderCard(props);

      const copyBtn = findSecondaryButton(tree, t('meetings.detail.brief.copyPrep'));
      const shareBtn = findSecondaryButton(tree, t('meetings.detail.brief.sharePrep'));
      expect(copyBtn?.props['busy']).toBe(true);
      expect(copyBtn?.props['disabled']).toBe(true);
      expect(shareBtn?.props['disabled']).toBe(true);

      // Even if invoked programmatically while busy, copyShareBusyRef blocks concurrent execution.
      pressButton(tree, t('meetings.detail.brief.sharePrep'));
      pressButton(tree, t('meetings.detail.brief.copyPrep'));
      expect(sharePort.copyText).toHaveBeenCalledTimes(1);
      expect(sharePort.shareText).not.toHaveBeenCalled();

      copyDeferred.resolve(true);
      await flushMicrotasks();
      tree = renderCard(props);

      expect(collectText(tree)).toContain(t('meetings.detail.brief.copiedPrep'));
      expect(findSecondaryButton(tree, t('meetings.detail.brief.copyPrep'))?.props['disabled']).toBe(
        false,
      );
      expect(
        findSecondaryButton(tree, t('meetings.detail.brief.sharePrep'))?.props['disabled'],
      ).toBe(false);
    });

    it('falls back from unavailable share to copy when valid, but aborts fallback if epoch bumps mid-flight', async () => {
      const facts = makeFacts();
      queryHarness.facts.data = facts;

      // Case A: valid session/epoch -> unavailable share falls back to copyText.
      const sharePortA = makeSharePort({
        shareText: vi.fn<SharePort['shareText']>(async () => 'unavailable'),
        copyText: vi.fn<SharePort['copyText']>(async () => true),
      });
      const propsA = makeBaseProps({ sharePort: sharePortA });
      let treeA = renderCard(propsA);
      pressButton(treeA, t('meetings.detail.brief.sharePrep'));
      await flushMicrotasks();
      treeA = renderCard(propsA);

      expect(sharePortA.shareText).toHaveBeenCalledTimes(1);
      expect(sharePortA.copyText).toHaveBeenCalledTimes(1);
      expect(collectText(treeA)).toContain(t('meetings.detail.brief.copiedPrep'));

      // Case B: epoch bumps while shareText is awaiting -> MUST NOT fall back to copyText.
      resetHookDriver();
      const shareDeferred = createDeferred<'shared' | 'dismissed' | 'unavailable'>();
      const sharePortB = makeSharePort({
        shareText: vi
          .fn<SharePort['shareText']>()
          .mockImplementationOnce(() => shareDeferred.promise),
        copyText: vi.fn<SharePort['copyText']>(async () => true),
      });
      const propsB = makeBaseProps({ sharePort: sharePortB });
      let treeB = renderCard(propsB);
      pressButton(treeB, t('meetings.detail.brief.sharePrep'));
      treeB = renderCard(propsB);
      expect(
        findSecondaryButton(treeB, t('meetings.detail.brief.sharePrep'))?.props['busy'],
      ).toBe(true);

      // Bump epoch silently without session.subscribe firing.
      runtimeHarness.epoch = 99;
      shareDeferred.resolve('unavailable');
      await flushMicrotasks();
      treeB = renderCard(propsB);

      expect(sharePortB.copyText).not.toHaveBeenCalled();
      expect(collectText(treeB)).not.toContain(t('meetings.detail.brief.copiedPrep'));
      expect(
        findSecondaryButton(treeB, t('meetings.detail.brief.sharePrep'))?.props['disabled'],
      ).toBe(false);
    });

    it('catches copyText and shareText rejections cleanly and suppresses feedback across session changes', async () => {
      const facts = makeFacts();
      queryHarness.facts.data = facts;

      const copyDeferred = createDeferred<boolean>();
      const sharePort = makeSharePort({
        copyText: vi
          .fn<SharePort['copyText']>()
          .mockRejectedValueOnce(new Error('clipboard unavailable'))
          .mockImplementationOnce(() => copyDeferred.promise),
        shareText: vi
          .fn<SharePort['shareText']>()
          .mockRejectedValueOnce(new Error('share sheet crashed')),
      });
      const props = makeBaseProps({ sharePort });
      let tree = renderCard(props);

      // 1. copyText rejects while in same session -> danger feedback, no unhandled rejection, unlocked.
      pressButton(tree, t('meetings.detail.brief.copyPrep'));
      await flushMicrotasks();
      tree = renderCard(props);
      expect(collectText(tree)).toContain(t('meetings.detail.brief.copyPrepFailed'));
      expect(findSecondaryButton(tree, t('meetings.detail.brief.copyPrep'))?.props['disabled']).toBe(
        false,
      );

      // 2. shareText rejects while in same session -> danger feedback, no unhandled rejection, unlocked.
      pressButton(tree, t('meetings.detail.brief.sharePrep'));
      await flushMicrotasks();
      tree = renderCard(props);
      expect(collectText(tree)).toContain(t('meetings.detail.brief.copyPrepFailed'));
      expect(
        findSecondaryButton(tree, t('meetings.detail.brief.sharePrep'))?.props['disabled'],
      ).toBe(false);

      // 3. copyText rejects after org switches -> feedback suppressed (never leaks across sessions).
      pressButton(tree, t('meetings.detail.brief.copyPrep'));
      runtimeHarness.sessionState = {
        status: 'active',
        serverUrl: SERVER_URL,
        orgSlug: ORG_BETA,
      };
      runtimeHarness.emitSessionChange();
      copyDeferred.reject(new Error('stale clipboard failure'));
      await flushMicrotasks();
      tree = renderCard(props);
      expect(collectText(tree)).not.toContain(t('meetings.detail.brief.copyPrepFailed'));
    });
  });

  describe('6. AI-off usability and mobile guardrail source markers', () => {
    it('keeps deterministic prep card and copy/share 100% usable when aiEnabled is false', async () => {
      const facts = makeFacts();
      queryHarness.facts.data = facts;
      const sharePort = makeSharePort();
      const props = makeBaseProps({ aiEnabled: false, sharePort });
      let tree = renderCard(props);

      expect(queryHarness.registered.get('brief-status')?.enabled).toBe(false);
      expect(collectText(tree)).toContain(facts.decisions[0]!);
      expect(findSecondaryButton(tree, t('meetings.detail.brief.vySubmit'))).toBeUndefined();

      pressButton(tree, t('meetings.detail.brief.copyPrep'));
      await flushMicrotasks();
      tree = renderCard(props);
      expect(sharePort.copyText).toHaveBeenCalledTimes(1);
      expect(collectText(tree)).toContain(t('meetings.detail.brief.copiedPrep'));
    });

    it('preserves SPDX header, strict user binding, lazy markers, zero kernel-contract imports, and zero render-phase ref writes', () => {
      const src = readFileSync(
        join(MOBILE_ROOT, 'src/screens/meetings/MeetingBriefCard.tsx'),
        'utf8',
      );
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
      expect(src).toContain('refetchOnWindowFocus: false');
      expect(src).toContain('session.subscribe');
      expect(src).toContain('enabled: canQueryBriefStatus');
      expect(src).toContain('userId !== null');
      expect(src).toContain('bound === userId');
      expect(src).not.toContain('bound === null || bound === userId');
      expect(src).not.toContain('@ludy/kernel-contract');
      expect(src).not.toContain('\u2014');
      expect(src).not.toMatch(/Hỏi (?:Ly|Uy|Dy|My|Ty|Vy)\b/i);

      // Ensure zero top-level render-phase ref.current assignments (every ref write is inside an effect or handler).
      const componentStart = src.indexOf('export function MeetingBriefCard');
      expect(componentStart).toBeGreaterThan(-1);
      const returnJsxStart = src.indexOf('  // No fact, no card', componentStart);
      expect(returnJsxStart).toBeGreaterThan(componentStart);
      const bodyLines = src.slice(componentStart, returnJsxStart).split('\n');
      const renderPhaseRefWrites = bodyLines.filter((line) => /^  [a-zA-Z0-9_]+Ref\.current\s*=/.test(line));
      expect(renderPhaseRefWrites).toEqual([]);
    });
  });
});
