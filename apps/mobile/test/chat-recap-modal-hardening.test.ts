// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for Mobile ChatRecapModal (#11426, Refs #9718):
// 1. Strict fail-closed userId binding (null/blank fail closed; trimmed case-insensitive match succeeds).
// 2. Complete TanStack Query cache purge (resultsRestricted eviction + prefix purge on session invalidation).
// 3. Hermes-safe Unicode hygiene via ./hermes-unicode.ts (zero \p{}, \P{}, lookbehind regexes).
// 4. Finite numeric guards for estimate tokens, formatNumberForLocale, and Math.ceil retryAfterSeconds.
// 5. Alert accessibility (alert/assertive on error/blocked banners, polite on info banners) and
//    Copy/Share concurrency lock on Full/Shorter/Reset controls, plus 100% AI-off/offline parity.

import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { SharePort } from '../src/platform/share.ts';
import type { MeetingActionFailureReason } from '../src/screens/meetings/actions.ts';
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
  cancelQueries: vi.fn(async () => undefined),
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

const {
  ChatRecapModal,
  formatChatRecapRetrySeconds,
  formatNumberForLocale,
  isStrictChatRecapTenantMatch,
  safeEstimateTotalTokens,
  sanitizeChatRecapDraftForAction,
  sanitizeChatRecapTitle,
  sanitizeVyRecapLines,
} = await import('../src/screens/meetings/ChatRecapModal.tsx');

type ModalProps = Parameters<typeof ChatRecapModal>[0];

const t = createTranslator('vi');
const MOBILE_ROOT = join(import.meta.dirname, '..');
const SERVER = 'https://api.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const USER_MIXED_HEX = 'abcdef00-0000-4000-8000-000000000101';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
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
    lines: ['Tóm tắt họp giao ban:', '- Chốt gói triển khai chuẩn Q1'],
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

function findPressableByA11yLabel(
  node: ReactNode,
  label: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.Pressable).find(
    (el) => el.props['accessibilityLabel'] === label,
  );
}

function findTextInput(node: ReactNode): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.TextInput)[0];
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

function findBannerContainingText(
  node: ReactNode,
  expectedText: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.Banner).find((banner) =>
    findBodyTexts(banner).includes(expectedText),
  );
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

  queryClientMock.cancelQueries.mockReset();
  queryClientMock.cancelQueries.mockResolvedValue(undefined);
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

