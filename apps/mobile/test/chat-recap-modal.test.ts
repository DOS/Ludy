// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral and regression tests for Mobile ChatRecapModal (#10301, Refs #9718):
// 1. Strict boundUserId fail-closed check & full session-teardown wipe + status cache eviction.
// 2. Serialized, crash-safe Copy/Share with synchronous lock, try/catch/finally, monotonic sequence,
//    visible/vyLoading guards, and 100% AI-off deterministic flow.
// 3. Manual user edit preservation on Vy fallback/none/error (and Vy taint retention on edited Vy drafts).
// 4. Recoverable statusQuery.error with Retry button, fenced error effect, and terminal AI invalidation.
// 5. Non-blocking Close/Back while Vy is stalled & fenced session.reportKernelError across unmount/stale epochs.
// 6. Mobile guardrails: SPDX line 1, zero em dashes, zero kernel-contract imports, zero render-phase ref writes.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { SharePort } from '../src/platform/share.ts';
import type { MeetingActionDeps, MeetingActionFailureReason } from '../src/screens/meetings/actions.ts';
import type {
  MeetingChatRecapAnswer,
  MeetingChatRecapStatus,
  MeetingResults,
  OrgMemberSummary,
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
  invalidateQueries: vi.fn(async () => undefined),
}));

const queryHarness = vi.hoisted(() => ({
  registeredStatus: null as RegisteredQuery | null,
  statusState: {
    data: undefined as MeetingChatRecapStatus | undefined,
    isPending: false,
    isFetching: false,
    error: null,
    refetch: vi.fn(async () => ({ data: undefined, error: null })),
  } as MockQueryState<MeetingChatRecapStatus>,
}));

const actionsMock = vi.hoisted(() => ({
  loadMeetingChatRecapStatus: vi.fn(),
  writeMeetingChatRecap: vi.fn(),
}));

const stubComponents = vi.hoisted(() => {
  const ActivityIndicator = (props: Record<string, unknown>) => props;
  const Modal = (props: Record<string, unknown>) => props;
  const Pressable = (props: Record<string, unknown>) => props;
  const ScrollView = (props: Record<string, unknown>) => props;
  const Text = (props: Record<string, unknown>) => props;
  const TextInput = (props: Record<string, unknown>) => props;
  const View = (props: Record<string, unknown>) => props;
  const Badge = (props: Record<string, unknown>) => props;
  const Banner = (props: Record<string, unknown>) => props;
  const Body = (props: Record<string, unknown>) => props;
  const LinkButton = (props: Record<string, unknown>) => props;
  const PrimaryButton = (props: Record<string, unknown>) => props;
  const SecondaryButton = (props: Record<string, unknown>) => props;
  const SectionHeading = (props: Record<string, unknown>) => props;
  const Title = (props: Record<string, unknown>) => props;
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
  Modal: stubComponents.Modal,
  Pressable: stubComponents.Pressable,
  ScrollView: stubComponents.ScrollView,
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
  loadMeetingChatRecapStatus: (...args: unknown[]) => actionsMock.loadMeetingChatRecapStatus(...args),
  writeMeetingChatRecap: (...args: unknown[]) => actionsMock.writeMeetingChatRecap(...args),
}));

const { ChatRecapModal } = await import('../src/screens/meetings/ChatRecapModal.tsx');

type ModalProps = Parameters<typeof ChatRecapModal>[0];

const t = createTranslator('vi');
const MOBILE_ROOT = join(import.meta.dirname, '..');
const SERVER = 'https://api.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const RESULT_1 = '00000000-0000-4000-8000-000000000301';
const ITEM_1 = '00000000-0000-4000-8000-000000000401';

const ORG_MEMBERS: OrgMemberSummary[] = [
  { userId: USER_1, displayName: 'Minh An', email: 'an@example.com', role: 'owner' },
  { userId: USER_2, displayName: 'Thanh Bình', email: 'binh@example.com', role: 'member' },
];

function makePublishedResults(overrides: Partial<MeetingResults> = {}): MeetingResults {
  return {
    meetingId: MEETING_1,
    isRecorder: true,
    draft: null,
    published: {
      id: RESULT_1,
      feature: 'manual',
      stage: 'published',
      summary: 'Chốt tiến độ giao hàng tháng 12 và thống nhất ngân sách.',
      decisions: ['Chốt gói triển khai chuẩn cho quý 1.'],
      tainted: false,
    },
    items: [
      {
        id: ITEM_1,
        stage: 'published',
        status: 'accepted',
        title: 'Gửi báo giá cập nhật cho khách hàng',
        who: 'Minh An',
        whoUserId: USER_1,
        when: 'thứ Sáu',
        whenDate: '2026-12-25',
        transcriptSeconds: 120,
        flags: [],
        tainted: false,
        taskId: null,
        positions: [],
        clean: true,
        suggestion: null,
      },
    ],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
    ...overrides,
  };
}

