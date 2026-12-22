// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral and regression tests for Mobile MeetingRedactionModal Wave 107 hardening (#11590):
// 1. Strict render-time session/userId binding in isOpen and stale-scope/stale-epoch queryErrorText suppression.
// 2. Revocation query cache purge (exact redact-candidates + clearRevokedMeetingsQueries) before close/revoke
//    in both candidatesQuery.error effect and executeRedaction failure branch.
// 3. Hermes-safe display sanitization of speaker, timeText, excerpt segments, checkbox accessibilityLabel,
//    and candidate.mark via sanitizeHermesDisplayLine.
// 4. Finite positive retryAfterSeconds ceiling + 86_400 cap with safe fallback on NaN/Infinity/<= 0,
//    and explicit accessibilityRole="alert" + accessibilityLiveRegion="assertive" on danger Banner.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type {
  MeetingActionFailureReason,
  MeetingActionOutcome,
} from '../src/screens/meetings/actions.ts';
import {
  hasLoneSurrogate,
  hasStrippedDisplayChar,
} from '../src/screens/meetings/hermes-unicode.ts';
import type {
  MeetingRedactionCandidate,
  MeetingRedactionCandidates,
  MeetingTranscriptRedacted,
  PreparedRedactionGroup,
} from '../src/screens/meetings/model.ts';
import { REDACTION_MARK_BY_KIND, safeMeetingErrorKey } from '../src/screens/meetings/model.ts';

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

interface MockAlertButton {
  text?: string;
  style?: 'default' | 'cancel' | 'destructive';
  onPress?: () => void;
}

interface MockAlertOptions {
  cancelable?: boolean;
  onDismiss?: () => void;
}

interface AlertCall {
  title: string;
  message?: string;
  buttons?: readonly MockAlertButton[];
  options?: MockAlertOptions;
}

interface RegisteredQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
}

type MockQueryError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
  isStaleSession?: true;
  scope?: string;
  epoch?: number;
};

interface MockQueryState {
  data: MeetingRedactionCandidates | undefined;
  dataUpdatedAt: number;
  isPending: boolean;
  isFetching: boolean;
  error: MockQueryError | null;
  refetch: () => Promise<unknown>;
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
  callbacks: [] as MemoRecord[],
  callbackCursor: 0,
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
    evictMeeting: vi.fn(async (_params: unknown): Promise<void> => {}),
    clientFor: vi.fn((serverUrl: string) => ({ serverUrl })),
  };
});

const queryHarness = vi.hoisted(() => {
  const invalidateQueries = vi.fn(
    async (_opts?: { queryKey?: readonly unknown[]; exact?: boolean }): Promise<void> => {},
  );
  const cancelQueries = vi.fn(
    async (_opts?: { queryKey?: readonly unknown[]; exact?: boolean }): Promise<void> => {},
  );
  const removeQueries = vi.fn((_opts?: Record<string, unknown>): void => {});
  const refetch = vi.fn(async (): Promise<unknown> => ({ data: undefined }));
  const state: MockQueryState = {
    data: undefined,
    dataUpdatedAt: 0,
    isPending: false,
    isFetching: false,
    error: null,
    refetch: () => refetch(),
  };
  return {
    registered: null as RegisteredQuery | null,
    invalidateQueries,
    cancelQueries,
    removeQueries,
    refetch,
    client: {
      invalidateQueries,
      cancelQueries,
      removeQueries,
    },
    state,
  };
});

const alertHarness = vi.hoisted(() => {
  const calls: AlertCall[] = [];
  const alert = vi.fn(
    (
      title: string,
      message?: string,
      buttons?: readonly MockAlertButton[],
      options?: MockAlertOptions,
    ) => {
      calls.push({ title, message, buttons, options });
    },
  );
  return { calls, alert };
});

const actionsMock = vi.hoisted(() => ({
  loadMeetingRedactionCandidates: vi.fn<
    (...args: unknown[]) => Promise<MeetingActionOutcome<MeetingRedactionCandidates>>
  >(),
  redactMeetingDraft: vi.fn<
    (...args: unknown[]) => Promise<MeetingActionOutcome<MeetingTranscriptRedacted>>
  >(),
}));