describe('ChatRecapModal hardening - Pure exported helpers', () => {
  it('enforces strict fail-closed userId binding in isStrictChatRecapTenantMatch', () => {
    const active: SessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };

    expect(isStrictChatRecapTenantMatch(active, null, SERVER, ORG_A, null)).toBe(false);
    expect(isStrictChatRecapTenantMatch(active, '', SERVER, ORG_A, '')).toBe(false);
    expect(isStrictChatRecapTenantMatch(active, '   ', SERVER, ORG_A, '   ')).toBe(false);
    expect(isStrictChatRecapTenantMatch(active, USER_1, SERVER, ORG_A, null)).toBe(false);
    expect(isStrictChatRecapTenantMatch(active, null, SERVER, ORG_A, USER_1)).toBe(false);
    expect(isStrictChatRecapTenantMatch(active, USER_2, SERVER, ORG_A, USER_1)).toBe(false);
    expect(isStrictChatRecapTenantMatch(active, USER_1, '', ORG_A, USER_1)).toBe(false);
    expect(isStrictChatRecapTenantMatch(active, USER_1, SERVER, '  ', USER_1)).toBe(false);
    expect(
      isStrictChatRecapTenantMatch(
        { status: 'signed-out', notice: null },
        USER_1,
        SERVER,
        ORG_A,
        USER_1,
      ),
    ).toBe(false);
    expect(
      isStrictChatRecapTenantMatch({ status: 'locked', serverUrl: SERVER }, USER_1, SERVER, ORG_A, USER_1),
    ).toBe(false);
    expect(
      isStrictChatRecapTenantMatch(
        { status: 'active', serverUrl: SERVER, orgSlug: ORG_B },
        USER_1,
        SERVER,
        ORG_A,
        USER_1,
      ),
    ).toBe(false);

    // Mixed-case (hex letters a-f) + trimmed matching userId binds cleanly.
    expect(
      isStrictChatRecapTenantMatch(
        active,
        `  ${USER_MIXED_HEX.toUpperCase()}  `,
        SERVER,
        ORG_A,
        ` ${USER_MIXED_HEX.toLowerCase()} `,
      ),
    ).toBe(true);
  });

  it('sanitizes titles, multi-line drafts, and Vy lines with Hermes-safe Unicode hygiene', () => {
    // Title: strips control, BiDi, lone surrogates, invisible fillers, Unicode tags, folds newlines, NFC normalizes.
    const dirtyTitle = `  Ho\u0323p \u202Etuần\u200B\u0007\n51\uD800\uFEFF\u{E0041}  `;
    expect(sanitizeChatRecapTitle(dirtyTitle)).toBe('Họp tuần 51');
    // Unpaired low + high surrogates (reversed order so they do not form a valid surrogate pair).
    expect(sanitizeChatRecapTitle('\u200B\u202E\uFEFF\u3164\uDFFF\uD800   ')).toBeUndefined();
    expect(sanitizeChatRecapTitle('')).toBeUndefined();
    expect(sanitizeChatRecapTitle(null)).toBeUndefined();
    // Preserves valid surrogate pair, ZWJ, and VS16 emoji in titles and Vy lines.
    expect(
      sanitizeChatRecapTitle(
        'Họp Q1 \uD83D\uDE80 \uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67 \u2139\uFE0F',
      ),
    ).toBe('Họp Q1 \uD83D\uDE80 \uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67 \u2139\uFE0F');

    // Draft: preserves intentional line breaks and valid ZWJ/VS16/keycap emoji while stripping invisibles/BiDi/controls/surrogates.
    const dirtyDraft = `  Ho\u0323p\u200B tuần 51\r\n• Chốt\u202E báo giá\u0000\u2028• Minh An gửi khách\uD800  `;
    expect(sanitizeChatRecapDraftForAction(dirtyDraft)).toBe(
      'Họp tuần 51\n• Chốt báo giá\n• Minh An gửi khách',
    );
    expect(
      sanitizeChatRecapDraftForAction(
        'Nhóm \uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67 \u2764\uFE0F \u00A9\uFE0F 1\uFE0F\u20E3\nHọp\u200Dtuần\uFE0F',
      ),
    ).toBe(
      'Nhóm \uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67 \u2764\uFE0F \u00A9\uFE0F 1\uFE0F\u20E3\nHọptuần',
    );
    expect(
      sanitizeChatRecapDraftForAction('\u200B\u202E\uFEFF\u200D\uFE0F   \n \u3164\u2066\u2800\uDFFF\uD800 '),
    ).toBe('');
    expect(sanitizeChatRecapDraftForAction(undefined)).toBe('');

    // Vy lines: filters lines that become empty after stripping invisibles while keeping valid VS16/ZWJ emoji.
    expect(
      sanitizeVyRecapLines([
        '\u200B\u202E\uFEFF',
        '   \u3164\u2800 ',
        'Ho\u0323p \u202Etuần\u0007\n51 \u2764\uFE0F',
        null,
        '- Chốt\u200B báo giá\uDFFF',
      ]),
    ).toEqual(['Họp tuần 51 \u2764\uFE0F', '- Chốt báo giá']);
    expect(sanitizeVyRecapLines(['\u200B', '\u202E\u2066', '\uFEFF\u3164'])).toEqual([]);
    expect(sanitizeVyRecapLines(null)).toEqual([]);

    // Gracefully survives a Hermes build where String.prototype.normalize is unavailable.
    const originalNormalize = String.prototype.normalize;
    try {
      Object.defineProperty(String.prototype, 'normalize', {
        value: undefined,
        configurable: true,
        writable: true,
      });
      expect(sanitizeChatRecapTitle('Họp \u202Etuần\u200B 51')).toBe('Họp tuần 51');
      expect(sanitizeChatRecapDraftForAction('Dòng 1\u200B\nDòng 2\u202E')).toBe('Dòng 1\nDòng 2');
    } finally {
      Object.defineProperty(String.prototype, 'normalize', {
        value: originalNormalize,
        configurable: true,
        writable: true,
      });
    }
  });

  it('guards non-finite and negative estimate tokens, locale numbers, and retryAfterSeconds', () => {
    expect(safeEstimateTotalTokens({ inputTokens: 320, outputTokens: 110 })).toBe(430);
    expect(safeEstimateTotalTokens({ inputTokens: 0, outputTokens: 0 })).toBe(0);
    expect(Object.is(safeEstimateTotalTokens({ inputTokens: -0, outputTokens: -0 }), 0)).toBe(true);
    expect(safeEstimateTotalTokens({ inputTokens: Number.NaN, outputTokens: 100 })).toBeNull();
    expect(safeEstimateTotalTokens({ inputTokens: 100, outputTokens: Number.POSITIVE_INFINITY })).toBeNull();
    expect(safeEstimateTotalTokens({ inputTokens: -1, outputTokens: 100 })).toBeNull();
    expect(safeEstimateTotalTokens({ inputTokens: 100, outputTokens: -0.1 })).toBeNull();
    expect(
      safeEstimateTotalTokens({ inputTokens: Number.MAX_VALUE, outputTokens: Number.MAX_VALUE }),
    ).toBeNull();
    expect(safeEstimateTotalTokens({ inputTokens: '100', outputTokens: 20 })).toBeNull();
    expect(safeEstimateTotalTokens(null)).toBeNull();

    expect(formatNumberForLocale(Number.NaN, 'vi')).toBe('0');
    expect(formatNumberForLocale(Number.POSITIVE_INFINITY, 'en')).toBe('0');
    expect(formatNumberForLocale(Number.NEGATIVE_INFINITY, 'vi')).toBe('0');
    expect(formatNumberForLocale(-0, 'vi')).toBe('0');
    expect(formatNumberForLocale(1250, 'en')).toBe('1,250');

    expect(formatChatRecapRetrySeconds(30)).toBe('30');
    expect(formatChatRecapRetrySeconds(0.1)).toBe('1');
    expect(formatChatRecapRetrySeconds(12.2)).toBe('13');
    expect(formatChatRecapRetrySeconds(0)).toBeNull();
    expect(formatChatRecapRetrySeconds(-5)).toBeNull();
    expect(formatChatRecapRetrySeconds(Number.NaN)).toBeNull();
    expect(formatChatRecapRetrySeconds(Number.POSITIVE_INFINITY)).toBeNull();
    expect(formatChatRecapRetrySeconds(null)).toBeNull();
    expect(formatChatRecapRetrySeconds('15')).toBeNull();
  });
});