function makeStatus(overrides: Partial<MeetingChatRecapStatus> = {}): MeetingChatRecapStatus {
  return {
    meetingId: MEETING_1,
    ready: true,
    notReadyReason: null,
    lines: ['Chốt gói triển khai chuẩn cho quý 1.'],
    shortLines: ['Chốt gói chuẩn Q1.'],
    total: 2,
    available: true,
    reason: null,
    estimate: {
      inputTokens: 320,
      outputTokens: 110,
      cost: '65',
    },
    ...overrides,
  };
}

function makeVyAnswer(overrides: Partial<MeetingChatRecapAnswer> = {}): MeetingChatRecapAnswer {
  return {
    state: 'written',
    errorCode: null,
    lines: ['Tóm tắt họp giao ban:', '- Chốt gói triển khai chuẩn Q1', '- Minh An gửi báo giá thứ Sáu'],
    total: 2,
    dropped: 0,
    ...overrides,
  };
}

function makeQueryError(
  reason: MeetingActionFailureReason,
  extra: { retryAfterSeconds?: number | null; epoch?: number; scope?: string; message?: string } = {},
): MockQueryError {
  return Object.assign(new Error(extra.message ?? reason), {
    reason,
    retryAfterSeconds: extra.retryAfterSeconds ?? null,
    ...(extra.epoch !== undefined ? { epoch: extra.epoch } : {}),
    ...(extra.scope !== undefined ? { scope: extra.scope } : {}),
  });
}

function makeSharePort(overrides: Partial<SharePort> = {}): SharePort {
  return {
    copyText: vi.fn(async () => true),
    shareText: vi.fn(async () => 'shared' as const),
    ...overrides,
  };
}

function makeProps(overrides: Partial<ModalProps> = {}): ModalProps {
  return {
    visible: true,
    meetingId: MEETING_1,
    meetingTitle: 'Họp giao ban tuần 51',
    heldAtLabel: '19/12/2026 09:00',
    results: makePublishedResults(),
    orgMembers: ORG_MEMBERS,
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'member',
    locale: 'vi',
    aiEnabled: true,
    isReadOnly: false,
    accessRevoked: false,
    resultsRestricted: false,
    sharePort: makeSharePort(),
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

function findPrimaryButtonByLabel(
  node: ReactNode,
  label: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.PrimaryButton).find(
    (el) => el.props['label'] === label,
  );
}

function findSecondaryButtonByLabel(
  node: ReactNode,
  label: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.SecondaryButton).find(
    (el) => el.props['label'] === label,
  );
}

function findLinkButtonByLabel(
  node: ReactNode,
  label: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.LinkButton).find(
    (el) => el.props['label'] === label,
  );
}

function findTextInput(node: ReactNode): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.TextInput)[0];
}

function findModal(node: ReactNode): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.Modal)[0];
}

function getDraftValue(node: ReactNode): string {
  const input = findTextInput(node);
  if (!input) throw new Error('Expected TextInput to be present');
  return String(input.props['value'] ?? '');
}

function changeDraftText(node: ReactNode, next: string): void {
  const input = findTextInput(node);
  if (!input) throw new Error('Expected TextInput to be present');
  const handler = input.props['onChangeText'];
  if (typeof handler !== 'function') throw new Error('Expected TextInput.onChangeText');
  (handler as (value: string) => void)(next);
}

function pressElement(el: ReactElement<Record<string, unknown>> | undefined): void {
  if (!el) throw new Error('Expected interactive element to be present');
  const onPress = el.props['onPress'];
  if (typeof onPress !== 'function') throw new Error('Expected element onPress');
  (onPress as () => void)();
}

function findBodyTexts(node: ReactNode): string[] {
  return findElementsByType(node, stubComponents.Body)
    .map((el) => el.props['children'])
    .filter((child): child is string => typeof child === 'string');
}

function findBadgeLabels(node: ReactNode): string[] {
  return findElementsByType(node, stubComponents.Badge)
    .map((el) => el.props['label'])
    .filter((label): label is string => typeof label === 'string');
}

