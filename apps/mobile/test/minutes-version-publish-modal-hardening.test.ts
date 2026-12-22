// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Mobile MinutesVersionPublishModal hardening (#10837, #11644):
// strict fail-closed userId/tenant binding, fenced onKernelError on source load and publish,
// invisible-character completeness, empty-segments guard, prototype-safe lookups,
// deduplicated targetLanguages + effectiveLang fallback, synchronous publishActingRef tap locks,
// and screen-reader accessibility announcements.

import type { QueryClient } from '@tanstack/react-query';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type {
  MinutesVersion,
  TranslationSource,
  TranslationTarget,
  TranslationView,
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
    emitSessionChange() {
      for (const listener of Array.from(listeners)) {
        listener();
      }
    },
  };
});

const queryHarness = vi.hoisted(() => ({ qc: null as unknown as QueryClient }));

const actionsMock = vi.hoisted(() => ({
  loadMeetingTranslationSource: vi.fn(),
  publishMeetingMinutesVersion: vi.fn(),
}));

const stubComponents = vi.hoisted(() => {
  const Modal = (props: Record<string, unknown>) => props;
  const View = (props: Record<string, unknown>) => props;
  const ScrollView = (props: Record<string, unknown>) => props;
  const Text = (props: Record<string, unknown>) => props;
  const TextInput = (props: Record<string, unknown>) => props;
  const ActivityIndicator = (props: Record<string, unknown>) => props;
  const Badge = (props: Record<string, unknown>) => props;
  const Banner = (props: Record<string, unknown>) => props;
  const Body = (props: Record<string, unknown>) => props;
  const ChoiceChip = (props: Record<string, unknown>) => props;
  const PrimaryButton = (props: Record<string, unknown>) => props;
  const SecondaryButton = (props: Record<string, unknown>) => props;
  const Title = (props: Record<string, unknown>) => props;
  return {
    Modal,
    View,
    ScrollView,
    Text,
    TextInput,
    ActivityIndicator,
    Badge,
    Banner,
    Body,
    ChoiceChip,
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
  return { ...actual, useQueryClient: () => queryHarness.qc };
});

vi.mock('react-native', () => ({
  ActivityIndicator: stubComponents.ActivityIndicator,
  Modal: stubComponents.Modal,
  ScrollView: stubComponents.ScrollView,
  Text: stubComponents.Text,
  TextInput: stubComponents.TextInput,
  View: stubComponents.View,
}));

vi.mock('../src/runtime.ts', async () => {
  const { createTranslator: makeTranslator } = await import('../src/i18n.ts');
  const translate = makeTranslator('vi');
  return {
    clientFor: () => ({}),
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
  loadMeetingTranslationSource: (...args: unknown[]) =>
    actionsMock.loadMeetingTranslationSource(...args),
  publishMeetingMinutesVersion: (...args: unknown[]) =>
    actionsMock.publishMeetingMinutesVersion(...args),
}));

const { QueryClient: RealQueryClient } = await import('@tanstack/react-query');
const {
  cleanPublishSegmentText,
  isStrictlyBoundPublishSession,
  MinutesVersionPublishModal,
  publishRunIdFor,
} = await import('../src/screens/meetings/MinutesVersionPublishModal.tsx');

type ModalProps = Parameters<typeof MinutesVersionPublishModal>[0];

const t = createTranslator('vi');
const SERVER = 'https://api.example.test';
const ORG_A = 'org-alpha';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const ITEM_1 = '00000000-0000-4000-8000-000000000301';
const RUN_EN = '00000000-0000-4000-8000-000000000501';
const HASH_V1 = 'a'.repeat(64);
const HASH_V2 = 'b'.repeat(64);

function makeSource(
  to: TranslationTarget = 'en',
  hash = HASH_V1,
  segments: TranslationSource['segments'] = [
    { key: 'summary', text: 'Tóm tắt cuộc họp.' },
    { key: `item:${ITEM_1}`, text: 'Gửi báo giá cho khách.' },
  ],
): TranslationSource {
  return {
    meetingId: MEETING_1,
    stage: 'published',
    from: 'vi',
    to,
    hash,
    segments,
  };
}

function makeFreshTranslation(to: TranslationTarget = 'en'): TranslationView {
  return {
    stage: 'published',
    from: 'vi',
    to,
    stale: false,
    createdAt: '2026-12-18T10:00:00.000Z',
    segments: [
      { key: 'summary', text: 'Meeting summary.', state: 'ok', codes: [] },
      { key: `item:${ITEM_1}`, text: 'Send quote to customer.', state: 'ok', codes: [] },
    ],
  };
}

function makeProps(overrides: Partial<ModalProps> = {}): ModalProps {
  return {
    visible: true,
    meetingId: MEETING_1,
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'owner',
    isRecorder: true,
    hasPublishedMinutes: true,
    resultsRestricted: false,
    isReadOnly: false,
    accessRevoked: false,
    targetLanguages: ['en', 'ja'] as readonly TranslationTarget[],
    initialLanguage: 'en',
    freshTranslations: [] as readonly TranslationView[],
    publishedVersions: [] as readonly MinutesVersion[],
    runIdsByLanguage: {},
    onPublished: vi.fn(),
    onClose: vi.fn(),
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

function findButtonByLabel(
  node: ReactNode,
  component: unknown,
  label: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, component).find((el) => el.props['label'] === label);
}

function createModalDriver() {
  let latestProps: ModalProps | null = null;
  let latestTree: ReactElement<Record<string, unknown>> | null = null;

  function renderOnce(props: ModalProps): ReactElement<Record<string, unknown>> {
    latestProps = props;
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.pendingEffects = [];
    hookDriver.dirty = false;
    const tree = MinutesVersionPublishModal(props) as ReactElement<Record<string, unknown>>;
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

  function render(props: ModalProps): ReactElement<Record<string, unknown>> {
    let tree = renderOnce(props);
    let safety = 0;
    while (hookDriver.dirty && safety < 25) {
      safety += 1;
      tree = renderOnce(props);
    }
    if (safety >= 25) {
      throw new Error('MinutesVersionPublishModal exceeded render convergence limit');
    }
    return tree;
  }

  function flushDirty(): ReactElement<Record<string, unknown>> {
    if (!latestProps) {
      throw new Error('Cannot flush before initial render');
    }
    let safety = 0;
    while (hookDriver.dirty && safety < 25) {
      safety += 1;
      renderOnce(latestProps);
    }
    if (!latestTree) {
      throw new Error('Missing rendered tree');
    }
    return latestTree;
  }

  async function settle(): Promise<ReactElement<Record<string, unknown>>> {
    for (let round = 0; round < 10; round += 1) {
      for (let tick = 0; tick < 6; tick += 1) {
        await Promise.resolve();
      }
      if (!hookDriver.dirty) break;
      flushDirty();
    }
    if (!latestTree) {
      throw new Error('Missing rendered tree');
    }
    return latestTree;
  }

  function unmount() {
    for (const record of hookDriver.effects) {
      if (record && typeof record.cleanup === 'function') {
        record.cleanup();
      }
    }
    hookDriver.effects = [];
  }

  return {
    render,
    renderOnce,
    flushDirty,
    settle,
    unmount,
    tree: () => {
      if (!latestTree) throw new Error('No tree rendered yet');
      return latestTree;
    },
  };
}

function resetHarness() {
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

  queryHarness.qc = new RealQueryClient();
  runtimeHarness.epoch = 1;
  runtimeHarness.sessionState = {
    status: 'active',
    serverUrl: SERVER,
    orgSlug: ORG_A,
  };
  runtimeHarness.boundUserId = USER_1;
  runtimeHarness.listeners.clear();
  runtimeHarness.reportKernelError.mockReset();

  actionsMock.loadMeetingTranslationSource.mockReset();
  actionsMock.publishMeetingMinutesVersion.mockReset();
}

describe('MinutesVersionPublishModal hardening (#10837)', () => {
  let activeDriver: ReturnType<typeof createModalDriver> | null = null;

  beforeEach(() => {
    resetHarness();
    activeDriver = createModalDriver();
  });

  afterEach(() => {
    activeDriver?.unmount();
    activeDriver = null;
  });

  it('enforces strict fail-closed userId, serverUrl, orgSlug, and boundUserId binding on open, subscribe, load, and publish', async () => {
    // 1. Fail-closed on initial open when boundUserId is null or identity props are empty/null
    const openFailCases: Array<{
      name: string;
      boundUserId: string | null;
      sessionState?: SessionState;
      overrides: Partial<ModalProps>;
    }> = [
      {
        name: 'boundUserId is null',
        boundUserId: null,
        overrides: { userId: USER_1 },
      },
      {
        name: 'both userId and boundUserId are null',
        boundUserId: null,
        overrides: { userId: null },
      },
      {
        name: 'userId is empty string',
        boundUserId: '',
        overrides: { userId: '' },
      },
      {
        name: 'serverUrl is empty string',
        boundUserId: USER_1,
        sessionState: { status: 'active', serverUrl: '', orgSlug: ORG_A },
        overrides: { serverUrl: '' },
      },
      {
        name: 'orgSlug is empty string',
        boundUserId: USER_1,
        sessionState: { status: 'active', serverUrl: SERVER, orgSlug: '' },
        overrides: { orgSlug: '' },
      },
    ];

    for (const tc of openFailCases) {
      activeDriver?.unmount();
      resetHarness();
      runtimeHarness.boundUserId = tc.boundUserId;
      if (tc.sessionState) runtimeHarness.sessionState = tc.sessionState;

      const onClose = vi.fn();
      const driver = createModalDriver();
      activeDriver = driver;
      driver.render(makeProps({ onClose, ...tc.overrides }));
      await driver.settle();

      expect(actionsMock.loadMeetingTranslationSource, tc.name).not.toHaveBeenCalled();
      expect(onClose, tc.name).toHaveBeenCalledTimes(1);
    }

    // 2. session.subscribe immediately wipes draft and closes when boundUserId becomes null
    activeDriver?.unmount();
    resetHarness();
    actionsMock.loadMeetingTranslationSource.mockResolvedValueOnce({
      ok: true,
      value: makeSource('en', HASH_V1),
    });

    const onCloseSub = vi.fn();
    const subDriver = createModalDriver();
    activeDriver = subDriver;
    subDriver.render(makeProps({ onClose: onCloseSub }));
    let tree = await subDriver.settle();

    const inputs = findElementsByType(tree, stubComponents.TextInput);
    (inputs[0]!.props['onChangeText'] as (v: string) => void)('Confidential translation');
    tree = subDriver.flushDirty();
    expect(findElementsByType(tree, stubComponents.TextInput)[0]?.props['value']).toBe(
      'Confidential translation',
    );

    runtimeHarness.boundUserId = null;
    runtimeHarness.emitSessionChange();
    tree = subDriver.flushDirty();
    expect(onCloseSub).toHaveBeenCalledTimes(1);
    expect(findElementsByType(tree, stubComponents.TextInput)).toHaveLength(0);

    // 3. In-flight publish rejects when boundUserId drops to null before completion
    activeDriver?.unmount();
    resetHarness();
    actionsMock.loadMeetingTranslationSource.mockResolvedValueOnce({
      ok: true,
      value: makeSource('en', HASH_V1),
    });
    const publishDeferred = createDeferred<{
      ok: true;
      value: { meetingId: string; language: TranslationTarget; segments: number };
    }>();
    actionsMock.publishMeetingMinutesVersion.mockReturnValueOnce(publishDeferred.promise);

    const onPublished = vi.fn();
    const onClosePub = vi.fn();
    const pubDriver = createModalDriver();
    activeDriver = pubDriver;
    pubDriver.render(
      makeProps({
        freshTranslations: [makeFreshTranslation('en')],
        onPublished,
        onClose: onClosePub,
      }),
    );
    tree = await pubDriver.settle();

    const submitBtn = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.detail.minutesVersion.modal.submit'),
    );
    (submitBtn!.props['onPress'] as () => void)();
    pubDriver.flushDirty();

    // boundUserId drops to null without emitting session change before publish settles
    runtimeHarness.boundUserId = null;
    publishDeferred.resolve({
      ok: true,
      value: { meetingId: MEETING_1, language: 'en', segments: 2 },
    });
    tree = await pubDriver.settle();

    expect(onPublished).not.toHaveBeenCalled();
    expect(onClosePub).toHaveBeenCalledTimes(1);
    expect(findElementsByType(tree, stubComponents.TextInput)).toHaveLength(0);
  });

  it('fences onKernelError on both loadMeetingTranslationSource and publishMeetingMinutesVersion', async () => {
    type KernelErrorCallback = (err: unknown) => void;

    // 1. Source load onKernelError: forwards when active, drops when seq/scope/epoch/bound/unmount diverges
    const load1 = createDeferred<{ ok: true; value: TranslationSource }>();
    const load2 = createDeferred<{ ok: true; value: TranslationSource }>();
    const capturedLoadErrors: KernelErrorCallback[] = [];
    actionsMock.loadMeetingTranslationSource.mockImplementation(
      (ctx: { onKernelError?: KernelErrorCallback }) => {
        if (ctx.onKernelError) capturedLoadErrors.push(ctx.onKernelError);
        return capturedLoadErrors.length === 1 ? load1.promise : load2.promise;
      },
    );

    const driver = activeDriver!;
    const baseProps = makeProps();
    driver.render(baseProps);
    expect(capturedLoadErrors).toHaveLength(1);

    // Same active session, scope, seq, epoch -> forwarded
    const liveLoadErr = { status: 401, code: 'UNAUTHENTICATED' };
    capturedLoadErrors[0]!(liveLoadErr);
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledWith(liveLoadErr);

    // Switch meeting (scope + seq change) -> late error from load1 MUST be ignored
    driver.render(makeProps({ meetingId: MEETING_2 }));
    expect(capturedLoadErrors).toHaveLength(2);
    capturedLoadErrors[0]!({ status: 401, code: 'STALE_MEETING' });
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    // Epoch bump -> late error from load2 MUST be ignored
    runtimeHarness.epoch += 1;
    capturedLoadErrors[1]!({ status: 403, code: 'STALE_EPOCH' });
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    // Restore epoch, but mismatch boundUserId -> MUST be ignored
    runtimeHarness.epoch -= 1;
    runtimeHarness.boundUserId = USER_2;
    capturedLoadErrors[1]!({ status: 401, code: 'WRONG_USER' });
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    // Restore user, unmount -> MUST be ignored
    runtimeHarness.boundUserId = USER_1;
    driver.unmount();
    capturedLoadErrors[1]!({ status: 401, code: 'UNMOUNTED' });
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    // 2. Publish onKernelError: forwards when active, drops when closed, epoch-bumped, bound-null, or unmounted
    resetHarness();
    actionsMock.loadMeetingTranslationSource.mockResolvedValueOnce({
      ok: true,
      value: makeSource('en', HASH_V1),
    });
    const publishDeferred = createDeferred<{
      ok: true;
      value: { meetingId: string; language: TranslationTarget; segments: number };
    }>();
    const capturedPublishErrors: KernelErrorCallback[] = [];
    actionsMock.publishMeetingMinutesVersion.mockImplementation(
      (ctx: { onKernelError?: KernelErrorCallback }) => {
        if (ctx.onKernelError) capturedPublishErrors.push(ctx.onKernelError);
        return publishDeferred.promise;
      },
    );

    const driver2 = createModalDriver();
    activeDriver = driver2;
    driver2.render(makeProps({ freshTranslations: [makeFreshTranslation('en')] }));
    const tree = await driver2.settle();

    const submitBtn = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.detail.minutesVersion.modal.submit'),
    );
    (submitBtn!.props['onPress'] as () => void)();
    driver2.flushDirty();
    expect(capturedPublishErrors).toHaveLength(1);

    // Active -> forwarded
    const livePubErr = { status: 403, code: 'FORBIDDEN' };
    capturedPublishErrors[0]!(livePubErr);
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledWith(livePubErr);

    // Epoch changes -> ignored
    runtimeHarness.epoch += 1;
    capturedPublishErrors[0]!({ status: 401, code: 'STALE_PUB_EPOCH' });
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    // Bound user becomes null -> ignored
    runtimeHarness.epoch -= 1;
    runtimeHarness.boundUserId = null;
    capturedPublishErrors[0]!({ status: 401, code: 'NULL_BOUND_USER' });
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    // Modal closes (bumps publishSeqRef) -> ignored
    runtimeHarness.boundUserId = USER_1;
    driver2.render(makeProps({ visible: false, freshTranslations: [makeFreshTranslation('en')] }));
    capturedPublishErrors[0]!({ status: 401, code: 'AFTER_CLOSE' });
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
  });

  it('treats invisible-only segment text as missing, blocks empty source.segments, and prevents prototype-chain lookups', async () => {
    // 1. Invisible-only characters (\u200B, \uFEFF, bidi override, control chars, lone surrogates)
    actionsMock.loadMeetingTranslationSource.mockResolvedValueOnce({
      ok: true,
      value: makeSource('en', HASH_V1),
    });

    const driver = activeDriver!;
    driver.render(makeProps());
    let tree = await driver.settle();

    const invisibleSamples = [
      '\u200B',
      '\uFEFF',
      '\u202E\u2066\u200F',
      '\u0007\u001B\u007F',
      '\uD800',
      '\uDC00',
      '  \u200B\uFEFF\u202E\uD800\n\t ',
    ];

    for (const sample of invisibleSamples) {
      const inputs = findElementsByType(tree, stubComponents.TextInput);
      (inputs[0]!.props['onChangeText'] as (v: string) => void)(sample);
      (inputs[1]!.props['onChangeText'] as (v: string) => void)('Send quote');
      tree = driver.flushDirty();

      const submitBtn = findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        t('meetings.detail.minutesVersion.modal.submit'),
      );
      expect(submitBtn?.props['disabled'], JSON.stringify(sample)).toBe(true);
      const bodies = findElementsByType(tree, stubComponents.Body);
      expect(
        bodies.some(
          (b) =>
            b.props['children'] ===
            t('meetings.detail.minutesVersion.modal.missingNotice', { count: '1' }),
        ),
        JSON.stringify(sample),
      ).toBe(true);

      // Even a direct programmatic press cannot submit invisible-only or lone-surrogate input
      (submitBtn!.props['onPress'] as () => void)();
      tree = await driver.settle();
      expect(actionsMock.publishMeetingMinutesVersion, JSON.stringify(sample)).not.toHaveBeenCalled();
    }

    // Valid surrogate pair (emoji) + visible text counts as present and enables Submit
    const inputs = findElementsByType(tree, stubComponents.TextInput);
    (inputs[0]!.props['onChangeText'] as (v: string) => void)('👍 Summary');
    tree = driver.flushDirty();
    expect(
      findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        t('meetings.detail.minutesVersion.modal.submit'),
      )?.props['disabled'],
    ).toBe(false);

    // 2. Empty source.segments disables Submit and blocks handleSubmit
    activeDriver?.unmount();
    resetHarness();
    actionsMock.loadMeetingTranslationSource.mockResolvedValueOnce({
      ok: true,
      value: makeSource('en', HASH_V1, []),
    });

    const emptyDriver = createModalDriver();
    activeDriver = emptyDriver;
    emptyDriver.render(makeProps());
    tree = await emptyDriver.settle();

    const emptySubmitBtn = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.detail.minutesVersion.modal.submit'),
    );
    expect(emptySubmitBtn?.props['disabled']).toBe(true);
    (emptySubmitBtn!.props['onPress'] as () => void)();
    await emptyDriver.settle();
    expect(actionsMock.publishMeetingMinutesVersion).not.toHaveBeenCalled();

    // 3. Prototype-safe draft lookup (seg.key === 'toString' must not read Object.prototype.toString)
    activeDriver?.unmount();
    resetHarness();
    actionsMock.loadMeetingTranslationSource.mockResolvedValueOnce({
      ok: true,
      value: makeSource('en', HASH_V1, [{ key: 'toString', text: 'Prototype key test' }]),
    });

    const protoDraftDriver = createModalDriver();
    activeDriver = protoDraftDriver;
    protoDraftDriver.render(makeProps());
    tree = await protoDraftDriver.settle();

    const protoInputs = findElementsByType(tree, stubComponents.TextInput);
    expect(protoInputs).toHaveLength(1);
    expect(protoInputs[0]?.props['value']).toBe('');
    expect(
      findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        t('meetings.detail.minutesVersion.modal.submit'),
      )?.props['disabled'],
    ).toBe(true);

    // 4. Prototype-safe runIdsByLanguage lookup ignores inherited prototype properties
    activeDriver?.unmount();
    resetHarness();
    actionsMock.loadMeetingTranslationSource.mockResolvedValueOnce({
      ok: true,
      value: makeSource('en', HASH_V1),
    });
    actionsMock.publishMeetingMinutesVersion.mockResolvedValueOnce({
      ok: true,
      value: { meetingId: MEETING_1, language: 'en', segments: 2 },
    });

    const inheritedRunIds = Object.create({ en: RUN_EN }) as Record<string, string>;
    const protoRunIdDriver = createModalDriver();
    activeDriver = protoRunIdDriver;
    protoRunIdDriver.render(
      makeProps({
        freshTranslations: [makeFreshTranslation('en')],
        runIdsByLanguage: inheritedRunIds,
      }),
    );
    tree = await protoRunIdDriver.settle();

    const protoRunSubmit = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.detail.minutesVersion.modal.submit'),
    );
    expect(protoRunSubmit?.props['disabled']).toBe(false);
    (protoRunSubmit!.props['onPress'] as () => void)();
    await protoRunIdDriver.settle();

    expect(actionsMock.publishMeetingMinutesVersion).toHaveBeenCalledTimes(1);
    expect(actionsMock.publishMeetingMinutesVersion.mock.calls[0]?.[1]).toMatchObject({
      language: 'en',
      runId: null,
    });
  });

  it('deduplicates targetLanguages, falls back effectiveLang cleanly, and enforces synchronous publishActingRef tap locks', async () => {
    // 1. Deduplicated targetLanguages preserves order & collapses duplicate single language to Badge
    actionsMock.loadMeetingTranslationSource.mockResolvedValue({
      ok: true,
      value: makeSource('en', HASH_V1),
    });

    const driver = activeDriver!;
    driver.render(
      makeProps({
        targetLanguages: ['en', 'ja', 'en', 'ko', 'ja'],
        initialLanguage: 'en',
      }),
    );
    let tree = await driver.settle();

    const chips = findElementsByType(tree, stubComponents.ChoiceChip);
    expect(chips.map((c) => c.props['label'])).toEqual([
      t('meetings.detail.translation.lang.en'),
      t('meetings.detail.translation.lang.ja'),
      t('meetings.detail.translation.lang.ko'),
    ]);

    // Duplicate single entry ['en', 'en'] collapses to Badge (0 chips)
    driver.render(makeProps({ targetLanguages: ['en', 'en'], initialLanguage: 'en' }));
    tree = await driver.settle();
    expect(findElementsByType(tree, stubComponents.ChoiceChip)).toHaveLength(0);
    expect(findElementsByType(tree, stubComponents.Badge)[0]?.props['label']).toBe(
      t('meetings.detail.translation.lang.en'),
    );

    // 2. Fallback when initialLanguage is missing from targetLanguages and when selectedLang is removed mid-open
    activeDriver?.unmount();
    resetHarness();
    actionsMock.loadMeetingTranslationSource
      .mockResolvedValueOnce({ ok: true, value: makeSource('ja', HASH_V1) })
      .mockResolvedValueOnce({ ok: true, value: makeSource('ko', HASH_V2) });

    const fallbackDriver = createModalDriver();
    activeDriver = fallbackDriver;
    fallbackDriver.render(
      makeProps({
        targetLanguages: ['ja', 'ko', 'ja'],
        initialLanguage: 'en',
      }),
    );
    tree = await fallbackDriver.settle();
    expect(actionsMock.loadMeetingTranslationSource).toHaveBeenCalledTimes(1);
    expect(actionsMock.loadMeetingTranslationSource.mock.calls[0]?.[1]).toMatchObject({
      to: 'ja',
    });
    expect(
      findButtonByLabel(tree, stubComponents.ChoiceChip, t('meetings.detail.translation.lang.ja'))
        ?.props['selected'],
    ).toBe(true);

    // Remove 'ja' from targetLanguages while modal is open -> falls back to 'ko' and reloads
    fallbackDriver.render(
      makeProps({
        targetLanguages: ['ko', 'en'],
        initialLanguage: 'en',
      }),
    );
    tree = await fallbackDriver.settle();
    expect(actionsMock.loadMeetingTranslationSource).toHaveBeenCalledTimes(2);
    expect(actionsMock.loadMeetingTranslationSource.mock.calls[1]?.[1]).toMatchObject({
      to: 'ko',
    });
    expect(
      findButtonByLabel(tree, stubComponents.ChoiceChip, t('meetings.detail.translation.lang.ko'))
        ?.props['selected'],
    ).toBe(true);

    // 3. Synchronous publishActingRef guards during render gap (before setSubmitting(true) re-renders)
    activeDriver?.unmount();
    resetHarness();
    actionsMock.loadMeetingTranslationSource
      .mockResolvedValueOnce({ ok: false, reason: 'offline' })
      .mockResolvedValueOnce({ ok: true, value: makeSource('en', HASH_V1) })
      .mockResolvedValueOnce({ ok: true, value: makeSource('en', HASH_V2) });
    const publishDeferred = createDeferred<{
      ok: true;
      value: { meetingId: string; language: TranslationTarget; segments: number };
    }>();
    actionsMock.publishMeetingMinutesVersion
      .mockResolvedValueOnce({ ok: false, reason: 'minutes-version-stale' })
      .mockReturnValueOnce(publishDeferred.promise);

    const onClose = vi.fn();
    const lockDriver = createModalDriver();
    activeDriver = lockDriver;
    lockDriver.render(
      makeProps({
        targetLanguages: ['en', 'ja'],
        initialLanguage: 'en',
        freshTranslations: [makeFreshTranslation('en')],
        onClose,
      }),
    );
    tree = await lockDriver.settle();

    // Capture sourceError reload handler
    const sourceErrorReloadBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.minutesVersion.modal.reloadSource'),
    );
    expect(sourceErrorReloadBtn).toBeDefined();
    const sourceErrorReloadPress = sourceErrorReloadBtn!.props['onPress'] as () => void;

    // Trigger reload -> loads HASH_V1
    sourceErrorReloadPress();
    tree = await lockDriver.settle();
    expect(actionsMock.loadMeetingTranslationSource).toHaveBeenCalledTimes(2);

    // Submit once -> stale error so we can capture stale submitError reload handler
    let submitBtn = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.detail.minutesVersion.modal.submit'),
    );
    (submitBtn!.props['onPress'] as () => void)();
    tree = await lockDriver.settle();

    const staleReloadBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.minutesVersion.modal.reloadSource'),
    );
    expect(staleReloadBtn).toBeDefined();
    const staleReloadPress = staleReloadBtn!.props['onPress'] as () => void;

    // Reload -> loads HASH_V2
    staleReloadPress();
    tree = await lockDriver.settle();
    expect(actionsMock.loadMeetingTranslationSource).toHaveBeenCalledTimes(3);

    // Capture handlers from the pre-submit render (where submitting === false)
    const modalEl = findElementsByType(tree, stubComponents.Modal)[0]!;
    const requestClose = modalEl.props['onRequestClose'] as () => void;
    const jaChip = findButtonByLabel(
      tree,
      stubComponents.ChoiceChip,
      t('meetings.detail.translation.lang.ja'),
    )!;
    const selectJa = jaChip.props['onPress'] as () => void;
    submitBtn = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.detail.minutesVersion.modal.submit'),
    )!;

    // Fire submit synchronously WITHOUT calling flushDirty() yet (simulating rapid taps in render gap)
    (submitBtn.props['onPress'] as () => void)();
    expect(actionsMock.publishMeetingMinutesVersion).toHaveBeenCalledTimes(2);

    // Rapid close, language switch, and both reload handlers MUST all be blocked synchronously
    requestClose();
    selectJa();
    sourceErrorReloadPress();
    staleReloadPress();

    tree = lockDriver.flushDirty();
    expect(onClose).not.toHaveBeenCalled();
    expect(actionsMock.loadMeetingTranslationSource).toHaveBeenCalledTimes(3);
    expect(
      findButtonByLabel(tree, stubComponents.ChoiceChip, t('meetings.detail.translation.lang.en'))
        ?.props['selected'],
    ).toBe(true);
  });

  it('exposes screen-reader live regions, alert roles, segment header roles, and disabled input accessibilityState', async () => {
    // 1. Loading container has accessibilityLiveRegion="polite"
    const loadDeferred = createDeferred<{ ok: false; reason: 'offline' }>();
    actionsMock.loadMeetingTranslationSource
      .mockReturnValueOnce(loadDeferred.promise)
      .mockResolvedValueOnce({ ok: true, value: makeSource('en', HASH_V1) });

    const driver = activeDriver!;
    let tree = driver.render(makeProps());

    const loadingViews = findElementsByType(tree, stubComponents.View).filter(
      (v) =>
        v.props['accessibilityLiveRegion'] === 'polite' &&
        findElementsByType(v, stubComponents.ActivityIndicator).length > 0,
    );
    expect(loadingViews).toHaveLength(1);

    // 2. sourceError wrapper has accessibilityRole="alert" and accessibilityLiveRegion="assertive"
    loadDeferred.resolve({ ok: false, reason: 'offline' });
    tree = await driver.settle();

    const sourceErrorWrappers = findElementsByType(tree, stubComponents.View).filter(
      (v) =>
        v.props['accessibilityRole'] === 'alert' &&
        v.props['accessibilityLiveRegion'] === 'assertive' &&
        findElementsByType(v, stubComponents.Banner).some((el) => el.props['tone'] === 'danger'),
    );
    expect(sourceErrorWrappers).toHaveLength(1);

    // 3. Reload -> source loaded: headers have accessibilityRole="header", inputs expose accessibilityState.disabled,
    // and missingNotice wrapper has accessibilityLiveRegion="polite"
    const reloadBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.minutesVersion.modal.reloadSource'),
    )!;
    (reloadBtn.props['onPress'] as () => void)();
    tree = await driver.settle();

    const headerTexts = findElementsByType(tree, stubComponents.Text).filter(
      (el) => el.props['accessibilityRole'] === 'header',
    );
    expect(headerTexts.map((el) => el.props['children'])).toEqual([
      t('meetings.detail.minutesVersion.modal.segmentSummary'),
      t('meetings.detail.minutesVersion.modal.segmentItem', { index: '1' }),
    ]);

    const inputs = findElementsByType(tree, stubComponents.TextInput);
    expect(inputs).toHaveLength(2);
    expect(inputs[0]?.props['accessibilityState']).toEqual({ disabled: false });
    expect(inputs[1]?.props['accessibilityState']).toEqual({ disabled: false });

    const missingNoticeWrappers = findElementsByType(tree, stubComponents.View).filter(
      (v) =>
        v.props['accessibilityLiveRegion'] === 'polite' &&
        findElementsByType(v, stubComponents.Body).some(
          (el) =>
            el.props['children'] ===
            t('meetings.detail.minutesVersion.modal.missingNotice', { count: '2' }),
        ),
    );
    expect(missingNoticeWrappers).toHaveLength(1);

    // 4. Fill inputs, start submit -> inputs expose accessibilityState={{ disabled: true }};
    // when submit fails, submitError wrapper has accessibilityRole="alert" + accessibilityLiveRegion="assertive"
    const submitDeferred = createDeferred<{ ok: false; reason: 'minutes-version-stale' }>();
    actionsMock.publishMeetingMinutesVersion.mockReturnValueOnce(submitDeferred.promise);

    (inputs[0]!.props['onChangeText'] as (v: string) => void)('Summary text');
    (inputs[1]!.props['onChangeText'] as (v: string) => void)('Item text');
    tree = driver.flushDirty();

    const submitBtn = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.detail.minutesVersion.modal.submit'),
    )!;
    (submitBtn.props['onPress'] as () => void)();
    tree = driver.flushDirty();

    const busyInputs = findElementsByType(tree, stubComponents.TextInput);
    expect(busyInputs[0]?.props['accessibilityState']).toEqual({ disabled: true });
    expect(busyInputs[1]?.props['accessibilityState']).toEqual({ disabled: true });

    submitDeferred.resolve({ ok: false, reason: 'minutes-version-stale' });
    tree = await driver.settle();

    const submitErrorWrappers = findElementsByType(tree, stubComponents.View).filter(
      (v) =>
        v.props['accessibilityRole'] === 'alert' &&
        v.props['accessibilityLiveRegion'] === 'assertive' &&
        findElementsByType(v, stubComponents.Banner).some((el) => el.props['tone'] === 'danger'),
    );
    expect(submitErrorWrappers).toHaveLength(1);
  });

  it('isStrictlyBoundPublishSession accepts only the active online session of the same user, server and org', () => {
    const active: SessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    const bound = { userId: USER_1, serverUrl: SERVER, orgSlug: ORG_A };
    expect(isStrictlyBoundPublishSession(active, USER_1, bound)).toBe(true);

    expect(isStrictlyBoundPublishSession(active, null, bound)).toBe(false);
    expect(isStrictlyBoundPublishSession(active, USER_2, bound)).toBe(false);
    expect(isStrictlyBoundPublishSession(active, null, { ...bound, userId: null })).toBe(false);
    expect(isStrictlyBoundPublishSession(active, '', { ...bound, userId: '' })).toBe(false);
    expect(isStrictlyBoundPublishSession(active, '  ', { ...bound, userId: '  ' })).toBe(false);
    expect(isStrictlyBoundPublishSession({ ...active, readOnly: true }, USER_1, bound)).toBe(false);
    expect(
      isStrictlyBoundPublishSession({ status: 'signed-out', notice: null }, USER_1, bound),
    ).toBe(false);
    expect(
      isStrictlyBoundPublishSession({ status: 'locked', serverUrl: SERVER }, USER_1, bound),
    ).toBe(false);
    expect(isStrictlyBoundPublishSession(active, USER_1, { ...bound, orgSlug: 'org-beta' })).toBe(
      false,
    );
    expect(
      isStrictlyBoundPublishSession(active, USER_1, {
        ...bound,
        serverUrl: 'https://other.example.test',
      }),
    ).toBe(false);
  });

  it('hides loaded text in the very render where the session, the meeting or the cache epoch no longer matches', async () => {
    const cases: Array<{ name: string; mutate: () => Partial<ModalProps>; closes: number }> = [
      {
        name: 'user switch',
        mutate: () => {
          runtimeHarness.boundUserId = USER_2;
          return {};
        },
        closes: 1,
      },
      {
        name: 'org switch',
        mutate: () => {
          runtimeHarness.sessionState = {
            status: 'active',
            serverUrl: SERVER,
            orgSlug: 'org-beta',
          };
          return {};
        },
        closes: 1,
      },
      {
        name: 'silent epoch bump',
        mutate: () => {
          runtimeHarness.epoch += 1;
          return {};
        },
        closes: 1,
      },
      { name: 'meeting switch', mutate: () => ({ meetingId: MEETING_2 }), closes: 0 },
    ];

    for (const tc of cases) {
      activeDriver?.unmount();
      resetHarness();
      actionsMock.loadMeetingTranslationSource
        .mockResolvedValueOnce({ ok: true, value: makeSource('en', HASH_V1) })
        .mockReturnValue(new Promise(() => undefined));
      const onClose = vi.fn();
      const driver = createModalDriver();
      activeDriver = driver;
      driver.render(makeProps({ onClose }));
      const loaded = await driver.settle();
      expect(findElementsByType(loaded, stubComponents.TextInput), tc.name).toHaveLength(2);

      // One render, before the effects of that commit have scrubbed the state
      const flash = driver.renderOnce(makeProps({ onClose, ...tc.mutate() }));
      expect(findElementsByType(flash, stubComponents.TextInput), tc.name).toHaveLength(0);

      driver.flushDirty();
      await driver.settle();
      expect(onClose, tc.name).toHaveBeenCalledTimes(tc.closes);
    }
  });

  it('closes and scrubs on an epoch bump seen by session.subscribe, and ignores one seen while hidden', async () => {
    actionsMock.loadMeetingTranslationSource.mockResolvedValue({
      ok: true,
      value: makeSource('en', HASH_V1),
    });
    const onClose = vi.fn();
    const driver = activeDriver!;

    // Hidden: the bump is observed, nothing closes, and the next opening works
    driver.render(makeProps({ visible: false, onClose }));
    runtimeHarness.epoch += 1;
    runtimeHarness.emitSessionChange();
    driver.flushDirty();
    expect(onClose).not.toHaveBeenCalled();

    driver.render(makeProps({ onClose }));
    let tree = await driver.settle();
    expect(findElementsByType(tree, stubComponents.TextInput)).toHaveLength(2);
    expect(onClose).not.toHaveBeenCalled();

    // Open: the same user stays bound, only the epoch moved
    runtimeHarness.epoch += 1;
    runtimeHarness.emitSessionChange();
    expect(onClose).toHaveBeenCalledTimes(1);
    tree = driver.flushDirty();
    expect(findElementsByType(tree, stubComponents.TextInput)).toHaveLength(0);
    expect(onClose).toHaveBeenCalledTimes(1);

    // The parent hides it; reopening loads again under the new epoch
    driver.render(makeProps({ visible: false, onClose }));
    driver.render(makeProps({ onClose }));
    tree = await driver.settle();
    expect(findElementsByType(tree, stubComponents.TextInput)).toHaveLength(2);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('purges cached queries before the revoked and not-found callbacks, on load and on publish', async () => {
    const versionsKey = ['meetings', 'minutes-versions', SERVER, ORG_A, MEETING_1];
    const listKey = ['meetings', 'some-org-wide-list', SERVER, ORG_A];
    const otherOrgKey = ['meetings', 'minutes-versions', SERVER, 'org-beta', MEETING_1];

    for (const stage of ['load', 'publish'] as const) {
      for (const reason of ['auth', 'module-disabled', 'not-found'] as const) {
        const name = `${stage} ${reason}`;
        activeDriver?.unmount();
        resetHarness();
        const qc = queryHarness.qc;
        qc.setQueryData(versionsKey, { versions: [] });
        qc.setQueryData(listKey, { items: [] });
        qc.setQueryData(otherOrgKey, { versions: [] });
        const removeQueries = vi.spyOn(qc, 'removeQueries');

        if (stage === 'load') {
          actionsMock.loadMeetingTranslationSource.mockResolvedValueOnce({ ok: false, reason });
        } else {
          actionsMock.loadMeetingTranslationSource.mockResolvedValueOnce({
            ok: true,
            value: makeSource('en', HASH_V1),
          });
          actionsMock.publishMeetingMinutesVersion.mockResolvedValueOnce({ ok: false, reason });
        }

        const purgedAtCallback: boolean[] = [];
        const recordPurge = () => {
          purgedAtCallback.push(removeQueries.mock.calls.length > 0);
        };
        const onScopeRevoked = vi.fn(recordPurge);
        const onMeetingNotFound = vi.fn(recordPurge);
        const onClose = vi.fn();
        const driver = createModalDriver();
        activeDriver = driver;
        driver.render(
          makeProps({
            freshTranslations: [makeFreshTranslation('en')],
            onScopeRevoked,
            onMeetingNotFound,
            onClose,
          }),
        );
        const tree = await driver.settle();
        if (stage === 'publish') {
          const submit = findButtonByLabel(
            tree,
            stubComponents.PrimaryButton,
            t('meetings.detail.minutesVersion.modal.submit'),
          )!;
          (submit.props['onPress'] as () => void)();
          await driver.settle();
        }

        const revoked = reason !== 'not-found';
        expect(onScopeRevoked, name).toHaveBeenCalledTimes(revoked ? 1 : 0);
        expect(onMeetingNotFound, name).toHaveBeenCalledTimes(revoked ? 0 : 1);
        expect(purgedAtCallback, name).toEqual([true]);
        expect(onClose, name).toHaveBeenCalledTimes(1);
        expect(qc.getQueryData(versionsKey), name).toBeUndefined();
        if (revoked) expect(qc.getQueryData(listKey), name).toBeUndefined();
        expect(qc.getQueryData(otherOrgKey), name).toBeDefined();
      }
    }
  });

  it('runs one fetch for rapid Reload taps and frees the lock once the load settles', async () => {
    const reload = createDeferred<{ ok: false; reason: 'offline' }>();
    actionsMock.loadMeetingTranslationSource
      .mockResolvedValueOnce({ ok: false, reason: 'offline' })
      .mockReturnValueOnce(reload.promise)
      .mockResolvedValueOnce({ ok: true, value: makeSource('en', HASH_V1) });
    const reloadLabel = t('meetings.detail.minutesVersion.modal.reloadSource');

    const driver = activeDriver!;
    driver.render(makeProps());
    let tree = await driver.settle();
    const press = findButtonByLabel(tree, stubComponents.SecondaryButton, reloadLabel)!.props[
      'onPress'
    ] as () => void;

    // Taps through the same stale handler: before the re-render, and while the load is in flight
    press();
    press();
    driver.flushDirty();
    press();
    driver.flushDirty();
    expect(actionsMock.loadMeetingTranslationSource).toHaveBeenCalledTimes(2);

    reload.resolve({ ok: false, reason: 'offline' });
    tree = await driver.settle();
    const again = findButtonByLabel(tree, stubComponents.SecondaryButton, reloadLabel)!;
    (again.props['onPress'] as () => void)();
    tree = await driver.settle();
    expect(actionsMock.loadMeetingTranslationSource).toHaveBeenCalledTimes(3);
    expect(findElementsByType(tree, stubComponents.TextInput)).toHaveLength(2);
  });

  it('never renders a stale error banner once the view is read-only or revoked', async () => {
    for (const overrides of [{ isReadOnly: true }, { accessRevoked: true }]) {
      activeDriver?.unmount();
      resetHarness();
      actionsMock.loadMeetingTranslationSource.mockResolvedValueOnce({
        ok: false,
        reason: 'offline',
      });
      const driver = createModalDriver();
      activeDriver = driver;
      driver.render(makeProps());
      const failed = await driver.settle();
      const dangerBanners = (node: ReactNode) =>
        findElementsByType(node, stubComponents.Banner).filter((b) => b.props['tone'] === 'danger');
      expect(dangerBanners(failed)).toHaveLength(1);

      const flash = driver.renderOnce(makeProps(overrides));
      expect(dangerBanners(flash)).toHaveLength(0);
      expect(dangerBanners(driver.flushDirty())).toHaveLength(0);
    }
  });

  it('normalizes blank, non-string and inherited run ids to null', () => {
    expect(publishRunIdFor({ en: RUN_EN }, 'en')).toBe(RUN_EN);
    expect(publishRunIdFor({ en: ` ${RUN_EN} ` }, 'en')).toBe(RUN_EN);
    expect(publishRunIdFor({ en: '   ' }, 'en')).toBeNull();
    expect(publishRunIdFor({ en: 42 }, 'en')).toBeNull();
    expect(publishRunIdFor({ ja: RUN_EN }, 'en')).toBeNull();
    expect(publishRunIdFor(Object.create({ en: RUN_EN }) as Record<string, unknown>, 'en')).toBeNull();
  });

  it('scrubs displayed segment text, keeps its line breaks, and labels copy buttons and AI hints for screen readers', async () => {
    expect(cleanPublishSegmentText('A\u202EB\r\nC\uD800\u200BD\n\nE\u{E0041}')).toBe('AB\nCD\n\nE');
    expect(cleanPublishSegmentText(null)).toBe('');

    actionsMock.loadMeetingTranslationSource.mockResolvedValueOnce({
      ok: true,
      value: makeSource('en', HASH_V1, [
        { key: 'summary', text: 'Dòng một\u202E\n\t- Dòng hai\u200B \u2764\uFE0F' },
        { key: `item:${ITEM_1}`, text: 'Gửi báo giá.' },
      ]),
    });
    const fresh = makeFreshTranslation('en');
    const driver = activeDriver!;
    driver.render(
      makeProps({
        freshTranslations: [
          {
            ...fresh,
            segments: [
              { ...fresh.segments[0]!, state: 'warn' },
              { ...fresh.segments[1]!, state: 'refused' },
            ],
          },
        ],
      }),
    );
    const tree = await driver.settle();

    const originalLabel = t('meetings.detail.minutesVersion.modal.originalLabel');
    const texts = findElementsByType(tree, stubComponents.Text).map((el) => el.props['children']);
    expect(texts).toContain(`${originalLabel} Dòng một\n\t- Dòng hai \u2764\uFE0F`);

    const copyLabel = t('meetings.detail.minutesVersion.modal.copyOriginal');
    const copyButtons = findElementsByType(tree, stubComponents.SecondaryButton).filter(
      (b) => b.props['label'] === copyLabel,
    );
    expect(copyButtons.map((b) => b.props['accessibilityLabel'])).toEqual([
      `${copyLabel}: ${t('meetings.detail.minutesVersion.modal.segmentSummary')}`,
      `${copyLabel}: ${t('meetings.detail.minutesVersion.modal.segmentItem', { index: '1' })}`,
    ]);

    // Copying drops the hidden characters publishing would refuse, and nothing else
    expect(cleanPublishSegmentText('- A\u202E\n\t- B  b\u2028\u2764\uFE0F\uD800')).toBe(
      '- A\n\t- B  b\n\u2764\uFE0F',
    );
    (copyButtons[0]!.props['onPress'] as () => void)();
    const copied = findElementsByType(driver.flushDirty(), stubComponents.TextInput);
    expect(copied[0]?.props['value']).toBe('Dòng một\n\t- Dòng hai \u2764\uFE0F');

    const hints = findElementsByType(tree, stubComponents.Banner).filter(
      (b) => b.props['tone'] === 'warn',
    );
    expect(hints).toHaveLength(2);
    for (const hint of hints) {
      expect(hint.props['accessibilityRole']).toBe('alert');
      expect(hint.props['accessibilityLiveRegion']).toBe('polite');
    }
  });
});