describe('ChatRecapModal hardening - Requirement 1 & 2: strict userId binding and complete cache purge', () => {
  it('fails closed when both userId and session.boundUserId() are null or whitespace-only, and binds mixed-case matching userId', async () => {
    const driver = activeDriver!;
    runtimeHarness.boundUserId = null;

    // 1. Both null -> fail closed (and length toggle / text edits cannot re-seed wiped content).
    let tree = driver.render(makeProps({ userId: null }));
    expect(getDraftValue(tree)).toBe('');
    expect(queryHarness.registeredStatus?.enabled).toBe(false);
    expect(
      findPrimaryButtonByLabel(tree, t('meetings.detail.chatRecap.shareButton'))?.props['disabled'],
    ).toBe(true);
    expect(
      findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.copyButton'))?.props['disabled'],
    ).toBe(true);
    const unboundShorterBtn = findPressableByA11yLabel(
      tree,
      t('meetings.detail.chatRecap.lengthShorter'),
    );
    expect(unboundShorterBtn?.props['disabled']).toBe(true);
    expect(findTextInput(tree)?.props['editable']).toBe(false);
    pressElement(unboundShorterBtn);
    changeDraftText(tree, 'Should not populate while unbound');
    tree = driver.flushDirty();
    expect(getDraftValue(tree)).toBe('');

    await expect(
      queryHarness.registeredStatus!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('stale-session');

    // 2. Both whitespace-only -> fail closed.
    runtimeHarness.boundUserId = '   ';
    tree = driver.render(makeProps({ userId: '   ' }));
    expect(getDraftValue(tree)).toBe('');
    expect(queryHarness.registeredStatus?.enabled).toBe(false);

    // 3. Mixed-case (hex letters a-f) matching userId -> binds cleanly and seeds deterministic draft.
    runtimeHarness.boundUserId = ` ${USER_MIXED_HEX.toUpperCase()} `;
    tree = driver.render(makeProps({ userId: USER_MIXED_HEX.toLowerCase() }));
    expect(getDraftValue(tree)).toContain('Họp giao ban tuần 51');
    expect(queryHarness.registeredStatus?.enabled).toBe(true);
    expect(
      findPrimaryButtonByLabel(tree, t('meetings.detail.chatRecap.shareButton'))?.props['disabled'],
    ).toBe(false);
  });

  it('evicts statusQueryKey when resultsRestricted becomes true and purges the full chat-recap-status prefix on session invalidation', () => {
    const driver = activeDriver!;
    const onClose = vi.fn();
    const props = makeProps({ onClose });

    // 1. resultsRestricted transitions false -> true (even with accessRevoked: false).
    let tree = driver.render(props);
    expect(getDraftValue(tree)).toContain('Họp giao ban tuần 51');
    queryClientMock.removeQueries.mockClear();

    tree = driver.render({ ...props, resultsRestricted: true, accessRevoked: false });
    expect(getDraftValue(tree)).toBe('');
    expect(queryClientMock.removeQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'chat-recap-status', SERVER, ORG_A, USER_1, MEETING_1],
      exact: true,
    });
    // Length toggle while resultsRestricted must not re-seed restricted minutes into draftText.
    const restrictedShorterBtn = findPressableByA11yLabel(
      tree,
      t('meetings.detail.chatRecap.lengthShorter'),
    );
    expect(restrictedShorterBtn?.props['disabled']).toBe(true);
    pressElement(restrictedShorterBtn);
    tree = driver.flushDirty();
    expect(getDraftValue(tree)).toBe('');

    // 2. Restore normal state, then trigger epoch change in session.subscribe -> purges both exact key and full prefix.
    tree = driver.render({ ...props, resultsRestricted: false });
    queryClientMock.removeQueries.mockClear();
    runtimeHarness.epoch += 1;
    runtimeHarness.emitSessionChange();
    tree = driver.flushDirty();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(queryClientMock.removeQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'chat-recap-status', SERVER, ORG_A, USER_1, MEETING_1],
      exact: true,
    });
    expect(queryClientMock.removeQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'chat-recap-status'],
    });

    // 3. Verify real QueryClient prefix eviction clears all cached tenants/accounts/meetings without touching unrelated keys.
    const realQc = new QueryClient();
    const key1 = ['meetings', 'chat-recap-status', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const key2 = ['meetings', 'chat-recap-status', SERVER, ORG_B, USER_2, MEETING_2] as const;
    const unrelated = ['meetings', 'detail', SERVER, ORG_A, MEETING_1] as const;
    realQc.setQueryData(key1, { ready: true });
    realQc.setQueryData(key2, { ready: true });
    realQc.setQueryData(unrelated, { title: 'Keep' });

    realQc.removeQueries({ queryKey: ['meetings', 'chat-recap-status'] });
    expect(realQc.getQueryData(key1)).toBeUndefined();
    expect(realQc.getQueryData(key2)).toBeUndefined();
    expect(realQc.getQueryData(unrelated)).toEqual({ title: 'Keep' });
  });
});

