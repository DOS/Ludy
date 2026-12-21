// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for Mobile MinutesTranslationCard (#11240):
// Fail-closed boundUserId checks, TanStack Query cache purge on session loss/scope change/revocation,
// synchronous locks for Alert.alert unpublish and Retry refetch buttons, tenant-epoch-fenced Copy/Share
// with sanitized share title, Hermes-safe Unicode display sanitization and bounded segment rendering,
// tenant-fenced onPublished, and accessibility live-region / radiogroup semantics.

import type { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { SharePort } from '../src/platform/share.ts';
import { hasLoneSurrogate, hasStrippedDisplayChar } from '../src/screens/meetings/hermes-unicode.ts';
import type {
  MeetingMinutesVersions,
  MeetingResults,
  MeetingTranslations,
  MinutesVersion,
  TranslationStatus,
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

interface AlertOptions {
  cancelable?: boolean;
  onDismiss?: () => void;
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
  alert:
    vi.fn<
      (title: string, message?: string, buttons?: AlertButton[], options?: AlertOptions) => void
    >(),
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
    alert: (
      title: string,
      message?: string,
      buttons?: AlertButton[],
      options?: AlertOptions,
    ) => alertMock.alert(title, message, buttons, options),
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
const {
  isStrictlyBoundTranslationUser,
  MAX_MINUTES_TRANSLATION_DECISIONS,
  MAX_MINUTES_TRANSLATION_ITEMS,
  MAX_MINUTES_TRANSLATION_SEGMENTS,
  MinutesTranslationCard,
  PrivateTranslationDisplay,
  PublishedVersionDisplay,
} = await import('../src/screens/meetings/MinutesTranslationCard.tsx');

type CardProps = Parameters<typeof MinutesTranslationCard>[0];

const t = createTranslator('vi');
const SERVER = 'https://api.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const ITEM_1 = '00000000-0000-4000-8000-000000000801';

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

function resetHooks() {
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

function renderSubcomponent<P>(component: (props: P) => ReactNode, props: P): ReactNode {
  resetHooks();
  return component(props);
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

function seedCardCaches(qc: QueryClient, meetingId = MEETING_1, userId: string | null = USER_1) {
  const versionsKey = ['meetings', 'minutes-versions', SERVER, ORG_A, userId ?? '', meetingId];
  const translationsKey = ['meetings', 'translations', SERVER, ORG_A, userId ?? '', meetingId];
  const statusKey = [
    'meetings',
    'translation-status',
    SERVER,
    ORG_A,
    userId ?? '',
    meetingId,
    'published',
    '',
  ];
  const altStatusKey = [
    'meetings',
    'translation-status',
    SERVER,
    ORG_A,
    userId ?? '',
    meetingId,
    'draft',
    'ja',
  ];
  qc.setQueryData(versionsKey, makeVersionsPayload(meetingId));
  qc.setQueryData(translationsKey, makeTranslationsPayload(meetingId));
  qc.setQueryData(statusKey, makeStatusPayload({ meetingId }));
  qc.setQueryData(altStatusKey, makeStatusPayload({ meetingId, stage: 'draft', to: 'ja' }));
  return { versionsKey, translationsKey, statusKey, altStatusKey };
}

describe('MinutesTranslationCard hardening (#11240)', () => {
  let activeDriver: ReturnType<typeof createCardDriver> | null = null;

  beforeEach(() => {
    resetHooks();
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

  it('fails closed when session.boundUserId() or userId is null/mismatched and disables tenant queries', async () => {
    expect(isStrictlyBoundTranslationUser(USER_1, USER_1)).toBe(true);
    expect(isStrictlyBoundTranslationUser(null, USER_1)).toBe(false);
    expect(isStrictlyBoundTranslationUser(USER_1, null)).toBe(false);
    expect(isStrictlyBoundTranslationUser(null, null)).toBe(false);
    expect(isStrictlyBoundTranslationUser('', USER_1)).toBe(false);
    expect(isStrictlyBoundTranslationUser('   ', USER_1)).toBe(false);
    expect(isStrictlyBoundTranslationUser(USER_2, USER_1)).toBe(false);

    const driver = activeDriver!;
    const sharePort = makeSharePort();
    queryHarness.states['minutes-versions'].data = makeVersionsPayload(MEETING_1, ['en']);
    queryHarness.states.translations.data = makeTranslationsPayload(MEETING_1);
    queryHarness.states['translation-status'].data = makeStatusPayload({ enabled: true });

    // 1. userId === null disables all three queries and rejects queryFn fail-closed.
    driver.render(makeProps({ userId: null, sharePort }));
    for (const kind of ['minutes-versions', 'translations', 'translation-status'] as const) {
      const reg = queryHarness.registered.get(kind)!;
      expect(reg.enabled, `${kind} disabled when userId=null`).toBe(false);
      const err = (await reg
        .queryFn({ signal: new AbortController().signal })
        .catch((e: unknown) => e)) as Error;
      expect(err.message, `${kind} queryFn fails closed`).toBe('stale-session');
    }
    expect(actionsMock.loadMeetingMinutesVersions).not.toHaveBeenCalled();
    expect(actionsMock.loadMeetingTranslations).not.toHaveBeenCalled();
    expect(actionsMock.loadMeetingTranslationStatus).not.toHaveBeenCalled();

    // 2. session.boundUserId() === null disables queries and blocks translate/unpublish/copy/share.
    runtimeHarness.boundUserId = null;
    let tree = driver.render(makeProps({ userId: USER_1, sharePort }));
    for (const kind of ['minutes-versions', 'translations', 'translation-status'] as const) {
      const reg = queryHarness.registered.get(kind)!;
      expect(reg.enabled, `${kind} disabled when boundUserId=null`).toBe(false);
      const err = (await reg
        .queryFn({ signal: new AbortController().signal })
        .catch((e: unknown) => e)) as Error;
      expect(err.message, `${kind} queryFn fails closed on null bound`).toBe('stale-session');
    }

    const translateLabel = t('meetings.detail.translation.translateButton', {
      language: t('meetings.detail.translation.lang.en'),
    });
    const enUnpublishLabel = t('meetings.detail.minutesVersion.unpublishButton', {
      language: t('meetings.detail.translation.lang.en'),
    });
    const enChipLabel = t('meetings.detail.translation.lang.en');
    const copyLabel = t('meetings.detail.minutesVersion.copyButton');

    (
      findButtonByLabel(tree, stubComponents.SecondaryButton, translateLabel)!.props[
        'onPress'
      ] as () => void
    )();
    (
      findButtonByLabel(tree, stubComponents.DangerButton, enUnpublishLabel)!.props[
        'onPress'
      ] as () => void
    )();
    (findButtonByLabel(tree, stubComponents.ChoiceChip, enChipLabel)!.props['onPress'] as () => void)();
    tree = driver.flushDirty();
    (
      findButtonByLabel(tree, stubComponents.SecondaryButton, copyLabel)!.props[
        'onPress'
      ] as () => void
    )();
    await driver.settle();

    expect(actionsMock.runMeetingTranslation).not.toHaveBeenCalled();
    expect(alertMock.alert).not.toHaveBeenCalled();
    expect(sharePort.copyText).not.toHaveBeenCalled();

    // 3. Re-binding to USER_1 via session.subscribe enables queries again.
    runtimeHarness.boundUserId = USER_1;
    runtimeHarness.emitSessionChange();
    driver.flushDirty();
    for (const kind of ['minutes-versions', 'translations', 'translation-status'] as const) {
      expect(queryHarness.registered.get(kind)!.enabled, `${kind} enabled when bound`).toBe(true);
    }
  });

  it('purges TanStack Query caches and clears versionNotice/translateError on session loss, scope change, read-only, and revocation', async () => {
    const cancelSpy = vi.spyOn(queryHarness.qc, 'cancelQueries');
    const removeSpy = vi.spyOn(queryHarness.qc, 'removeQueries');
    const onScopeRevoked = vi.fn();
    const onMeetingNotFound = vi.fn();

    queryHarness.states['minutes-versions'].data = makeVersionsPayload(MEETING_1, ['en']);
    queryHarness.states.translations.data = makeTranslationsPayload(MEETING_1);
    queryHarness.states['translation-status'].data = makeStatusPayload({ enabled: true });

    const driver = activeDriver!;
    const props = makeProps({ onScopeRevoked, onMeetingNotFound });
    let tree = driver.render(props);

    // Seed translateError and versionNotice so we can verify both clear on teardown.
    actionsMock.runMeetingTranslation.mockResolvedValueOnce({ ok: false, reason: 'refused' });
    const translateLabel = t('meetings.detail.translation.translateButton', {
      language: t('meetings.detail.translation.lang.en'),
    });
    (
      findButtonByLabel(tree, stubComponents.SecondaryButton, translateLabel)!.props[
        'onPress'
      ] as () => void
    )();
    tree = await driver.settle();
    expect(collectText(tree)).toContain(t('meetings.detail.error.refused'));

    const modal = findElementsByType(tree, stubComponents.MinutesVersionPublishModal)[0]!;
    (modal.props['onPublished'] as (lang: TranslationTarget) => void)('en');
    tree = driver.flushDirty();
    const publishedSuccessText = t('meetings.detail.minutesVersion.publishedSuccess', {
      language: t('meetings.detail.translation.lang.en'),
    });
    expect(collectText(tree)).toContain(publishedSuccessText);

    // 1. Session loss via session.subscribe (unbound user / sign-out / org switch / readOnly) purges caches and notices.
    const keys1 = seedCardCaches(queryHarness.qc, MEETING_1);
    cancelSpy.mockClear();
    removeSpy.mockClear();

    runtimeHarness.sessionState = { status: 'signed-out', notice: null };
    runtimeHarness.emitSessionChange();
    tree = driver.flushDirty();

    expect(cancelSpy).toHaveBeenCalled();
    expect(removeSpy).toHaveBeenCalled();
    expect(queryHarness.qc.getQueryData(keys1.versionsKey)).toBeUndefined();
    expect(queryHarness.qc.getQueryData(keys1.translationsKey)).toBeUndefined();
    expect(queryHarness.qc.getQueryData(keys1.statusKey)).toBeUndefined();
    expect(queryHarness.qc.getQueryData(keys1.altStatusKey)).toBeUndefined();
    expect(collectText(tree)).not.toContain(publishedSuccessText);
    expect(collectText(tree)).not.toContain(t('meetings.detail.error.refused'));

    // Restore active session and verify read-only prop transition purges caches too.
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    runtimeHarness.epoch = 2;
    driver.render(props);
    const keysRo = seedCardCaches(queryHarness.qc, MEETING_1);
    driver.render(makeProps({ isReadOnly: true, onScopeRevoked, onMeetingNotFound }));
    expect(queryHarness.qc.getQueryData(keysRo.versionsKey)).toBeUndefined();
    expect(queryHarness.qc.getQueryData(keysRo.translationsKey)).toBeUndefined();
    expect(queryHarness.qc.getQueryData(keysRo.statusKey)).toBeUndefined();
    expect(queryHarness.qc.getQueryData(keysRo.altStatusKey)).toBeUndefined();

    // 2. Scope switch (MEETING_1 -> MEETING_2) purges MEETING_1 caches.
    driver.render(props);
    const keysScope = seedCardCaches(queryHarness.qc, MEETING_1);
    driver.render(makeProps({ meetingId: MEETING_2, onScopeRevoked, onMeetingNotFound }));
    expect(queryHarness.qc.getQueryData(keysScope.versionsKey)).toBeUndefined();
    expect(queryHarness.qc.getQueryData(keysScope.translationsKey)).toBeUndefined();
    expect(queryHarness.qc.getQueryData(keysScope.statusKey)).toBeUndefined();
    expect(queryHarness.qc.getQueryData(keysScope.altStatusKey)).toBeUndefined();

    // 3. module-disabled / auth / not-found in queries and mutations purge caches & clear notices.
    driver.render(props);
    const queryCases: Array<{
      kind: QueryKind;
      mockFn: ReturnType<typeof vi.fn>;
      reason: 'module-disabled' | 'auth' | 'not-found';
    }> = [
      { kind: 'minutes-versions', mockFn: actionsMock.loadMeetingMinutesVersions, reason: 'module-disabled' },
      { kind: 'translations', mockFn: actionsMock.loadMeetingTranslations, reason: 'auth' },
      { kind: 'translation-status', mockFn: actionsMock.loadMeetingTranslationStatus, reason: 'not-found' },
    ];
    for (const entry of queryCases) {
      const keys = seedCardCaches(queryHarness.qc, MEETING_1);
      entry.mockFn.mockResolvedValueOnce({ ok: false, reason: entry.reason });
      const reg = queryHarness.registered.get(entry.kind)!;
      await reg.queryFn({ signal: new AbortController().signal }).catch(() => undefined);
      expect(queryHarness.qc.getQueryData(keys.versionsKey), `${entry.kind} versions purged`).toBeUndefined();
      expect(queryHarness.qc.getQueryData(keys.translationsKey), `${entry.kind} translations purged`).toBeUndefined();
      expect(queryHarness.qc.getQueryData(keys.statusKey), `${entry.kind} status purged`).toBeUndefined();
      expect(queryHarness.qc.getQueryData(keys.altStatusKey), `${entry.kind} altStatus purged`).toBeUndefined();
    }
    expect(onScopeRevoked).toHaveBeenCalledTimes(2);
    expect(onMeetingNotFound).toHaveBeenCalledTimes(1);

    // Mutation revocation (handleTranslate -> auth) and not-found (handleExecuteUnpublish -> not-found) purge caches.
    const keysTranslate = seedCardCaches(queryHarness.qc, MEETING_1);
    actionsMock.runMeetingTranslation.mockResolvedValueOnce({ ok: false, reason: 'auth' });
    tree = driver.render(props);
    (
      findButtonByLabel(tree, stubComponents.SecondaryButton, translateLabel)!.props[
        'onPress'
      ] as () => void
    )();
    await driver.settle();
    expect(queryHarness.qc.getQueryData(keysTranslate.versionsKey)).toBeUndefined();
    expect(queryHarness.qc.getQueryData(keysTranslate.translationsKey)).toBeUndefined();
    expect(queryHarness.qc.getQueryData(keysTranslate.statusKey)).toBeUndefined();
    expect(onScopeRevoked).toHaveBeenCalledTimes(3);

    const keysUnpub = seedCardCaches(queryHarness.qc, MEETING_1);
    actionsMock.unpublishMeetingMinutesVersion.mockResolvedValueOnce({ ok: false, reason: 'not-found' });
    const enUnpublishLabel = t('meetings.detail.minutesVersion.unpublishButton', {
      language: t('meetings.detail.translation.lang.en'),
    });
    (
      findButtonByLabel(tree, stubComponents.DangerButton, enUnpublishLabel)!.props[
        'onPress'
      ] as () => void
    )();
    alertMock.alert.mock.calls.at(-1)![2]![1]!.onPress?.();
    await driver.settle();
    expect(queryHarness.qc.getQueryData(keysUnpub.versionsKey)).toBeUndefined();
    expect(queryHarness.qc.getQueryData(keysUnpub.translationsKey)).toBeUndefined();
    expect(queryHarness.qc.getQueryData(keysUnpub.statusKey)).toBeUndefined();
    expect(onMeetingNotFound).toHaveBeenCalledTimes(2);
  });

  it('prevents duplicate Alert.alert unpublish dialogs via unpublishAlertOpenRef and releases on Cancel, onDismiss, Confirm, and teardown', async () => {
    queryHarness.states['minutes-versions'].data = makeVersionsPayload(MEETING_1, ['en']);
    queryHarness.states.translations.data = makeTranslationsPayload(MEETING_1);
    queryHarness.states['translation-status'].data = makeStatusPayload({ enabled: false, reason: 'off' });

    const driver = activeDriver!;
    const props = makeProps({ aiEnabled: false });
    const tree = driver.render(props);
    const enUnpublishLabel = t('meetings.detail.minutesVersion.unpublishButton', {
      language: t('meetings.detail.translation.lang.en'),
    });
    const unpubPress = findButtonByLabel(tree, stubComponents.DangerButton, enUnpublishLabel)!.props[
      'onPress'
    ] as () => void;

    // 1. Rapid double-tap opens at most one Alert and includes cancelable + onDismiss.
    unpubPress();
    unpubPress();
    expect(alertMock.alert).toHaveBeenCalledTimes(1);
    const firstCall = alertMock.alert.mock.calls[0]!;
    expect(firstCall[3]?.cancelable).toBe(true);
    expect(typeof firstCall[3]?.onDismiss).toBe('function');

    // 2. Cancel resets the lock so a subsequent tap opens Alert #2.
    firstCall[2]![0]!.onPress?.();
    unpubPress();
    expect(alertMock.alert).toHaveBeenCalledTimes(2);

    // 3. onDismiss resets the lock so a subsequent tap opens Alert #3.
    alertMock.alert.mock.calls[1]![3]!.onDismiss?.();
    unpubPress();
    expect(alertMock.alert).toHaveBeenCalledTimes(3);

    // 4. Confirm executes once even if invoked twice, and resets lock after completion.
    actionsMock.unpublishMeetingMinutesVersion.mockResolvedValueOnce({
      ok: true,
      value: { meetingId: MEETING_1, language: 'en', removed: true },
    });
    const confirm3 = alertMock.alert.mock.calls[2]![2]![1]!;
    confirm3.onPress?.();
    confirm3.onPress?.();
    await driver.settle();
    expect(actionsMock.unpublishMeetingMinutesVersion).toHaveBeenCalledTimes(1);

    // After unpublish finishes, opening a fresh alert works again.
    unpubPress();
    expect(alertMock.alert).toHaveBeenCalledTimes(4);

    // 5. Session teardown clears the alert lock and fences the stale Confirm callback.
    const staleConfirm = alertMock.alert.mock.calls[3]![2]![1]!;
    runtimeHarness.sessionState = { status: 'signed-out', notice: null };
    runtimeHarness.emitSessionChange();
    staleConfirm.onPress?.();
    await driver.settle();
    expect(actionsMock.unpublishMeetingMinutesVersion).toHaveBeenCalledTimes(1);
  });

  it('locks rapid double-taps on Retry refetch buttons across all three queries and releases in finally and on scope/session change', async () => {
    const driver = activeDriver!;
    const props = makeProps();

    const kinds: QueryKind[] = ['minutes-versions', 'translations', 'translation-status'];
    for (const kind of kinds) {
      resetQueryState('minutes-versions');
      resetQueryState('translations');
      resetQueryState('translation-status');
      queryHarness.states['minutes-versions'].data = makeVersionsPayload(MEETING_1, ['en']);
      queryHarness.states.translations.data = makeTranslationsPayload(MEETING_1);
      queryHarness.states['translation-status'].data = makeStatusPayload({ enabled: true });

      const retryDeferred = createDeferred<unknown>();
      const refetchMock = vi.fn().mockReturnValueOnce(retryDeferred.promise);
      queryHarness.states[kind] = {
        data: undefined,
        isPending: false,
        isError: true,
        isFetching: false,
        error: Object.assign(new Error('refused'), { reason: 'refused' }),
        refetch: refetchMock,
      };

      const tree = driver.render(props);
      const retryBtn = findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.prep.retry'));
      expect(retryBtn, `${kind} retry button renders`).toBeDefined();
      const onPress = retryBtn!.props['onPress'] as () => void;

      // Rapid synchronous double-tap fires refetch() at most once.
      onPress();
      onPress();
      expect(refetchMock, `${kind} double-tap locked`).toHaveBeenCalledTimes(1);

      // Releasing via rejection in finally unlocks the next tap without unhandled rejection.
      retryDeferred.reject(new Error('transient retry error'));
      await driver.settle();

      const nextDeferred = createDeferred<unknown>();
      refetchMock.mockReturnValueOnce(nextDeferred.promise);
      onPress();
      expect(refetchMock, `${kind} unlocked after finally`).toHaveBeenCalledTimes(2);

      // Scope change resets the lock so a retry on MEETING_2 is never blocked by MEETING_1's pending promise.
      const tree2 = driver.render(makeProps({ meetingId: MEETING_2 }));
      const retryBtn2 = findButtonByLabel(
        tree2,
        stubComponents.SecondaryButton,
        t('meetings.prep.retry'),
      )!;
      refetchMock.mockResolvedValueOnce(undefined);
      (retryBtn2.props['onPress'] as () => void)();
      expect(refetchMock, `${kind} unlocked on scope change`).toHaveBeenCalledTimes(3);

      nextDeferred.resolve(undefined);
      await driver.settle();
    }
  });

  it('fences handleCopyOrShareVersion across tenant-epoch/revocation changes and sanitizes hostile meetingTitle before sharePort.shareText', async () => {
    queryHarness.states['minutes-versions'].data = makeVersionsPayload(MEETING_1, ['en']);
    queryHarness.states.translations.data = makeTranslationsPayload(MEETING_1);
    queryHarness.states['translation-status'].data = makeStatusPayload({ enabled: false, reason: 'off' });

    const copyDeferred = createDeferred<boolean>();
    const shareDeferred = createDeferred<'shared' | 'dismissed' | 'unavailable'>();
    const copyText = vi.fn<SharePort['copyText']>().mockReturnValueOnce(copyDeferred.promise);
    const shareText = vi.fn<SharePort['shareText']>().mockReturnValueOnce(shareDeferred.promise);
    const sharePort: SharePort = { copyText, shareText };

    const hostileTitle = '\u202eHọp\u0000 triển\u200b khai\r\nQ1\uD800';
    const driver = activeDriver!;
    let tree = driver.render(makeProps({ aiEnabled: false, meetingTitle: hostileTitle, sharePort }));

    const enChipLabel = t('meetings.detail.translation.lang.en');
    const copyLabel = t('meetings.detail.minutesVersion.copyButton');
    const shareLabel = t('meetings.detail.minutesVersion.shareButton');

    (findButtonByLabel(tree, stubComponents.ChoiceChip, enChipLabel)!.props['onPress'] as () => void)();
    tree = driver.flushDirty();

    // 1. Mid-flight epoch bump during copyText suppresses feedback on late resolution.
    (
      findButtonByLabel(tree, stubComponents.SecondaryButton, copyLabel)!.props[
        'onPress'
      ] as () => void
    )();
    expect(copyText).toHaveBeenCalledTimes(1);
    runtimeHarness.epoch = 2;
    copyDeferred.resolve(true);
    tree = await driver.settle();
    expect(collectText(tree)).not.toContain(t('meetings.detail.minutesVersion.copied'));

    // 2. shareText receives Hermes-sanitized meetingTitle (no BiDi, NUL, ZWSP, newline, lone surrogate)
    // and preserves paragraph breaks while scrubbing hostile chars in shared summary text.
    queryHarness.states['minutes-versions'].data = {
      meetingId: MEETING_1,
      from: 'vi',
      versions: [
        {
          language: 'en',
          publishedAt: '2026-12-18T05:15:00.000Z',
          segments: [
            {
              key: 'summary',
              text: '\u202eFirst paragraph\u0000.\n\nSecond\u200b paragraph\uD800.',
            },
            { key: 'decision:0', text: 'Ship phase 1 on Dec 10.' },
          ],
        },
      ],
    };
    tree = driver.render(makeProps({ aiEnabled: false, meetingTitle: hostileTitle, sharePort }));
    (
      findButtonByLabel(tree, stubComponents.SecondaryButton, shareLabel)!.props[
        'onPress'
      ] as () => void
    )();
    expect(shareText).toHaveBeenCalledTimes(1);
    const shareArg = shareText.mock.calls[0]![0];
    expect(shareArg.title).toBe('Họp triển khai Q1');
    expect(shareArg.message).toContain('First paragraph.\n\nSecond paragraph.');
    expect(hasLoneSurrogate(shareArg.message)).toBe(false);

    // Mid-flight revocation while shareText awaits suppresses feedback on late resolution.
    driver.render(
      makeProps({ aiEnabled: false, meetingTitle: hostileTitle, sharePort, accessRevoked: true }),
    );
    shareDeferred.resolve('shared');
    await driver.settle();
    tree = driver.render(
      makeProps({ aiEnabled: false, meetingTitle: hostileTitle, sharePort, accessRevoked: false }),
    );
    expect(collectText(tree)).not.toContain(t('meetings.detail.minutesVersion.shared'));

    // 3. A title consisting solely of hostile invisible/control chars omits `title` on sharePort.shareText.
    shareText.mockResolvedValueOnce('shared');
    tree = driver.render(
      makeProps({
        aiEnabled: false,
        meetingTitle: '\u202e\u200b\u0000\uD800',
        sharePort,
      }),
    );
    (findButtonByLabel(tree, stubComponents.ChoiceChip, enChipLabel)!.props['onPress'] as () => void)();
    tree = driver.flushDirty();
    (
      findButtonByLabel(tree, stubComponents.SecondaryButton, shareLabel)!.props[
        'onPress'
      ] as () => void
    )();
    await driver.settle();
    expect(shareText).toHaveBeenCalledTimes(2);
    expect(shareText.mock.calls[1]![0].title).toBeUndefined();
  });

  it('sanitizes hostile Unicode in PublishedVersionDisplay and PrivateTranslationDisplay and bounds rendered segments', () => {
    // 1. PublishedVersionDisplay scrubs BiDi/controls/tags/lone-surrogates and caps decisions & items.
    const hostileSegments: MinutesVersion['segments'] = [
      {
        key: 'summary',
        text: '\u202eSummary\u0000 line\u200b \u{E0041}ok\uD800\n\nnext',
      },
    ];
    for (let i = 0; i < MAX_MINUTES_TRANSLATION_DECISIONS + 30; i += 1) {
      hostileSegments.push({
        key: `decision:${i}`,
        text: i === 0 ? '\u202eDecision\u0007 zero\uDC00' : `Decision ${i}`,
      });
    }
    for (let i = 0; i < MAX_MINUTES_TRANSLATION_ITEMS + 40; i += 1) {
      hostileSegments.push({
        key: `item:00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        text: i === 0 ? '\u202eItem\u001b zero\u200f' : `Item ${i}`,
      });
    }
    expect(hostileSegments.length).toBeGreaterThan(MAX_MINUTES_TRANSLATION_SEGMENTS);

    const publishedTree = renderSubcomponent(PublishedVersionDisplay, {
      version: {
        language: 'en',
        publishedAt: '2026-12-18T05:15:00.000Z',
        segments: hostileSegments,
      },
    });
    const pubTexts = collectText(publishedTree);
    expect(pubTexts).toContain('Summary line ok\n\nnext');
    expect(pubTexts).toContain('- Decision zero');
    expect(
      pubTexts.every(
        (line) =>
          !hasStrippedDisplayChar(line.replace(/\n/g, ' ')) && !hasLoneSurrogate(line),
      ),
    ).toBe(true);
    const renderedPubDecisions = pubTexts.filter((line) => line.startsWith('- Decision'));
    expect(renderedPubDecisions.length).toBeLessThanOrEqual(MAX_MINUTES_TRANSLATION_DECISIONS);
    expect(renderedPubDecisions.length).toBe(MAX_MINUTES_TRANSLATION_DECISIONS);

    // Verify item bounding directly when 130 items appear within segment window.
    const manyItemsSegments: MinutesVersion['segments'] = [];
    for (let i = 0; i < MAX_MINUTES_TRANSLATION_ITEMS + 25; i += 1) {
      manyItemsSegments.push({
        key: `item:00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        text: `Item ${i}`,
      });
    }
    const itemsBoundedTree = renderSubcomponent(PublishedVersionDisplay, {
      version: {
        language: 'en',
        publishedAt: '2026-12-18T05:15:00.000Z',
        segments: manyItemsSegments,
      },
    });
    const renderedPubItems = collectText(itemsBoundedTree).filter((line) =>
      line.startsWith('- Item '),
    );
    expect(renderedPubItems.length).toBe(MAX_MINUTES_TRANSLATION_ITEMS);

    // 2. PrivateTranslationDisplay scrubs seg.text (ok/warn) and originalText (refused), and caps segments.
    const translation: TranslationView = {
      stage: 'published',
      from: 'vi',
      to: 'en',
      stale: true,
      createdAt: '2026-12-18T05:20:00.000Z',
      segments: [
        {
          key: 'summary',
          text: '\u202eTranslated\u0000 summary\u200b\uD800',
          state: 'warn',
          codes: ['NUMBER_DROPPED', 'NUMBER_DROPPED'],
        },
        {
          key: 'decision:0',
          text: 'ignored refused text',
          state: 'refused',
          codes: ['NEGATION_CHANGED'],
        },
        ...Array.from({ length: MAX_MINUTES_TRANSLATION_DECISIONS + 15 }, (_, idx) => ({
          key: `decision:${idx + 1}`,
          text: `Dec ${idx + 1}`,
          state: 'ok' as const,
          codes: [],
        })),
      ],
    };
    const privateTree = renderSubcomponent(PrivateTranslationDisplay, {
      translation,
      original: {
        summary: 'Tóm tắt gốc',
        decisions: [
          '\u202eQuyết định\u0000 gốc\uDC00',
          ...Array.from({ length: MAX_MINUTES_TRANSLATION_DECISIONS + 15 }, (_, idx) => `Orig ${idx + 1}`),
        ],
        items: [],
      },
    });
    const privTexts = collectText(privateTree);
    expect(privTexts).toContain('Translated summary');
    expect(privTexts).toContain('- Quyết định gốc');
    expect(
      privTexts.every((line) => !hasStrippedDisplayChar(line) && !hasLoneSurrogate(line)),
    ).toBe(true);
    const renderedPrivDecisions = privTexts.filter(
      (line) => line.startsWith('- Quyết định') || line.startsWith('- Dec '),
    );
    expect(renderedPrivDecisions.length).toBe(MAX_MINUTES_TRANSLATION_DECISIONS);
  });

  it('fences onPublished by strict online tenant binding and exposes alert/live-region and radiogroup a11y roles', async () => {
    const invalidateSpy = vi.spyOn(queryHarness.qc, 'invalidateQueries');
    queryHarness.states['minutes-versions'].data = makeVersionsPayload(MEETING_1, ['en', 'ja']);
    queryHarness.states.translations.data = makeTranslationsPayload(MEETING_1);
    queryHarness.states['translation-status'].data = makeStatusPayload({
      enabled: true,
      targets: ['en', 'ja'],
    });

    const driver = activeDriver!;
    const props = makeProps();
    let tree = driver.render(props);

    const modal = findElementsByType(tree, stubComponents.MinutesVersionPublishModal)[0]!;
    const onPublished = modal.props['onPublished'] as (lang: TranslationTarget) => void;

    // 1. onPublished rejects when boundUserId is null, readOnly is true, org mismatches, or epoch bumped.
    runtimeHarness.boundUserId = null;
    onPublished('en');
    runtimeHarness.boundUserId = USER_1;
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A, readOnly: true };
    onPublished('en');
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    onPublished('en');
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    runtimeHarness.epoch = 99;
    onPublished('en');
    tree = driver.flushDirty();

    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(collectText(tree)).not.toContain(
      t('meetings.detail.minutesVersion.publishedSuccess', {
        language: t('meetings.detail.translation.lang.en'),
      }),
    );

    // 2. Restore matching epoch & check radiogroup roles on version, stage, and target pickers.
    runtimeHarness.epoch = 1;
    tree = driver.render(props);
    const views = findElementsByType(tree, stubComponents.View);
    const radiogroups = views.filter((v) => v.props['accessibilityRole'] === 'radiogroup');
    const radioLabels = radiogroups.map((v) => v.props['accessibilityLabel']);
    expect(radioLabels).toContain(t('meetings.detail.minutesVersion.switchLabel'));
    expect(radioLabels).toContain(t('meetings.detail.translation.stageLabel'));
    expect(radioLabels).toContain(t('meetings.detail.translation.targetLabel'));

    // 3. Verify error banners carry accessibilityRole="alert" and accessibilityLiveRegion="assertive".
    queryHarness.states['minutes-versions'].isError = true;
    queryHarness.states['minutes-versions'].error = Object.assign(new Error('refused'), {
      reason: 'refused',
    });
    queryHarness.states['translation-status'].isError = true;
    queryHarness.states['translation-status'].error = Object.assign(new Error('refused'), {
      reason: 'refused',
    });
    tree = driver.render(props);
    const alertViews = findElementsByType(tree, stubComponents.View).filter(
      (v) =>
        v.props['accessibilityRole'] === 'alert' &&
        v.props['accessibilityLiveRegion'] === 'assertive',
    );
    expect(alertViews.length).toBeGreaterThanOrEqual(2);

    // Status banners (e.g. offline read-only notice) carry accessibilityLiveRegion="polite".
    const offlineTree = driver.render(makeProps({ isReadOnly: true }));
    const politeViews = findElementsByType(offlineTree, stubComponents.View).filter(
      (v) => v.props['accessibilityLiveRegion'] === 'polite',
    );
    expect(politeViews.length).toBeGreaterThanOrEqual(1);
  });

  it('maintains Hermes-safe regex hygiene and SPDX header in MinutesTranslationCard.tsx', () => {
    const cardPath = join(
      import.meta.dirname,
      '..',
      'src',
      'screens',
      'meetings',
      'MinutesTranslationCard.tsx',
    );
    const src = readFileSync(cardPath, 'utf8');
    expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(src).toContain("from './hermes-unicode.ts'");
    expect(src).toContain('sanitizeHermesDisplayLine');
    expect(src).not.toMatch(/\\[pP]\{/);
    expect(src).not.toMatch(/\(\?<[=!]/);
    expect(src).not.toContain('\u2014');
  });
});
