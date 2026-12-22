// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral and regression tests for Mobile MeetingRedactionModal hardening (#10468, Refs #9695):
// 1. Strict user binding (bound !== null && userId !== null && bound === userId) and non-blank userId in isOpen.
// 2. Session teardown PII wipe (selected keys + tokens map) and React Query removal on sign-out, read-only flip,
//    org/user change, and cache epoch change.
// 3. Synchronous confirmAlertOpenRef lock (released on cancel, dismiss, and confirm), sequence/open-state fencing
//    around Alert.alert, and synchronous actingRef || submitting close guard.
// 4. Serialized handleRescan with actingRef/rescanningRef/isFetching locks, try/catch rejection safety,
//    requestSeqRef invalidation of open alerts, and disabled rescan buttons during submit/rescan.
// 5. Typed stale-session sentinel suppressing false red error banners, and resilient .catch() post-redaction
//    cleanup so callback/invalidation errors never trap already-redacted PII on screen.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { MeetingActionFailureReason, MeetingActionOutcome } from '../src/screens/meetings/actions.ts';
import type {
  MeetingRedactionCandidate,
  MeetingRedactionCandidates,
  MeetingTranscriptRedacted,
} from '../src/screens/meetings/model.ts';
import { REDACTION_MARK_BY_KIND } from '../src/screens/meetings/model.ts';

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
    emitSessionChange() {
      for (const listener of Array.from(listeners)) {
        listener();
      }
    },
  };
});

const queryHarness = vi.hoisted(() => {
  const invalidateQueries = vi.fn(
    async (_opts?: { queryKey?: readonly unknown[]; exact?: boolean }): Promise<void> => {},
  );
  const cancelQueries = vi.fn(
    async (_opts?: { queryKey?: readonly unknown[]; exact?: boolean }): Promise<void> => {},
  );
  const removeQueries = vi.fn(
    (_opts?: { queryKey?: readonly unknown[]; exact?: boolean }): void => {},
  );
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
  invalidateMeetingQueriesAfterRedaction: vi.fn<
    (...args: unknown[]) => Promise<void>
  >(),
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
  redactMeetingDraft: (...args: unknown[]) =>
    actionsMock.redactMeetingDraft(...args),
}));

vi.mock('../src/screens/meetings/model.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/screens/meetings/model.ts')>();
  return {
    ...actual,
    invalidateMeetingQueriesAfterRedaction: (...args: unknown[]) =>
      modelMock.invalidateMeetingQueriesAfterRedaction(...args),
  };
});

const { MeetingRedactionModal } = await import(
  '../src/screens/meetings/MeetingRedactionModal.tsx'
);

type ModalProps = Parameters<typeof MeetingRedactionModal>[0];

const t = createTranslator('vi');
const SERVER = 'https://api.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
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