const modelMock = vi.hoisted(() => ({
  clearRevokedMeetingsQueries: vi.fn<(...args: unknown[]) => void>(),
  invalidateMeetingQueriesAfterRedaction: vi.fn<(...args: unknown[]) => Promise<void>>(),
  preparedGroupsOverride: null as PreparedRedactionGroup[] | null,
}));

const stubComponents = vi.hoisted(() => {
  const ActivityIndicator = (_props: Record<string, unknown>): ReactNode => null;
  const Modal = (_props: Record<string, unknown>): ReactNode => null;
  const Pressable = (_props: Record<string, unknown>): ReactNode => null;
  const ScrollView = (_props: Record<string, unknown>): ReactNode => null;
  const Text = (_props: Record<string, unknown>): ReactNode => null;
  const View = (_props: Record<string, unknown>): ReactNode => null;
  const Badge = (_props: Record<string, unknown>): ReactNode => null;
  const Banner = (_props: Record<string, unknown>): ReactNode => null;
  const Body = (_props: Record<string, unknown>): ReactNode => null;
  const DangerButton = (_props: Record<string, unknown>): ReactNode => null;
  const LinkButton = (_props: Record<string, unknown>): ReactNode => null;
  const SecondaryButton = (_props: Record<string, unknown>): ReactNode => null;
  const Title = (_props: Record<string, unknown>): ReactNode => null;
  return {
    ActivityIndicator,
    Modal,
    Pressable,
    ScrollView,
    Text,
    View,
    Badge,
    Banner,
    Body,
    DangerButton,
    LinkButton,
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
    useCallback: (<T extends (...args: never[]) => unknown>(
      fn: T,
      deps: readonly unknown[] | undefined,
    ) => {
      const idx = hookDriver.callbackCursor++;
      const existing = hookDriver.callbacks[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        hookDriver.callbacks[idx] = { deps, value: fn };
        return fn;
      }
      return existing.value as T;
    }) as unknown as typeof actual.useCallback,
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
    useQueryClient: () => queryHarness.client,
    useQuery: (options: {
      queryKey: readonly unknown[];
      queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
      enabled?: boolean;
    }) => {
      queryHarness.registered = {
        queryKey: options.queryKey,
        queryFn: options.queryFn,
        enabled: options.enabled !== false,
      };
      return queryHarness.state;
    },
  };
});

vi.mock('react-native', () => ({
  ActivityIndicator: stubComponents.ActivityIndicator,
  Alert: { alert: alertHarness.alert },
  Modal: stubComponents.Modal,
  Pressable: stubComponents.Pressable,
  ScrollView: stubComponents.ScrollView,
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
      evictMeeting: (params: unknown) => runtimeHarness.evictMeeting(params),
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
  DangerButton: stubComponents.DangerButton,
  LinkButton: stubComponents.LinkButton,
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
    warning: '#b45309',
    warningBg: '#fef3c7',
    danger: '#dc2626',
  }),
}));

vi.mock('../src/screens/meetings/actions.ts', () => ({
  loadMeetingRedactionCandidates: (...args: unknown[]) =>
    actionsMock.loadMeetingRedactionCandidates(...args),
  redactMeetingDraft: (...args: unknown[]) => actionsMock.redactMeetingDraft(...args),
}));

vi.mock('../src/screens/meetings/model.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/screens/meetings/model.ts')>();
  return {
    ...actual,
    buildPreparedRedactionGroups: (
      ...args: Parameters<typeof actual.buildPreparedRedactionGroups>
    ) => modelMock.preparedGroupsOverride ?? actual.buildPreparedRedactionGroups(...args),
    clearRevokedMeetingsQueries: (...args: unknown[]) =>
      modelMock.clearRevokedMeetingsQueries(...args),
    invalidateMeetingQueriesAfterRedaction: (...args: unknown[]) =>
      modelMock.invalidateMeetingQueriesAfterRedaction(...args),
  };
});

const { MeetingRedactionModal } = await import(
  '../src/screens/meetings/MeetingRedactionModal.tsx'
);

type ModalProps = Parameters<typeof MeetingRedactionModal>[0];

const t = createTranslator('vi');
const SERVER_A = 'https://api.example.test';
const SERVER_B = 'https://other.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const SEGMENT_1 = '00000000-0000-4000-8000-000000000301';
const MOBILE_ROOT = join(import.meta.dirname, '..');