describe('ChatRecapModal hardening - Requirement 3: Hermes Unicode hygiene in modal actions and Vy responses', () => {
  it('disables Copy/Share on invisible-only drafts and scrubs title and message passed to SharePort', async () => {
    const driver = activeDriver!;
    const sharePort = makeSharePort();

    let tree = driver.render(
      makeProps({
        meetingTitle: 'Ho\u0323p \u202Etuần\u200B\u0007\n51',
        sharePort,
      }),
    );

    // Invisible-only draft disables Copy and Share and ignores direct taps.
    changeDraftText(tree, '\u200B\u202E\uFEFF\u3164\uD800\n  \u2066 ');
    tree = driver.flushDirty();

    const copyBtn = findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.copyButton'));
    const shareBtn = findPrimaryButtonByLabel(tree, t('meetings.detail.chatRecap.shareButton'));
    expect(copyBtn?.props['disabled']).toBe(true);
    expect(shareBtn?.props['disabled']).toBe(true);

    pressElement(copyBtn);
    pressElement(shareBtn);
    await driver.settle();
    expect(sharePort.copyText).not.toHaveBeenCalled();
    expect(sharePort.shareText).not.toHaveBeenCalled();

    // Dirty visible draft is scrubbed cleanly while preserving line breaks.
    changeDraftText(tree, 'Ho\u0323p\u200B tuần\r\n• Mục\u202E 1\u0000');
    tree = driver.flushDirty();

    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.copyButton')));
    tree = await driver.settle();
    expect(sharePort.copyText).toHaveBeenCalledWith('Họp tuần\n• Mục 1');

    pressElement(findPrimaryButtonByLabel(tree, t('meetings.detail.chatRecap.shareButton')));
    tree = await driver.settle();
    expect(sharePort.shareText).toHaveBeenCalledWith({
      title: 'Họp tuần 51',
      message: 'Họp tuần\n• Mục 1',
    });

    // Invisible-only meetingTitle passes title: undefined.
    const sharePort2 = makeSharePort();
    tree = driver.render(
      makeProps({
        meetingTitle: '\u200B\u202E\uFEFF  \u3164',
        sharePort: sharePort2,
      }),
    );
    pressElement(findPrimaryButtonByLabel(tree, t('meetings.detail.chatRecap.shareButton')));
    await driver.settle();
    expect(sharePort2.shareText).toHaveBeenCalledWith(
      expect.objectContaining({
        title: undefined,
      }),
    );
  });

  it('rejects invisible-only Vy answers without overwriting or tainting the draft, and scrubs mixed Vy lines', async () => {
    const driver = activeDriver!;
    actionsMock.writeMeetingChatRecap
      .mockResolvedValueOnce({
        ok: true,
        value: makeVyAnswer({
          lines: ['\u200B\u202E\uFEFF', '  \u3164\u2066\uD800 '],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        value: makeVyAnswer({
          lines: ['\u200B\u202E', 'Ho\u0323p \u202Egiao ban\u0007:', '- Chốt\u200B báo giá\uDFFF'],
        }),
      });

    let tree = driver.render(makeProps());
    const customDraft = 'Bản nháp đã rà soát kỹ trước khi gửi';
    changeDraftText(tree, customDraft);
    tree = driver.flushDirty();

    // 1. Invisible-only Vy answer must NOT overwrite manual draft or add Vy taint badge.
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyButton')));
    tree = await driver.settle();
    expect(getDraftValue(tree)).toBe(customDraft);
    expect(findBadgeLabels(tree)).not.toContain(t('meetings.detail.chatRecap.vyBadge'));
    expect(findBodyTexts(tree)).toContain(t('meetings.detail.chatRecap.fallbackNote'));

    // 2. Mixed Vy lines drop empty invisible lines and scrub remaining lines.
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyAgainButton')));
    tree = await driver.settle();
    expect(getDraftValue(tree)).toBe('Họp giao ban:\n- Chốt báo giá');
    expect(findBadgeLabels(tree)).toContain(t('meetings.detail.chatRecap.vyBadge'));
  });
});

describe('ChatRecapModal hardening - Requirement 4: finite numeric guards in UI rendering', () => {
  it('suppresses invalid estimate tokens and formats retryAfterSeconds with Math.ceil or safe fallback', async () => {
    const driver = activeDriver!;

    // 1. Invalid estimate (NaN / negative) must never render NaN or Infinity.
    queryHarness.statusState = {
      data: makeStatus({
        estimate: { inputTokens: Number.NaN, outputTokens: 120, cost: '65' },
      }),
      isPending: false,
      isFetching: false,
      error: null,
      refetch: vi.fn(),
    };
    let tree = driver.render(makeProps());
    const invalidBodies = findBodyTexts(tree).join(' ');
    expect(invalidBodies).not.toContain('NaN');
    expect(invalidBodies).not.toContain('Infinity');

    // 2. Fractional positive retryAfterSeconds rounds up with Math.ceil on write error.
    actionsMock.writeMeetingChatRecap
      .mockResolvedValueOnce({
        ok: false,
        reason: 'chat-recap-busy',
        retryAfterSeconds: 12.1,
      })
      .mockResolvedValueOnce({
        ok: false,
        reason: 'rate-limited',
        retryAfterSeconds: Number.NaN,
      })
      .mockResolvedValueOnce({
        ok: false,
        reason: 'rate-limited',
        retryAfterSeconds: -4,
      });

    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyButton')));
    tree = await driver.settle();
    expect(findBodyTexts(tree)).toContain(
      t('meetings.detail.error.rateLimitedWait', { seconds: '13' }),
    );

    // 3. Invalid NaN / negative retryAfterSeconds falls back to generic rate-limited error.
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyButton')));
    tree = await driver.settle();
    expect(findBodyTexts(tree)).toContain(t('meetings.detail.error.rateLimited'));
    expect(findBodyTexts(tree).join(' ')).not.toContain('NaN');

    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyButton')));
    tree = await driver.settle();
    expect(findBodyTexts(tree)).toContain(t('meetings.detail.error.rateLimited'));

    // 4. statusQuery.error with Infinity retryAfterSeconds falls back cleanly without Infinity.
    queryHarness.statusState = {
      data: undefined,
      isPending: false,
      isFetching: false,
      error: makeQueryError('rate-limited', {
        retryAfterSeconds: Number.POSITIVE_INFINITY,
        epoch: 1,
        scope: `${SERVER}:${ORG_A}:${USER_1}:${MEETING_1}`,
      }),
      refetch: vi.fn(),
    };
    tree = driver.render(makeProps());
    expect(findBodyTexts(tree)).toContain(t('meetings.detail.error.rateLimited'));
    expect(findBodyTexts(tree).join(' ')).not.toContain('Infinity');
  });
});

describe('ChatRecapModal hardening - Requirement 5: alert a11y, Copy/Share control locks, and AI-off/offline parity', () => {
  it('sets alert/assertive on error and blocked banners and polite on info banners', async () => {
    const driver = activeDriver!;

    // 1. blockedMessage banner -> role="alert", liveRegion="assertive".
    let tree = driver.render(
      makeProps({
        results: makePublishedResults({
          published: null,
          items: [],
        }),
      }),
    );
    const blockedBanner = findBannerContainingText(
      tree,
      t('meetings.detail.chatRecap.blockedNotPublished'),
    );
    expect(blockedBanner?.props['accessibilityRole']).toBe('alert');
    expect(blockedBanner?.props['accessibilityLiveRegion']).toBe('assertive');

    // 2. statusQuery.error banner -> role="alert", liveRegion="assertive".
    queryHarness.statusState = {
      data: undefined,
      isPending: false,
      isFetching: false,
      error: makeQueryError('refused', {
        epoch: 1,
        scope: `${SERVER}:${ORG_A}:${USER_1}:${MEETING_1}`,
      }),
      refetch: vi.fn(),
    };
    tree = driver.render(makeProps());
    const statusErrBanner = findBannerContainingText(tree, t('meetings.detail.error.refused'));
    expect(statusErrBanner?.props['accessibilityRole']).toBe('alert');
    expect(statusErrBanner?.props['accessibilityLiveRegion']).toBe('assertive');

    // 3. vyError danger banner + vyAnswer fallback info banner + shareFeedback danger/info banners.
    queryHarness.statusState = {
      data: makeStatus(),
      isPending: false,
      isFetching: false,
      error: null,
      refetch: vi.fn(),
    };
    const sharePort = makeSharePort({
      copyText: vi
        .fn<SharePort['copyText']>()
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true),
    });
    actionsMock.writeMeetingChatRecap
      .mockResolvedValueOnce({ ok: false, reason: 'refused' })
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

    tree = driver.render(makeProps({ sharePort }));

    // Trigger danger shareFeedback.
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.copyButton')));
    tree = await driver.settle();
    const dangerShareBanner = findBannerContainingText(
      tree,
      t('meetings.detail.chatRecap.copyError'),
    );
    expect(dangerShareBanner?.props['accessibilityRole']).toBe('alert');
    expect(dangerShareBanner?.props['accessibilityLiveRegion']).toBe('assertive');

    // Trigger info shareFeedback.
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.copyButton')));
    tree = await driver.settle();
    const infoShareBanner = findBannerContainingText(
      tree,
      t('meetings.detail.chatRecap.copiedSuccess'),
    );
    expect(infoShareBanner?.props['accessibilityLiveRegion']).toBe('polite');

    // Trigger vyError danger banner.
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyButton')));
    tree = await driver.settle();
    const vyErrBanner = findBannerContainingText(tree, t('meetings.detail.error.refused'));
    expect(vyErrBanner?.props['accessibilityRole']).toBe('alert');
    expect(vyErrBanner?.props['accessibilityLiveRegion']).toBe('assertive');

    // Trigger vyAnswer fallback info banner.
    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyButton')));
    tree = await driver.settle();
    const fallbackBanner = findBannerContainingText(
      tree,
      t('meetings.detail.chatRecap.fallbackNote'),
    );
    expect(fallbackBanner?.props['accessibilityLiveRegion']).toBe('polite');
  });

  it('locks Full, Shorter, Reset, and Vy controls while Copy or Share is in flight and unlocks after completion', async () => {
    const driver = activeDriver!;
    const pendingShare = createDeferred<'shared'>();
    const sharePort = makeSharePort({
      shareText: vi.fn<SharePort['shareText']>().mockReturnValueOnce(pendingShare.promise),
    });

    let tree = driver.render(makeProps({ sharePort }));
    const edited = 'Bản nháp đang chia sẻ cần giữ nguyên';
    changeDraftText(tree, edited);
    tree = driver.flushDirty();

    // Start Share -> in-flight lock engages immediately.
    pressElement(findPrimaryButtonByLabel(tree, t('meetings.detail.chatRecap.shareButton')));
    tree = driver.flushDirty();

    const fullBtn = findPressableByA11yLabel(tree, t('meetings.detail.chatRecap.lengthFull'));
    const shorterBtn = findPressableByA11yLabel(tree, t('meetings.detail.chatRecap.lengthShorter'));
    const resetBtn = findLinkButtonByLabel(tree, t('meetings.detail.chatRecap.resetDeterministic'));
    const vyBtn = findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.vyButton'));

    expect(fullBtn?.props['disabled']).toBe(true);
    expect((fullBtn?.props['accessibilityState'] as { disabled?: boolean })?.disabled).toBe(true);
    expect(shorterBtn?.props['disabled']).toBe(true);
    expect((shorterBtn?.props['accessibilityState'] as { disabled?: boolean })?.disabled).toBe(
      true,
    );
    expect(resetBtn?.props['disabled']).toBe(true);
    expect(vyBtn?.props['disabled']).toBe(true);

    // Direct handler calls while busy must be no-ops.
    pressElement(shorterBtn);
    pressElement(resetBtn);
    pressElement(vyBtn);
    tree = driver.flushDirty();

    expect(getDraftValue(tree)).toBe(edited);
    expect(actionsMock.writeMeetingChatRecap).not.toHaveBeenCalled();

    // Settle Share -> controls unlock cleanly.
    pendingShare.resolve('shared');
    tree = await driver.settle();

    expect(findBodyTexts(tree)).toContain(t('meetings.detail.chatRecap.sharedSuccess'));
    expect(
      findPressableByA11yLabel(tree, t('meetings.detail.chatRecap.lengthShorter'))?.props[
        'disabled'
      ],
    ).toBe(false);
    expect(
      findLinkButtonByLabel(tree, t('meetings.detail.chatRecap.resetDeterministic'))?.props[
        'disabled'
      ],
    ).toBe(false);

    // Reset now works cleanly after Share settles.
    pressElement(findLinkButtonByLabel(tree, t('meetings.detail.chatRecap.resetDeterministic')));
    tree = driver.flushDirty();
    expect(getDraftValue(tree)).toContain('Họp giao ban tuần 51');
  });

  it('keeps deterministic drafting, length toggle, editing, copy, and share 100% functional with AI off and offline', async () => {
    const driver = activeDriver!;
    const sharePort = makeSharePort();
    let tree = driver.render(
      makeProps({
        aiEnabled: false,
        isReadOnly: true,
        sharePort,
      }),
    );

    expect(queryHarness.registeredStatus?.enabled).toBe(false);
    expect(actionsMock.loadMeetingChatRecapStatus).not.toHaveBeenCalled();
    expect(getDraftValue(tree)).toContain('Họp giao ban tuần 51');

    // Toggle to Shorter offline with AI off.
    pressElement(findPressableByA11yLabel(tree, t('meetings.detail.chatRecap.lengthShorter')));
    tree = driver.flushDirty();
    expect(
      (
        findPressableByA11yLabel(tree, t('meetings.detail.chatRecap.lengthShorter'))?.props[
          'accessibilityState'
        ] as { selected?: boolean }
      )?.selected,
    ).toBe(true);

    pressElement(findSecondaryButtonByLabel(tree, t('meetings.detail.chatRecap.copyButton')));
    tree = await driver.settle();
    expect(sharePort.copyText).toHaveBeenCalledTimes(1);
    expect(findBodyTexts(tree)).toContain(t('meetings.detail.chatRecap.copiedSuccess'));
  });
});

describe('ChatRecapModal hardening - Static Hermes, SPDX, Vy boundary, and Slice 3s guardrails', () => {
  it('enforces SPDX line 1, zero em dashes, zero kernel-contract imports, zero Hermes-forbidden regexes, and preserves Slice 3s markers', () => {
    const modalSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/ChatRecapModal.tsx'),
      'utf8',
    );
    const unicodeSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/hermes-unicode.ts'),
      'utf8',
    );
    const testSrc = readFileSync(
      join(MOBILE_ROOT, 'test/chat-recap-modal-hardening.test.ts'),
      'utf8',
    );
    const forbiddenContractRef = ['@ludy', 'kernel-contract'].join('/');

    for (const [name, src] of [
      ['ChatRecapModal.tsx', modalSrc],
      ['hermes-unicode.ts', unicodeSrc],
      ['chat-recap-modal-hardening.test.ts', testSrc],
    ] as const) {
      expect(src.split('\n')[0], `${name} SPDX`).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
      expect(src, `${name} em dash`).not.toContain('\u2014');
      expect(src, `${name} kernel-contract`).not.toContain(forbiddenContractRef);
    }

    // Zero Hermes-forbidden Unicode property escapes or regex lookbehinds in runtime modules.
    for (const [name, src] of [
      ['ChatRecapModal.tsx', modalSrc],
      ['hermes-unicode.ts', unicodeSrc],
    ] as const) {
      expect(src, `${name} \\p{}`).not.toMatch(/\\p\{/);
      expect(src, `${name} \\P{}`).not.toMatch(/\\P\{/);
      expect(src, `${name} positive lookbehind`).not.toContain('(?<=');
      expect(src, `${name} negative lookbehind`).not.toContain('(?<!');
      expect(src, `${name} Vy-only boundary`).not.toMatch(/\bHỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/);
    }

    // Zero render-phase ref writes on deterministicFullRef.
    expect(modalSrc).not.toMatch(
      /const deterministicFullRef = useRef\(deterministicFull\);\s*\n\s*deterministicFullRef\.current = deterministicFull;/,
    );

    // Slice 3s literal markers stay intact.
    expect(modalSrc).toContain(
      "['meetings', 'chat-recap-status', serverUrl, orgSlug, userId ?? '', meetingId]",
    );
    expect(modalSrc).toContain('enabled: visible && canCallVy');
    expect(modalSrc).toContain('sharePort.shareText');
    expect(modalSrc).toContain('sharePort.copyText');
    expect(modalSrc).toContain('setWriteBlockedReason');
    expect(modalSrc).toContain('qc.removeQueries({ queryKey: statusQueryKey, exact: true })');
    expect(modalSrc).toContain("qc.removeQueries({ queryKey: ['meetings', 'chat-recap-status'] })");
    expect(modalSrc).toContain("vyAnswer?.state === 'none'");
  });
});