function makeRedactedResult(
  overrides: Partial<MeetingTranscriptRedacted> = {},
): MeetingTranscriptRedacted {
  return {
    meetingId: MEETING_1,
    redactedCount: 1,
    countsByKind: {
      email: 0,
      phone: 1,
      national_id: 0,
      tax_code: 0,
      bank_account: 0,
    },
    droppedVyResults: 0,
    cancelledVyRuns: 0,
    droppedTranslations: 0,
    droppedQueuedMails: 0,
    droppedOwnNotes: 0,
    tasksKeepTitle: 0,
    taskIds: [],
    tasksOpenable: 0,
    ...overrides,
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
    serverUrl: SERVER,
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

function rescanButton(tree: ReactNode): ReactElement<Record<string, unknown>> {
  const rescanLabel = t('meetings.detail.redaction.rescan');
  const rescanningLabel = t('meetings.detail.redaction.rescanning');
  const found = findElementsByType(tree, stubComponents.SecondaryButton).find(
    (el) => el.props['label'] === rescanLabel || el.props['label'] === rescanningLabel,
  );
  if (!found) throw new Error('Expected rescan SecondaryButton');
  return found;
}

function reloadPromptButton(tree: ReactNode): ReactElement<Record<string, unknown>> | undefined {
  const label = t('meetings.detail.redaction.reloadPrompt');
  return findElementsByType(tree, stubComponents.SecondaryButton).find(
    (el) => el.props['label'] === label,
  );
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

function firstCheckbox(tree: ReactNode): ReactElement<Record<string, unknown>> {
  const found = checkboxPressables(tree)[0];
  if (!found) throw new Error('Expected at least one checkbox');
  return found;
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

  return { render, rerender, flush, unmount, currentTree: () => tree };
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
    serverUrl: SERVER,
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
    ok: true,
    value: makeRedactedResult(),
  });

  modelMock.invalidateMeetingQueriesAfterRedaction.mockReset();
  modelMock.invalidateMeetingQueriesAfterRedaction.mockResolvedValue(undefined);
}

async function flushMicrotasks(ticks = 30): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

describe('MeetingRedactionModal hardening (#10468)', () => {
  let driver: ReturnType<typeof createModalDriver>;

  beforeEach(() => {
    resetHarnesses();
    driver = createModalDriver();
  });

  afterEach(() => {
    driver.unmount();
  });

  it('fails closed on null/blank userId in isOpen and unbound/mismatched session for reads and writes', async () => {
    // Null userId keeps modal closed and audited query disabled
    let tree = driver.render(makeProps({ userId: null }));
    expect(modalElement(tree).props['visible']).toBe(false);
    expect(queryHarness.registered?.enabled).toBe(false);

    // Blank whitespace userId keeps modal closed and audited query disabled
    tree = driver.rerender({ userId: '   ' });
    expect(modalElement(tree).props['visible']).toBe(false);
    expect(queryHarness.registered?.enabled).toBe(false);

    // Valid userId with unbound session (boundUserId === null) stays closed, keeps query disabled, and fails closed on read and write
    runtimeHarness.boundUserId = null;
    queryHarness.state.data = makeCandidatesData();
    queryHarness.state.dataUpdatedAt = 100;
    tree = driver.rerender({ userId: USER_1 });
    expect(modalElement(tree).props['visible']).toBe(false);
    expect(queryHarness.registered?.enabled).toBe(false);

    let thrown: unknown = null;
    try {
      await queryHarness.registered?.queryFn({ signal: new AbortController().signal });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as MockQueryError).isStaleSession).toBe(true);
    expect(actionsMock.loadMeetingRedactionCandidates).not.toHaveBeenCalled();

    // Destructive confirm also fails closed when session is unbound
    const onConfirmPress = confirmButton(tree).props['onPress'] as () => void;
    onConfirmPress();
    expect(alertHarness.alert).not.toHaveBeenCalled();
    expect(actionsMock.redactMeetingDraft).not.toHaveBeenCalled();

    // Mismatched bound user fails closed even if alert was opened while bound
    runtimeHarness.boundUserId = USER_1;
    tree = driver.flush();
    (confirmButton(tree).props['onPress'] as () => void)();
    expect(alertHarness.alert).toHaveBeenCalledTimes(1);

    runtimeHarness.boundUserId = USER_2;
    const destructive = alertHarness.calls[0]?.buttons?.find((b) => b.style === 'destructive');
    destructive?.onPress?.();
    await flushMicrotasks();
    expect(actionsMock.redactMeetingDraft).not.toHaveBeenCalled();
  });

  it('wipes in-memory PII selection and removes cached redact-candidates on session teardown', () => {
    const c1 = makeCandidate({ startPos: 8, endPos: 18, matchText: '0901234567' });
    const c2 = makeCandidate({
      startPos: 25,
      endPos: 35,
      matchText: '0912345678',
      version: '2026-12-19T10:01:00.000000Z',
    });
    queryHarness.state.data = makeCandidatesData([c1, c2]);
    queryHarness.state.dataUpdatedAt = 100;

    const props = makeProps();
    let tree = driver.render(props);
    expect(checkboxPressables(tree)).toHaveLength(2);
    expect(
      collectText(tree).some((line) =>
        line.includes(t('meetings.detail.redaction.selectedCount', { selected: '2', total: '2' })),
      ),
    ).toBe(true);

    const expectedKey = ['meetings', 'redact-candidates', SERVER, ORG_A, USER_1, MEETING_1];

    // Uncheck the first candidate before teardown so we also verify the tokens map is wiped
    (firstCheckbox(tree).props['onPress'] as () => void)();
    tree = driver.flush();
    expect(
      collectText(tree).some((line) =>
        line.includes(t('meetings.detail.redaction.selectedCount', { selected: '1', total: '2' })),
      ),
    ).toBe(true);

    // 1. Read-only flip wipes selection (selected + tokens) + removes cached candidates + closes
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: ORG_A,
      readOnly: true,
    };
    runtimeHarness.emitSessionChange();
    tree = driver.flush();

    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: expectedKey,
      exact: true,
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(
      collectText(tree).some((line) =>
        line.includes(t('meetings.detail.redaction.selectedCount', { selected: '0', total: '2' })),
      ),
    ).toBe(true);

    // Restore session and re-open: both candidates default back to selected because tokens map was wiped
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    tree = driver.rerender({ visible: false });
    queryHarness.removeQueries.mockClear();
    (props.onClose as ReturnType<typeof vi.fn>).mockClear();
    tree = driver.rerender({ visible: true });
    expect(
      collectText(tree).some((line) =>
        line.includes(t('meetings.detail.redaction.selectedCount', { selected: '2', total: '2' })),
      ),
    ).toBe(true);

    // 2. Epoch bump triggers teardown wipe
    runtimeHarness.epoch += 1;
    runtimeHarness.emitSessionChange();
    tree = driver.flush();
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: expectedKey,
      exact: true,
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);

    // 3. Unbound userId (bound === null) triggers teardown wipe (no fail-open)
    queryHarness.removeQueries.mockClear();
    (props.onClose as ReturnType<typeof vi.fn>).mockClear();
    runtimeHarness.boundUserId = null;
    runtimeHarness.emitSessionChange();
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: expectedKey,
      exact: true,
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);

    // 4. Org switch triggers teardown wipe
    queryHarness.removeQueries.mockClear();
    (props.onClose as ReturnType<typeof vi.fn>).mockClear();
    runtimeHarness.boundUserId = USER_1;
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    runtimeHarness.emitSessionChange();
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: expectedKey,
      exact: true,
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);

    // 5. Sign-out triggers teardown wipe
    queryHarness.removeQueries.mockClear();
    (props.onClose as ReturnType<typeof vi.fn>).mockClear();
    runtimeHarness.sessionState = { status: 'signed-out', notice: null };
    runtimeHarness.emitSessionChange();
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: expectedKey,
      exact: true,
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('prevents stacked confirmation alerts, releases lock on cancel/dismiss, fences stale alerts, and blocks close synchronously while submitting', async () => {
    const c1 = makeCandidate();
    queryHarness.state.data = makeCandidatesData([c1]);
    queryHarness.state.dataUpdatedAt = 100;

    const props = makeProps();
    let tree = driver.render(props);

    // Rapid double-tap on Confirm only opens one Alert.alert dialog
    const pressConfirm = confirmButton(tree).props['onPress'] as () => void;
    pressConfirm();
    pressConfirm();
    expect(alertHarness.alert).toHaveBeenCalledTimes(1);

    // Cancel releases lock so Confirm can open a second dialog
    const firstAlert = alertHarness.calls[0];
    firstAlert?.buttons?.find((b) => b.style === 'cancel')?.onPress?.();
    pressConfirm();
    expect(alertHarness.alert).toHaveBeenCalledTimes(2);

    // Android onDismiss also releases lock
    const secondAlert = alertHarness.calls[1];
    secondAlert?.options?.onDismiss?.();
    pressConfirm();
    expect(alertHarness.alert).toHaveBeenCalledTimes(3);

    // Closing modal via handleRequestClose invalidates the open 3rd alert and resets alert lock
    const thirdAlert = alertHarness.calls[2];
    const requestClose = modalElement(tree).props['onRequestClose'] as () => void;
    requestClose();
    expect(props.onClose).toHaveBeenCalledTimes(1);

    // Pressing destructive action on the stale 3rd alert does NOT execute redaction
    thirdAlert?.buttons?.find((b) => b.style === 'destructive')?.onPress?.();
    await flushMicrotasks();
    expect(actionsMock.redactMeetingDraft).not.toHaveBeenCalled();

    // Reopening after close allows a fresh alert, and late onDismiss from stale alert 3 cannot unlock alert 4
    tree = driver.rerender({ visible: false });
    tree = driver.rerender({ visible: true });
    (confirmButton(tree).props['onPress'] as () => void)();
    expect(alertHarness.alert).toHaveBeenCalledTimes(4);
    thirdAlert?.options?.onDismiss?.();
    (confirmButton(tree).props['onPress'] as () => void)();
    expect(alertHarness.alert).toHaveBeenCalledTimes(4);

    // Toggling a checkbox invalidates the open 4th alert snapshot
    const fourthAlert = alertHarness.calls[3];
    (firstCheckbox(tree).props['onPress'] as () => void)();
    tree = driver.flush();
    fourthAlert?.buttons?.find((b) => b.style === 'destructive')?.onPress?.();
    await flushMicrotasks();
    expect(actionsMock.redactMeetingDraft).not.toHaveBeenCalled();

    // Re-check candidate, confirm, and verify handleRequestClose is blocked synchronously in the same tick as executeRedaction starts
    (firstCheckbox(tree).props['onPress'] as () => void)();
    tree = driver.flush();
    (props.onClose as ReturnType<typeof vi.fn>).mockClear();
    const deferredRedact = createDeferred<MeetingActionOutcome<MeetingTranscriptRedacted>>();
    actionsMock.redactMeetingDraft.mockReturnValueOnce(deferredRedact.promise);

    (confirmButton(tree).props['onPress'] as () => void)();
    expect(alertHarness.alert).toHaveBeenCalledTimes(5);
    const fifthAlert = alertHarness.calls[4];
    fifthAlert?.buttons?.find((b) => b.style === 'destructive')?.onPress?.();

    // Same-tick close attempt BEFORE flush() (submitting state has not re-rendered yet, actingRef is already true)
    (modalElement(tree).props['onRequestClose'] as () => void)();
    expect(props.onClose).not.toHaveBeenCalled();

    deferredRedact.resolve({ ok: true, value: makeRedactedResult() });
    await flushMicrotasks();
    driver.flush();
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('serializes handleRescan, catches reload/refetch rejections, invalidates open alerts, and disables rescan while busy', async () => {
    const c1 = makeCandidate();
    queryHarness.state.data = makeCandidatesData([c1]);
    queryHarness.state.dataUpdatedAt = 100;

    const reloadDeferred = createDeferred<void>();
    const refetchDeferred = createDeferred<unknown>();
    const onReloadDraftSources = vi.fn(() => reloadDeferred.promise);
    queryHarness.refetch.mockImplementationOnce(() => refetchDeferred.promise);

    const props = makeProps({ onReloadDraftSources });
    let tree = driver.render(props);

    // Open a confirmation alert before triggering rescan
    (confirmButton(tree).props['onPress'] as () => void)();
    expect(alertHarness.alert).toHaveBeenCalledTimes(1);
    const staleAlert = alertHarness.calls[0];

    // Trigger rescan twice in rapid succession -> only one reload/refetch starts
    const pressRescan = rescanButton(tree).props['onPress'] as () => void;
    pressRescan();
    pressRescan();
    tree = driver.flush();

    expect(onReloadDraftSources).toHaveBeenCalledTimes(1);
    expect(rescanButton(tree).props['disabled']).toBe(true);
    expect(rescanButton(tree).props['busy']).toBe(true);
    expect(confirmButton(tree).props['disabled']).toBe(true);

    // Stale alert opened prior to rescan is fenced by bumped requestSeqRef
    staleAlert?.buttons?.find((b) => b.style === 'destructive')?.onPress?.();
    await flushMicrotasks();
    expect(actionsMock.redactMeetingDraft).not.toHaveBeenCalled();

    // Even if onReloadDraftSources rejects, rescan catches it and continues cleanly to refetchCandidates
    reloadDeferred.reject(new Error('draft reload failed'));
    await flushMicrotasks();
    expect(queryHarness.refetch).toHaveBeenCalledTimes(1);

    // Even if refetchCandidates rejects, rescan catches it without unhandled rejection and re-enables button
    refetchDeferred.reject(new Error('refetch failed'));
    await flushMicrotasks();
    tree = driver.flush();
    expect(rescanButton(tree).props['disabled']).toBe(false);
    expect(rescanButton(tree).props['busy']).toBe(false);

    // Closing modal while onReloadDraftSources is pending aborts before firing audited refetchCandidates
    const reloadDeferred2 = createDeferred<void>();
    onReloadDraftSources.mockReturnValueOnce(reloadDeferred2.promise);
    queryHarness.refetch.mockClear();
    (rescanButton(tree).props['onPress'] as () => void)();
    tree = driver.flush();
    (modalElement(tree).props['onRequestClose'] as () => void)();
    tree = driver.rerender({ visible: false });
    reloadDeferred2.resolve(undefined);
    await flushMicrotasks();
    expect(queryHarness.refetch).not.toHaveBeenCalled();

    // When candidatesQuery.isFetching is true, rescan button is disabled and handler is a no-op
    onReloadDraftSources.mockClear();
    queryHarness.state.isFetching = true;
    tree = driver.rerender({ visible: true });
    expect(rescanButton(tree).props['disabled']).toBe(true);
    (rescanButton(tree).props['onPress'] as () => void)();
    await flushMicrotasks();
    expect(onReloadDraftSources).not.toHaveBeenCalled();
  });

  it('suppresses false red error banners for typed stale-session aborts while keeping real query errors visible', async () => {
    const props = makeProps();
    let tree = driver.render(props);

    // Trigger stale-session abort from queryFn when session switches mid-flight
    const deferredLoad = createDeferred<MeetingActionOutcome<MeetingRedactionCandidates>>();
    actionsMock.loadMeetingRedactionCandidates.mockReturnValueOnce(deferredLoad.promise);
    const loadPromise = queryHarness.registered?.queryFn({
      signal: new AbortController().signal,
    });
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    deferredLoad.resolve({ ok: true, value: makeCandidatesData() });

    let staleErr: MockQueryError | null = null;
    try {
      await loadPromise;
    } catch (err) {
      staleErr = err as MockQueryError;
    }
    expect(staleErr).not.toBeNull();
    expect(staleErr?.isStaleSession).toBe(true);

    // Render modal with the typed stale-session error: no red danger banner and no false empty banner
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    queryHarness.state.error = staleErr;
    tree = driver.flush();
    expect(dangerBanners(tree)).toHaveLength(0);
    expect(collectText(tree)).not.toContain(t('meetings.detail.error.refused'));
    expect(collectText(tree)).not.toContain(t('meetings.detail.redaction.empty'));
    expect(props.onScopeRevoked).not.toHaveBeenCalled();
    expect(props.onMeetingNotFound).not.toHaveBeenCalled();

    // Real query error still renders danger banner + reload prompt button
    queryHarness.state.error = Object.assign(new Error('redaction-stale'), {
      reason: 'redaction-stale' as const,
      retryAfterSeconds: null,
    });
    tree = driver.flush();
    expect(dangerBanners(tree)).toHaveLength(1);
    expect(reloadPromptButton(tree)).toBeDefined();
  });

  it('closes cleanly and wipes PII even when post-redaction invalidation or onRedacted throws or rejects', async () => {
    const c1 = makeCandidate();
    queryHarness.state.data = makeCandidatesData([c1]);
    queryHarness.state.dataUpdatedAt = 100;

    // 1. Both invalidateMeetingQueriesAfterRedaction and onRedacted reject after server redaction succeeds
    modelMock.invalidateMeetingQueriesAfterRedaction.mockRejectedValueOnce(
      new Error('query invalidation failed'),
    );
    const onRedacted = vi.fn(async () => {
      throw new Error('parent callback rejected');
    });
    const props = makeProps({ onRedacted });
    let tree = driver.render(props);

    (confirmButton(tree).props['onPress'] as () => void)();
    alertHarness.calls[0]?.buttons?.find((b) => b.style === 'destructive')?.onPress?.();
    await flushMicrotasks();
    tree = driver.flush();

    expect(actionsMock.redactMeetingDraft).toHaveBeenCalledTimes(1);
    expect(runtimeHarness.evictMeeting).toHaveBeenCalledTimes(1);
    expect(modelMock.invalidateMeetingQueriesAfterRedaction).toHaveBeenCalledTimes(1);
    // Fallback removeQueries purges raw PII candidates even when invalidation fails
    expect(queryHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'redact-candidates', SERVER, ORG_A, USER_1, MEETING_1],
      exact: true,
    });
    expect(onRedacted).toHaveBeenCalledTimes(1);
    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(
      collectText(tree).some((line) =>
        line.includes(t('meetings.detail.redaction.selectedCount', { selected: '0', total: '1' })),
      ),
    ).toBe(true);
    expect(dangerBanners(tree)).toHaveLength(0);

    // 2. Synchronous throw in onRedacted still wipes PII, clears submitting, and closes modal
    (props.onClose as ReturnType<typeof vi.fn>).mockClear();
    const syncThrowProps = makeProps({
      onRedacted: vi.fn(() => {
        throw new Error('sync boom');
      }),
    });
    tree = driver.rerender({ visible: false });
    tree = driver.render(syncThrowProps);
    (confirmButton(tree).props['onPress'] as () => void)();
    alertHarness.calls[1]?.buttons?.find((b) => b.style === 'destructive')?.onPress?.();
    await flushMicrotasks();
    tree = driver.flush();

    expect(syncThrowProps.onRedacted).toHaveBeenCalledTimes(1);
    expect(syncThrowProps.onClose).toHaveBeenCalledTimes(1);
    expect(confirmButton(tree).props['busy']).toBe(false);

    // 3. Unmounting while post-redaction eviction is in flight still evicts/invalidates but fences onRedacted
    modelMock.invalidateMeetingQueriesAfterRedaction.mockClear();
    const evictDeferred = createDeferred<void>();
    runtimeHarness.evictMeeting.mockReturnValueOnce(evictDeferred.promise);
    const unmountProps = makeProps();
    tree = driver.rerender({ visible: false });
    tree = driver.render(unmountProps);
    (confirmButton(tree).props['onPress'] as () => void)();
    alertHarness.calls[2]?.buttons?.find((b) => b.style === 'destructive')?.onPress?.();
    await flushMicrotasks(4);
    driver.unmount();
    evictDeferred.resolve(undefined);
    await flushMicrotasks();
    expect(modelMock.invalidateMeetingQueriesAfterRedaction).toHaveBeenCalledTimes(1);
    expect(unmountProps.onRedacted).not.toHaveBeenCalled();
  });

  it('preserves offline flip eviction and Slice 3p source/hygiene markers', async () => {
    const c1 = makeCandidate();
    queryHarness.state.data = makeCandidatesData([c1]);
    queryHarness.state.dataUpdatedAt = 100;

    const deferredRedact = createDeferred<MeetingActionOutcome<MeetingTranscriptRedacted>>();
    actionsMock.redactMeetingDraft.mockReturnValueOnce(deferredRedact.promise);
    const props = makeProps();
    const tree = driver.render(props);

    (confirmButton(tree).props['onPress'] as () => void)();
    alertHarness.calls[0]?.buttons?.find((b) => b.style === 'destructive')?.onPress?.();

    // Flip offline mid-redaction (same tenant/user/epoch)
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: ORG_A,
      readOnly: true,
    };
    runtimeHarness.emitSessionChange();
    deferredRedact.resolve({ ok: true, value: makeRedactedResult() });
    await flushMicrotasks();

    expect(runtimeHarness.evictMeeting).toHaveBeenCalledWith(
      expect.objectContaining({
        serverUrl: SERVER,
        orgSlug: ORG_A,
        userId: USER_1,
        meetingId: MEETING_1,
        expectedEpoch: 1,
      }),
    );
    expect(modelMock.invalidateMeetingQueriesAfterRedaction).toHaveBeenCalledWith(
      queryHarness.client,
      expect.objectContaining({
        serverUrl: SERVER,
        orgSlug: ORG_A,
        userId: USER_1,
        meetingId: MEETING_1,
        removeCachedMeetingData: true,
      }),
    );

    const modalSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingRedactionModal.tsx'),
      'utf8',
    );
    expect(modalSrc.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(modalSrc).not.toMatch(/[\u2013\u2014]/);
    expect(modalSrc).not.toContain('@ludy/kernel-contract');
    expect(modalSrc).toContain('enabled: isOpen');
    expect(modalSrc).toContain('refetchOnWindowFocus: false');
    expect(modalSrc).toContain('refetchOnReconnect: false');
    expect(modalSrc).toContain('buildPreparedRedactionGroups');
    expect(modalSrc).toContain('isSameReadableTenantSessionEpoch');
    expect(modalSrc).toContain('Alert.alert(');
    expect(modalSrc).toContain('confirmed: true');
    expect(modalSrc).toContain('meetingsCache');
    expect(modalSrc).toContain('.evictMeeting(');
  });
});