function createModalDriver() {
  let latestProps: ModalProps | null = null;
  let latestTree: ReactNode = null;

  function renderOnce(props: ModalProps): ReactNode {
    latestProps = props;
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.pendingEffects = [];
    hookDriver.dirty = false;
    const tree = ChatRecapModal(props);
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

  function render(props: ModalProps): ReactNode {
    let tree = renderOnce(props);
    let safety = 0;
    while (hookDriver.dirty && safety < 25) {
      safety += 1;
      tree = renderOnce(props);
    }
    if (safety >= 25) {
      throw new Error('ChatRecapModal exceeded render convergence limit');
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
      for (let tick = 0; tick < 24; tick += 1) {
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
  queryClientMock.invalidateQueries.mockReset();
  queryClientMock.invalidateQueries.mockResolvedValue(undefined);

  queryHarness.registeredStatus = null;
  queryHarness.statusState = {
    data: makeStatus(),
    isPending: false,
    isFetching: false,
    error: null,
    refetch: vi.fn(async () => ({ data: queryHarness.statusState.data, error: null })),
  };

  actionsMock.loadMeetingChatRecapStatus.mockReset();
  actionsMock.writeMeetingChatRecap.mockReset();
}

let activeDriver: ReturnType<typeof createModalDriver> | null = null;

beforeEach(() => {
  resetHarness();
  activeDriver = createModalDriver();
});

afterEach(() => {
  activeDriver?.unmount();
  activeDriver = null;
});

describe('ChatRecapModal - Requirement 1: strict boundUserId & full session-teardown wipe', () => {
  it('fails closed when userId is set but session.boundUserId() is null (unbound session)', async () => {
    const driver = activeDriver!;
    runtimeHarness.boundUserId = null;

    const props = makeProps();
    const tree = driver.render(props);

    expect(getDraftValue(tree)).toBe('');
    expect(queryHarness.registeredStatus?.enabled).toBe(false);
    expect(
      findPrimaryButtonByLabel(tree, t('meetings.detail.chatRecap.shareButton'))?.props['disabled'],
    ).toBe(true);
    expect(
      findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.copyButton'))?.props['disabled'],
    ).toBe(true);

    const controller = new AbortController();
    await expect(
      queryHarness.registeredStatus!.queryFn({ signal: controller.signal }),
    ).rejects.toThrow('stale-session');
    expect(actionsMock.loadMeetingChatRecapStatus).not.toHaveBeenCalled();
  });

  it('wipes draftText, Vy state, share feedback, copied, hasUserEdited, writeBlockedReason, and evicts status cache on sign-out / account switch / unbound session', async () => {
    const driver = activeDriver!;
    const sharePort = makeSharePort();
    const onClose = vi.fn();
    const props = makeProps({ sharePort, onClose });

    actionsMock.writeMeetingChatRecap.mockResolvedValueOnce({
      ok: true,
      value: makeVyAnswer(),
    });

    let tree = driver.render(props);
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyButton')));
    tree = await driver.settle();
    expect(findBadgeLabels(tree)).toContain(t('meetings.detail.chatRecap.vyBadge'));

    changeDraftText(tree, 'Bản nháp riêng của anh Minh cần giữ kín');
    tree = driver.flushDirty();
    expect(getDraftValue(tree)).toBe('Bản nháp riêng của anh Minh cần giữ kín');

    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.copyButton')));
    tree = await driver.settle();
    expect(findBodyTexts(tree)).toContain(t('meetings.detail.chatRecap.copiedSuccess'));
    expect(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.copiedButton'))).toBeDefined();

    // Simulate session becoming unbound (boundUserId -> null) while modal is still visible.
    runtimeHarness.boundUserId = null;
    runtimeHarness.emitSessionChange();
    tree = driver.flushDirty();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(queryClientMock.removeQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'chat-recap-status', SERVER, ORG_A, USER_1, MEETING_1],
      exact: true,
    });
    expect(getDraftValue(tree)).toBe('');
    expect(findBadgeLabels(tree)).not.toContain(t('meetings.detail.chatRecap.vyBadge'));
    expect(findBodyTexts(tree)).not.toContain(t('meetings.detail.chatRecap.copiedSuccess'));
    expect(findLinkButtonByLabel(tree, t('meetings.detail.chatRecap.resetDeterministic'))).toBeUndefined();
    expect(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.copiedButton'))).toBeUndefined();

    // Re-rendering with visible still true must NOT re-seed draftText from deterministic minutes.
    tree = driver.render(props);
    expect(getDraftValue(tree)).toBe('');
  });

  it('wipes writeBlockedReason and evicts status cache on org switch and sign-out', async () => {
    const driver = activeDriver!;
    const onClose = vi.fn();
    const props = makeProps({ onClose });

    actionsMock.writeMeetingChatRecap.mockResolvedValueOnce({
      ok: false,
      reason: 'chat-recap-redacted',
    });

    let tree = driver.render(props);
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyButton')));
    tree = await driver.settle();
    expect(findBodyTexts(tree)).toContain(t('meetings.detail.chatRecap.blockedRedacted'));

    queryClientMock.removeQueries.mockClear();
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: ORG_B,
    };
    runtimeHarness.emitSessionChange();
    tree = driver.flushDirty();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(queryClientMock.removeQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'chat-recap-status', SERVER, ORG_A, USER_1, MEETING_1],
      exact: true,
    });
    expect(findBodyTexts(tree)).not.toContain(t('meetings.detail.chatRecap.blockedRedacted'));
  });

  it('cancels in-flight Vy on offline transition without wiping manual draftText or closing modal', async () => {
    const driver = activeDriver!;
    const onClose = vi.fn();
    const pendingVy = createDeferred<{ ok: true; value: MeetingChatRecapAnswer }>();
    actionsMock.writeMeetingChatRecap.mockReturnValueOnce(pendingVy.promise);

    const props = makeProps({ onClose });
    let tree = driver.render(props);
    changeDraftText(tree, 'Bản chỉnh tay cần giữ khi mất mạng');
    tree = driver.flushDirty();

    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyButton')));
    tree = driver.flushDirty();
    expect(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyLoading'))).toBeDefined();

    // Device transitions to offline readOnly within same tenant & user.
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: ORG_A,
      readOnly: true,
    };
    runtimeHarness.emitSessionChange();
    tree = driver.flushDirty();

    expect(onClose).not.toHaveBeenCalled();
    expect(getDraftValue(tree)).toBe('Bản chỉnh tay cần giữ khi mất mạng');
    expect(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyLoading'))).toBeUndefined();

    // Late Vy resolution must be ignored.
    pendingVy.resolve({ ok: true, value: makeVyAnswer() });
    tree = await driver.settle();
    expect(getDraftValue(tree)).toBe('Bản chỉnh tay cần giữ khi mất mạng');
  });
});

describe('ChatRecapModal - Requirement 2: serialized, crash-safe Copy/Share and AI-off flow', () => {
  it('supports deterministic drafting, editing, copying, and sharing 100% with AI off and offline', async () => {
    const driver = activeDriver!;
    const sharePort = makeSharePort();
    const props = makeProps({
      aiEnabled: false,
      isReadOnly: true,
      sharePort,
    });

    let tree = driver.render(props);
    expect(queryHarness.registeredStatus?.enabled).toBe(false);
    expect(actionsMock.loadMeetingChatRecapStatus).not.toHaveBeenCalled();
    expect(getDraftValue(tree)).toContain('Họp giao ban tuần 51');

    changeDraftText(tree, 'Tóm tắt tự soạn gửi nhóm Zalo');
    tree = driver.flushDirty();

    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.copyButton')));
    tree = await driver.settle();
    expect(sharePort.copyText).toHaveBeenCalledWith('Tóm tắt tự soạn gửi nhóm Zalo');
    expect(findBodyTexts(tree)).toContain(t('meetings.detail.chatRecap.copiedSuccess'));

    pressElement(findPrimaryButtonByLabel(tree, t('meetings.detail.chatRecap.shareButton')));
    tree = await driver.settle();
    expect(sharePort.shareText).toHaveBeenCalledWith({
      title: 'Họp giao ban tuần 51',
      message: 'Tóm tắt tự soạn gửi nhóm Zalo',
    });
    expect(findBodyTexts(tree)).toContain(t('meetings.detail.chatRecap.sharedSuccess'));
  });

  it('serializes Copy and Share with a synchronous lock and catches OS rejections cleanly', async () => {
    const driver = activeDriver!;
    const firstCopy = createDeferred<boolean>();
    const sharePort = makeSharePort({
      copyText: vi
        .fn<SharePort['copyText']>()
        .mockReturnValueOnce(firstCopy.promise)
        .mockRejectedValueOnce(new Error('clipboard crashed')),
      shareText: vi
        .fn<SharePort['shareText']>()
        .mockRejectedValueOnce(new Error('share sheet unavailable'))
        .mockResolvedValueOnce('shared'),
    });

    let tree = driver.render(makeProps({ sharePort }));
    const copyBtn = findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.copyButton'));
    const shareBtn = findPrimaryButtonByLabel(tree, t('meetings.detail.chatRecap.shareButton'));

    // Rapid double-tap Copy + concurrent Share must only invoke copyText once.
    pressElement(copyBtn);
    pressElement(copyBtn);
    pressElement(shareBtn);
    tree = driver.flushDirty();

    expect(sharePort.copyText).toHaveBeenCalledTimes(1);
    expect(sharePort.shareText).toHaveBeenCalledTimes(0);
    expect(
      findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.copyButton'))?.props['busy'],
    ).toBe(true);
    expect(
      findPrimaryButtonByLabel(tree, t('meetings.detail.chatRecap.shareButton'))?.props['disabled'],
    ).toBe(true);

    firstCopy.resolve(true);
    tree = await driver.settle();
    expect(findBodyTexts(tree)).toContain(t('meetings.detail.chatRecap.copiedSuccess'));

    // Second Copy throws -> must NOT reject unhandled, shows copyError, and releases lock.
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.copiedButton')));
    tree = await driver.settle();
    expect(findBodyTexts(tree)).toContain(t('meetings.detail.chatRecap.copyError'));

    // Share throws -> shows shareUnavailable and releases lock.
    pressElement(findPrimaryButtonByLabel(tree, t('meetings.detail.chatRecap.shareButton')));
    tree = await driver.settle();
    expect(findBodyTexts(tree)).toContain(t('meetings.detail.chatRecap.shareUnavailable'));

    // Subsequent Share succeeds after lock release.
    pressElement(findPrimaryButtonByLabel(tree, t('meetings.detail.chatRecap.shareButton')));
    tree = await driver.settle();
    expect(findBodyTexts(tree)).toContain(t('meetings.detail.chatRecap.sharedSuccess'));
  });

  it('drops stale Copy feedback via monotonic sequence counter when user edits text mid-flight', async () => {
    const driver = activeDriver!;
    const pendingCopy = createDeferred<boolean>();
    const sharePort = makeSharePort({
      copyText: vi.fn<SharePort['copyText']>().mockReturnValueOnce(pendingCopy.promise),
    });

    let tree = driver.render(makeProps({ sharePort }));
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.copyButton')));
    tree = driver.flushDirty();

    // User edits draft while clipboard call is still pending.
    changeDraftText(tree, 'Nội dung mới sau khi bấm sao chép');
    tree = driver.flushDirty();

    pendingCopy.resolve(true);
    tree = await driver.settle();

    expect(findBodyTexts(tree)).not.toContain(t('meetings.detail.chatRecap.copiedSuccess'));
    expect(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.copyButton'))?.props['busy']).toBe(
      false,
    );
  });

  it('blocks Copy and Share while Vy rewrite is loading', async () => {
    const driver = activeDriver!;
    const pendingVy = createDeferred<{ ok: true; value: MeetingChatRecapAnswer }>();
    actionsMock.writeMeetingChatRecap.mockReturnValueOnce(pendingVy.promise);
    const sharePort = makeSharePort();

    let tree = driver.render(makeProps({ sharePort }));
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyButton')));
    tree = driver.flushDirty();

    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.copyButton')));
    pressElement(findPrimaryButtonByLabel(tree, t('meetings.detail.chatRecap.shareButton')));
    await driver.settle();

    expect(sharePort.copyText).not.toHaveBeenCalled();
    expect(sharePort.shareText).not.toHaveBeenCalled();
  });
});

describe('ChatRecapModal - Requirement 3: preserve manual user edits on Vy fallback/none', () => {
  it('preserves manual user draftText and hasUserEdited when Vy resolves with fallback or none', async () => {
    const driver = activeDriver!;
    actionsMock.writeMeetingChatRecap
      .mockResolvedValueOnce({
        ok: true,
        value: {
          state: 'fallback',
          errorCode: 'CHAT_RECAP_TIMEOUT',
          lines: [],
          total: 2,
          dropped: 0,
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          state: 'none',
          errorCode: null,
          lines: [],
          total: 0,
          dropped: 0,
        },
      });

    let tree = driver.render(makeProps());
    const customDraft = 'Bản tóm tắt đã sửa kỹ trước khi gửi khách hàng';
    changeDraftText(tree, customDraft);
    tree = driver.flushDirty();
    expect(findLinkButtonByLabel(tree, t('meetings.detail.chatRecap.resetDeterministic'))).toBeDefined();

    // Vy resolves with fallback -> manual draft and hasUserEdited survive.
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyButton')));
    tree = await driver.settle();

    expect(getDraftValue(tree)).toBe(customDraft);
    expect(findLinkButtonByLabel(tree, t('meetings.detail.chatRecap.resetDeterministic'))).toBeDefined();
    expect(findBodyTexts(tree)).toContain(t('meetings.detail.chatRecap.fallbackNote'));

    // Vy resolves with none -> manual draft and hasUserEdited still survive.
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyAgainButton')));
    tree = await driver.settle();

    expect(getDraftValue(tree)).toBe(customDraft);
    expect(findLinkButtonByLabel(tree, t('meetings.detail.chatRecap.resetDeterministic'))).toBeDefined();
    expect(findBodyTexts(tree)).toContain(t('meetings.detail.chatRecap.vyEmptyNote'));
  });

  it('preserves Vy taint badge when user manually edits a Vy draft and a later Vy retry falls back', async () => {
    const driver = activeDriver!;
    actionsMock.writeMeetingChatRecap
      .mockResolvedValueOnce({
        ok: true,
        value: makeVyAnswer(),
      })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          state: 'fallback',
          errorCode: 'CHAT_RECAP_FAILED',
          lines: [],
          total: 2,
          dropped: 0,
        },
      });

    let tree = driver.render(makeProps());
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyButton')));
    tree = await driver.settle();
    expect(findBadgeLabels(tree)).toContain(t('meetings.detail.chatRecap.vyBadge'));

    const editedVyDraft = 'Tóm tắt Vy + ghi chú bổ sung của quản lý';
    changeDraftText(tree, editedVyDraft);
    tree = driver.flushDirty();

    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyAgainButton')));
    tree = await driver.settle();

    expect(getDraftValue(tree)).toBe(editedVyDraft);
    expect(findBadgeLabels(tree)).toContain(t('meetings.detail.chatRecap.vyBadge'));
  });

  it('seeds deterministic text on fallback when user has not edited or draft is blank', async () => {
    const driver = activeDriver!;
    actionsMock.writeMeetingChatRecap
      .mockResolvedValueOnce({
        ok: true,
        value: makeVyAnswer(),
      })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          state: 'fallback',
          errorCode: 'CHAT_RECAP_UNPARSABLE',
          lines: [],
          total: 2,
          dropped: 0,
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          state: 'fallback',
          errorCode: 'CHAT_RECAP_TIMEOUT',
          lines: [],
          total: 2,
          dropped: 0,
        },
      });

    let tree = driver.render(makeProps());
    const initialDeterministic = getDraftValue(tree);

    // Get untouched Vy draft, then fall back -> reverts cleanly to deterministic text.
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyButton')));
    tree = await driver.settle();
    expect(getDraftValue(tree)).not.toBe(initialDeterministic);

    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyAgainButton')));
    tree = await driver.settle();
    expect(getDraftValue(tree)).toBe(initialDeterministic);
    expect(findBadgeLabels(tree)).toContain(t('meetings.detail.chatRecap.codeBuiltBadge'));

    // User clears draft completely to whitespace -> fallback re-seeds deterministic text.
    changeDraftText(tree, '   ');
    tree = driver.flushDirty();
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyAgainButton')));
    tree = await driver.settle();
    expect(getDraftValue(tree)).toBe(initialDeterministic);
  });
});

