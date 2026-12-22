// SPDX-License-Identifier: AGPL-3.0-only
// Hardening regression tests for Mobile FollowupEmailModal (#11480):
// 1. Strict fail-closed userId binding (matchesReadableTenant + matchesOnlineTenant + offline fallback).
// 2. Complete scoped React Query cache purge (both followup-draft prefix and followup-note-status exact)
//    across accessRevoked, session/epoch invalidation, scope switch, unmount, query errors, and Vy/send outcomes.
// 3. Hermes-safe Unicode hygiene via hermes-unicode.ts on facts/secondary facts, recipients, share title, and Vy hints.
// 4. Finite non-negative numeric guards for formatNumberForLocale, noteEstimate tokens, sendsLeft, and retryAfterSeconds.
// 5. Alert accessibility (accessibilityRole="alert" / accessibilityLiveRegion) across all error/stale/feedback Banners.
// 6. 100% AI-off manual flow and Hermes/SPDX/no-em-dash static hygiene.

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
  invalidateQueries: vi.fn(async () => undefined),
  cancelQueries: vi.fn(async () => undefined),
  removeQueries: vi.fn(),
}));

const queryHarness = vi.hoisted(() => ({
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
    useQueryClient: () => queryClientMock,
    useQuery: (options: { queryKey: readonly unknown[] }) => {
      const kind = options.queryKey[1];
      if (kind === 'followup-note-status') {
        return queryHarness.noteStatusState;
      }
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

const {
  FollowupEmailModal,
  buildFollowupDraftQueryPrefix,
  buildFollowupNoteStatusQueryKey,
  formatFollowupActionError,
  formatFollowupRecipientLabel,
  formatFollowupRetrySeconds,
  formatNumberForLocale,
  matchesOnlineTenant,
  matchesReadableTenant,
  normalizeFollowupSendsLeft,
  safeFollowupEstimateTokens,
  sanitizeFollowupShareTitle,
  sanitizeFollowupVyHint,
  sanitizeHermesMultilineText,
} = await import('../src/screens/meetings/FollowupEmailModal.tsx');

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
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const RESULT_1 = '00000000-0000-4000-8000-000000000301';
const ITEM_1 = '00000000-0000-4000-8000-000000000401';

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

function findBannersContainingText(
  node: ReactNode,
  needle: string,
): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.Banner).filter((banner) =>
    findBodyTexts(banner).some((txt) => txt.includes(needle)),
  );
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
  queryClientMock.invalidateQueries.mockReset();
  queryClientMock.cancelQueries.mockReset();
  queryClientMock.removeQueries.mockReset();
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

function expectBothFollowupQueriesPurged(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  meetingId: string,
) {
  const expectedDraftPrefix = buildFollowupDraftQueryPrefix(serverUrl, orgSlug, userId, meetingId);
  const expectedNoteKey = buildFollowupNoteStatusQueryKey(serverUrl, orgSlug, userId, meetingId);
  expect(queryClientMock.removeQueries).toHaveBeenCalledWith({
    queryKey: expectedDraftPrefix,
  });
  expect(queryClientMock.removeQueries).toHaveBeenCalledWith({
    queryKey: expectedNoteKey,
    exact: true,
  });
}

describe('FollowupEmailModal hardening (#11480)', () => {
  beforeEach(() => {
    resetHarness();
  });

  afterEach(() => {
    resetHarness();
  });

  describe('1. Strict fail-closed userId binding', () => {
    it('fails closed in matchesReadableTenant and matchesOnlineTenant when userId or bound is null/empty/mismatched', () => {
      const activeOnline: SessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
      const activeReadOnly: SessionState = {
        status: 'active',
        serverUrl: SERVER,
        orgSlug: ORG_A,
        readOnly: true,
      };
      const signedOut: SessionState = { status: 'signed-out', notice: null };

      // Fail closed on null/null, null/id, id/null, empty/whitespace
      expect(matchesReadableTenant(activeOnline, null, SERVER, ORG_A, null)).toBe(false);
      expect(matchesReadableTenant(activeReadOnly, null, SERVER, ORG_A, null)).toBe(false);
      expect(matchesReadableTenant(activeOnline, USER_1, SERVER, ORG_A, null)).toBe(false);
      expect(matchesReadableTenant(activeOnline, null, SERVER, ORG_A, USER_1)).toBe(false);
      expect(matchesReadableTenant(activeOnline, '   ', SERVER, ORG_A, '   ')).toBe(false);
      expect(matchesReadableTenant(activeOnline, USER_1, '', ORG_A, USER_1)).toBe(false);
      expect(matchesReadableTenant(activeOnline, USER_1, SERVER, '   ', USER_1)).toBe(false);
      expect(matchesReadableTenant(activeOnline, USER_2, SERVER, ORG_A, USER_1)).toBe(false);
      expect(matchesReadableTenant(signedOut, USER_1, SERVER, ORG_A, USER_1)).toBe(false);
      expect(matchesReadableTenant(activeOnline, USER_1, OTHER_SERVER, ORG_A, USER_1)).toBe(false);
      expect(matchesReadableTenant(activeOnline, USER_1, SERVER, ORG_B, USER_1)).toBe(false);

      // Matching bound === userId succeeds for readable (online or readOnly), and online requires !readOnly
      expect(matchesReadableTenant(activeOnline, USER_1, SERVER, ORG_A, USER_1)).toBe(true);
      expect(
        matchesReadableTenant(activeReadOnly, USER_1.toUpperCase(), SERVER, ORG_A, USER_1),
      ).toBe(true);
      expect(matchesOnlineTenant(activeOnline, USER_1, SERVER, ORG_A, USER_1)).toBe(true);
      expect(matchesOnlineTenant(activeReadOnly, USER_1, SERVER, ORG_A, USER_1)).toBe(false);
      expect(matchesOnlineTenant(activeOnline, null, SERVER, ORG_A, null)).toBe(false);
    });

    it('hides offline plain-text copy/share fallback when userId === null && boundUserId === null', () => {
      runtimeHarness.sessionState = {
        status: 'active',
        serverUrl: SERVER,
        orgSlug: ORG_A,
        readOnly: true,
      };
      runtimeHarness.boundUserId = null;

      const driver = createModalDriver();
      driver.render(makeProps({ userId: null, isReadOnly: true }));

      expect(
        findButtonByLabel(
          driver.tree(),
          stubComponents.SecondaryButton,
          t('meetings.detail.followup.copyButton'),
        ),
      ).toBeUndefined();
      expect(
        findButtonByLabel(
          driver.tree(),
          stubComponents.SecondaryButton,
          t('meetings.detail.followup.shareButton'),
        ),
      ).toBeUndefined();
      driver.unmount();
    });
  });

  describe('2. Complete scoped React Query cache purge', () => {
    it('purges both followup-draft and followup-note-status on accessRevoked, scope change (previous scope), and unmount', () => {
      const driver = createModalDriver();
      const propsA = makeProps({ meetingId: MEETING_1, orgSlug: ORG_A, userId: USER_1 });
      driver.render(propsA);
      expect(queryClientMock.removeQueries).not.toHaveBeenCalled();

      // Scope switch (MEETING_1 -> MEETING_2) purges previous scope (MEETING_1)
      const propsB = makeProps({ meetingId: MEETING_2, orgSlug: ORG_B, userId: USER_2 });
      driver.render(propsB);
      expectBothFollowupQueriesPurged(SERVER, ORG_A, USER_1, MEETING_1);

      // accessRevoked purges current scope (MEETING_2)
      queryClientMock.removeQueries.mockClear();
      driver.render({ ...propsB, accessRevoked: true });
      expectBothFollowupQueriesPurged(SERVER, ORG_B, USER_2, MEETING_2);

      // Unmount purges latest scope (MEETING_2)
      queryClientMock.removeQueries.mockClear();
      queryClientMock.cancelQueries.mockClear();
      driver.unmount();
      expectBothFollowupQueriesPurged(SERVER, ORG_B, USER_2, MEETING_2);
      expect(queryClientMock.cancelQueries).toHaveBeenCalledWith({
        queryKey: buildFollowupDraftQueryPrefix(SERVER, ORG_B, USER_2, MEETING_2),
      });
      expect(queryClientMock.cancelQueries).toHaveBeenCalledWith({
        queryKey: buildFollowupNoteStatusQueryKey(SERVER, ORG_B, USER_2, MEETING_2),
        exact: true,
      });
    });

    it('purges both queries (cancel + remove) on session.subscribe epoch bump and user switch', () => {
      const onClose = vi.fn();
      const driver = createModalDriver();
      driver.render(makeProps({ onClose }));
      queryClientMock.removeQueries.mockClear();
      queryClientMock.cancelQueries.mockClear();

      runtimeHarness.epoch = 2;
      runtimeHarness.emitSessionChange();
      driver.flushDirty();

      expect(onClose).toHaveBeenCalledTimes(1);
      expectBothFollowupQueriesPurged(SERVER, ORG_A, USER_1, MEETING_1);
      expect(queryClientMock.cancelQueries).toHaveBeenCalledWith({
        queryKey: buildFollowupDraftQueryPrefix(SERVER, ORG_A, USER_1, MEETING_1),
      });
      expect(queryClientMock.cancelQueries).toHaveBeenCalledWith({
        queryKey: buildFollowupNoteStatusQueryKey(SERVER, ORG_A, USER_1, MEETING_1),
        exact: true,
      });
      driver.unmount();
    });

    it('purges both queries on query-error revokedErr and notFoundErr paths', () => {
      // revokedErr path
      queryHarness.draftState.error = makeQueryError('auth', { epoch: 1 });
      const d1 = createModalDriver();
      const onScopeRevoked = vi.fn();
      d1.render(makeProps({ onScopeRevoked }));
      expect(onScopeRevoked).toHaveBeenCalledTimes(1);
      expectBothFollowupQueriesPurged(SERVER, ORG_A, USER_1, MEETING_1);
      d1.unmount();

      // notFoundErr path
      resetHarness();
      queryHarness.noteStatusState.error = makeQueryError('not-found', { epoch: 1 });
      const d2 = createModalDriver();
      const onMeetingNotFound = vi.fn();
      d2.render(makeProps({ onMeetingNotFound }));
      expect(onMeetingNotFound).toHaveBeenCalledTimes(1);
      expectBothFollowupQueriesPurged(SERVER, ORG_A, USER_1, MEETING_1);
      d2.unmount();
    });

    it('purges both queries on handleAskVyWording, handleGenerateVyNote, and handleSendEmail fatal outcomes', async () => {
      const reasons: Array<'module-disabled' | 'auth' | 'not-found'> = [
        'module-disabled',
        'auth',
        'not-found',
      ];

      for (const reason of reasons) {
        // 1) handleAskVyWording
        resetHarness();
        actionsMock.requestMeetingFollowupWording.mockResolvedValueOnce({ ok: false, reason });
        const dWording = createModalDriver();
        dWording.render(makeProps());
        queryClientMock.removeQueries.mockClear();
        pressElement(
          findButtonByLabel(
            dWording.tree(),
            stubComponents.SecondaryButton,
            t('meetings.detail.followup.wordingButton'),
          ),
        );
        await dWording.settle();
        expectBothFollowupQueriesPurged(SERVER, ORG_A, USER_1, MEETING_1);
        dWording.unmount();

        // 2) handleGenerateVyNote
        resetHarness();
        actionsMock.generateMeetingFollowupNote.mockResolvedValueOnce({ ok: false, reason });
        const dNote = createModalDriver();
        dNote.render(makeProps());
        pressElement(
          findButtonByLabel(
            dNote.tree(),
            stubComponents.ChoiceChip,
            t('meetings.detail.followup.stylePersonalNote'),
          ),
        );
        dNote.flushDirty();
        queryClientMock.removeQueries.mockClear();
        pressElement(
          findButtonByLabel(
            dNote.tree(),
            stubComponents.SecondaryButton,
            t('meetings.detail.followup.noteButton'),
          ),
        );
        await dNote.settle();
        expectBothFollowupQueriesPurged(SERVER, ORG_A, USER_1, MEETING_1);
        dNote.unmount();

        // 3) handleSendEmail
        resetHarness();
        actionsMock.sendMeetingFollowup.mockResolvedValueOnce({ ok: false, reason });
        const dSend = createModalDriver();
        dSend.render(makeProps());
        queryClientMock.removeQueries.mockClear();
        pressElement(
          findButtonByLabel(
            dSend.tree(),
            stubComponents.PrimaryButton,
            t('meetings.detail.followup.sendButton', { count: '1' }),
          ),
        );
        await dSend.settle();
        expectBothFollowupQueriesPurged(SERVER, ORG_A, USER_1, MEETING_1);
        dSend.unmount();
      }
    });
  });

  describe('3. Hermes-safe Unicode text hygiene', () => {
    it('sanitizes multiline text, Vy hints, share titles, and recipient labels without Hermes-unsafe regexes', () => {
      // Multiline preserves intentional line breaks while stripping BiDi, controls, invisible fillers, tags, and lone surrogates
      const dirtySummary =
        'Dòng\u202e 1\u200b\u0007\r\n\n\u3164\u2066Dòng 2\ud800\u{e0001} xong\udfff';
      expect(sanitizeHermesMultilineText(dirtySummary)).toBe('Dòng 1\n\nDòng 2 xong');
      expect(sanitizeHermesMultilineText('  \u200b\u202e\u3164\n\u2060  ')).toBe('');

      // Vy hint drops invisible-only hints to undefined
      expect(sanitizeFollowupVyHint('  \u200b\u202e\u3164\ufeff  ')).toBeUndefined();
      expect(sanitizeFollowupVyHint('Viết\u202e lịch sự\u200b hơn')).toBe('Viết lịch sự hơn');

      // Share title prefers sanitized subject, falls back to meetingTitle, or undefined if both invisible
      expect(sanitizeFollowupShareTitle('\u200b\u202e', 'Họp\u202e Q4\u0007')).toBe('Họp Q4');
      expect(sanitizeFollowupShareTitle('Chốt\u200b giá', 'Họp Q4')).toBe('Chốt giá');
      expect(sanitizeFollowupShareTitle('\u200b', '\u3164\u202e')).toBeUndefined();

      // Recipient label strips BiDi/controls and handles invisible-only names
      expect(formatFollowupRecipientLabel('Anh\u202e Nam\u200b', 'nam\u0007@example.org')).toBe(
        'Anh Nam (nam@example.org)',
      );
      expect(formatFollowupRecipientLabel('\u200b\u202e', 'nam@example.org')).toBe(
        'nam@example.org',
      );
    });

    it('sanitizes rendered facts, secondary facts, recipient labels, share title, and Vy hints inside the modal', async () => {
      queryHarness.draftState.data = makeDraft({
        facts: {
          summary: 'Tóm\u202e tắt\u200b\r\nDòng hai\u0007',
          decisions: ['\u202eChốt giá 100tr\u200b', '\u200b\u3164'],
          items: [
            {
              title: 'Gửi\u202e báo giá',
              who: 'Minh\u200b An',
              when: 'Thứ\u0007 Sáu',
            },
            { title: '\u200b\u202e', who: '\u3164', when: '' },
          ],
        },
        secondary: {
          lang: 'en',
          facts: {
            summary: 'English\u202e summary\u200b',
            decisions: ['\u202eApprove quote\u200b', '\u200b'],
            items: [
              { title: 'Send\u202e PDF', who: 'An\u200b', when: 'Fri\u0007' },
              { title: '\u200b', who: '', when: '' },
            ],
          },
        },
        recipients: [
          {
            kind: 'party',
            id: USER_2,
            name: 'Chị\u202e Hoa\u200b',
            email: 'hoa@example.org',
            alreadySent: false,
          },
        ],
        words: {
          subject: '\u200b\u202e\u3164',
          greeting: 'Xin chào,',
          lead: 'Cảm ơn bạn.',
          closing: 'Trân trọng,',
        },
      });

      const sharePort = makeSharePort();
      actionsMock.requestMeetingFollowupWording.mockResolvedValueOnce({
        ok: true,
        value: { ai: 'none', words: null },
      });
      actionsMock.generateMeetingFollowupNote.mockResolvedValueOnce({
        ok: true,
        value: { ai: 'none', errorCode: null, note: null, dropped: 0 },
      });

      const driver = createModalDriver();
      driver.render(
        makeProps({
          meetingTitle: 'Họp\u202e khách hàng\u200b',
          sharePort,
        }),
      );

      const bodies = findBodyTexts(driver.tree());
      expect(bodies).toContain('Tóm tắt\nDòng hai');
      expect(bodies).toContain('- Chốt giá 100tr');
      expect(bodies).toContain(
        `- Gửi báo giá, ${t('meetings.detail.followup.factsOwner')}: Minh An, ${t('meetings.detail.followup.factsDue')}: Thứ Sáu`,
      );
      expect(bodies).toContain('English summary');
      expect(bodies).toContain('- Approve quote');
      expect(bodies).toContain(
        `- Send PDF, ${t('meetings.detail.followup.factsOwner')}: An, ${t('meetings.detail.followup.factsDue')}: Fri`,
      );
      // Invisible-only decision/item entries must not produce bare "- " rows
      expect(bodies).not.toContain('- ');

      // Recipient label stripped of BiDi/invisible chars
      const checkboxes = findElementsByType(driver.tree(), stubComponents.CheckboxRow);
      expect(checkboxes.some((el) => el.props['label'] === 'Chị Hoa (hoa@example.org)')).toBe(true);

      // Share title falls back from invisible-only subject to sanitized meetingTitle
      pressElement(
        findButtonByLabel(
          driver.tree(),
          stubComponents.SecondaryButton,
          t('meetings.detail.followup.shareButton'),
        ),
      );
      await driver.settle();
      expect(sharePort.shareText).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Họp khách hàng' }),
      );

      // Invisible-only wording hint is sent as undefined
      changeText(
        findTextInputByA11yLabel(driver.tree(), t('meetings.detail.followup.hintLabel')),
        '  \u200b\u202e\u3164  ',
      );
      driver.flushDirty();
      pressElement(
        findButtonByLabel(
          driver.tree(),
          stubComponents.SecondaryButton,
          t('meetings.detail.followup.wordingButton'),
        ),
      );
      await driver.settle();
      expect(actionsMock.requestMeetingFollowupWording).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ hint: undefined }),
      );

      // Switch to personal_note and send a sanitized noteHint
      pressElement(
        findButtonByLabel(
          driver.tree(),
          stubComponents.ChoiceChip,
          t('meetings.detail.followup.stylePersonalNote'),
        ),
      );
      driver.flushDirty();
      changeText(
        findTextInputByA11yLabel(driver.tree(), t('meetings.detail.followup.hintLabel')),
        'Ngắn\u202e gọn\u200b',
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
      expect(actionsMock.generateMeetingFollowupNote).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ hint: 'Ngắn gọn' }),
      );
      driver.unmount();
    });
  });

  describe('4. Finite non-negative numeric guards', () => {
    it('guards formatNumberForLocale, safeFollowupEstimateTokens, normalizeFollowupSendsLeft, and formatFollowupRetrySeconds', () => {
      expect(formatNumberForLocale(Number.NaN, 'vi')).toBe('0');
      expect(formatNumberForLocale(Number.POSITIVE_INFINITY, 'vi')).toBe('0');
      expect(formatNumberForLocale(Number.NEGATIVE_INFINITY, 'en')).toBe('0');
      expect(formatNumberForLocale(-12, 'vi')).toBe('0');
      expect(formatNumberForLocale(-0, 'vi')).toBe('0');

      expect(safeFollowupEstimateTokens({ inputTokens: Number.NaN, outputTokens: 10 })).toBeNull();
      expect(
        safeFollowupEstimateTokens({ inputTokens: 10, outputTokens: Number.POSITIVE_INFINITY }),
      ).toBeNull();
      expect(safeFollowupEstimateTokens({ inputTokens: -1, outputTokens: 50 })).toBeNull();
      expect(safeFollowupEstimateTokens({ inputTokens: 50, outputTokens: -1 })).toBeNull();
      expect(
        safeFollowupEstimateTokens({ inputTokens: Number.MAX_VALUE, outputTokens: Number.MAX_VALUE }),
      ).toBeNull();
      expect(safeFollowupEstimateTokens({ inputTokens: 400.4, outputTokens: 180.4 })).toBe(580);

      expect(normalizeFollowupSendsLeft(Number.NaN)).toBe(0);
      expect(normalizeFollowupSendsLeft(Number.POSITIVE_INFINITY)).toBe(0);
      expect(normalizeFollowupSendsLeft(Number.NEGATIVE_INFINITY)).toBe(0);
      expect(normalizeFollowupSendsLeft(-3)).toBe(0);
      expect(normalizeFollowupSendsLeft(0)).toBe(0);
      expect(normalizeFollowupSendsLeft(0.9)).toBe(0);
      expect(normalizeFollowupSendsLeft(3)).toBe(3);

      expect(formatFollowupRetrySeconds(Number.NaN)).toBeNull();
      expect(formatFollowupRetrySeconds(Number.POSITIVE_INFINITY)).toBeNull();
      expect(formatFollowupRetrySeconds(-5)).toBeNull();
      expect(formatFollowupRetrySeconds(0)).toBeNull();
      expect(formatFollowupRetrySeconds(2.1)).toBe('3');
      expect(
        formatFollowupActionError({ reason: 'rate-limited', retryAfterSeconds: Number.NaN }),
      ).toBe(t('meetings.detail.error.rateLimited'));
      expect(
        formatFollowupActionError({
          reason: 'rate-limited',
          retryAfterSeconds: Number.POSITIVE_INFINITY,
        }),
      ).toBe(t('meetings.detail.error.rateLimited'));
      expect(formatFollowupActionError({ reason: 'rate-limited', retryAfterSeconds: 2.1 })).toBe(
        t('meetings.detail.error.rateLimitedWait', { seconds: '3' }),
      );
    });

    it('hides invalid noteEstimate tokens and fails closed on non-finite/negative draft.sendsLeft in the modal', () => {
      queryHarness.draftState.data = makeDraft({ sendsLeft: Number.NaN });
      queryHarness.noteStatusState.data = makeNoteStatus({
        estimate: {
          inputTokens: Number.POSITIVE_INFINITY,
          outputTokens: 120,
          cost: '95',
        },
      });

      const driver = createModalDriver();
      driver.render(makeProps());

      // Switch to personal_note to check noteEstimate rendering
      pressElement(
        findButtonByLabel(
          driver.tree(),
          stubComponents.ChoiceChip,
          t('meetings.detail.followup.stylePersonalNote'),
        ),
      );
      driver.flushDirty();

      const bodies = findBodyTexts(driver.tree());
      expect(bodies).toContain(t('meetings.detail.followup.limitReached'));
      expect(bodies.some((text) => text.includes('NaN') || text.includes('Infinity'))).toBe(false);

      // Send button is disabled because normalized sendsLeft is 0
      const sendBtn = findButtonByLabel(
        driver.tree(),
        stubComponents.PrimaryButton,
        t('meetings.detail.followup.sendButton', { count: '1' }),
      );
      expect(sendBtn?.props['disabled']).toBe(true);
      driver.unmount();
    });
  });

  describe('5. Alert accessibility semantics', () => {
    it('exposes accessibilityRole="alert" and assertive live region on error/stale/danger Banners, and polite summary on info feedback', async () => {
      // 1) draftQuery.error banner
      queryHarness.draftState.error = makeQueryError('rate-limited', {
        retryAfterSeconds: Number.POSITIVE_INFINITY,
        epoch: 1,
      });
      const dErr = createModalDriver();
      dErr.render(makeProps());
      const draftErrBanners = findBannersContainingText(
        dErr.tree(),
        t('meetings.detail.error.rateLimited'),
      );
      expect(draftErrBanners).toHaveLength(1);
      expect(draftErrBanners[0]?.props['accessibilityRole']).toBe('alert');
      expect(draftErrBanners[0]?.props['accessibilityLiveRegion']).toBe('assertive');
      dErr.unmount();

      // 2) wordingError, extraErrorText, staleRequired, sendError, fallbackFeedback (danger + info)
      resetHarness();
      actionsMock.requestMeetingFollowupWording.mockResolvedValueOnce({
        ok: false,
        reason: 'offline',
      });
      actionsMock.generateMeetingFollowupNote.mockResolvedValueOnce({
        ok: false,
        reason: 'offline',
      });
      actionsMock.sendMeetingFollowup.mockResolvedValueOnce({
        ok: false,
        reason: 'followup-stale',
      });
      const copyText = vi
        .fn<SharePort['copyText']>()
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true);
      const driver = createModalDriver();
      driver.render(makeProps({ sharePort: makeSharePort({ copyText }) }));

      // wordingError
      pressElement(
        findButtonByLabel(
          driver.tree(),
          stubComponents.SecondaryButton,
          t('meetings.detail.followup.wordingButton'),
        ),
      );
      await driver.settle();
      const wordingBanners = findBannersContainingText(
        driver.tree(),
        t('meetings.detail.offlineReadOnly'),
      );
      expect(wordingBanners.length).toBeGreaterThanOrEqual(1);
      expect(wordingBanners[0]?.props['accessibilityRole']).toBe('alert');
      expect(wordingBanners[0]?.props['accessibilityLiveRegion']).toBe('assertive');

      // extraErrorText (invalid email)
      changeText(
        findTextInputByA11yLabel(driver.tree(), t('meetings.detail.followup.addAddressLabel')),
        'not-an-email',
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
      const extraErrBanners = findBannersContainingText(
        driver.tree(),
        t('meetings.detail.followup.addressInvalid'),
      );
      expect(extraErrBanners).toHaveLength(1);
      expect(extraErrBanners[0]?.props['accessibilityRole']).toBe('alert');
      expect(extraErrBanners[0]?.props['accessibilityLiveRegion']).toBe('assertive');

      // staleRequired + sendError
      pressElement(
        findButtonByLabel(
          driver.tree(),
          stubComponents.PrimaryButton,
          t('meetings.detail.followup.sendButton', { count: '1' }),
        ),
      );
      await driver.settle();
      const staleBanners = findBannersContainingText(
        driver.tree(),
        t('meetings.detail.followup.staleTitle'),
      );
      expect(staleBanners).toHaveLength(1);
      expect(staleBanners[0]?.props['accessibilityRole']).toBe('alert');
      expect(staleBanners[0]?.props['accessibilityLiveRegion']).toBe('assertive');
      const sendErrBanners = findBannersContainingText(
        driver.tree(),
        t('meetings.detail.followup.error.stale'),
      );
      expect(sendErrBanners).toHaveLength(1);
      expect(sendErrBanners[0]?.props['accessibilityRole']).toBe('alert');
      expect(sendErrBanners[0]?.props['accessibilityLiveRegion']).toBe('assertive');

      // fallbackFeedback danger -> alert/assertive
      pressElement(
        findButtonByLabel(
          driver.tree(),
          stubComponents.SecondaryButton,
          t('meetings.detail.followup.copyButton'),
        ),
      );
      await driver.settle();
      const dangerFeedback = findBannersContainingText(
        driver.tree(),
        t('meetings.detail.followup.copyError'),
      );
      expect(dangerFeedback).toHaveLength(1);
      expect(dangerFeedback[0]?.props['accessibilityRole']).toBe('alert');
      expect(dangerFeedback[0]?.props['accessibilityLiveRegion']).toBe('assertive');

      // fallbackFeedback info -> summary/polite
      pressElement(
        findButtonByLabel(
          driver.tree(),
          stubComponents.SecondaryButton,
          t('meetings.detail.followup.copyButton'),
        ),
      );
      await driver.settle();
      const infoFeedback = findBannersContainingText(
        driver.tree(),
        t('meetings.detail.followup.copiedSuccess'),
      );
      expect(infoFeedback).toHaveLength(1);
      expect(infoFeedback[0]?.props['accessibilityRole']).toBe('summary');
      expect(infoFeedback[0]?.props['accessibilityLiveRegion']).toBe('polite');

      // noteError -> alert/assertive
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
      const noteErrBanners = findBannersContainingText(
        driver.tree(),
        t('meetings.detail.offlineReadOnly'),
      );
      expect(noteErrBanners.length).toBeGreaterThanOrEqual(1);
      expect(noteErrBanners[0]?.props['accessibilityRole']).toBe('alert');
      expect(noteErrBanners[0]?.props['accessibilityLiveRegion']).toBe('assertive');
      driver.unmount();
    });
  });

  describe('6. Hermes regex and static source hygiene', () => {
    it('keeps FollowupEmailModal.tsx free of Hermes-forbidden regex syntax, em dashes, and render-phase ref writes', () => {
      const modalSrc = readFileSync(
        join(MOBILE_ROOT, 'src/screens/meetings/FollowupEmailModal.tsx'),
        'utf8',
      );
      expect(modalSrc.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
      expect(modalSrc).not.toMatch(/[\u2014\u2013]/);
      expect(modalSrc).not.toContain(['@ludy', 'kernel-contract'].join('/'));
      expect(modalSrc).not.toMatch(/^\s{2}[a-zA-Z0-9_]+Ref\.current\s*=/m);
      // Hermes forbids Unicode property escapes and regex lookbehinds
      const forbiddenTokens = [
        ['\\', 'p{'].join(''),
        ['\\', 'P{'].join(''),
        ['(?', '<='].join(''),
        ['(?', '<!'].join(''),
      ];
      for (const token of forbiddenTokens) {
        expect(modalSrc).not.toContain(token);
      }
    });
  });
});
