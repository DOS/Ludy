// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral and regression tests for Mobile MinutesTranslationCard (#10071, Refs #9775):
// AbortSignal + onlineTenantEpoch + scope/mount query guards across all three useQuery hooks,
// retryAfterSeconds propagation, Alert.alert unpublish scope/epoch/permission guard and functional
// activeVersionLang updater, Copy/Share re-entrancy lock + error handling + scope isolation,
// statusQuery.isError retryable banner (instead of blocked.off), statusQueryKey invalidation on
// translate, guarded onPublished, and hasPublishedMinutes toggle isolation.

import type { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { SharePort } from '../src/platform/share.ts';
import type {
  MeetingMinutesVersions,
  MeetingResults,
  MeetingTranslations,
  MinutesVersion,
  TranslationStatus,
  TranslationTarget,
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

type QueryKind = 'minutes-versions' | 'translations' | 'translation-status';

interface MockQueryState {
  data: unknown;
  isPending: boolean;
  isError: boolean;
  isFetching: boolean;
  error: (Error & { reason?: string; retryAfterSeconds?: number | null }) | null;
  refetch: ReturnType<typeof vi.fn>;
}

interface RegisteredQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
}

interface AlertButton {
  text?: string;
  style?: string;
  onPress?: () => void;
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

const alertMock = vi.hoisted(() => ({
  alert: vi.fn<(title: string, message?: string, buttons?: AlertButton[]) => void>(),
}));

const actionsMock = vi.hoisted(() => ({
  loadMeetingMinutesVersions: vi.fn(),
  loadMeetingTranslations: vi.fn(),
  loadMeetingTranslationStatus: vi.fn(),
  runMeetingTranslation: vi.fn(),
  unpublishMeetingMinutesVersion: vi.fn(),
}));

const queryHarness = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  registered: new Map<QueryKind, RegisteredQuery>(),
  states: {
    'minutes-versions': {
      data: undefined,
      isPending: false,
      isError: false,
      isFetching: false,
      error: null,
      refetch: vi.fn(),
    },
    translations: {
      data: undefined,
      isPending: false,
      isError: false,
      isFetching: false,
      error: null,
      refetch: vi.fn(),
    },
    'translation-status': {
      data: undefined,
      isPending: false,
      isError: false,
      isFetching: false,
      error: null,
      refetch: vi.fn(),
    },
  } as Record<QueryKind, MockQueryState>,
}));

const stubComponents = vi.hoisted(() => {
  const ActivityIndicator = (props: Record<string, unknown>) => props;
  const Badge = (props: Record<string, unknown>) => props;
  const Banner = (props: Record<string, unknown>) => props;
  const Body = (props: Record<string, unknown>) => props;
  const ChoiceChip = (props: Record<string, unknown>) => props;
  const DangerButton = (props: Record<string, unknown>) => props;
  const MinutesVersionPublishModal = (props: Record<string, unknown>) => props;
  const PrimaryButton = (props: Record<string, unknown>) => props;
  const SecondaryButton = (props: Record<string, unknown>) => props;
  const SectionHeading = (props: Record<string, unknown>) => props;
  const Text = (props: Record<string, unknown>) => props;
  const View = (props: Record<string, unknown>) => props;
  return {
    ActivityIndicator,
    Badge,
    Banner,
    Body,
    ChoiceChip,
    DangerButton,
    MinutesVersionPublishModal,
    PrimaryButton,
    SecondaryButton,
    SectionHeading,
    Text,
    View,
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
      const kind = options.queryKey[1] as QueryKind;
      queryHarness.registered.set(kind, {
        queryKey: options.queryKey,
        queryFn: options.queryFn,
        enabled: options.enabled !== false,
      });
      return queryHarness.states[kind];
    },
  };
});