describe('ChatRecapModal - Requirement 4: statusQuery.error recovery, fenced effect & terminal AI invalidation', () => {
  it('renders a Retry button for transient statusQuery.error and locks double-taps', async () => {
    const driver = activeDriver!;
    const pendingRefetch = createDeferred<{ data: undefined; error: null }>();
    const refetch = vi.fn().mockReturnValueOnce(pendingRefetch.promise);

    queryHarness.statusState = {
      data: undefined,
      isPending: false,
      isFetching: false,
      error: makeQueryError('refused', { epoch: 1, scope: `${SERVER}:${ORG_A}:${USER_1}:${MEETING_1}` }),
      refetch,
    };

    let tree = driver.render(makeProps());
    expect(findBodyTexts(tree)).toContain(t('meetings.detail.error.refused'));

    const retryBtn = findSecondaryButtonByLabel(tree, t('meetings.prep.retry'));
    expect(retryBtn).toBeDefined();
    pressElement(retryBtn);
    pressElement(retryBtn);
    tree = driver.flushDirty();

    expect(refetch).toHaveBeenCalledTimes(1);
    expect(findSecondaryButtonByLabel(tree, t('meetings.prep.retry'))?.props['busy']).toBe(true);

    pendingRefetch.resolve({ data: undefined, error: null });
    tree = await driver.settle();
    expect(findSecondaryButtonByLabel(tree, t('meetings.prep.retry'))?.props['busy']).toBe(false);
  });

  it('fences statusQuery.error revocation/not-found callbacks against closed modal and stale epochs', () => {
    const driver = activeDriver!;
    const onClose = vi.fn();
    const onScopeRevoked = vi.fn();
    const onMeetingNotFound = vi.fn();

    // 1. Modal hidden (visible: false) -> cached auth error must NOT fire callbacks.
    queryHarness.statusState = {
      data: undefined,
      isPending: false,
      isFetching: false,
      error: makeQueryError('auth', { epoch: 1, scope: `${SERVER}:${ORG_A}:${USER_1}:${MEETING_1}` }),
      refetch: vi.fn(),
    };
    driver.render(makeProps({ visible: false, onClose, onScopeRevoked, onMeetingNotFound }));
    expect(onScopeRevoked).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    // 2. Visible, but stale epoch (err.epoch = 1 while runtimeHarness.epoch = 2) -> must NOT fire.
    runtimeHarness.epoch = 2;
    driver.render(makeProps({ visible: true, onClose, onScopeRevoked, onMeetingNotFound }));
    expect(onScopeRevoked).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    // 3. Visible with matching online tenant & epoch -> fires once and evicts status query.
    queryHarness.statusState = {
      data: undefined,
      isPending: false,
      isFetching: false,
      error: makeQueryError('not-found', {
        epoch: 2,
        scope: `${SERVER}:${ORG_A}:${USER_1}:${MEETING_1}`,
      }),
      refetch: vi.fn(),
    };
    driver.render(makeProps({ visible: true, onClose, onScopeRevoked, onMeetingNotFound }));
    expect(onMeetingNotFound).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(queryClientMock.removeQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'chat-recap-status', SERVER, ORG_A, USER_1, MEETING_1],
      exact: true,
    });
  });

  it('invalidates statusQueryKey when writeMeetingChatRecap returns AI_BUDGET_EXHAUSTED or AI_STOPPED', async () => {
    const driver = activeDriver!;
    actionsMock.writeMeetingChatRecap
      .mockResolvedValueOnce({
        ok: true,
        value: {
          state: 'fallback',
          errorCode: 'AI_BUDGET_EXHAUSTED',
          lines: [],
          total: 2,
          dropped: 0,
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          state: 'fallback',
          errorCode: 'AI_STOPPED',
          lines: [],
          total: 2,
          dropped: 0,
        },
      })
      .mockResolvedValueOnce({
        ok: false,
        reason: 'ai-budget',
      })
      .mockResolvedValueOnce({
        ok: false,
        reason: 'ai-stopped',
      });

    let tree = driver.render(makeProps());
    const expectedKey = ['meetings', 'chat-recap-status', SERVER, ORG_A, USER_1, MEETING_1];

    // 1. Answer with errorCode: AI_BUDGET_EXHAUSTED
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyButton')));
    tree = await driver.settle();
    expect(queryClientMock.invalidateQueries).toHaveBeenCalledWith({
      queryKey: expectedKey,
      exact: true,
    });

    // 2. Answer with errorCode: AI_STOPPED
    queryClientMock.invalidateQueries.mockClear();
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyAgainButton')));
    tree = await driver.settle();
    expect(queryClientMock.invalidateQueries).toHaveBeenCalledWith({
      queryKey: expectedKey,
      exact: true,
    });

    // 3. Failure outcome reason: ai-budget
    queryClientMock.invalidateQueries.mockClear();
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyAgainButton')));
    tree = await driver.settle();
    expect(queryClientMock.invalidateQueries).toHaveBeenCalledWith({
      queryKey: expectedKey,
      exact: true,
    });

    // 4. Failure outcome reason: ai-stopped
    queryClientMock.invalidateQueries.mockClear();
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyAgainButton')));
    tree = await driver.settle();
    expect(queryClientMock.invalidateQueries).toHaveBeenCalledWith({
      queryKey: expectedKey,
      exact: true,
    });
  });
});

