// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral and regression tests for Mobile FollowupEmailModal (#10352):
// 1. Strict boundUserId fail-closed enforcement (no bound === null fail-open) across session.subscribe,
//    isSameReadableTenantEpoch, isSameOnlineTenantEpoch, draft hydration, Vy wording/note, and send.
// 2. Immediate sensitive-draft wipe via shared resetComposerState() inside session.subscribe on
//    tenant/user/epoch switch, unbound user, sign-out, or lock, plus modal close/scope switch.
// 3. Shadow-free dual-query error classification across [draftQuery.error, noteStatusQuery.error]
//    with fatal-first precedence (module-disabled/auth before not-found; non-fatal draftQuery.error
//    never masks fatal noteStatusQuery.error).
// 4. Synchronously locked, crash-safe, epoch/visible/requestSeq-fenced handleCopyFallback and
//    handleShareFallback with localized Vietnamese error feedback.
// 5. Exact noteStatusQueryKey invalidation on Vy wording/note settlement (mounted + same tenant epoch)
//    and synchronously locked, fenced handleReloadDraft.
// 6. 100% AI-off manual composer/copy/share/send flow and mobile static source hygiene.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { SharePort } from '../src/platform/share.ts';
import type {
  LoadedFollowupNoteStatus,
  MeetingActionFailureReason,
} from '../src/screens/meetings/actions.ts';
import type {
  MeetingActionItem,
  MeetingFollowupDraft,
  MeetingFollowupNoteAnswer,
  MeetingFollowupSent,
  MeetingFollowupWording,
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
  code?: string | null;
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

const queryHarness = vi.hoisted(() => ({
  invalidateQueries: vi.fn(async () => undefined),
  removeQueries: vi.fn(),
  registeredDraft: null as RegisteredQuery | null,
  registeredNoteStatus: null as RegisteredQuery | null,
  draftState: {
    data: undefined as MeetingFollowupDraft | undefined,
    isPending: false,
    isFetching: false,
    error: null,
    refetch: vi.fn(async () => ({ isSuccess: false, data: undefined, error: null })),
  } as MockQueryState<MeetingFollowupDraft>,
  noteStatusState: {
    data: undefined as LoadedFollowupNoteStatus | undefined,
    isPending: false,
    isFetching: false,
    error: null,
    refetch: vi.fn(async () => ({ isSuccess: false, data: undefined, error: null })),
  } as MockQueryState<LoadedFollowupNoteStatus>,
}));

const actionsMock = vi.hoisted(() => ({
  loadMeetingFollowupDraft: vi.fn(),
  loadMeetingFollowupNoteStatus: vi.fn(),
  requestMeetingFollowupWording: vi.fn(),
  generateMeetingFollowupNote: vi.fn(),
  sendMeetingFollowup: vi.fn(),
}));

const cryptoHarness = vi.hoisted(() => ({
  counter: 1,
}));

const stubComponents = vi.hoisted(() => {
  const Modal = (props: Record<string, unknown>) => props;
  const ScrollView = (props: Record<string, unknown>) => props;
  const View = (props: Record<string, unknown>) => props;
  const Text = (props: Record<string, unknown>) => props;
  const TextInput = (props: Record<string, unknown>) => props;
  const ActivityIndicator = (props: Record<string, unknown>) => props;
  const Badge = (props: Record<string, unknown>) => props;
  const Banner = (props: Record<string, unknown>) => props;
  const Body = (props: Record<string, unknown>) => props;
  const CheckboxRow = (props: Record<string, unknown>) => props;
  const ChoiceChip = (props: Record<string, unknown>) => props;
  const LinkButton = (props: Record<string, unknown>) => props;
  const PrimaryButton = (props: Record<string, unknown>) => props;
  const SecondaryButton = (props: Record<string, unknown>) => props;
  const SectionHeading = (props: Record<string, unknown>) => props;
  const Title = (props: Record<string, unknown>) => props;
  return {
    Modal,
    ScrollView,
    View,
    Text,
    TextInput,
    ActivityIndicator,
    Badge,
    Banner,
    Body,
    CheckboxRow,
    ChoiceChip,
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
    useQueryClient: () => ({
      invalidateQueries: queryHarness.invalidateQueries,
      removeQueries: queryHarness.removeQueries,
    }),
    useQuery: (options: {
      queryKey: readonly unknown[];
      queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
      enabled?: boolean;
    }) => {
      const kind = options.queryKey[1];
      const record: RegisteredQuery = {
        queryKey: options.queryKey,
        queryFn: options.queryFn,
        enabled: options.enabled !== false,
      };
      if (kind === 'followup-note-status') {
        queryHarness.registeredNoteStatus = record;
        return queryHarness.noteStatusState;
      }
      queryHarness.registeredDraft = record;
      return queryHarness.draftState;
    },
  };
});

vi.mock('react-native', () => ({
  ActivityIndicator: stubComponents.ActivityIndicator,
  Modal: stubComponents.Modal,
  ScrollView: stubComponents.ScrollView,
  Text: stubComponents.Text,
  TextInput: stubComponents.TextInput,
  View: stubComponents.View,
}));

vi.mock('../src/platform/crypto.ts', () => ({
  deviceCrypto: {
    randomBytes: (length: number) => {
      const out = new Uint8Array(length);
      const seed = cryptoHarness.counter++;
      for (let i = 0; i < length; i += 1) {
        out[i] = (seed + i * 17) & 0xff;
      }
      return out;
    },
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
  CheckboxRow: stubComponents.CheckboxRow,
  ChoiceChip: stubComponents.ChoiceChip,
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
  loadMeetingFollowupDraft: (...args: unknown[]) =>
    actionsMock.loadMeetingFollowupDraft(...args),
  loadMeetingFollowupNoteStatus: (...args: unknown[]) =>
    actionsMock.loadMeetingFollowupNoteStatus(...args),
  requestMeetingFollowupWording: (...args: unknown[]) =>
    actionsMock.requestMeetingFollowupWording(...args),
  generateMeetingFollowupNote: (...args: unknown[]) =>
    actionsMock.generateMeetingFollowupNote(...args),
  sendMeetingFollowup: (...args: unknown[]) =>
    actionsMock.sendMeetingFollowup(...args),
}));

const { FollowupEmailModal } = await import(
  '../src/screens/meetings/FollowupEmailModal.tsx'
);

type ModalProps = Parameters<typeof FollowupEmailModal>[0];

const t = createTranslator('vi');
const MOBILE_ROOT = join(import.meta.dirname, '..');
const SERVER = 'https://api.example.test';
const OTHER_SERVER = 'https://other.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const RESULT_1 = '00000000-0000-4000-8000-000000000301';
const ITEM_1 = '00000000-0000-4000-8000-000000000401';
const BATCH_1 = '00000000-0000-4000-8000-000000000601';

const ORG_MEMBERS: readonly OrgMemberSummary[] = [
  { userId: USER_1, displayName: 'Minh An', email: 'an@example.com', role: 'owner' },
  { userId: USER_2, displayName: 'Thanh Bình', email: 'binh@example.com', role: 'member' },
];

function makeActionItem(overrides: Partial<MeetingActionItem> = {}): MeetingActionItem {
  return {
    id: ITEM_1,
    stage: 'published',
    status: 'suggested',
    title: 'Gửi hợp đồng bản cuối cho khách hàng',
    who: 'Minh An',
    whoUserId: USER_1,
    when: 'thứ Sáu',
    whenDate: '2026-12-25',
    transcriptSeconds: 90,
    flags: [],
    tainted: false,
    taskId: null,
    positions: [],
    clean: true,
    suggestion: null,
    ...overrides,
  };
}

function makeResults(overrides: Partial<MeetingResults> = {}): MeetingResults {
  return {
    meetingId: MEETING_1,
    isRecorder: true,
    draft: null,
    published: {
      id: RESULT_1,
      feature: 'manual',
      stage: 'published',
      summary: 'Chốt kế hoạch triển khai quý 4 với khách hàng.',
      decisions: ['Thống nhất ký hợp đồng trước 25/12/2026.'],
      tainted: false,
    },
    items: [makeActionItem()],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
    ...overrides,
  };
}

function makeDraft(overrides: Partial<MeetingFollowupDraft> = {}): MeetingFollowupDraft {
  return {
    meetingId: MEETING_1,
    lang: 'vi',
    org: 'Công ty Minh An',
    stage: 'published',
    hasPublished: true,
    hasDraft: false,
    availableVersions: ['en'],
    factsKey: 'facts-key-v1',
    facts: {
      summary: 'Chốt tiến độ giao hàng tháng 12.',
      decisions: ['Áp dụng gói tiêu chuẩn'],
      items: [{ title: 'Gửi hợp đồng bản cuối', who: 'Minh An', when: '25/12/2026' }],
    },
    words: {
      subject: 'Tóm tắt cuộc họp 18/12/2026',
      greeting: 'Xin chào,',
      lead: 'Cảm ơn bạn đã dành thời gian cho cuộc họp.',
      closing: 'Nếu có điều gì chưa đúng, bạn hãy báo lại.',
    },
    recipients: [
      {
        kind: 'party',
        id: USER_2,
        name: 'Anh Nam',
        email: 'nam@example.org',
        alreadySent: false,
      },
      {
        kind: 'attendee',
        id: USER_1,
        name: 'Chị Lan',
        email: 'lan@example.com',
        alreadySent: true,
      },
    ],
    sendsLeft: 3,
    ...overrides,
  };
}

function makeNoteStatus(
  overrides: Partial<LoadedFollowupNoteStatus> = {},
): LoadedFollowupNoteStatus {
  return {
    status: {
      meetingId: MEETING_1,
      enabled: true,
      reason: null,
    },
    estimate: {
      inputTokens: 400,
      outputTokens: 180,
      cost: '95',
    },
    ...overrides,
  };
}

function makeQueryError(
  reason: MeetingActionFailureReason,
  extra: { code?: string | null; retryAfterSeconds?: number | null; epoch?: number; scope?: string } = {},
): MockQueryError {
  return Object.assign(new Error(reason), {
    reason,
    code: extra.code ?? null,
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
    meetingTitle: 'Họp chốt hợp đồng Q4',
    heldAtLabel: '18/12/2026 09:00',
    results: makeResults(),
    orgMembers: ORG_MEMBERS,
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'owner',
    isRecorder: true,
    locale: 'vi',
    aiEnabled: true,
    isReadOnly: false,
    accessRevoked: false,
    sharePort: makeSharePort(),
    onClose: vi.fn(),
    onSent: vi.fn(),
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

function findTextInputByA11yLabel(
  node: ReactNode,
  label: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.TextInput).find(
    (el) => el.props['accessibilityLabel'] === label,
  );
}

function findBodyTexts(node: ReactNode): string[] {
  return findElementsByType(node, stubComponents.Body)
    .map((el) => el.props['children'])
    .filter((child): child is string => typeof child === 'string');
}

function findDangerBannerTexts(node: ReactNode): string[] {
  const banners = findElementsByType(node, stubComponents.Banner).filter(
    (el) => el.props['tone'] === 'danger',
  );
  const texts: string[] = [];
  for (const banner of banners) {
    texts.push(...findBodyTexts(banner));
  }
  return texts;
}

function pressElement(el: ReactElement<Record<string, unknown>> | undefined): void {
  if (!el) {
    throw new Error('Expected interactive element to be present');
  }
  const onPress = el.props['onPress'];
  if (typeof onPress !== 'function') {
    throw new Error('Expected element to have an onPress function');
  }
  (onPress as () => void)();
}

function toggleCheckbox(el: ReactElement<Record<string, unknown>> | undefined): void {
  if (!el) {
    throw new Error('Expected CheckboxRow to be present');
  }
  const onToggle = el.props['onToggle'];
  if (typeof onToggle !== 'function') {
    throw new Error('Expected CheckboxRow to have an onToggle function');
  }
  (onToggle as () => void)();
}

function changeText(el: ReactElement<Record<string, unknown>> | undefined, text: string): void {
  if (!el) {
    throw new Error('Expected TextInput to be present');
  }
  const onChangeText = el.props['onChangeText'];
  if (typeof onChangeText !== 'function') {
    throw new Error('Expected TextInput to have an onChangeText function');
  }
  (onChangeText as (next: string) => void)(text);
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
    const tree = FollowupEmailModal(props);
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
      throw new Error('FollowupEmailModal exceeded render convergence limit');
    }
    return tree;
  }

  function flushDirty(): ReactNode {
    if (!latestProps) {
      throw new Error('Cannot flush before initial render');
    }
    let safety = 0;
    while (hookDriver.dirty && safety < 25) {
      safety += 1;
      renderOnce(latestProps);
    }
    return latestTree;
  }

  async function settle(): Promise<ReactNode> {
    for (let round = 0; round < 10; round += 1) {
      for (let tick = 0; tick < 20; tick += 1) {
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
  queryHarness.invalidateQueries.mockReset();
  queryHarness.removeQueries.mockReset();
  queryHarness.registeredDraft = null;
  queryHarness.registeredNoteStatus = null;
  queryHarness.draftState = {
    data: makeDraft(),
    isPending: false,
    isFetching: false,
    error: null,
    refetch: vi.fn(async () => ({
      isSuccess: true,
      data: queryHarness.draftState.data,
      error: null,
    })),
  };
  queryHarness.noteStatusState = {
    data: makeNoteStatus(),
    isPending: false,
    isFetching: false,
    error: null,
    refetch: vi.fn(async () => ({
      isSuccess: true,
      data: queryHarness.noteStatusState.data,
      error: null,
    })),
  };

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

  actionsMock.loadMeetingFollowupDraft.mockReset();
  actionsMock.loadMeetingFollowupNoteStatus.mockReset();
  actionsMock.requestMeetingFollowupWording.mockReset();
  actionsMock.generateMeetingFollowupNote.mockReset();
  actionsMock.sendMeetingFollowup.mockReset();
}

describe('FollowupEmailModal hardening (#10352)', () => {
  beforeEach(() => {
    resetHarness();
  });

  afterEach(() => {
    resetHarness();
  });

  it('enforces strict user binding (fails closed on transient boundUserId() === null) across queries, draft hydration, Vy calls, and email send', async () => {
    // 1) Transient unbound session while userId === USER_1 -> queries disabled, queryFn rejects without RPC, no draft hydration
    runtimeHarness.boundUserId = null;
    const driver = createModalDriver();
    driver.render(makeProps({ userId: USER_1 }));

    expect(queryHarness.registeredDraft?.enabled).toBe(false);
    expect(queryHarness.registeredNoteStatus?.enabled).toBe(false);
    expect(findTextInputByA11yLabel(driver.tree(), t('meetings.detail.followup.subjectLabel'))).toBeUndefined();

    await expect(
      queryHarness.registeredDraft?.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('stale-session');
    await expect(
      queryHarness.registeredNoteStatus?.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('stale-session');
    expect(actionsMock.loadMeetingFollowupDraft).not.toHaveBeenCalled();
    expect(actionsMock.loadMeetingFollowupNoteStatus).not.toHaveBeenCalled();

    // 2) userId === null && boundUserId === null still disables authenticated online queries (requires non-null bound === userId)
    driver.unmount();
    resetHarness();
    runtimeHarness.boundUserId = null;
    const nullUserDriver = createModalDriver();
    nullUserDriver.render(makeProps({ userId: null, isReadOnly: false }));
    expect(queryHarness.registeredDraft?.enabled).toBe(false);
    expect(queryHarness.registeredNoteStatus?.enabled).toBe(false);
    await expect(
      queryHarness.registeredDraft?.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('stale-session');

    // 3) Mid-flight boundUserId() === null during Vy wording and sendMeetingFollowup discards late response
    nullUserDriver.unmount();
    resetHarness();
    const onClose = vi.fn();
    const onSent = vi.fn();
    const wordingDeferred = createDeferred<{ ok: true; value: MeetingFollowupWording }>();
    actionsMock.requestMeetingFollowupWording.mockReturnValueOnce(wordingDeferred.promise);

    const activeDriver = createModalDriver();
    activeDriver.render(makeProps({ onClose, onSent }));
    expect(queryHarness.registeredDraft?.enabled).toBe(true);
    expect(queryHarness.registeredNoteStatus?.enabled).toBe(true);
    expect(
      findTextInputByA11yLabel(activeDriver.tree(), t('meetings.detail.followup.subjectLabel'))?.props['value'],
    ).toBe('Tóm tắt cuộc họp 18/12/2026');

    // Start Vy wording, then unbind session mid-flight
    pressElement(
      findButtonByLabel(
        activeDriver.tree(),
        stubComponents.SecondaryButton,
        t('meetings.detail.followup.wordingButton'),
      ),
    );
    activeDriver.flushDirty();
    expect(actionsMock.requestMeetingFollowupWording).toHaveBeenCalledTimes(1);

    runtimeHarness.boundUserId = null;
    runtimeHarness.emitSessionChange();
    activeDriver.flushDirty();
    expect(onClose).toHaveBeenCalledTimes(1);

    wordingDeferred.resolve({
      ok: true,
      value: { ai: 'used', words: { lead: 'Vy lead leaked', closing: 'Vy closing leaked' } },
    });
    await activeDriver.settle();
    expect(queryHarness.invalidateQueries).not.toHaveBeenCalled();

    // Reopen with USER_1 bound, start sendMeetingFollowup, then switch boundUserId to USER_2 mid-flight
    activeDriver.unmount();
    resetHarness();
    const onClose2 = vi.fn();
    const onSent2 = vi.fn();
    const sendDeferred = createDeferred<{ ok: true; value: MeetingFollowupSent }>();
    actionsMock.sendMeetingFollowup.mockReturnValueOnce(sendDeferred.promise);

    const sendDriver = createModalDriver();
    sendDriver.render(makeProps({ onClose: onClose2, onSent: onSent2 }));
    const sendBtn = findButtonByLabel(
      sendDriver.tree(),
      stubComponents.PrimaryButton,
      t('meetings.detail.followup.sendButton', { count: '1' }),
    );
    expect(sendBtn?.props['disabled']).toBe(false);
    pressElement(sendBtn);
    sendDriver.flushDirty();
    expect(actionsMock.sendMeetingFollowup).toHaveBeenCalledTimes(1);

    runtimeHarness.boundUserId = USER_2;
    runtimeHarness.emitSessionChange();
    sendDriver.flushDirty();
    expect(onClose2).toHaveBeenCalledTimes(1);

    sendDeferred.resolve({
      ok: true,
      value: { meetingId: MEETING_1, batchId: BATCH_1, queued: 1, suppressed: 0 },
    });
    await sendDriver.settle();
    expect(onSent2).not.toHaveBeenCalled();
    expect(queryHarness.invalidateQueries).not.toHaveBeenCalled();
  });

  it('immediately wipes sensitive customer recipients, subject, body, Vy drafts, feedback, and errors inside session.subscribe on tenant/user/epoch/sign-out changes', async () => {
    const scenarios: Array<{ name: string; mutate: () => void }> = [
      {
        name: 'transient unbound user',
        mutate: () => {
          runtimeHarness.boundUserId = null;
        },
      },
      {
        name: 'user switch',
        mutate: () => {
          runtimeHarness.boundUserId = USER_2;
        },
      },
      {
        name: 'sign-out',
        mutate: () => {
          runtimeHarness.sessionState = { status: 'signed-out', notice: null };
        },
      },
      {
        name: 'lock',
        mutate: () => {
          runtimeHarness.sessionState = { status: 'locked', serverUrl: SERVER };
        },
      },
      {
        name: 'org switch',
        mutate: () => {
          runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
        },
      },
      {
        name: 'server switch',
        mutate: () => {
          runtimeHarness.sessionState = {
            status: 'active',
            serverUrl: OTHER_SERVER,
            orgSlug: ORG_A,
          };
        },
      },
      {
        name: 'epoch bump',
        mutate: () => {
          runtimeHarness.epoch = 2;
        },
      },
    ];

    for (const scenario of scenarios) {
      resetHarness();
      actionsMock.requestMeetingFollowupWording.mockResolvedValueOnce({
        ok: true,
        value: {
          ai: 'used',
          words: {
            lead: 'Kính gửi Quý khách hàng nhạy cảm,',
            closing: 'Trân trọng cảm ơn Quý khách hàng.',
          },
        },
      });
      actionsMock.sendMeetingFollowup.mockResolvedValueOnce({
        ok: false,
        reason: 'rate-limited',
        retryAfterSeconds: 45,
      });

      const onClose = vi.fn();
      const sharePort = makeSharePort();
      const driver = createModalDriver();
      driver.render(makeProps({ onClose, sharePort }));

      // Edit subject, add external customer email, run Vy wording, trigger fallback feedback, trigger send error
      changeText(
        findTextInputByA11yLabel(driver.tree(), t('meetings.detail.followup.subjectLabel')),
        'Bí mật hợp đồng 500 triệu',
      );
      changeText(
        findTextInputByA11yLabel(driver.tree(), t('meetings.detail.followup.addAddressLabel')),
        'khach-vip@secret.example',
      );
      driver.flushDirty();
      pressElement(
        findButtonByLabel(
          driver.tree(),
          stubComponents.SecondaryButton,
          t('meetings.detail.followup.addAddressButton'),
        ),
      );
      driver.flushDirty();

      // Confirm outsider so Send can run
      const outsiderBox = findElementsByType(driver.tree(), stubComponents.CheckboxRow).find(
        (el) =>
          el.props['label'] ===
          t('meetings.detail.followup.confirmOutsider', { email: 'khach-vip@secret.example' }),
      );
      toggleCheckbox(outsiderBox);
      driver.flushDirty();

      // Run Vy wording
      pressElement(
        findButtonByLabel(
          driver.tree(),
          stubComponents.SecondaryButton,
          t('meetings.detail.followup.wordingButton'),
        ),
      );
      await driver.settle();

      // Confirm Vy review checkbox so Send button enables, then trigger a send error banner
      const reviewedBox = findElementsByType(driver.tree(), stubComponents.CheckboxRow).find(
        (el) => el.props['label'] === t('meetings.detail.followup.vyTaintedConfirm'),
      );
      toggleCheckbox(reviewedBox);
      driver.flushDirty();

      pressElement(
        findButtonByLabel(
          driver.tree(),
          stubComponents.PrimaryButton,
          t('meetings.detail.followup.sendButton', { count: '2' }),
        ),
      );
      await driver.settle();

      // Trigger copy fallback feedback
      pressElement(
        findButtonByLabel(
          driver.tree(),
          stubComponents.SecondaryButton,
          t('meetings.detail.followup.copyButton'),
        ),
      );
      await driver.settle();

      expect(findDangerBannerTexts(driver.tree()), scenario.name).toContain(
        t('meetings.detail.error.rateLimitedWait', { seconds: '45' }),
      );
      expect(findBodyTexts(driver.tree()), scenario.name).toContain(
        t('meetings.detail.followup.copiedSuccess'),
      );

      // Benign notification must NOT wipe or close
      runtimeHarness.emitSessionChange();
      driver.flushDirty();
      expect(onClose, `${scenario.name} benign`).not.toHaveBeenCalled();

      // Trigger invalid session transition
      scenario.mutate();
      runtimeHarness.emitSessionChange();
      driver.flushDirty();

      expect(onClose, scenario.name).toHaveBeenCalledTimes(1);
      expect(queryHarness.removeQueries, scenario.name).toHaveBeenCalled();
      expect(findElementsByType(driver.tree(), stubComponents.TextInput), scenario.name).toHaveLength(0);
      expect(findDangerBannerTexts(driver.tree()), scenario.name).toEqual([]);
      expect(findBodyTexts(driver.tree()), scenario.name).not.toContain(
        t('meetings.detail.followup.copiedSuccess'),
      );
      expect(findElementsByType(driver.tree(), stubComponents.CheckboxRow), scenario.name).toHaveLength(0);
      // Verify sensitive customer fields and Vy drafts are erased from in-memory React state, not merely hidden
      const serializedState = JSON.stringify(hookDriver.states);
      expect(serializedState, `${scenario.name} subject erased`).not.toContain(
        'Bí mật hợp đồng 500 triệu',
      );
      expect(serializedState, `${scenario.name} recipient erased`).not.toContain(
        'khach-vip@secret.example',
      );
      expect(serializedState, `${scenario.name} Vy lead erased`).not.toContain(
        'Kính gửi Quý khách hàng nhạy cảm',
      );

      driver.unmount();
    }
  });

  it('prevents query error shadowing between draftQuery.error and noteStatusQuery.error with fatal-first precedence', () => {
    // 1) Non-fatal draftQuery.error (offline) MUST NOT mask fatal noteStatusQuery.error (auth)
    const onClose1 = vi.fn();
    const onScopeRevoked1 = vi.fn();
    const onMeetingNotFound1 = vi.fn();
    queryHarness.draftState.error = makeQueryError('offline', { epoch: 1 });
    queryHarness.noteStatusState.error = makeQueryError('auth', { epoch: 1 });

    const d1 = createModalDriver();
    d1.render(
      makeProps({
        onClose: onClose1,
        onScopeRevoked: onScopeRevoked1,
        onMeetingNotFound: onMeetingNotFound1,
      }),
    );
    expect(onClose1).toHaveBeenCalledTimes(1);
    expect(onScopeRevoked1).toHaveBeenCalledTimes(1);
    expect(onMeetingNotFound1).not.toHaveBeenCalled();
    d1.unmount();

    // 2) Non-fatal draftQuery.error (rate-limited) MUST NOT mask fatal noteStatusQuery.error (not-found)
    resetHarness();
    const onClose2 = vi.fn();
    const onScopeRevoked2 = vi.fn();
    const onMeetingNotFound2 = vi.fn();
    queryHarness.draftState.error = makeQueryError('rate-limited', {
      retryAfterSeconds: 20,
      epoch: 1,
    });
    queryHarness.noteStatusState.error = makeQueryError('not-found', { epoch: 1 });

    const d2 = createModalDriver();
    d2.render(
      makeProps({
        onClose: onClose2,
        onScopeRevoked: onScopeRevoked2,
        onMeetingNotFound: onMeetingNotFound2,
      }),
    );
    expect(onClose2).toHaveBeenCalledTimes(1);
    expect(onScopeRevoked2).not.toHaveBeenCalled();
    expect(onMeetingNotFound2).toHaveBeenCalledTimes(1);
    d2.unmount();

    // 3) Fatal-first precedence: module-disabled/auth beats not-found even when draftQuery.error is not-found
    resetHarness();
    const onClose3 = vi.fn();
    const onScopeRevoked3 = vi.fn();
    const onMeetingNotFound3 = vi.fn();
    queryHarness.draftState.error = makeQueryError('not-found', { epoch: 1 });
    queryHarness.noteStatusState.error = makeQueryError('module-disabled', { epoch: 1 });

    const d3 = createModalDriver();
    d3.render(
      makeProps({
        onClose: onClose3,
        onScopeRevoked: onScopeRevoked3,
        onMeetingNotFound: onMeetingNotFound3,
      }),
    );
    expect(onClose3).toHaveBeenCalledTimes(1);
    expect(onScopeRevoked3).toHaveBeenCalledTimes(1);
    expect(onMeetingNotFound3).not.toHaveBeenCalled();
    d3.unmount();

    // 4) Stale-epoch error is ignored and does not trigger revocation callbacks
    resetHarness();
    runtimeHarness.epoch = 2;
    const onClose4 = vi.fn();
    const onScopeRevoked4 = vi.fn();
    queryHarness.noteStatusState.error = makeQueryError('auth', { epoch: 1 });

    const d4 = createModalDriver();
    d4.render(makeProps({ onClose: onClose4, onScopeRevoked: onScopeRevoked4 }));
    expect(onClose4).not.toHaveBeenCalled();
    expect(onScopeRevoked4).not.toHaveBeenCalled();
    d4.unmount();
  });

  it('fences handleCopyFallback and handleShareFallback with synchronous lock, try/catch/finally, and close/epoch guards', async () => {
    const copyDeferred = createDeferred<boolean>();
    const shareDeferred = createDeferred<'shared' | 'dismissed' | 'unavailable'>();
    const copyText = vi
      .fn<SharePort['copyText']>()
      .mockReturnValueOnce(copyDeferred.promise)
      .mockRejectedValueOnce(new Error('native clipboard exploded'))
      .mockResolvedValueOnce(true);
    const shareText = vi
      .fn<SharePort['shareText']>()
      .mockReturnValueOnce(shareDeferred.promise)
      .mockRejectedValueOnce(new Error('native share sheet failed'));

    const sharePort = makeSharePort({ copyText, shareText });
    const driver = createModalDriver();
    const props = makeProps({ sharePort });
    driver.render(props);

    // 1) Synchronous double-tap on Copy + Share while Copy is pending -> only 1 copyText call, 0 shareText calls
    const copyBtn = findButtonByLabel(
      driver.tree(),
      stubComponents.SecondaryButton,
      t('meetings.detail.followup.copyButton'),
    );
    const shareBtn = findButtonByLabel(
      driver.tree(),
      stubComponents.SecondaryButton,
      t('meetings.detail.followup.shareButton'),
    );
    pressElement(copyBtn);
    pressElement(copyBtn);
    pressElement(shareBtn);
    driver.flushDirty();
    expect(copyText).toHaveBeenCalledTimes(1);
    expect(shareText).not.toHaveBeenCalled();

    copyDeferred.resolve(true);
    await driver.settle();
    expect(findBodyTexts(driver.tree())).toContain(t('meetings.detail.followup.copiedSuccess'));

    // 2) Copy native rejection is caught cleanly -> localized Vietnamese copyError, lock unlocked for retry
    pressElement(
      findButtonByLabel(
        driver.tree(),
        stubComponents.SecondaryButton,
        t('meetings.detail.followup.copiedButton'),
      ),
    );
    await driver.settle();
    expect(copyText).toHaveBeenCalledTimes(2);
    expect(findDangerBannerTexts(driver.tree())).toContain(t('meetings.detail.followup.copyError'));

    // Retry succeeds because finally unlocked fallbackBusyRef
    pressElement(
      findButtonByLabel(
        driver.tree(),
        stubComponents.SecondaryButton,
        t('meetings.detail.followup.copyButton'),
      ),
    );
    await driver.settle();
    expect(copyText).toHaveBeenCalledTimes(3);
    expect(findBodyTexts(driver.tree())).toContain(t('meetings.detail.followup.copiedSuccess'));

    // 3) Double-tap Share prevented, and closing modal mid-share drops late state update
    const shareBtn2 = findButtonByLabel(
      driver.tree(),
      stubComponents.SecondaryButton,
      t('meetings.detail.followup.shareButton'),
    );
    pressElement(shareBtn2);
    pressElement(shareBtn2);
    driver.flushDirty();
    expect(shareText).toHaveBeenCalledTimes(1);

    // Close modal before share sheet settles
    driver.render({ ...props, visible: false });
    shareDeferred.resolve('shared');
    await driver.settle();
    expect(findBodyTexts(driver.tree())).not.toContain(t('meetings.detail.followup.sharedSuccess'));

    // Reopen and verify Share native rejection is caught cleanly -> localized Vietnamese shareUnavailable
    driver.render({ ...props, visible: true });
    pressElement(
      findButtonByLabel(
        driver.tree(),
        stubComponents.SecondaryButton,
        t('meetings.detail.followup.shareButton'),
      ),
    );
    await driver.settle();
    expect(shareText).toHaveBeenCalledTimes(2);
    expect(findDangerBannerTexts(driver.tree())).toContain(
      t('meetings.detail.followup.shareUnavailable'),
    );
    driver.unmount();
  });

  it('invalidates noteStatusQueryKey (exact: true) when Vy wording/note settles and fences handleReloadDraft', async () => {
    const expectedNoteStatusKey = [
      'meetings',
      'followup-note-status',
      SERVER,
      ORG_A,
      USER_1,
      MEETING_1,
    ];

    // 1) handleAskVyWording settlement invalidates noteStatusQueryKey (exact: true)
    actionsMock.requestMeetingFollowupWording.mockResolvedValueOnce({
      ok: true,
      value: {
        ai: 'used',
        words: { lead: 'Đoạn mở đầu mới từ Vy.', closing: 'Lời kết mới từ Vy.' },
      },
    });
    const driver = createModalDriver();
    const props = makeProps();
    driver.render(props);

    pressElement(
      findButtonByLabel(
        driver.tree(),
        stubComponents.SecondaryButton,
        t('meetings.detail.followup.wordingButton'),
      ),
    );
    await driver.settle();
    expect(queryHarness.invalidateQueries).toHaveBeenCalledWith({
      queryKey: expectedNoteStatusKey,
      exact: true,
    });

    // 2) Switch to personal_note style and run handleGenerateVyNote -> invalidates noteStatusQueryKey (exact: true)
    queryHarness.invalidateQueries.mockClear();
    actionsMock.generateMeetingFollowupNote.mockResolvedValueOnce({
      ok: true,
      value: { ai: 'used', errorCode: null, note: 'Thư ngắn do Vy gợi ý.', dropped: 0 },
    });
    pressElement(
      findButtonByLabel(
        driver.tree(),
        stubComponents.ChoiceChip,
        t('meetings.detail.followup.stylePersonalNote'),
      ),
    );
    driver.flushDirty();
    pressElement(
      findButtonByLabel(
        driver.tree(),
        stubComponents.SecondaryButton,
        t('meetings.detail.followup.noteButton'),
      ),
    );
    await driver.settle();
    expect(queryHarness.invalidateQueries).toHaveBeenCalledWith({
      queryKey: expectedNoteStatusKey,
      exact: true,
    });

    // 3) Unmounting before Vy note settles skips noteStatusQueryKey invalidation
    queryHarness.invalidateQueries.mockClear();
    const noteDeferred = createDeferred<{ ok: true; value: MeetingFollowupNoteAnswer }>();
    actionsMock.generateMeetingFollowupNote.mockReturnValueOnce(noteDeferred.promise);
    pressElement(
      findButtonByLabel(
        driver.tree(),
        stubComponents.SecondaryButton,
        t('meetings.detail.followup.noteButton'),
      ),
    );
    driver.flushDirty();
    driver.unmount();
    noteDeferred.resolve({
      ok: true,
      value: { ai: 'used', errorCode: null, note: 'Late note after unmount', dropped: 0 },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(queryHarness.invalidateQueries).not.toHaveBeenCalled();

    // 4) handleReloadDraft: double-tap locked, recovers from rejection via try/finally, drops stale post-close result
    resetHarness();
    actionsMock.sendMeetingFollowup.mockResolvedValueOnce({
      ok: false,
      reason: 'followup-stale',
    });

    const reloadDeferred1 = createDeferred<{
      isSuccess: boolean;
      data?: MeetingFollowupDraft;
      error: Error | null;
    }>();
    const reloadDeferred2 = createDeferred<{
      isSuccess: boolean;
      data?: MeetingFollowupDraft;
      error: Error | null;
    }>();
    const refreshedDraft = makeDraft({
      factsKey: 'facts-key-v2',
      words: {
        subject: 'Tiêu đề bản nháp mới sau tải lại',
        greeting: 'Xin chào,',
        lead: 'Cảm ơn đã họp.',
        closing: 'Trân trọng,',
      },
    });
    queryHarness.draftState.refetch = vi
      .fn()
      .mockReturnValueOnce(reloadDeferred1.promise)
      .mockRejectedValueOnce(new Error('network hiccup'))
      .mockReturnValueOnce(reloadDeferred2.promise);

    const reloadDriver = createModalDriver();
    const reloadProps = makeProps();
    reloadDriver.render(reloadProps);

    // Trigger followup-stale so Reload button appears
    pressElement(
      findButtonByLabel(
        reloadDriver.tree(),
        stubComponents.PrimaryButton,
        t('meetings.detail.followup.sendButton', { count: '1' }),
      ),
    );
    await reloadDriver.settle();
    const reloadBtn = findButtonByLabel(
      reloadDriver.tree(),
      stubComponents.SecondaryButton,
      t('meetings.detail.followup.reloadButton'),
    );
    expect(reloadBtn).toBeDefined();

    // Synchronous double-tap -> only 1 refetch call
    pressElement(reloadBtn);
    pressElement(reloadBtn);
    reloadDriver.flushDirty();
    expect(queryHarness.draftState.refetch).toHaveBeenCalledTimes(1);

    // Epoch changes mid-reload -> stale result dropped (staleTitle stays until clean reload or session closes)
    runtimeHarness.epoch = 2;
    reloadDeferred1.resolve({ isSuccess: true, data: refreshedDraft, error: null });
    await reloadDriver.settle();
    expect(findBodyTexts(reloadDriver.tree())).toContain(t('meetings.detail.followup.staleTitle'));

    // Next tap throws rejection -> caught and lock released cleanly in finally
    pressElement(
      findButtonByLabel(
        reloadDriver.tree(),
        stubComponents.SecondaryButton,
        t('meetings.detail.followup.reloadButton'),
      ),
    );
    await reloadDriver.settle();
    expect(queryHarness.draftState.refetch).toHaveBeenCalledTimes(2);

    // Retry succeeds in current epoch -> clears staleRequired and rehydrates updated draft
    queryHarness.draftState.data = refreshedDraft;
    pressElement(
      findButtonByLabel(
        reloadDriver.tree(),
        stubComponents.SecondaryButton,
        t('meetings.detail.followup.reloadButton'),
      ),
    );
    reloadDriver.flushDirty();
    expect(queryHarness.draftState.refetch).toHaveBeenCalledTimes(3);
    reloadDeferred2.resolve({ isSuccess: true, data: refreshedDraft, error: null });
    await reloadDriver.settle();

    expect(findBodyTexts(reloadDriver.tree())).not.toContain(
      t('meetings.detail.followup.staleTitle'),
    );
    expect(
      findTextInputByA11yLabel(reloadDriver.tree(), t('meetings.detail.followup.subjectLabel'))
        ?.props['value'],
    ).toBe('Tiêu đề bản nháp mới sau tải lại');
    reloadDriver.unmount();
  });

  it('supports 100% AI-off manual editing, copy/share fallback, and human-approved send, and satisfies mobile static hygiene', async () => {
    const sentPayload: MeetingFollowupSent = {
      meetingId: MEETING_1,
      batchId: BATCH_1,
      queued: 1,
      suppressed: 0,
    };
    actionsMock.sendMeetingFollowup.mockResolvedValueOnce({ ok: true, value: sentPayload });
    const onSent = vi.fn();
    const onClose = vi.fn();
    const sharePort = makeSharePort();

    const driver = createModalDriver();
    driver.render(makeProps({ aiEnabled: false, onSent, onClose, sharePort }));

    expect(queryHarness.registeredDraft?.enabled).toBe(true);
    expect(queryHarness.registeredNoteStatus?.enabled).toBe(false);
    expect(findBodyTexts(driver.tree())).toContain(t('meetings.detail.followup.aiOffNote'));

    // Manual edit + copy fallback + human-approved send all work with AI off
    changeText(
      findTextInputByA11yLabel(driver.tree(), t('meetings.detail.followup.subjectLabel')),
      'Thư cảm ơn thủ công không cần AI',
    );
    driver.flushDirty();

    pressElement(
      findButtonByLabel(
        driver.tree(),
        stubComponents.SecondaryButton,
        t('meetings.detail.followup.copyButton'),
      ),
    );
    await driver.settle();
    expect(sharePort.copyText).toHaveBeenCalledTimes(1);

    pressElement(
      findButtonByLabel(
        driver.tree(),
        stubComponents.PrimaryButton,
        t('meetings.detail.followup.sendButton', { count: '1' }),
      ),
    );
    await driver.settle();
    expect(actionsMock.sendMeetingFollowup).toHaveBeenCalledTimes(1);
    expect(onSent).toHaveBeenCalledWith(sentPayload);
    expect(onClose).toHaveBeenCalledTimes(1);
    driver.unmount();

    // Static source hygiene assertions on FollowupEmailModal.tsx
    const modalSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/FollowupEmailModal.tsx'),
      'utf8',
    );
    expect(modalSrc.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    const forbiddenContractRef = ['@ludy', 'kernel-contract'].join('/');
    expect(modalSrc).not.toContain(forbiddenContractRef);
    expect(modalSrc).not.toMatch(/[\u2014\u2013]/);
    expect(modalSrc).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/);
    expect(modalSrc).toContain('session.subscribe');
    expect(modalSrc).toContain('refetchOnWindowFocus: false');
    expect(modalSrc).toContain('enabled: canQueryOnline');
    expect(modalSrc).toContain('enabled: canQueryOnline && aiEnabled');
    // Zero render-phase ref writes at component body 2-space indent
    expect(modalSrc).not.toMatch(/^\s{2}[a-zA-Z0-9_]+Ref\.current\s*=/m);
  });
});