vi.mock('react-native', () => ({
  ActivityIndicator: stubComponents.ActivityIndicator,
  Alert: {
    alert: (title: string, message?: string, buttons?: AlertButton[]) =>
      alertMock.alert(title, message, buttons),
  },
  Text: stubComponents.Text,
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
  DangerButton: stubComponents.DangerButton,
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

vi.mock('../src/screens/meetings/MinutesVersionPublishModal.tsx', () => ({
  MinutesVersionPublishModal: stubComponents.MinutesVersionPublishModal,
}));

vi.mock('../src/screens/meetings/actions.ts', () => ({
  loadMeetingMinutesVersions: (...args: unknown[]) =>
    actionsMock.loadMeetingMinutesVersions(...args),
  loadMeetingTranslations: (...args: unknown[]) => actionsMock.loadMeetingTranslations(...args),
  loadMeetingTranslationStatus: (...args: unknown[]) =>
    actionsMock.loadMeetingTranslationStatus(...args),
  runMeetingTranslation: (...args: unknown[]) => actionsMock.runMeetingTranslation(...args),
  unpublishMeetingMinutesVersion: (...args: unknown[]) =>
    actionsMock.unpublishMeetingMinutesVersion(...args),
}));

const { QueryClient: RealQueryClient } = await import('@tanstack/react-query');
const { MinutesTranslationCard } = await import(
  '../src/screens/meetings/MinutesTranslationCard.tsx'
);

type CardProps = Parameters<typeof MinutesTranslationCard>[0];

const t = createTranslator('vi');
const SERVER = 'https://api.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const ITEM_1 = '00000000-0000-4000-8000-000000000801';
const RUN_EN = '00000000-0000-4000-8000-000000000501';

function makeResults(meetingId = MEETING_1): MeetingResults {
  return {
    meetingId,
    isRecorder: true,
    draft: {
      id: '00000000-0000-4000-8000-000000000700',
      feature: 'manual',
      stage: 'draft',
      summary: 'Bản nháp tóm tắt.',
      decisions: ['Quyết định nháp'],
      tainted: false,
    },
    published: {
      id: '00000000-0000-4000-8000-000000000701',
      feature: 'manual',
      stage: 'published',
      summary: 'Chốt tiến độ giao hàng tháng 12.',
      decisions: ['Giao hàng đợt 1 ngày 10/12'],
      tainted: false,
    },
    items: [
      {
        id: ITEM_1,
        stage: 'published',
        status: 'suggested',
        title: 'Gửi hợp đồng bản mềm',
        who: 'Lan',
        whoUserId: '00000000-0000-4000-8000-000000000902',
        when: '03/12/2026',
        whenDate: '2026-12-03',
        transcriptSeconds: 90,
        flags: [],
        tainted: false,
        taskId: null,
        positions: [{ id: '00000000-0000-4000-8000-000000000601', title: 'Kinh doanh' }],
        clean: true,
        suggestion: null,
      },
    ],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
  };
}

function makeVersion(language: TranslationTarget): MinutesVersion {
  return {
    language,
    publishedAt: '2026-12-18T05:15:00.000Z',
    segments: [
      { key: 'summary', text: language === 'en' ? 'Delivery plan confirmed.' : '納期を確認しました。' },
      { key: 'decision:0', text: language === 'en' ? 'Ship phase 1 on Dec 10.' : '12月10日に出荷。' },
      { key: `item:${ITEM_1}`, text: language === 'en' ? 'Send signed contract.' : '契約書を送付。' },
    ],
  };
}

function makeVersionsPayload(
  meetingId = MEETING_1,
  languages: TranslationTarget[] = ['en', 'ja'],
): MeetingMinutesVersions {
  return {
    meetingId,
    from: 'vi',
    versions: languages.map((lang) => makeVersion(lang)),
  };
}

function makeTranslationsPayload(meetingId = MEETING_1): MeetingTranslations {
  return {
    meetingId,
    translations: [],
  };
}

function makeStatusPayload(overrides: Partial<TranslationStatus> = {}): TranslationStatus {
  return {
    meetingId: MEETING_1,
    stage: 'published',
    enabled: true,
    reason: null,
    from: 'vi',
    to: 'en',
    targets: ['en', 'ja'],
    estimate: null,
    ...overrides,
  };
}

function makeSharePort(overrides: Partial<SharePort> = {}): SharePort {
  return {
    copyText: vi.fn(async () => true),
    shareText: vi.fn(async () => 'shared' as const),
    ...overrides,
  };
}

function makeProps(overrides: Partial<CardProps> = {}): CardProps {
  return {
    meetingId: MEETING_1,
    meetingTitle: 'Họp triển khai Q1',
    meetingLanguage: 'vi',
    meetingPlace: 'Phòng họp A',
    heldAtLabel: '18/12/2026 09:00',
    results: makeResults(overrides.meetingId ?? MEETING_1),
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'owner',
    isRecorder: true,
    hasPublishedMinutes: true,
    hasDraftMinutes: true,
    resultsRestricted: false,
    locale: 'vi',
    aiEnabled: true,
    isReadOnly: false,
    hasLiveDetail: true,
    accessRevoked: false,
    sharePort: makeSharePort(),
    onOpenWeb: vi.fn(),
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
    const tree = MinutesTranslationCard(props);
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
    if (safety >= 25) {
      throw new Error('MinutesTranslationCard exceeded render convergence limit');
    }
    return tree;
  }

  function flushDirty(): ReactNode {
    if (!latestProps) throw new Error('Cannot flush before initial render');
    let safety = 0;
    while (hookDriver.dirty && safety < 25) {
      safety += 1;
      renderOnce(latestProps);
    }
    return latestTree;
  }

  async function settle(): Promise<ReactNode> {
    for (let round = 0; round < 10; round += 1) {
      for (let tick = 0; tick < 6; tick += 1) {
        await Promise.resolve();
      }
      if (!hookDriver.dirty) break;
      flushDirty();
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
    flushDirty,
    settle,
    unmount,
    tree: () => latestTree,
  };
}

function resetQueryState(kind: QueryKind) {
  queryHarness.states[kind] = {
    data: undefined,
    isPending: false,
    isError: false,
    isFetching: false,
    error: null,
    refetch: vi.fn(),
  };
}

describe('MinutesTranslationCard hardening (#10071)', () => {
  let activeDriver: ReturnType<typeof createCardDriver> | null = null;

  beforeEach(() => {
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

    alertMock.alert.mockReset();
    actionsMock.loadMeetingMinutesVersions.mockReset();
    actionsMock.loadMeetingTranslations.mockReset();
    actionsMock.loadMeetingTranslationStatus.mockReset();
    actionsMock.runMeetingTranslation.mockReset();
    actionsMock.unpublishMeetingMinutesVersion.mockReset();

    queryHarness.qc = new RealQueryClient();
    queryHarness.registered.clear();
    resetQueryState('minutes-versions');
    resetQueryState('translations');
    resetQueryState('translation-status');

    activeDriver = createCardDriver();
  });

  afterEach(() => {
    activeDriver?.unmount();
    activeDriver = null;
    queryHarness.qc.clear();
  });

  it('rejects stale query results and suppresses revocation/not-found across all three useQuery hooks on epoch change, abort, and scope switch', async () => {
    const onScopeRevoked = vi.fn();
    const onMeetingNotFound = vi.fn();
    const props = makeProps({ onScopeRevoked, onMeetingNotFound });
    const driver = activeDriver!;
    driver.render(props);

    const cases: Array<{
      kind: QueryKind;
      mockFn: ReturnType<typeof vi.fn>;
      okValue: unknown;
    }> = [
      {
        kind: 'minutes-versions',
        mockFn: actionsMock.loadMeetingMinutesVersions,
        okValue: makeVersionsPayload(),
      },
      {
        kind: 'translations',
        mockFn: actionsMock.loadMeetingTranslations,
        okValue: makeTranslationsPayload(),
      },
      {
        kind: 'translation-status',
        mockFn: actionsMock.loadMeetingTranslationStatus,
        okValue: makeStatusPayload(),
      },
    ];

    for (const entry of cases) {
      // 1. Stale ok response after onlineTenantEpoch bumps must NOT return stale cache data.
      runtimeHarness.epoch = 1;
      const deferredOk = createDeferred<{ ok: true; value: unknown }>();
      entry.mockFn.mockReturnValueOnce(deferredOk.promise);
      const q1 = queryHarness.registered.get(entry.kind)!;
      const ac1 = new AbortController();
      const p1 = q1.queryFn({ signal: ac1.signal });

      runtimeHarness.epoch = 2;
      deferredOk.resolve({ ok: true, value: entry.okValue });
      const err1 = (await p1.catch((e: unknown) => e)) as Error & { reason?: string };
      expect(err1, `${entry.kind} epoch ok`).toBeInstanceOf(Error);
      expect(err1.message, `${entry.kind} epoch ok`).toBe('stale-session');
      expect(err1.reason, `${entry.kind} epoch ok`).toBeUndefined();

      // 2. Stale ok response after AbortSignal aborts must NOT return stale cache data.
      runtimeHarness.epoch = 2;
      const deferredAbort = createDeferred<{ ok: true; value: unknown }>();
      entry.mockFn.mockReturnValueOnce(deferredAbort.promise);
      const ac2 = new AbortController();
      const p2 = q1.queryFn({ signal: ac2.signal });

      ac2.abort();
      deferredAbort.resolve({ ok: true, value: entry.okValue });
      const err2 = (await p2.catch((e: unknown) => e)) as Error & { reason?: string };
      expect(err2, `${entry.kind} abort ok`).toBeInstanceOf(Error);
      expect(err2.message, `${entry.kind} abort ok`).toBe('stale-session');
      expect(err2.reason, `${entry.kind} abort ok`).toBeUndefined();

      // 3. Stale failure (auth / not-found) after epoch change must throw without reason
      // and never trigger onScopeRevoked, onMeetingNotFound, or reportKernelError.
      for (const failReason of ['auth', 'module-disabled', 'not-found'] as const) {
        runtimeHarness.epoch = 3;
        const deferredFail = createDeferred<{ ok: false; reason: string }>();
        entry.mockFn.mockImplementationOnce((deps: { onKernelError?: (e: unknown) => void }) => {
          return deferredFail.promise.then((res) => {
            deps.onKernelError?.(new Error('late-401'));
            return res;
          });
        });
        const ac3 = new AbortController();
        const p3 = q1.queryFn({ signal: ac3.signal });

        runtimeHarness.epoch = 4;
        deferredFail.resolve({ ok: false, reason: failReason });
        const err3 = (await p3.catch((e: unknown) => e)) as Error & { reason?: string };
        expect(err3, `${entry.kind} stale ${failReason}`).toBeInstanceOf(Error);
        expect(err3.message, `${entry.kind} stale ${failReason}`).toBe('stale-session');
        expect(err3.reason, `${entry.kind} stale ${failReason}`).toBeUndefined();

        // Even if the thrown stale-session error lands in query.error, useEffect never revokes.
        queryHarness.states[entry.kind].isError = true;
        queryHarness.states[entry.kind].error = err3;
        driver.render(props);
        resetQueryState(entry.kind);
      }

      // 4. Stale ok response after meeting switch (scope change) rejects as stale-session.
      runtimeHarness.epoch = 5;
      driver.render(props);
      const qScope = queryHarness.registered.get(entry.kind)!;
      const deferredScope = createDeferred<{ ok: true; value: unknown }>();
      entry.mockFn.mockReturnValueOnce(deferredScope.promise);
      const ac4 = new AbortController();
      const p4 = qScope.queryFn({ signal: ac4.signal });

      driver.render(makeProps({ meetingId: MEETING_2, onScopeRevoked, onMeetingNotFound }));
      deferredScope.resolve({ ok: true, value: entry.okValue });
      const err4 = (await p4.catch((e: unknown) => e)) as Error & { reason?: string };
      expect(err4, `${entry.kind} scope switch`).toBeInstanceOf(Error);
      expect(err4.message, `${entry.kind} scope switch`).toBe('stale-session');
      expect(err4.reason, `${entry.kind} scope switch`).toBeUndefined();

      // 5. Pre-flight stale check skips RPC completely when signal is already aborted or org switched.
      driver.render(props);
      const qPreflight = queryHarness.registered.get(entry.kind)!;
      const callsBefore = entry.mockFn.mock.calls.length;
      const abortedController = new AbortController();
      abortedController.abort();
      const errPre = (await qPreflight
        .queryFn({ signal: abortedController.signal })
        .catch((e: unknown) => e)) as Error & { reason?: string };
      expect(errPre.message, `${entry.kind} preflight abort`).toBe('stale-session');
      expect(errPre.reason, `${entry.kind} preflight abort`).toBeUndefined();
      expect(entry.mockFn.mock.calls.length, `${entry.kind} preflight no RPC`).toBe(callsBefore);

      // 6. Read-only / offline retry preserves reason === 'offline' instead of downgrading to stale-session/refused.
      runtimeHarness.sessionState = {
        status: 'active',
        serverUrl: SERVER,
        orgSlug: ORG_A,
        readOnly: true,
      };
      driver.render(makeProps({ isReadOnly: true, onScopeRevoked, onMeetingNotFound }));
      const qOffline = queryHarness.registered.get(entry.kind)!;
      const errOffline = (await qOffline
        .queryFn({ signal: new AbortController().signal })
        .catch((e: unknown) => e)) as Error & { reason?: string };
      expect(errOffline.reason, `${entry.kind} offline`).toBe('offline');
      expect(entry.mockFn.mock.calls.length, `${entry.kind} offline no RPC`).toBe(callsBefore);

      runtimeHarness.sessionState = {
        status: 'active',
        serverUrl: SERVER,
        orgSlug: ORG_A,
      };
      driver.render(props);
    }

    expect(onScopeRevoked).not.toHaveBeenCalled();
    expect(onMeetingNotFound).not.toHaveBeenCalled();
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
  });

  it('propagates retryAfterSeconds on thrown errors across all three queries and formats rate-limit wait messaging', async () => {
    const props = makeProps();
    const driver = activeDriver!;
    driver.render(props);

    const queries: Array<{ kind: QueryKind; mockFn: ReturnType<typeof vi.fn>; seconds: number }> = [
      { kind: 'minutes-versions', mockFn: actionsMock.loadMeetingMinutesVersions, seconds: 19 },
      { kind: 'translations', mockFn: actionsMock.loadMeetingTranslations, seconds: 27 },
      { kind: 'translation-status', mockFn: actionsMock.loadMeetingTranslationStatus, seconds: 42 },
    ];

    for (const q of queries) {
      q.mockFn.mockResolvedValueOnce({
        ok: false,
        reason: 'rate-limited',
        retryAfterSeconds: q.seconds,
      });
      const registered = queryHarness.registered.get(q.kind)!;
      const err = (await registered
        .queryFn({ signal: new AbortController().signal })
        .catch((e: unknown) => e)) as Error & {
        reason?: string;
        retryAfterSeconds?: number | null;
      };
      expect(err.reason, q.kind).toBe('rate-limited');
      expect(err.retryAfterSeconds, q.kind).toBe(q.seconds);

      resetQueryState('minutes-versions');
      resetQueryState('translations');
      resetQueryState('translation-status');
      queryHarness.states[q.kind].isError = true;
      queryHarness.states[q.kind].error = err;

      const tree = driver.render(props);
      const texts = collectText(tree);
      expect(texts, q.kind).toContain(
        t('meetings.detail.error.rateLimitedWait', { seconds: String(q.seconds) }),
      );
    }
  });

  it('guards Alert.alert unpublish confirmation against meeting, org/epoch, and permission changes, and uses functional activeVersionLang updater', async () => {
    queryHarness.states['minutes-versions'].data = makeVersionsPayload(MEETING_1, ['en', 'ja']);
    queryHarness.states.translations.data = makeTranslationsPayload(MEETING_1);
    queryHarness.states['translation-status'].data = makeStatusPayload({
      enabled: false,
      reason: 'off',
    });

    const props = makeProps({ aiEnabled: false });
    const driver = activeDriver!;
    let tree = driver.render(props);

    const enUnpublishLabel = t('meetings.detail.minutesVersion.unpublishButton', {
      language: t('meetings.detail.translation.lang.en'),
    });

    // 1. Open Alert on MEETING_1, switch to MEETING_2, tap Confirm -> must be a safe no-op.
    const unpubBtn1 = findButtonByLabel(tree, stubComponents.DangerButton, enUnpublishLabel);
    expect(unpubBtn1).toBeDefined();
    (unpubBtn1!.props['onPress'] as () => void)();
    expect(alertMock.alert).toHaveBeenCalledTimes(1);
    const confirm1 = alertMock.alert.mock.calls[0]![2]![1]!;

    driver.render(makeProps({ meetingId: MEETING_2, aiEnabled: false }));
    confirm1.onPress?.();
    await driver.settle();
    expect(actionsMock.unpublishMeetingMinutesVersion).not.toHaveBeenCalled();

    // 2. Open Alert on MEETING_1, bump epoch / switch org, tap Confirm -> must be a safe no-op.
    tree = driver.render(props);
    const unpubBtn2 = findButtonByLabel(tree, stubComponents.DangerButton, enUnpublishLabel);
    (unpubBtn2!.props['onPress'] as () => void)();
    expect(alertMock.alert).toHaveBeenCalledTimes(2);
    const confirm2 = alertMock.alert.mock.calls[1]![2]![1]!;

    runtimeHarness.epoch = 2;
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    confirm2.onPress?.();
    await driver.settle();
    expect(actionsMock.unpublishMeetingMinutesVersion).not.toHaveBeenCalled();

    // 3. Open Alert, revoke access (canManageVersions -> false), tap Confirm -> safe no-op.
    runtimeHarness.epoch = 2;
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    tree = driver.render(props);
    const unpubBtn3 = findButtonByLabel(tree, stubComponents.DangerButton, enUnpublishLabel);
    (unpubBtn3!.props['onPress'] as () => void)();
    expect(alertMock.alert).toHaveBeenCalledTimes(3);
    const confirm3 = alertMock.alert.mock.calls[2]![2]![1]!;

    driver.render(makeProps({ aiEnabled: false, accessRevoked: true }));
    confirm3.onPress?.();
    await driver.settle();
    expect(actionsMock.unpublishMeetingMinutesVersion).not.toHaveBeenCalled();

    // 4. Functional activeVersionLang updater (direction A: null -> user taps EN mid-flight -> cleared to null).
    tree = driver.render(props);
    const unpubDeferredA = createDeferred<{
      ok: true;
      value: { meetingId: string; language: TranslationTarget; removed: boolean };
    }>();
    actionsMock.unpublishMeetingMinutesVersion.mockReturnValueOnce(unpubDeferredA.promise);

    const origLabel = t('meetings.detail.minutesVersion.original', {
      language: t('meetings.detail.translation.lang.vi'),
    });
    const enChipLabel = t('meetings.detail.translation.lang.en');
    const jaChipLabel = t('meetings.detail.translation.lang.ja');
    expect(findButtonByLabel(tree, stubComponents.ChoiceChip, origLabel)?.props['selected']).toBe(
      true,
    );

    (
      findButtonByLabel(tree, stubComponents.DangerButton, enUnpublishLabel)!.props[
        'onPress'
      ] as () => void
    )();
    const confirmA = alertMock.alert.mock.calls[3]![2]![1]!;
    confirmA.onPress?.();
    tree = driver.flushDirty();
    expect(actionsMock.unpublishMeetingMinutesVersion).toHaveBeenCalledTimes(1);

    // While unpublish EN is in flight, user switches activeVersionLang from null to 'en'.
    (findButtonByLabel(tree, stubComponents.ChoiceChip, enChipLabel)!.props['onPress'] as () => void)();
    tree = driver.flushDirty();
    expect(findButtonByLabel(tree, stubComponents.ChoiceChip, enChipLabel)?.props['selected']).toBe(
      true,
    );

    unpubDeferredA.resolve({ ok: true, value: { meetingId: MEETING_1, language: 'en', removed: true } });
    tree = await driver.settle();
    // Functional updater inspects prev ('en' === 'en') and clears it back to null (original selected).
    expect(findButtonByLabel(tree, stubComponents.ChoiceChip, origLabel)?.props['selected']).toBe(
      true,
    );

    // 5. Functional activeVersionLang updater (direction B: 'en' -> user switches to 'ja' mid-flight -> keeps 'ja').
    (findButtonByLabel(tree, stubComponents.ChoiceChip, enChipLabel)!.props['onPress'] as () => void)();
    tree = driver.flushDirty();
    expect(findButtonByLabel(tree, stubComponents.ChoiceChip, enChipLabel)?.props['selected']).toBe(
      true,
    );

    const unpubDeferredB = createDeferred<{
      ok: true;
      value: { meetingId: string; language: TranslationTarget; removed: boolean };
    }>();
    actionsMock.unpublishMeetingMinutesVersion.mockReturnValueOnce(unpubDeferredB.promise);
    (
      findButtonByLabel(tree, stubComponents.DangerButton, enUnpublishLabel)!.props[
        'onPress'
      ] as () => void
    )();
    const confirmB = alertMock.alert.mock.calls[4]![2]![1]!;
    confirmB.onPress?.();
    tree = driver.flushDirty();

    // Switch to JA while EN unpublish is still in flight.
    (findButtonByLabel(tree, stubComponents.ChoiceChip, jaChipLabel)!.props['onPress'] as () => void)();
    tree = driver.flushDirty();
    expect(findButtonByLabel(tree, stubComponents.ChoiceChip, jaChipLabel)?.props['selected']).toBe(
      true,
    );

    unpubDeferredB.resolve({ ok: true, value: { meetingId: MEETING_1, language: 'en', removed: true } });
    tree = await driver.settle();
    // Functional updater sees prev === 'ja' !== 'en' and keeps JA selected.
    expect(findButtonByLabel(tree, stubComponents.ChoiceChip, jaChipLabel)?.props['selected']).toBe(
      true,
    );
  });

  it('locks rapid Copy/Share double-taps, catches rejected sharePort promises, disables buttons while busy, and prevents cross-meeting feedback leaks', async () => {
    queryHarness.states['minutes-versions'].data = makeVersionsPayload(MEETING_1, ['en']);
    queryHarness.states.translations.data = makeTranslationsPayload(MEETING_1);
    queryHarness.states['translation-status'].data = makeStatusPayload({
      enabled: false,
      reason: 'off',
    });

    const copyDeferred = createDeferred<boolean>();
    const shareDeferred = createDeferred<'shared' | 'dismissed' | 'unavailable'>();
    const copyText = vi.fn<SharePort['copyText']>().mockReturnValueOnce(copyDeferred.promise);
    const shareText = vi.fn<SharePort['shareText']>().mockReturnValueOnce(shareDeferred.promise);
    const sharePort: SharePort = { copyText, shareText };

    const props = makeProps({ aiEnabled: false, sharePort });
    const driver = activeDriver!;
    let tree = driver.render(props);

    const enChipLabel = t('meetings.detail.translation.lang.en');
    const copyLabel = t('meetings.detail.minutesVersion.copyButton');
    const shareLabel = t('meetings.detail.minutesVersion.shareButton');

    // Select EN published version so Copy/Share buttons render.
    (findButtonByLabel(tree, stubComponents.ChoiceChip, enChipLabel)!.props['onPress'] as () => void)();
    tree = driver.flushDirty();

    // 1. Rapid double-tap on Copy + concurrent tap on Share must invoke copyText only once.
    const copyBtn = findButtonByLabel(tree, stubComponents.SecondaryButton, copyLabel)!;
    const shareBtn = findButtonByLabel(tree, stubComponents.SecondaryButton, shareLabel)!;
    (copyBtn.props['onPress'] as () => void)();
    (copyBtn.props['onPress'] as () => void)();
    (shareBtn.props['onPress'] as () => void)();
    tree = driver.flushDirty();

    expect(copyText).toHaveBeenCalledTimes(1);
    expect(shareText).not.toHaveBeenCalled();
    expect(findButtonByLabel(tree, stubComponents.SecondaryButton, copyLabel)?.props['busy']).toBe(
      true,
    );
    expect(
      findButtonByLabel(tree, stubComponents.SecondaryButton, copyLabel)?.props['disabled'],
    ).toBe(true);
    expect(
      findButtonByLabel(tree, stubComponents.SecondaryButton, shareLabel)?.props['disabled'],
    ).toBe(true);
    expect(findButtonByLabel(tree, stubComponents.SecondaryButton, shareLabel)?.props['busy']).toBe(
      false,
    );

    copyDeferred.resolve(true);
    tree = await driver.settle();
    expect(collectText(tree)).toContain(t('meetings.detail.minutesVersion.copied'));
    expect(
      findButtonByLabel(tree, stubComponents.SecondaryButton, copyLabel)?.props['disabled'],
    ).toBe(false);

    // 2. Rapid double-tap on Share invokes shareText only once and catches rejection cleanly.
    const shareBtn2 = findButtonByLabel(tree, stubComponents.SecondaryButton, shareLabel)!;
    (shareBtn2.props['onPress'] as () => void)();
    (shareBtn2.props['onPress'] as () => void)();
    tree = driver.flushDirty();
    expect(shareText).toHaveBeenCalledTimes(1);
    expect(findButtonByLabel(tree, stubComponents.SecondaryButton, shareLabel)?.props['busy']).toBe(
      true,
    );

    shareDeferred.reject(new Error('native share sheet crashed'));
    tree = await driver.settle();
    expect(collectText(tree)).toContain(t('meetings.detail.minutesVersion.shareUnavailable'));
    expect(
      findButtonByLabel(tree, stubComponents.SecondaryButton, shareLabel)?.props['disabled'],
    ).toBe(false);

    // 3. Rejected copyText is caught and rendered inline without unhandled rejection.
    copyText.mockRejectedValueOnce(new Error('clipboard unavailable'));
    (findButtonByLabel(tree, stubComponents.SecondaryButton, copyLabel)!.props['onPress'] as () => void)();
    tree = await driver.settle();
    expect(collectText(tree)).toContain(t('meetings.detail.minutesVersion.shareUnavailable'));
    expect(
      findButtonByLabel(tree, stubComponents.SecondaryButton, copyLabel)?.props['disabled'],
    ).toBe(false);

    // 4. Switching meetings while Copy is in flight prevents feedback leak onto the new meeting
    // and resets busy state so the new meeting can Copy immediately.
    const meeting1Copy = createDeferred<boolean>();
    copyText.mockReturnValueOnce(meeting1Copy.promise);
    (findButtonByLabel(tree, stubComponents.SecondaryButton, copyLabel)!.props['onPress'] as () => void)();
    tree = driver.flushDirty();
    expect(
      findButtonByLabel(tree, stubComponents.SecondaryButton, copyLabel)?.props['disabled'],
    ).toBe(true);

    queryHarness.states['minutes-versions'].data = makeVersionsPayload(MEETING_2, ['en']);
    tree = driver.render(makeProps({ meetingId: MEETING_2, aiEnabled: false, sharePort }));
    (findButtonByLabel(tree, stubComponents.ChoiceChip, enChipLabel)!.props['onPress'] as () => void)();
    tree = driver.flushDirty();
    expect(
      findButtonByLabel(tree, stubComponents.SecondaryButton, copyLabel)?.props['disabled'],
    ).toBe(false);

    // Late resolution from MEETING_1 must NOT show copied feedback on MEETING_2.
    meeting1Copy.resolve(true);
    tree = await driver.settle();
    expect(collectText(tree)).not.toContain(t('meetings.detail.minutesVersion.copied'));
  });

  it('renders retryable error banner for statusQuery.isError instead of blocked.off, invalidates statusQueryKey on translate, guards onPublished, and isolates hasPublishedMinutes toggles', async () => {
    const invalidateSpy = vi.spyOn(queryHarness.qc, 'invalidateQueries');
    queryHarness.states['minutes-versions'].data = makeVersionsPayload(MEETING_1, ['en']);
    queryHarness.states.translations.data = makeTranslationsPayload(MEETING_1);

    // 1. statusQuery.isError shows localized error + Retry instead of blocked.off.
    const statusErr = Object.assign(new Error('rate-limited'), {
      reason: 'rate-limited',
      retryAfterSeconds: 30,
    });
    queryHarness.states['translation-status'].isError = true;
    queryHarness.states['translation-status'].error = statusErr;

    const props = makeProps({ aiEnabled: true });
    const driver = activeDriver!;
    let tree = driver.render(props);

    const errTexts = collectText(tree);
    expect(errTexts).toContain(t('meetings.detail.error.rateLimitedWait', { seconds: '30' }));
    expect(errTexts).not.toContain(t('meetings.detail.translation.blocked.off'));
    const retryBtn = findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.prep.retry'));
    expect(retryBtn).toBeDefined();
    expect(retryBtn?.props['disabled']).toBe(false);
    (retryBtn!.props['onPress'] as () => void)();
    expect(queryHarness.states['translation-status'].refetch).toHaveBeenCalledTimes(1);

    // Explicit status error retry also renders cleanly when aiEnabled=false (AI off).
    const aiOffErrTree = driver.render(makeProps({ aiEnabled: false }));
    expect(collectText(aiOffErrTree)).toContain(
      t('meetings.detail.error.rateLimitedWait', { seconds: '30' }),
    );
    expect(collectText(aiOffErrTree)).not.toContain(t('meetings.detail.translation.blocked.off'));

    // Normal AI-off (no error, reason='off') still shows blocked.off.
    resetQueryState('translation-status');
    queryHarness.states['translation-status'].data = makeStatusPayload({
      enabled: false,
      reason: 'off',
    });
    const aiOffNormalTree = driver.render(makeProps({ aiEnabled: false }));
    expect(collectText(aiOffNormalTree)).toContain(t('meetings.detail.translation.blocked.off'));

    // 2. handleTranslate invalidates BOTH translationsQueryKey and statusQueryKey,
    // and toggling hasPublishedMinutes on the same meeting does NOT wipe translateActingRef or runIdsByLanguage.
    queryHarness.states['translation-status'].data = makeStatusPayload({
      enabled: true,
      reason: null,
    });
    tree = driver.render(props);

    const translateBtnLabel = t('meetings.detail.translation.translateButton', {
      language: t('meetings.detail.translation.lang.en'),
    });
    const translateDeferred = createDeferred<{
      ok: true;
      value: {
        meetingId: string;
        stage: 'published';
        runId: string;
        state: 'ready';
        errorCode: null;
      };
    }>();
    actionsMock.runMeetingTranslation.mockReturnValueOnce(translateDeferred.promise);

    // Open publish modal so we can verify hasPublishedMinutes -> false closes it cleanly.
    const openPublishLabel = t('meetings.detail.minutesVersion.editPublishedButton');
    (
      findButtonByLabel(tree, stubComponents.PrimaryButton, openPublishLabel)!.props[
        'onPress'
      ] as () => void
    )();
    tree = driver.flushDirty();
    expect(
      findElementsByType(tree, stubComponents.MinutesVersionPublishModal)[0]?.props['visible'],
    ).toBe(true);

    // Start translation, then toggle hasPublishedMinutes: true -> false -> true on the SAME meeting.
    (
      findButtonByLabel(tree, stubComponents.SecondaryButton, translateBtnLabel)!.props[
        'onPress'
      ] as () => void
    )();
    tree = driver.flushDirty();
    expect(actionsMock.runMeetingTranslation).toHaveBeenCalledTimes(1);

    // Toggling hasPublishedMinutes to false closes publishModalOpen, but keeps translateActingRef intact.
    tree = driver.render(makeProps({ hasPublishedMinutes: false, hasDraftMinutes: true }));
    expect(findElementsByType(tree, stubComponents.MinutesVersionPublishModal)).toHaveLength(0);

    // Toggling back to true preserves the in-flight lock and keeps publishModalOpen closed.
    tree = driver.render(props);
    expect(
      findElementsByType(tree, stubComponents.MinutesVersionPublishModal)[0]?.props['visible'],
    ).toBe(false);
    const runningBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.translation.running'),
    );
    expect(runningBtn?.props['disabled']).toBe(true);
    // Even direct onPress invocation is blocked because translateActingRef was NOT wiped.
    (runningBtn!.props['onPress'] as () => void)();
    expect(actionsMock.runMeetingTranslation).toHaveBeenCalledTimes(1);

    // Resolve translation -> records runIdsByLanguage and invalidates BOTH translationsQueryKey and statusQueryKey.
    translateDeferred.resolve({
      ok: true,
      value: {
        meetingId: MEETING_1,
        stage: 'published',
        runId: RUN_EN,
        state: 'ready',
        errorCode: null,
      },
    });
    tree = await driver.settle();

    const translationsKey = queryHarness.registered.get('translations')!.queryKey;
    const statusKey = queryHarness.registered.get('translation-status')!.queryKey;
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: translationsKey, exact: true });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: statusKey, exact: true });

    const modalBeforeToggle = findElementsByType(
      tree,
      stubComponents.MinutesVersionPublishModal,
    )[0]!;
    expect(modalBeforeToggle.props['runIdsByLanguage']).toEqual({ en: RUN_EN });

    // Toggling hasPublishedMinutes false -> true on the SAME meeting preserves runIdsByLanguage
    // and syncs selectedStage back to 'published' (instead of staying stuck on 'draft').
    const draftStageLabel = t('meetings.detail.translation.stageDraft');
    const publishedStageLabel = t('meetings.detail.translation.stagePublished');
    (
      findButtonByLabel(tree, stubComponents.ChoiceChip, draftStageLabel)!.props[
        'onPress'
      ] as () => void
    )();
    tree = driver.flushDirty();
    expect(findButtonByLabel(tree, stubComponents.ChoiceChip, draftStageLabel)?.props['selected']).toBe(
      true,
    );

    driver.render(makeProps({ hasPublishedMinutes: false, hasDraftMinutes: true }));
    tree = driver.render(props);
    expect(
      findButtonByLabel(tree, stubComponents.ChoiceChip, publishedStageLabel)?.props['selected'],
    ).toBe(true);
    const modalAfterToggle = findElementsByType(
      tree,
      stubComponents.MinutesVersionPublishModal,
    )[0]!;
    expect(modalAfterToggle.props['runIdsByLanguage']).toEqual({ en: RUN_EN });

    // 3. onPublished updates notice & invalidates versions + followup-draft on active scope,
    // but ignores stale invocations after meeting switch or unmount.
    invalidateSpy.mockClear();
    const onPublishedMeeting1 = modalAfterToggle.props['onPublished'] as (
      lang: TranslationTarget,
    ) => void;
    onPublishedMeeting1('en');
    tree = driver.flushDirty();
    expect(collectText(tree)).toContain(
      t('meetings.detail.minutesVersion.publishedSuccess', {
        language: t('meetings.detail.translation.lang.en'),
      }),
    );
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryHarness.registered.get('minutes-versions')!.queryKey,
      exact: true,
    });

    // Switch to MEETING_2 and invoke stale MEETING_1 onPublished callback -> no-op.
    invalidateSpy.mockClear();
    tree = driver.render(makeProps({ meetingId: MEETING_2 }));
    onPublishedMeeting1('ja');
    tree = driver.flushDirty();
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(collectText(tree)).not.toContain(
      t('meetings.detail.minutesVersion.publishedSuccess', {
        language: t('meetings.detail.translation.lang.ja'),
      }),
    );

    // Unmount and invoke latest onPublished -> no-op.
    const modalMeeting2 = findElementsByType(
      tree,
      stubComponents.MinutesVersionPublishModal,
    )[0]!;
    const onPublishedMeeting2 = modalMeeting2.props['onPublished'] as (
      lang: TranslationTarget,
    ) => void;
    driver.unmount();
    onPublishedMeeting2('en');
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('maintains mobile source hygiene in MinutesTranslationCard.tsx', () => {
    const cardPath = join(
      import.meta.dirname,
      '..',
      'src',
      'screens',
      'meetings',
      'MinutesTranslationCard.tsx',
    );
    const src = readFileSync(cardPath, 'utf8');
    const forbiddenContract = ['@ludy', 'kernel-contract'].join('/');
    expect(src).not.toContain(forbiddenContract);
    expect(src).not.toContain('\u2014');
    expect(src).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/);
    expect(src).toContain('shareActingRef');
    expect(src).toContain('shareSeqRef');
  });
});