describe('ChatRecapModal - Requirement 5: non-blocking Close & fenced reportKernelError', () => {
  it('allows Close button and hardware Back to dismiss cleanly even while Vy is stalled, and ignores late Vy result/errors', async () => {
    const driver = activeDriver!;
    const onClose = vi.fn();
    let capturedOnKernelError: ((err: unknown) => void) | undefined;
    const pendingVy = createDeferred<{ ok: true; value: MeetingChatRecapAnswer }>();

    actionsMock.writeMeetingChatRecap.mockImplementationOnce((deps: MeetingActionDeps) => {
      capturedOnKernelError = deps.onKernelError;
      return pendingVy.promise;
    });

    let tree = driver.render(makeProps({ onClose }));
    const initialDraft = getDraftValue(tree);

    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyButton')));
    tree = driver.flushDirty();
    expect(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyLoading'))).toBeDefined();

    // Close button MUST remain enabled while Vy is stalled.
    const closeBtn = findLinkButtonByLabel(tree, t('meetings.detail.chatRecap.close'));
    expect(closeBtn?.props['disabled']).not.toBe(true);

    // Hardware Back via Modal.onRequestClose dismisses immediately and clears vyLoading.
    const modal = findModal(tree);
    expect(typeof modal?.props['onRequestClose']).toBe('function');
    (modal!.props['onRequestClose'] as () => void)();
    tree = driver.flushDirty();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyLoading'))).toBeUndefined();

    // Late kernel error and late resolution after close must be fenced off.
    capturedOnKernelError?.(new Error('late-401'));
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

    pendingVy.resolve({ ok: true, value: makeVyAnswer() });
    tree = await driver.settle();
    expect(getDraftValue(tree)).toBe(initialDraft);
  });

  it('fences session.reportKernelError in statusQuery against unmount and stale epochs, while forwarding live errors', async () => {
    const driver = activeDriver!;
    const liveError = new Error('live-status-error');
    const staleError = new Error('stale-status-error');

    // 1. Live active online session -> forwards error.
    actionsMock.loadMeetingChatRecapStatus.mockImplementationOnce(async (deps: MeetingActionDeps) => {
      deps.onKernelError?.(liveError);
      return { ok: false, reason: 'refused' as const };
    });

    driver.render(makeProps());
    const liveController = new AbortController();
    await expect(
      queryHarness.registeredStatus!.queryFn({ signal: liveController.signal }),
    ).rejects.toThrow('refused');
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledWith(liveError);

    // 2. Epoch changes mid-flight -> fenced out.
    runtimeHarness.reportKernelError.mockClear();
    actionsMock.loadMeetingChatRecapStatus.mockImplementationOnce(async (deps: MeetingActionDeps) => {
      runtimeHarness.epoch += 1;
      deps.onKernelError?.(staleError);
      return { ok: false, reason: 'auth' as const };
    });
    const epochController = new AbortController();
    await expect(
      queryHarness.registeredStatus!.queryFn({ signal: epochController.signal }),
    ).rejects.toThrow('stale-session');
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

    // 3. Unmount mid-flight -> fenced out.
    runtimeHarness.reportKernelError.mockClear();
    const pendingStatus = createDeferred<{ ok: false; reason: 'auth' }>();
    let capturedOnKernelError: ((err: unknown) => void) | undefined;
    actionsMock.loadMeetingChatRecapStatus.mockImplementationOnce((deps: MeetingActionDeps) => {
      capturedOnKernelError = deps.onKernelError;
      return pendingStatus.promise;
    });

    const unmountController = new AbortController();
    const runPromise = queryHarness.registeredStatus!.queryFn({ signal: unmountController.signal });
    driver.unmount();
    capturedOnKernelError?.(staleError);
    pendingStatus.resolve({ ok: false, reason: 'auth' });
    await expect(runPromise).rejects.toThrow('stale-session');
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
  });
});

describe('ChatRecapModal - Requirement 6: mobile guardrails & static hygiene', () => {
  it('enforces SPDX line 1, zero em dashes, zero kernel-contract imports, zero render-phase ref writes, and preserves Slice 3s markers', () => {
    const modalSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/ChatRecapModal.tsx'),
      'utf8',
    );
    const testSrc = readFileSync(join(MOBILE_ROOT, 'test/chat-recap-modal.test.ts'), 'utf8');
    const forbiddenContractRef = ['@ludy', 'kernel-contract'].join('/');

    expect(modalSrc.split('\n')[0]).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
    expect(testSrc.split('\n')[0]).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
    expect(modalSrc).not.toContain('\u2014');
    expect(testSrc).not.toContain('\u2014');
    expect(modalSrc).not.toContain(forbiddenContractRef);
    expect(testSrc).not.toContain(forbiddenContractRef);

    // Verify deterministicFullRef is synced inside useEffect rather than during render.
    expect(modalSrc).not.toMatch(/const deterministicFullRef = useRef\(deterministicFull\);\s*\n\s*deterministicFullRef\.current = deterministicFull;/);

    // Preserve literal markers asserted by meetings-slice3s.test.ts.
    expect(modalSrc).toContain(
      "['meetings', 'chat-recap-status', serverUrl, orgSlug, userId ?? '', meetingId]",
    );
    expect(modalSrc).toContain('enabled: visible && canCallVy');
    expect(modalSrc).toContain('sharePort.shareText');
    expect(modalSrc).toContain('sharePort.copyText');
    expect(modalSrc).toContain('setWriteBlockedReason');
    expect(modalSrc).toContain('qc.removeQueries({ queryKey: statusQueryKey, exact: true })');
    expect(modalSrc).toContain("vyAnswer?.state === 'none'");
  });
});