function makeCandidate(
  overrides: Partial<MeetingRedactionCandidate> = {},
): MeetingRedactionCandidate {
  return {
    surface: 'transcript_segment.text',
    targetId: SEGMENT_1,
    decisionIndex: null,
    kind: 'phone',
    startPos: 8,
    endPos: 18,
    matchText: '0901234567',
    mark: REDACTION_MARK_BY_KIND.phone,
    version: '2026-12-19T10:00:00.000000Z',
    startSeconds: 42,
    ...overrides,
  };
}

function makeCandidatesData(
  candidates: MeetingRedactionCandidate[] = [makeCandidate()],
): MeetingRedactionCandidates {
  return {
    meetingId: MEETING_1,
    titleEditable: true,
    candidates,
    truncated: false,
  };
}

function makeProps(overrides: Partial<ModalProps> = {}): ModalProps {
  return {
    visible: true,
    meetingId: MEETING_1,
    canRedact: true,
    hasPublishedOnly: false,
    sources: {
      segments: [
        {
          id: SEGMENT_1,
          startSeconds: 42,
          endSeconds: 48,
          speakerLabel: 'Anh Nam',
          text: 'Gọi số 0901234567 ngay nhé',
          stage: 'draft',
          corrected: false,
          source: 'ludy',
        },
      ],
    },
    serverUrl: SERVER_A,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'member',
    isRecorder: true,
    isReadOnly: false,
    onClose: vi.fn(),
    onRedacted: vi.fn(async (): Promise<void> => {}),
    onReloadDraftSources: vi.fn(async (): Promise<void> => {}),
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

function modalElement(tree: ReactNode): ReactElement<Record<string, unknown>> {
  const found = findElementsByType(tree, stubComponents.Modal)[0];
  if (!found) throw new Error('Expected Modal element');
  return found;
}

function confirmButton(tree: ReactNode): ReactElement<Record<string, unknown>> {
  const found = findElementsByType(tree, stubComponents.DangerButton)[0];
  if (!found) throw new Error('Expected DangerButton');
  return found;
}

function dangerBanners(tree: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(tree, stubComponents.Banner).filter(
    (el) => el.props['tone'] === 'danger',
  );
}

function checkboxPressables(tree: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(tree, stubComponents.Pressable).filter(
    (el) => el.props['accessibilityRole'] === 'checkbox',
  );
}

function createModalDriver() {
  let latestProps: ModalProps | null = null;
  let tree: ReactNode = null;

  function runSinglePass(props: ModalProps): ReactNode {
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.callbackCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.pendingEffects = [];
    hookDriver.dirty = false;
    const output = MeetingRedactionModal(props);
    const toRun = hookDriver.pendingEffects.splice(0);
    for (const pending of toRun) {
      const prev = hookDriver.effects[pending.idx];
      if (prev && typeof prev.cleanup === 'function') {
        prev.cleanup();
      }
      const cleanup = pending.effect();
      hookDriver.effects[pending.idx] = { deps: pending.deps, cleanup };
    }
    return output;
  }

  function render(props: ModalProps): ReactNode {
    latestProps = props;
    let guard = 0;
    do {
      tree = runSinglePass(props);
      guard += 1;
      if (guard > 20) {
        throw new Error('Render loop exceeded 20 passes');
      }
    } while (hookDriver.dirty);
    return tree;
  }

  function rerender(overrides: Partial<ModalProps> = {}): ReactNode {
    if (!latestProps) throw new Error('Call render() first');
    return render({ ...latestProps, ...overrides });
  }

  function flush(): ReactNode {
    if (!latestProps) throw new Error('Call render() first');
    return render(latestProps);
  }

  function unmount(): void {
    for (let i = hookDriver.effects.length - 1; i >= 0; i -= 1) {
      const rec = hookDriver.effects[i];
      if (rec && typeof rec.cleanup === 'function') {
        rec.cleanup();
      }
    }
    hookDriver.effects = [];
    hookDriver.pendingEffects = [];
  }

  return { render, rerender, flush, unmount };
}

function resetHarnesses(): void {
  hookDriver.states = [];
  hookDriver.stateCursor = 0;
  hookDriver.refs = [];
  hookDriver.refCursor = 0;
  hookDriver.memos = [];
  hookDriver.memoCursor = 0;
  hookDriver.callbacks = [];
  hookDriver.callbackCursor = 0;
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
  runtimeHarness.evictMeeting.mockReset();
  runtimeHarness.evictMeeting.mockResolvedValue(undefined);
  runtimeHarness.clientFor.mockClear();

  queryHarness.registered = null;
  queryHarness.invalidateQueries.mockReset();
  queryHarness.invalidateQueries.mockResolvedValue(undefined);
  queryHarness.cancelQueries.mockReset();
  queryHarness.cancelQueries.mockResolvedValue(undefined);
  queryHarness.removeQueries.mockReset();
  queryHarness.refetch.mockReset();
  queryHarness.refetch.mockResolvedValue({ data: undefined });
  queryHarness.state.data = undefined;
  queryHarness.state.dataUpdatedAt = 0;
  queryHarness.state.isPending = false;
  queryHarness.state.isFetching = false;
  queryHarness.state.error = null;

  alertHarness.calls.length = 0;
  alertHarness.alert.mockReset();
  alertHarness.alert.mockImplementation(
    (
      title: string,
      message?: string,
      buttons?: readonly MockAlertButton[],
      options?: MockAlertOptions,
    ) => {
      alertHarness.calls.push({ title, message, buttons, options });
    },
  );

  actionsMock.loadMeetingRedactionCandidates.mockReset();
  actionsMock.loadMeetingRedactionCandidates.mockResolvedValue({
    ok: true,
    value: makeCandidatesData(),
  });
  actionsMock.redactMeetingDraft.mockReset();
  actionsMock.redactMeetingDraft.mockResolvedValue({
    ok: false,
    reason: 'refused',
  });

  modelMock.clearRevokedMeetingsQueries.mockReset();
  modelMock.invalidateMeetingQueriesAfterRedaction.mockReset();
  modelMock.invalidateMeetingQueriesAfterRedaction.mockResolvedValue(undefined);
  modelMock.preparedGroupsOverride = null;
}

async function flushMicrotasks(ticks = 30): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

describe('MeetingRedactionModal Wave 107 hardening (#11590)', () => {
  let driver: ReturnType<typeof createModalDriver>;

  beforeEach(() => {
    resetHarnesses();
    driver = createModalDriver();
  });

  afterEach(() => {
    driver.unmount();
  });

  it('gates isOpen strictly on live active writable tenant session and matching boundUserId on render', () => {
    const cases: Array<{
      label: string;
      sessionState: SessionState;
      boundUserId: string | null;
      userId: string | null;
      expectedOpen: boolean;
    }> = [
      {
        label: 'loading session',
        sessionState: { status: 'loading' },
        boundUserId: USER_1,
        userId: USER_1,
        expectedOpen: false,
      },
      {
        label: 'signed-out session',
        sessionState: { status: 'signed-out', notice: null },
        boundUserId: USER_1,
        userId: USER_1,
        expectedOpen: false,
      },
      {
        label: 'locked session',
        sessionState: { status: 'locked', serverUrl: SERVER_A },
        boundUserId: USER_1,
        userId: USER_1,
        expectedOpen: false,
      },
      {
        label: 'readOnly active session',
        sessionState: { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_A, readOnly: true },
        boundUserId: USER_1,
        userId: USER_1,
        expectedOpen: false,
      },
      {
        label: 'mismatched serverUrl',
        sessionState: { status: 'active', serverUrl: SERVER_B, orgSlug: ORG_A },
        boundUserId: USER_1,
        userId: USER_1,
        expectedOpen: false,
      },
      {
        label: 'mismatched orgSlug',
        sessionState: { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_B },
        boundUserId: USER_1,
        userId: USER_1,
        expectedOpen: false,
      },
      {
        label: 'null orgSlug on session',
        sessionState: { status: 'active', serverUrl: SERVER_A, orgSlug: null },
        boundUserId: USER_1,
        userId: USER_1,
        expectedOpen: false,
      },
      {
        label: 'unbound session (boundUserId null)',
        sessionState: { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_A },
        boundUserId: null,
        userId: USER_1,
        expectedOpen: false,
      },
      {
        label: 'mismatched boundUserId',
        sessionState: { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_A },
        boundUserId: USER_2,
        userId: USER_1,
        expectedOpen: false,
      },
      {
        label: 'blank userId prop',
        sessionState: { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_A },
        boundUserId: USER_1,
        userId: '   ',
        expectedOpen: false,
      },
      {
        label: 'matching active writable session and boundUserId',
        sessionState: { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_A },
        boundUserId: USER_1,
        userId: USER_1,
        expectedOpen: true,
      },
    ];

    for (const c of cases) {
      runtimeHarness.sessionState = c.sessionState;
      runtimeHarness.boundUserId = c.boundUserId;
      const tree = driver.render(makeProps({ userId: c.userId }));
      expect(modalElement(tree).props['visible'], c.label).toBe(c.expectedOpen);
      expect(queryHarness.registered?.enabled, c.label).toBe(c.expectedOpen);
    }
  });

  it('suppresses stale-scope and stale-epoch queryError banners while keeping matching-scope errors visible with alert a11y', () => {
    const currentScope = `${SERVER_A}:${ORG_A}:${USER_1}:${MEETING_1}`;
    const otherMeetingScope = `${SERVER_A}:${ORG_A}:${USER_1}:${MEETING_2}`;
    const otherOrgScope = `${SERVER_A}:${ORG_B}:${USER_1}:${MEETING_1}`;

    // 1. Mismatched meeting scope -> suppressed (no danger banner, no false empty banner, no revocation)
    queryHarness.state.error = Object.assign(new Error('module-disabled'), {
      reason: 'module-disabled' as const,
      retryAfterSeconds: null,
      scope: otherMeetingScope,
      epoch: 1,
    });
    const props = makeProps();
    let tree = driver.render(props);
    expect(dangerBanners(tree)).toHaveLength(0);
    expect(collectText(tree)).not.toContain(t('meetings.detail.redaction.empty'));
    expect(props.onScopeRevoked).not.toHaveBeenCalled();
    expect(modelMock.clearRevokedMeetingsQueries).not.toHaveBeenCalled();

    // 2. Mismatched org scope -> suppressed
    queryHarness.state.error = Object.assign(new Error('redaction-stale'), {
      reason: 'redaction-stale' as const,
      retryAfterSeconds: null,
      scope: otherOrgScope,
      epoch: 1,
    });
    tree = driver.flush();
    expect(dangerBanners(tree)).toHaveLength(0);
    expect(collectText(tree)).not.toContain(t('meetings.detail.redaction.empty'));

    // 3. Stale cache epoch -> suppressed
    runtimeHarness.epoch = 2;
    queryHarness.state.error = Object.assign(new Error('redaction-stale'), {
      reason: 'redaction-stale' as const,
      retryAfterSeconds: null,
      scope: currentScope,
      epoch: 1,
    });
    tree = driver.flush();
    expect(dangerBanners(tree)).toHaveLength(0);
    expect(collectText(tree)).not.toContain(t('meetings.detail.redaction.empty'));

    // 4. Matching scope and epoch, but live session switched tenant -> suppressed
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_B };
    queryHarness.state.error = Object.assign(new Error('redaction-stale'), {
      reason: 'redaction-stale' as const,
      retryAfterSeconds: null,
      scope: currentScope,
      epoch: 2,
    });
    tree = driver.flush();
    expect(dangerBanners(tree)).toHaveLength(0);

    // 5. Matching live session, scope, and epoch -> visible danger banner with explicit alert a11y
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_A };
    tree = driver.flush();
    const banners = dangerBanners(tree);
    expect(banners).toHaveLength(1);
    expect(banners[0]?.props['accessibilityRole']).toBe('alert');
    expect(banners[0]?.props['accessibilityLiveRegion']).toBe('assertive');
    expect(collectText(tree)).toContain(t(safeMeetingErrorKey('redaction-stale')));
  });

  it('purges exact redact-candidates query and revoked meetings queries before close/revoke on candidatesQuery.error', () => {
    const currentScope = `${SERVER_A}:${ORG_A}:${USER_1}:${MEETING_1}`;
    const expectedKey = ['meetings', 'redact-candidates', SERVER_A, ORG_A, USER_1, MEETING_1];

    for (const reason of ['module-disabled', 'auth'] as const) {
      resetHarnesses();
      driver = createModalDriver();

      const order: string[] = [];
      queryHarness.removeQueries.mockImplementation(() => {
        order.push('removeQueries');
      });
      modelMock.clearRevokedMeetingsQueries.mockImplementation(() => {
        order.push('clearRevokedMeetingsQueries');
      });
      const onClose = vi.fn(() => {
        order.push('onClose');
      });
      const onScopeRevoked = vi.fn(() => {
        order.push('onScopeRevoked');
      });

      queryHarness.state.error = Object.assign(new Error(reason), {
        reason,
        retryAfterSeconds: null,
        scope: currentScope,
        epoch: 1,
      });

      driver.render(makeProps({ onClose, onScopeRevoked }));

      expect(queryHarness.removeQueries).toHaveBeenCalledWith({
        queryKey: expectedKey,
        exact: true,
      });
      expect(modelMock.clearRevokedMeetingsQueries).toHaveBeenCalledWith(queryHarness.client, {
        serverUrl: SERVER_A,
        orgSlug: ORG_A,
      });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onScopeRevoked).toHaveBeenCalledTimes(1);
      expect(order).toEqual([
        'removeQueries',
        'clearRevokedMeetingsQueries',
        'onClose',
        'onScopeRevoked',
      ]);

      driver.unmount();
    }
  });

  it('purges exact redact-candidates query and revoked meetings queries before close/revoke on executeRedaction failure', async () => {
    const expectedKey = ['meetings', 'redact-candidates', SERVER_A, ORG_A, USER_1, MEETING_1];

    for (const reason of ['module-disabled', 'auth'] as const) {
      resetHarnesses();
      driver = createModalDriver();

      const order: string[] = [];
      queryHarness.removeQueries.mockImplementation(() => {
        order.push('removeQueries');
      });
      modelMock.clearRevokedMeetingsQueries.mockImplementation(() => {
        order.push('clearRevokedMeetingsQueries');
      });
      const onClose = vi.fn(() => {
        order.push('onClose');
      });
      const onScopeRevoked = vi.fn(() => {
        order.push('onScopeRevoked');
      });

      queryHarness.state.data = makeCandidatesData();
      queryHarness.state.dataUpdatedAt = 100;
      actionsMock.redactMeetingDraft.mockResolvedValueOnce({ ok: false, reason });

      const tree = driver.render(makeProps({ onClose, onScopeRevoked }));
      (confirmButton(tree).props['onPress'] as () => void)();
      alertHarness.calls[0]?.buttons?.find((b) => b.style === 'destructive')?.onPress?.();
      await flushMicrotasks();

      expect(queryHarness.removeQueries).toHaveBeenCalledWith({
        queryKey: expectedKey,
        exact: true,
      });
      expect(modelMock.clearRevokedMeetingsQueries).toHaveBeenCalledWith(queryHarness.client, {
        serverUrl: SERVER_A,
        orgSlug: ORG_A,
      });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onScopeRevoked).toHaveBeenCalledTimes(1);
      expect(order).toEqual([
        'removeQueries',
        'clearRevokedMeetingsQueries',
        'onClose',
        'onScopeRevoked',
      ]);

      driver.unmount();
    }
  });

  it('sanitizes speaker, timeText, excerpt segments, checkbox accessibilityLabel, and mark via sanitizeHermesDisplayLine', () => {
    const dirtySpeaker = `Anh\u202E Nam\uD800\u0007\uFE0F\u200B`;
    const dirtyMatch = `090\u202E123\uDC004567\uFE0F\u200B`;
    const dirtyBefore = `Go\u0323i\u202E sô\u0301\u0007\u200B `;
    const dirtyAfter = ` ngay\u2066 nhe\u0301\uD800\uFE0F`;
    const fullText = `${dirtyBefore}${dirtyMatch}${dirtyAfter}`;
    const startPos = Array.from(dirtyBefore).length + 1;
    const endPos = startPos + Array.from(dirtyMatch).length;
    const dirtyMark = `[ĐÃ CHE\u202E\u0007\uD800\uFE0F SĐT]`;

    const c1 = makeCandidate({
      startPos,
      endPos,
      matchText: dirtyMatch,
      mark: dirtyMark,
      startSeconds: 65,
    });
    const c2 = makeCandidate({
      targetId: '00000000-0000-4000-8000-000000000302',
      startPos: 5,
      endPos: 15,
      matchText: '0912345678',
      mark: REDACTION_MARK_BY_KIND.phone,
      startSeconds: null,
    });

    queryHarness.state.data = makeCandidatesData([c1, c2]);
    queryHarness.state.dataUpdatedAt = 100;

    const tree = driver.render(
      makeProps({
        sources: {
          segments: [
            {
              id: SEGMENT_1,
              startSeconds: 65,
              endSeconds: 70,
              speakerLabel: dirtySpeaker,
              text: fullText,
              stage: 'draft',
              corrected: false,
              source: 'ludy',
            },
            {
              id: '00000000-0000-4000-8000-000000000302',
              startSeconds: 0,
              endSeconds: 5,
              speakerLabel: '\u202E\u200B\u0007',
              text: 'tel:0912345678,ok',
              stage: 'draft',
              corrected: false,
              source: 'ludy',
            },
          ],
        },
      }),
    );

    const checkboxes = checkboxPressables(tree);
    expect(checkboxes).toHaveLength(2);

    const a11yLabel = checkboxes[0]?.props['accessibilityLabel'];
    expect(typeof a11yLabel).toBe('string');
    expect(a11yLabel).toContain('0901234567');
    expect(hasStrippedDisplayChar(a11yLabel as string)).toBe(false);
    expect(hasLoneSurrogate(a11yLabel as string)).toBe(false);

    const allRenderedText = collectText(tree);
    for (const chunk of allRenderedText) {
      expect(hasStrippedDisplayChar(chunk), `stripped char in ${JSON.stringify(chunk)}`).toBe(
        false,
      );
      expect(hasLoneSurrogate(chunk), `lone surrogate in ${JSON.stringify(chunk)}`).toBe(false);
    }

    // Sanitized speaker + timestamp, NFC Vietnamese excerpt with preserved boundary spaces, and sanitized mark
    expect(
      allRenderedText.some((chunk) =>
        chunk.includes(
          t('meetings.detail.redaction.speakerAt', { speaker: 'Anh Nam', time: '01:05' }),
        ),
      ),
    ).toBe(true);
    expect(allRenderedText).toContain('Gọi số ');
    expect(allRenderedText).toContain('0901234567');
    expect(allRenderedText).toContain(' ngay nhé');
    expect(allRenderedText).toContain(
      `${t('meetings.detail.redaction.markPrefix')} [ĐÃ CHE SĐT]`,
    );

    // Adjacent punctuation without spaces does not gain spurious spaces
    expect(allRenderedText).toContain('tel:');
    expect(allRenderedText).toContain('0912345678');
    expect(allRenderedText).toContain(',ok');

    // Dirty timeText is also sanitized and invisible-only timeText collapses cleanly
    modelMock.preparedGroupsOverride = [
      {
        surface: 'transcript_segment.text',
        items: [
          {
            key: 'dirty-time-1',
            candidate: c1,
            speaker: dirtySpeaker,
            timeText: '01:05\u202E\u0007\uD800\uFE0F\u200B',
            excerpt: { before: dirtyBefore, match: dirtyMatch, after: dirtyAfter },
          },
          {
            key: 'dirty-time-2',
            candidate: c2,
            speaker: undefined,
            timeText: '\u202E\u0007\u200B',
            excerpt: { before: '', match: '0912345678', after: '' },
          },
        ],
      },
    ];
    const dirtyTimeTree = driver.rerender({ sources: {} });
    const dirtyTimeChunks = collectText(dirtyTimeTree);
    for (const chunk of dirtyTimeChunks) {
      expect(hasStrippedDisplayChar(chunk), `stripped char in ${JSON.stringify(chunk)}`).toBe(
        false,
      );
      expect(hasLoneSurrogate(chunk), `lone surrogate in ${JSON.stringify(chunk)}`).toBe(false);
    }
    expect(
      dirtyTimeChunks.some((chunk) =>
        chunk.includes(
          t('meetings.detail.redaction.speakerAt', { speaker: 'Anh Nam', time: '01:05' }),
        ),
      ),
    ).toBe(true);
  });

  it('clamps finite positive retryAfterSeconds to <= 86_400 with ceiling and falls back cleanly on NaN/Infinity/<= 0', async () => {
    const currentScope = `${SERVER_A}:${ORG_A}:${USER_1}:${MEETING_1}`;
    const fallbackText = t(safeMeetingErrorKey('rate-limited'));

    const cases: Array<{ retryAfterSeconds: number | null | undefined; expectedText: string }> = [
      {
        retryAfterSeconds: 12.1,
        expectedText: t('meetings.detail.error.rateLimitedWait', { seconds: '13' }),
      },
      {
        retryAfterSeconds: 0.2,
        expectedText: t('meetings.detail.error.rateLimitedWait', { seconds: '1' }),
      },
      {
        retryAfterSeconds: 999_999,
        expectedText: t('meetings.detail.error.rateLimitedWait', { seconds: '86400' }),
      },
      { retryAfterSeconds: Number.NaN, expectedText: fallbackText },
      { retryAfterSeconds: Number.POSITIVE_INFINITY, expectedText: fallbackText },
      { retryAfterSeconds: Number.NEGATIVE_INFINITY, expectedText: fallbackText },
      { retryAfterSeconds: 0, expectedText: fallbackText },
      { retryAfterSeconds: -10, expectedText: fallbackText },
      { retryAfterSeconds: null, expectedText: fallbackText },
      { retryAfterSeconds: undefined, expectedText: fallbackText },
    ];

    // Query error path
    driver.render(makeProps());
    for (const c of cases) {
      queryHarness.state.error = Object.assign(new Error('rate-limited'), {
        reason: 'rate-limited' as const,
        retryAfterSeconds: c.retryAfterSeconds ?? null,
        scope: currentScope,
        epoch: 1,
      });
      const tree = driver.flush();
      const banners = dangerBanners(tree);
      expect(banners).toHaveLength(1);
      expect(banners[0]?.props['accessibilityRole']).toBe('alert');
      expect(banners[0]?.props['accessibilityLiveRegion']).toBe('assertive');
      expect(collectText(tree)).toContain(c.expectedText);
    }

    // Submit error path (executeRedaction)
    queryHarness.state.error = null;
    queryHarness.state.data = makeCandidatesData();
    queryHarness.state.dataUpdatedAt = 100;
    let tree = driver.flush();

    for (const c of [
      {
        retryAfterSeconds: 120_000,
        expectedText: t('meetings.detail.error.rateLimitedWait', { seconds: '86400' }),
      },
      { retryAfterSeconds: Number.NaN, expectedText: fallbackText },
      { retryAfterSeconds: Number.POSITIVE_INFINITY, expectedText: fallbackText },
      { retryAfterSeconds: 0, expectedText: fallbackText },
    ]) {
      actionsMock.redactMeetingDraft.mockResolvedValueOnce({
        ok: false,
        reason: 'rate-limited',
        retryAfterSeconds: c.retryAfterSeconds,
      });
      (confirmButton(tree).props['onPress'] as () => void)();
      const latestAlert = alertHarness.calls[alertHarness.calls.length - 1];
      latestAlert?.buttons?.find((b) => b.style === 'destructive')?.onPress?.();
      await flushMicrotasks();
      tree = driver.flush();

      const banners = dangerBanners(tree);
      expect(banners).toHaveLength(1);
      expect(banners[0]?.props['accessibilityRole']).toBe('alert');
      expect(banners[0]?.props['accessibilityLiveRegion']).toBe('assertive');
      expect(collectText(tree)).toContain(c.expectedText);
    }
  });

  it('preserves Hermes-safe regex, SPDX, no-em-dash, and zero-contract-import invariants in MeetingRedactionModal.tsx', () => {
    const src = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingRedactionModal.tsx'),
      'utf8',
    );
    expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(src).not.toMatch(/[\u2013\u2014]/);
    expect(src).not.toContain('@ludy/kernel-contract');
    expect(src).not.toContain('\\p{');
    expect(src).not.toContain('\\P{');
    expect(src).not.toContain('(?<=');
    expect(src).not.toContain('(?<!');
    expect(src).toContain("from './hermes-unicode.ts'");
    expect(src).toContain('sanitizeHermesDisplayLine');
    expect(src).toContain('clearRevokedMeetingsQueries');
    expect(src).toContain('accessibilityRole="alert"');
    expect(src).toContain('accessibilityLiveRegion="assertive"');
  });
});
